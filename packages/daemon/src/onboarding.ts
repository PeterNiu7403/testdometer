import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_DAEMON_URL,
  type AdaptationStep,
  type OnboardedProject,
  type OnboardedProjectStatus,
  type ProjectInspection,
  type ProjectOnboardResponse,
  type ProjectPresetScope,
  type ProjectRemoveResponse,
  type ProjectRunResponse,
  type ProjectTestPreset,
  type RunSnapshot,
} from '@testdometer/protocol';
import { atomicWriteFile, expandHome } from './config.js';
import {
  SKIPPED_DIRS,
  isNoiseDirectoryName,
  resolveAdapterCli,
  type ResolvedAdapterCli,
} from './discovery.js';
import type { TelemetryStore } from './store.js';
import {
  getStandardEvidenceRoots,
  readGitHeadInfo,
  type FileTelemetryWatcher,
} from './watchers/file-watcher.js';

const VITEST_CONFIGS = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.cts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
];

const PLAYWRIGHT_CONFIGS = [
  'playwright.config.ts',
  'playwright.config.mts',
  'playwright.config.js',
  'playwright.config.mjs',
];

const JEST_CONFIGS = [
  'jest.config.ts',
  'jest.config.mts',
  'jest.config.js',
  'jest.config.mjs',
  'jest.config.cjs',
  'jest.config.json',
];

const UNQUOTED_SHELL_META_RE = /[;|&><`$*?\n]/;
const UNSAFE_SCRIPT_NAME_RE = /[;&|$`<>()\n\r]/;
const MAX_PRESETS = 12;
const INSPECT_MAX_DEPTH = 2;

export class OnboardingError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly fieldPath?: string;

  constructor(statusCode: number, message: string, code: string, fieldPath?: string) {
    super(message);
    this.name = 'OnboardingError';
    this.statusCode = statusCode;
    this.code = code;
    this.fieldPath = fieldPath;
  }
}

function slugify(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'project';
}

function makeProjectId(name: string, rootPath: string): string {
  const hash = crypto.createHash('sha1').update(rootPath).digest('hex').slice(0, 8);
  return `${slugify(name)}-${hash}`;
}

function hasUnquotedShellMetachar(command: string): boolean {
  let quote: '"' | "'" | null = null;
  let escaping = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaping) {
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (UNQUOTED_SHELL_META_RE.test(ch)) {
      return true;
    }
  }
  return false;
}

export function splitCommandLine(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed) {
    return [];
  }
  if (hasUnquotedShellMetachar(trimmed)) {
    return process.platform === 'win32'
      ? ['cmd.exe', '/c', trimmed]
      : ['/bin/sh', '-c', trimmed];
  }

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (escaping) {
    current += '\\';
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function buildAugmentedPath(basePath: string | undefined): string {
  const execDir = path.dirname(process.execPath);
  const extras = [execDir, '/opt/homebrew/bin', '/usr/local/bin'];
  const existing = (basePath ?? '')
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  const merged: string[] = [];
  for (const entry of [...existing, ...extras]) {
    if (!merged.includes(entry)) {
      merged.push(entry);
    }
  }
  return merged.join(path.delimiter);
}

interface ParsedPackageJson {
  name?: string;
  packageManager?: string;
  deps: Set<string>;
  scripts: Record<string, string>;
  hasWorkspaces: boolean;
}

async function readPackageJson(filePath: string): Promise<ParsedPackageJson | null> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const deps = new Set<string>();
    for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const bag = rec[key];
      if (typeof bag === 'object' && bag !== null && !Array.isArray(bag)) {
        for (const depName of Object.keys(bag as Record<string, unknown>)) {
          deps.add(depName);
        }
      }
    }
    const scripts: Record<string, string> = {};
    if (typeof rec['scripts'] === 'object' && rec['scripts'] !== null && !Array.isArray(rec['scripts'])) {
      for (const [k, v] of Object.entries(rec['scripts'] as Record<string, unknown>)) {
        if (typeof v === 'string') {
          scripts[k] = v;
        }
      }
    }
    const hasWorkspaces =
      Array.isArray(rec['workspaces']) ||
      (typeof rec['workspaces'] === 'object' && rec['workspaces'] !== null);
    return {
      name: typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : undefined,
      packageManager:
        typeof rec['packageManager'] === 'string' && rec['packageManager'].trim()
          ? rec['packageManager'].trim()
          : undefined,
      deps,
      scripts,
      hasWorkspaces,
    };
  } catch {
    return null;
  }
}

async function fileContains(filePath: string, pattern: RegExp): Promise<boolean> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return pattern.test(raw);
  } catch {
    return false;
  }
}

type PackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

function detectPackageManager(fileNames: ReadonlySet<string>, pkg: ParsedPackageJson | null): PackageManager {
  const declared = pkg?.packageManager?.toLowerCase() ?? '';
  if (declared.startsWith('pnpm') || fileNames.has('pnpm-lock.yaml') || fileNames.has('pnpm-workspace.yaml')) {
    return 'pnpm';
  }
  if (declared.startsWith('yarn') || fileNames.has('yarn.lock')) {
    return 'yarn';
  }
  if (declared.startsWith('bun') || fileNames.has('bun.lockb') || fileNames.has('bun.lock')) {
    return 'bun';
  }
  return 'npm';
}

export function isSafePackageScriptName(scriptName: string): boolean {
  const trimmed = scriptName.trim();
  if (!trimmed) {
    return false;
  }
  return !UNSAFE_SCRIPT_NAME_RE.test(scriptName);
}

export function resolvePresetCommandTokens(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed) {
    return [];
  }

  const pmTestMatch = trimmed.match(/^(npm|pnpm|yarn|bun)\s+test$/);
  if (pmTestMatch && pmTestMatch[1]) {
    return [pmTestMatch[1], 'test'];
  }

  const pmRunMatch = trimmed.match(/^(npm|pnpm|yarn|bun)\s+run\s+(?:--\s+)?(.+)$/);
  if (pmRunMatch && pmRunMatch[1] && pmRunMatch[2]) {
    const pm = pmRunMatch[1];
    const scriptName = pmRunMatch[2].trim();
    if (!isSafePackageScriptName(scriptName)) {
      throw new OnboardingError(
        400,
        `Preset script name contains disallowed shell metacharacters: ${scriptName}`,
        'UNSAFE_PRESET_COMMAND',
      );
    }
    return [pm, 'run', '--', scriptName];
  }

  const yarnDirectMatch = trimmed.match(/^yarn\s+(.+)$/);
  if (yarnDirectMatch && yarnDirectMatch[1]) {
    const scriptName = yarnDirectMatch[1].trim();
    if (!isSafePackageScriptName(scriptName)) {
      throw new OnboardingError(
        400,
        `Preset script name contains disallowed shell metacharacters: ${scriptName}`,
        'UNSAFE_PRESET_COMMAND',
      );
    }
    return ['yarn', 'run', '--', scriptName];
  }

  return splitCommandLine(trimmed);
}

function buildPackageScriptCommand(pm: PackageManager, scriptName: string): string {
  if (scriptName === 'test') {
    return `${pm} test`;
  }
  if (pm === 'yarn') {
    return `yarn ${scriptName}`;
  }
  return `${pm} run ${scriptName}`;
}

function isRunnableTestScript(scriptName: string, scriptBody: string): boolean {
  if (!isSafePackageScriptName(scriptName)) {
    return false;
  }
  const lowerName = scriptName.toLowerCase();
  const trimmedBody = scriptBody.trim();
  if (!trimmedBody) {
    return false;
  }
  if (/no test specified/i.test(trimmedBody)) {
    return false;
  }
  if (/(?:^|:|-)(?:watch|dev|ui|open|debug|codegen|report|clean|reset)(?:$|:|-)/i.test(lowerName)) {
    return false;
  }
  if (/--watch\b(?!\s*=?\s*false)/i.test(trimmedBody)) {
    return false;
  }
  return lowerName === 'test' || lowerName.startsWith('test:') || lowerName.startsWith('test-');
}

function inferScriptFramework(scriptBody: string, fallbackFrameworks: readonly string[]): string {
  if (/\bvitest\b/i.test(scriptBody)) return 'vitest';
  if (/\bplaywright\b/i.test(scriptBody)) return 'playwright';
  if (/\bjest\b/i.test(scriptBody)) return 'jest';
  if (/\bnode\s+[^\n]*--test\b/i.test(scriptBody)) return 'node:test';
  if (/\bpytest\b/i.test(scriptBody)) return 'pytest';
  if (/\bgo\s+test\b/i.test(scriptBody)) return 'go';
  if (/\bcargo\s+test\b/i.test(scriptBody)) return 'cargo';
  if (/\bnode\b/i.test(scriptBody)) return 'node';
  const nonFile = fallbackFrameworks.find((fw) => fw !== 'file-status');
  return nonFile ?? 'generic';
}

function inferScriptScope(
  scriptName: string,
  framework: string,
  isRootMonorepo: boolean,
): ProjectPresetScope {
  const lower = scriptName.toLowerCase();
  if (/(?:unit|quick|fast|smoke|l1|spec)/i.test(lower)) {
    return 'quick';
  }
  if (framework === 'playwright' || /(?:e2e|all|full|ci|integration|system)/i.test(lower)) {
    return 'full';
  }
  if (isRootMonorepo && lower === 'test') {
    return 'full';
  }
  return 'quick';
}

function formatScriptLabel(relDir: string, scriptName: string, framework: string): string {
  const scriptDisplay =
    scriptName === 'test'
      ? 'Tests'
      : scriptName
          .replace(/^test[:_-]/i, '')
          .replace(/[:_-]+/g, ' ')
          .replace(/\b\w/g, (ch) => ch.toUpperCase());
  const prefix = relDir ? `${relDir} — ` : '';
  const suffix = framework !== 'generic' && framework !== 'node' ? ` (${framework})` : '';
  return `${prefix}${scriptDisplay}${suffix}`;
}

function scriptPriority(scriptName: string): number {
  const order: Record<string, number> = {
    'test:quick': 0,
    'test:unit': 1,
    test: 2,
    'test:api': 3,
    'test:server': 4,
    'test:web': 5,
    'test:integration': 6,
    'test:e2e': 7,
  };
  return order[scriptName.toLowerCase()] ?? 10;
}

async function normalizeExistingDirectory(folderPath: string): Promise<string> {
  if (typeof folderPath !== 'string' || !folderPath.trim()) {
    throw new OnboardingError(400, 'Expected non-empty project folder path', 'VALIDATION_ERROR', 'path');
  }
  const expanded = expandHome(folderPath.trim());
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(expanded);
  } catch {
    throw new OnboardingError(404, `Folder not found: ${expanded}`, 'NOT_FOUND', 'path');
  }
  if (!stat.isDirectory()) {
    throw new OnboardingError(400, `Path is not a directory: ${expanded}`, 'NOT_A_DIRECTORY', 'path');
  }
  try {
    return await fsp.realpath(expanded);
  } catch {
    return expanded;
  }
}

async function findMatchingStandardEvidenceDirs(
  rootPath: string,
  projectName: string,
  dataDir: string,
): Promise<string[]> {
  const candidates = new Set<string>();
  const dirBase = path.basename(rootPath).trim().toLowerCase();
  if (dirBase) {
    candidates.add(dirBase);
  }
  const cleanName = projectName
    .trim()
    .replace(/^@[^/]+\//, '')
    .toLowerCase();
  if (cleanName) {
    candidates.add(cleanName);
  }

  const matched: string[] = [];
  const seen = new Set<string>();
  const standardRoots = getStandardEvidenceRoots(dataDir);

  for (const evidenceRoot of standardRoots) {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(evidenceRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (candidates.has(entry.name.toLowerCase())) {
        const candidatePath = path.join(evidenceRoot, entry.name);
        const resolved = await fsp.realpath(candidatePath).catch(() => path.resolve(candidatePath));
        if (!seen.has(resolved)) {
          seen.add(resolved);
          matched.push(resolved);
        }
      }
    }
  }
  return matched;
}

function buildAdaptationPlan(options: {
  evidenceDirs: readonly string[];
  presets: readonly ProjectTestPreset[];
  adapterCli: ResolvedAdapterCli;
  daemonUrl: string;
  applied: boolean;
}): AdaptationStep[] {
  const { evidenceDirs, presets, adapterCli, daemonUrl, applied } = options;
  const doneOrReady = applied ? 'applied' : 'ready';

  const processWatchStep: AdaptationStep = {
    id: 'auto-process-watch',
    kind: 'auto_process_watch',
    title: 'Auto-monitor external test processes',
    detail:
      'Automatically detect and monitor tests triggered from any terminal, IDE, script, or AI Agent inside this project.',
    status: doneOrReady,
  };

  const watchStep: AdaptationStep =
    evidenceDirs.length > 0
      ? {
          id: 'watch-evidence',
          kind: 'watch_evidence',
          title: 'Auto-watch live evidence directories',
          detail:
            evidenceDirs.length === 1
              ? `Stream live status & events from ${evidenceDirs[0]}`
              : `Stream live status & events from ${evidenceDirs.length} detected evidence directories`,
          status: doneOrReady,
        }
      : {
          id: 'watch-evidence',
          kind: 'watch_evidence',
          title: 'Live evidence auto-watch',
          detail: 'No static evidence files detected yet; live telemetry will stream whenever tests run.',
          status: 'skipped',
        };

  const runnerStep: AdaptationStep =
    presets.length > 0
      ? {
          id: 'register-runner',
          kind: 'register_runner',
          title: 'Register zero-intrusion test presets',
          detail: `Prepared ${presets.length} runnable preset${presets.length === 1 ? '' : 's'} without modifying repository files.`,
          status: doneOrReady,
        }
      : {
          id: 'register-runner',
          kind: 'register_runner',
          title: 'Register zero-intrusion test presets',
          detail: 'No runnable test command detected automatically; CLI wrapper remains available.',
          status: 'skipped',
        };

  const wrapReady = Boolean(adapterCli.wrapBinPath || adapterCli.wrapScriptPath);
  const cliStep: AdaptationStep = {
    id: 'link-cli',
    kind: 'link_cli',
    title: 'Connect zero-config CLI wrapper',
    detail: wrapReady
      ? `One-click execution wired via ${adapterCli.wrapCmd} -> ${daemonUrl}`
      : 'Local testdometer-wrap binary not found; build @testdometer/adapters to enable one-click runs.',
    status: wrapReady ? doneOrReady : 'skipped',
  };

  const mcpReady = Boolean(adapterCli.mcpBinPath || adapterCli.mcpScriptPath);
  const mcpStep: AdaptationStep = {
    id: 'agent-mcp',
    kind: 'agent_mcp',
    title: 'Prepare AI Agent MCP bridge',
    detail: mcpReady
      ? `MCP server ready (${adapterCli.mcpCommand}) targeting ${daemonUrl}`
      : 'Local testdometer-mcp script not built yet; build @testdometer/adapters to enable agent MCP tools.',
    status: mcpReady ? doneOrReady : 'skipped',
  };

  return [processWatchStep, watchStep, runnerStep, cliStep, mcpStep];
}

export interface InspectProjectOptions {
  dataDir: string;
  daemonUrl?: string;
  existingProjects?: readonly OnboardedProject[];
  adapterCli?: ResolvedAdapterCli;
}

export async function inspectProjectFolder(
  folderPath: string,
  options: InspectProjectOptions,
): Promise<ProjectInspection> {
  const rootPath = await normalizeExistingDirectory(folderPath);
  const daemonUrl = options.daemonUrl ?? DEFAULT_DAEMON_URL;
  const adapterCli = options.adapterCli ?? resolveAdapterCli();
  const git = await readGitHeadInfo(rootPath);

  let rootEntries: fs.Dirent[];
  try {
    rootEntries = await fsp.readdir(rootPath, { withFileTypes: true });
  } catch {
    throw new OnboardingError(400, `Cannot read folder: ${rootPath}`, 'UNREADABLE', 'path');
  }
  const rootFileNames = new Set(rootEntries.filter((e) => e.isFile()).map((e) => e.name));
  const rootPkg = rootFileNames.has('package.json')
    ? await readPackageJson(path.join(rootPath, 'package.json'))
    : null;
  const rootPm = detectPackageManager(rootFileNames, rootPkg);
  const projectName = path.basename(rootPath);

  const frameworkSet = new Set<string>();
  const evidenceSet = new Set<string>();
  const rawPresets: Array<{ preset: ProjectTestPreset; depth: number; priority: number }> = [];
  const seenPresetKeys = new Set<string>();
  const usedPresetIds = new Set<string>();
  const visited = new Set<string>();

  const pushPreset = (input: {
    baseId: string;
    label: string;
    framework: string;
    command: string;
    cwd: string;
    estimatedScope: ProjectPresetScope;
    depth: number;
    priority: number;
  }): void => {
    const dedupeKey = `${input.cwd}::${input.command.trim()}`;
    if (seenPresetKeys.has(dedupeKey)) {
      return;
    }
    seenPresetKeys.add(dedupeKey);

    let id = slugify(input.baseId);
    let suffix = 2;
    while (usedPresetIds.has(id)) {
      id = `${slugify(input.baseId)}-${suffix}`;
      suffix += 1;
    }
    usedPresetIds.add(id);

    rawPresets.push({
      preset: {
        id,
        label: input.label,
        framework: input.framework,
        command: input.command,
        cwd: input.cwd,
        estimatedScope: input.estimatedScope,
      },
      depth: input.depth,
      priority: input.priority,
    });
  };

  const scanDir = async (dirPath: string, depth: number): Promise<void> => {
    const resolved = path.resolve(dirPath);
    if (visited.has(resolved)) {
      return;
    }
    visited.add(resolved);

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(resolved, { withFileTypes: true });
    } catch {
      return;
    }

    const fileNames = new Set<string>();
    const childDirs: string[] = [];
    for (const entry of entries) {
      if (entry.isFile()) {
        fileNames.add(entry.name);
      } else if (entry.isDirectory()) {
        if (
          !entry.name.startsWith('.') &&
          !SKIPPED_DIRS.has(entry.name) &&
          !isNoiseDirectoryName(entry.name)
        ) {
          childDirs.push(path.join(resolved, entry.name));
        }
      }
    }

    const relDir = path.relative(rootPath, resolved).replace(/\\/g, '/');
    const pkg =
      depth === 0
        ? rootPkg
        : fileNames.has('package.json')
          ? await readPackageJson(path.join(resolved, 'package.json'))
          : null;
    const pm = depth === 0 ? rootPm : pkg ? detectPackageManager(fileNames, pkg) : rootPm;
    const localFrameworks: string[] = [];

    // 1. Live file telemetry evidence
    if (fileNames.has('live-status.json') || fileNames.has('events.jsonl')) {
      frameworkSet.add('file-status');
      localFrameworks.push('file-status');
      evidenceSet.add(resolved);
    }

    const allScriptsText = pkg ? Object.values(pkg.scripts).join('\n') : '';
    const testScript = pkg?.scripts['test'] ?? '';

    // 2. Vitest
    const vitestConfig = VITEST_CONFIGS.find((name) => fileNames.has(name));
    if (vitestConfig || pkg?.deps.has('vitest') || /\bvitest\b/.test(allScriptsText)) {
      frameworkSet.add('vitest');
      localFrameworks.push('vitest');
    }

    // 3. Playwright
    const playwrightConfig = PLAYWRIGHT_CONFIGS.find((name) => fileNames.has(name));
    if (
      playwrightConfig ||
      pkg?.deps.has('@playwright/test') ||
      pkg?.deps.has('playwright') ||
      /\bplaywright\b/.test(allScriptsText)
    ) {
      frameworkSet.add('playwright');
      localFrameworks.push('playwright');
    }

    // 4. Jest
    const jestConfig = JEST_CONFIGS.find((name) => fileNames.has(name));
    if (jestConfig || pkg?.deps.has('jest') || /\bjest\b/.test(allScriptsText)) {
      frameworkSet.add('jest');
      localFrameworks.push('jest');
    }

    // 5. node:test
    if (pkg && /\bnode\s+[^\n]*--test\b/.test(allScriptsText)) {
      frameworkSet.add('node:test');
      localFrameworks.push('node:test');
    }

    // 6. Pytest
    let hasPytest = false;
    if (fileNames.has('pytest.ini') || fileNames.has('conftest.py')) {
      hasPytest = true;
    } else if (fileNames.has('pyproject.toml')) {
      hasPytest = await fileContains(path.join(resolved, 'pyproject.toml'), /pytest/i);
    }
    if (hasPytest) {
      frameworkSet.add('pytest');
      localFrameworks.push('pytest');
      pushPreset({
        baseId: relDir ? `${relDir}-pytest` : 'pytest',
        label: relDir ? `${relDir} — Pytest` : 'Pytest Suite',
        framework: 'pytest',
        command: 'pytest -v',
        cwd: resolved,
        estimatedScope: 'quick',
        depth,
        priority: 4,
      });
    }

    // 7. Go
    if (fileNames.has('go.mod')) {
      frameworkSet.add('go');
      localFrameworks.push('go');
      pushPreset({
        baseId: relDir ? `${relDir}-go` : 'go-test',
        label: relDir ? `${relDir} — Go Tests` : 'Go Test Suite',
        framework: 'go',
        command: 'go test -json ./...',
        cwd: resolved,
        estimatedScope: 'quick',
        depth,
        priority: 4,
      });
    }

    // 8. Cargo (Rust)
    if (fileNames.has('Cargo.toml')) {
      frameworkSet.add('cargo');
      localFrameworks.push('cargo');
      pushPreset({
        baseId: relDir ? `${relDir}-cargo` : 'cargo-test',
        label: relDir ? `${relDir} — Cargo Tests` : 'Cargo Test Suite',
        framework: 'cargo',
        command: 'cargo test',
        cwd: resolved,
        estimatedScope: 'quick',
        depth,
        priority: 4,
      });
    }

    // Synthesize package.json test script presets
    let addedScriptPresetHere = false;
    if (pkg) {
      const candidateScripts = Object.entries(pkg.scripts)
        .filter(([name, body]) => isRunnableTestScript(name, body))
        .sort(([a], [b]) => scriptPriority(a) - scriptPriority(b) || a.localeCompare(b));

      const maxHere = depth === 0 ? 6 : 2;
      for (const [scriptName, scriptBody] of candidateScripts.slice(0, maxHere)) {
        const fw = inferScriptFramework(scriptBody, localFrameworks);
        const scope = inferScriptScope(scriptName, fw, depth === 0 && Boolean(pkg.hasWorkspaces));
        const command = buildPackageScriptCommand(pm, scriptName);
        pushPreset({
          baseId: relDir ? `${relDir}-${scriptName}` : scriptName,
          label: formatScriptLabel(relDir, scriptName, fw),
          framework: fw,
          command,
          cwd: resolved,
          estimatedScope: scope,
          depth,
          priority: scriptPriority(scriptName),
        });
        addedScriptPresetHere = true;
      }
    }

    // If JS/TS framework config was found without an explicit runnable script here, synthesize runner presets
    if (!addedScriptPresetHere) {
      if (localFrameworks.includes('vitest')) {
        pushPreset({
          baseId: relDir ? `${relDir}-vitest` : 'vitest',
          label: relDir ? `${relDir} — Vitest` : 'Vitest Suite',
          framework: 'vitest',
          command: 'npx vitest run',
          cwd: resolved,
          estimatedScope: 'quick',
          depth,
          priority: 5,
        });
      }
      if (localFrameworks.includes('jest')) {
        pushPreset({
          baseId: relDir ? `${relDir}-jest` : 'jest',
          label: relDir ? `${relDir} — Jest` : 'Jest Suite',
          framework: 'jest',
          command: 'npx jest',
          cwd: resolved,
          estimatedScope: 'quick',
          depth,
          priority: 5,
        });
      }
      if (localFrameworks.includes('playwright')) {
        pushPreset({
          baseId: relDir ? `${relDir}-playwright` : 'playwright',
          label: relDir ? `${relDir} — Playwright E2E` : 'Playwright E2E Suite',
          framework: 'playwright',
          command: 'npx playwright test',
          cwd: resolved,
          estimatedScope: 'full',
          depth,
          priority: 8,
        });
      }
      if (localFrameworks.includes('node:test') && testScript.trim()) {
        pushPreset({
          baseId: relDir ? `${relDir}-node-test` : 'node-test',
          label: relDir ? `${relDir} — node:test` : 'Node Test Runner',
          framework: 'node:test',
          command: testScript.trim(),
          cwd: resolved,
          estimatedScope: 'quick',
          depth,
          priority: 5,
        });
      }
    }

    if (depth < INSPECT_MAX_DEPTH) {
      await Promise.all(childDirs.map((child) => scanDir(child, depth + 1)));
    }
  };

  await scanDir(rootPath, 0);

  // Runtime check for matching standard local evidence directories (zero hardcoded private names)
  const externalEvidenceDirs = await findMatchingStandardEvidenceDirs(
    rootPath,
    rootPkg?.name ?? projectName,
    options.dataDir,
  );
  for (const dir of externalEvidenceDirs) {
    evidenceSet.add(dir);
    frameworkSet.add('file-status');
  }

  rawPresets.sort((a, b) => {
    if (a.depth !== b.depth) {
      return a.depth - b.depth;
    }
    if (a.preset.estimatedScope !== b.preset.estimatedScope) {
      return a.preset.estimatedScope === 'quick' ? -1 : 1;
    }
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    return a.preset.label.localeCompare(b.preset.label);
  });

  const presets = rawPresets.slice(0, MAX_PRESETS).map((item) => item.preset);
  const evidenceDirs = [...evidenceSet];
  const frameworks = [...frameworkSet];

  const existing = (options.existingProjects ?? []).find((p) => p.rootPath === rootPath);
  const adaptationPlan = buildAdaptationPlan({
    evidenceDirs,
    presets,
    adapterCli,
    daemonUrl,
    applied: false,
  });

  return {
    projectName,
    rootPath,
    ...(git?.branch ? { branch: git.branch } : {}),
    ...(git?.gitSha ? { gitSha: git.gitSha } : {}),
    frameworks,
    presets,
    evidenceDirs,
    alreadyConnected: Boolean(existing),
    ...(existing ? { connectedProjectId: existing.id } : {}),
    adaptationPlan,
  };
}

function isValidPreset(value: unknown): value is ProjectTestPreset {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec['id'] === 'string' &&
    typeof rec['label'] === 'string' &&
    typeof rec['framework'] === 'string' &&
    typeof rec['command'] === 'string' &&
    typeof rec['cwd'] === 'string' &&
    (rec['estimatedScope'] === 'quick' || rec['estimatedScope'] === 'full')
  );
}

function isValidAdaptationStep(value: unknown): value is AdaptationStep {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec['id'] === 'string' &&
    (rec['kind'] === 'auto_process_watch' ||
      rec['kind'] === 'watch_evidence' ||
      rec['kind'] === 'register_runner' ||
      rec['kind'] === 'link_cli' ||
      rec['kind'] === 'agent_mcp') &&
    typeof rec['title'] === 'string' &&
    typeof rec['detail'] === 'string' &&
    (rec['status'] === 'ready' || rec['status'] === 'applied' || rec['status'] === 'skipped')
  );
}

export async function loadOnboardedProjects(projectsPath: string): Promise<OnboardedProject[]> {
  try {
    const raw = await fsp.readFile(projectsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as Record<string, unknown>)['projects'])
        ? ((parsed as Record<string, unknown>)['projects'] as unknown[])
        : [];
    const results: OnboardedProject[] = [];
    const seenRoots = new Set<string>();
    for (const item of list) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        continue;
      }
      const rec = item as Record<string, unknown>;
      if (
        typeof rec['id'] !== 'string' ||
        typeof rec['name'] !== 'string' ||
        typeof rec['rootPath'] !== 'string'
      ) {
        continue;
      }
      const normalizedRoot = path.resolve(rec['rootPath']);
      if (seenRoots.has(normalizedRoot)) {
        continue;
      }
      seenRoots.add(normalizedRoot);
      const evidenceDirs = Array.isArray(rec['evidenceDirs'])
        ? rec['evidenceDirs'].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : [];
      const frameworks = Array.isArray(rec['frameworks'])
        ? rec['frameworks'].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : [];
      const presets = Array.isArray(rec['presets']) ? rec['presets'].filter(isValidPreset) : [];
      const appliedSteps = Array.isArray(rec['appliedSteps'])
        ? rec['appliedSteps'].filter(isValidAdaptationStep)
        : [];
      // On fresh daemon startup, auto process monitoring is active immediately for all onboarded projects.
      const status: OnboardedProjectStatus = 'watching';
      results.push({
        id: rec['id'],
        name: rec['name'],
        rootPath: normalizedRoot,
        ...(typeof rec['branch'] === 'string' ? { branch: rec['branch'] } : {}),
        ...(typeof rec['gitSha'] === 'string' ? { gitSha: rec['gitSha'] } : {}),
        frameworks,
        presets,
        evidenceDirs,
        connectedAt:
          typeof rec['connectedAt'] === 'string' ? rec['connectedAt'] : new Date().toISOString(),
        ...(typeof rec['lastRunAt'] === 'string' ? { lastRunAt: rec['lastRunAt'] } : {}),
        status,
        appliedSteps,
      });
    }
    return results;
  } catch {
    return [];
  }
}

export async function saveOnboardedProjects(
  projectsPath: string,
  projects: readonly OnboardedProject[],
): Promise<void> {
  const payload = {
    version: 1,
    projects,
  };
  await atomicWriteFile(projectsPath, `${JSON.stringify(payload, null, 2)}\n`);
}

export interface OnboardingServiceOptions {
  store: TelemetryStore;
  watcher: FileTelemetryWatcher;
  dataDir: string;
  projectsPath: string;
  daemonUrlProvider: () => string;
  onOverviewChanged?: () => void;
  onProjectsChanged?: (projects: OnboardedProject[]) => void;
  adapterCliProvider?: () => ResolvedAdapterCli;
}

interface ManagedRunProcess {
  runId: string;
  projectId: string;
  child: ChildProcess;
  detached: boolean;
  forceKillTimer: ReturnType<typeof setTimeout> | null;
}

function signalProcessGroupOrChild(
  child: ChildProcess,
  detached: boolean,
  signal: NodeJS.Signals,
): boolean {
  if (typeof child.pid === 'number' && child.pid > 0 && detached) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ESRCH') {
        return false;
      }
      // Fall back to direct child kill if group signaling is not permitted.
    }
  }
  try {
    if (!child.killed) {
      return child.kill(signal);
    }
  } catch {
    // Ignore already-exited child processes
  }
  return false;
}

export class OnboardingService {
  private readonly store: TelemetryStore;
  private readonly watcher: FileTelemetryWatcher;
  private readonly dataDir: string;
  private readonly projectsPath: string;
  private readonly daemonUrlProvider: () => string;
  private readonly onOverviewChanged?: () => void;
  private readonly onProjectsChanged?: (projects: OnboardedProject[]) => void;
  private readonly adapterCliProvider: () => ResolvedAdapterCli;

  private projects: OnboardedProject[] = [];
  private readonly activeChildren = new Set<ChildProcess>();
  private readonly activeByProject = new Map<string, Set<ChildProcess>>();
  private readonly managedByRunId = new Map<string, ManagedRunProcess>();
  private readonly managedByChild = new Map<ChildProcess, ManagedRunProcess>();
  private closed = false;

  constructor(options: OnboardingServiceOptions) {
    this.store = options.store;
    this.watcher = options.watcher;
    this.dataDir = options.dataDir;
    this.projectsPath = options.projectsPath;
    this.daemonUrlProvider = options.daemonUrlProvider;
    this.onOverviewChanged = options.onOverviewChanged;
    this.onProjectsChanged = options.onProjectsChanged;
    this.adapterCliProvider = options.adapterCliProvider ?? (() => resolveAdapterCli());
  }

  async init(): Promise<void> {
    this.projects = await loadOnboardedProjects(this.projectsPath);
    for (const project of this.projects) {
      for (const dir of project.evidenceDirs) {
        await this.watcher.addWatchDir(dir);
      }
      this.registerProjectSource(project, true);
    }
    this.syncStore(false);
  }

  listProjects(): OnboardedProject[] {
    return this.projects.map((p) => this.cloneProject(p));
  }

  getProject(projectId: string): OnboardedProject | undefined {
    const found = this.projects.find((p) => p.id === projectId);
    return found ? this.cloneProject(found) : undefined;
  }

  getManagedPids(): ReadonlySet<number> {
    const pids = new Set<number>();
    for (const child of this.activeChildren) {
      if (typeof child.pid === 'number' && child.pid > 0) {
        pids.add(child.pid);
      }
    }
    return pids;
  }

  async inspectProjectFolder(folderPath: string): Promise<ProjectInspection> {
    return inspectProjectFolder(folderPath, {
      dataDir: this.dataDir,
      daemonUrl: this.daemonUrlProvider(),
      existingProjects: this.projects,
      adapterCli: this.adapterCliProvider(),
    });
  }

  async onboardProjectFolder(folderPath: string): Promise<ProjectOnboardResponse> {
    const adapterCli = this.adapterCliProvider();
    const inspection = await inspectProjectFolder(folderPath, {
      dataDir: this.dataDir,
      daemonUrl: this.daemonUrlProvider(),
      existingProjects: this.projects,
      adapterCli,
    });

    // Attach FileTelemetryWatcher immediately to all detected evidence dirs (zero repo pollution)
    for (const evidenceDir of inspection.evidenceDirs) {
      await this.watcher.addWatchDir(evidenceDir);
    }

    // Best-effort ensure local built CLI scripts are executable
    for (const scriptPath of [adapterCli.wrapScriptPath, adapterCli.mcpScriptPath]) {
      if (scriptPath) {
        await fsp.chmod(scriptPath, 0o755).catch(() => undefined);
      }
    }

    const appliedSteps = buildAdaptationPlan({
      evidenceDirs: inspection.evidenceDirs,
      presets: inspection.presets,
      adapterCli,
      daemonUrl: this.daemonUrlProvider(),
      applied: true,
    });

    const existingIdx = this.projects.findIndex((p) => p.rootPath === inspection.rootPath);
    const existing = existingIdx >= 0 ? this.projects[existingIdx] : undefined;
    const id = existing?.id ?? makeProjectId(inspection.projectName, inspection.rootPath);
    const connectedAt = existing?.connectedAt ?? new Date().toISOString();
    const isCurrentlyRunning = (this.activeByProject.get(id)?.size ?? 0) > 0;
    const status: OnboardedProjectStatus = isCurrentlyRunning ? 'running' : 'watching';

    const project: OnboardedProject = {
      id,
      name: inspection.projectName,
      rootPath: inspection.rootPath,
      ...(inspection.branch ? { branch: inspection.branch } : {}),
      ...(inspection.gitSha ? { gitSha: inspection.gitSha } : {}),
      frameworks: [...inspection.frameworks],
      presets: inspection.presets.map((p) => ({ ...p })),
      evidenceDirs: [...inspection.evidenceDirs],
      connectedAt,
      ...(existing?.lastRunAt ? { lastRunAt: existing.lastRunAt } : {}),
      status,
      appliedSteps,
    };

    if (existingIdx >= 0) {
      this.projects[existingIdx] = project;
    } else {
      this.projects.unshift(project);
    }

    await saveOnboardedProjects(this.projectsPath, this.projects);
    this.registerProjectSource(project, true);
    this.syncStore(true);

    return {
      ok: true,
      project: this.cloneProject(project),
      inspection: {
        ...inspection,
        alreadyConnected: true,
        connectedProjectId: project.id,
        adaptationPlan: appliedSteps.map((s) => ({ ...s })),
      },
    };
  }

  async removeProject(projectId: string): Promise<ProjectRemoveResponse | null> {
    const idx = this.projects.findIndex((p) => p.id === projectId);
    if (idx < 0) {
      return null;
    }
    const [removed] = this.projects.splice(idx, 1);
    await saveOnboardedProjects(this.projectsPath, this.projects);
    if (removed) {
      this.store.setSourceActive(`project:${removed.id}`, false);
    }
    this.syncStore(true);
    return {
      ok: true,
      projectId,
      removed: true,
    };
  }

  async runProjectPreset(projectId: string, presetId?: string): Promise<ProjectRunResponse> {
    const projectIndex = this.projects.findIndex((p) => p.id === projectId);
    if (projectIndex < 0) {
      throw new OnboardingError(404, `Project not found: ${projectId}`, 'NOT_FOUND', 'projectId');
    }
    const project = this.projects[projectIndex]!;
    const preset = presetId
      ? project.presets.find((p) => p.id === presetId)
      : project.presets[0];
    if (!preset) {
      throw new OnboardingError(
        presetId ? 404 : 400,
        presetId
          ? `Preset not found: ${presetId}`
          : `Project "${project.name}" has no runnable test presets`,
        presetId ? 'PRESET_NOT_FOUND' : 'NO_PRESETS',
        'presetId',
      );
    }

    const commandTokens = resolvePresetCommandTokens(preset.command);
    if (commandTokens.length === 0) {
      throw new OnboardingError(400, `Preset "${preset.id}" has an empty command`, 'INVALID_PRESET');
    }

    const adapterCli = this.adapterCliProvider();
    const daemonUrl = this.daemonUrlProvider();
    const runId = `wrap-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const wrapFw = ['pytest', 'go', 'cargo', 'node', 'node:test', 'generic'].includes(preset.framework)
      ? preset.framework
      : 'auto';

    let spawnCmd: string;
    let spawnArgs: string[];
    const wrapFlags = [
      '--project',
      project.name,
      '--framework',
      wrapFw,
      '--run-id',
      runId,
      '--url',
      daemonUrl,
      '--',
      ...commandTokens,
    ];

    if (adapterCli.wrapScriptPath) {
      spawnCmd = process.execPath;
      spawnArgs = [adapterCli.wrapScriptPath, ...wrapFlags];
    } else if (adapterCli.wrapBinPath) {
      spawnCmd = adapterCli.wrapBinPath;
      spawnArgs = wrapFlags;
    } else {
      throw new OnboardingError(
        500,
        'testdometer-wrap CLI not found. Build @testdometer/adapters or install testdometer-wrap.',
        'WRAPPER_UNAVAILABLE',
      );
    }

    const detached = process.platform !== 'win32';
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: preset.cwd,
      env: {
        ...process.env,
        TESTDOMETER_URL: daemonUrl,
        PATH: buildAugmentedPath(process.env['PATH']),
      },
      detached,
      stdio: 'ignore',
    });

    const pid = child.pid ?? 0;
    const managed: ManagedRunProcess = {
      runId,
      projectId: project.id,
      child,
      detached,
      forceKillTimer: null,
    };
    this.activeChildren.add(child);
    this.managedByRunId.set(runId, managed);
    this.managedByChild.set(child, managed);
    let projectSet = this.activeByProject.get(project.id);
    if (!projectSet) {
      projectSet = new Set<ChildProcess>();
      this.activeByProject.set(project.id, projectSet);
    }
    projectSet.add(child);

    const now = new Date().toISOString();
    this.projects[projectIndex] = {
      ...project,
      lastRunAt: now,
      status: 'running',
    };
    await saveOnboardedProjects(this.projectsPath, this.projects);
    this.syncStore(true);

    const onChildDone = (): void => {
      if (managed.forceKillTimer) {
        clearTimeout(managed.forceKillTimer);
        managed.forceKillTimer = null;
      }
      this.activeChildren.delete(child);
      this.managedByRunId.delete(runId);
      this.managedByChild.delete(child);
      const setForProject = this.activeByProject.get(project.id);
      if (setForProject) {
        setForProject.delete(child);
        if (setForProject.size === 0) {
          this.activeByProject.delete(project.id);
        }
      }
      if (this.closed) {
        return;
      }
      const stillRunning = (this.activeByProject.get(project.id)?.size ?? 0) > 0;
      const idx = this.projects.findIndex((p) => p.id === project.id);
      if (idx >= 0 && !stillRunning) {
        const current = this.projects[idx]!;
        this.projects[idx] = {
          ...current,
          status: 'watching',
        };
        this.syncStore(true);
        void saveOnboardedProjects(this.projectsPath, this.projects).catch(() => undefined);
      }
    };

    child.once('close', onChildDone);
    child.once('error', onChildDone);

    return {
      ok: true,
      projectId: project.id,
      presetId: preset.id,
      pid,
      command: preset.command,
    };
  }

  abortManagedRun(
    runId: string,
    runSnapshot?: Pick<RunSnapshot, 'runId' | 'pid' | 'project' | 'source'>,
  ): boolean {
    let target = this.managedByRunId.get(runId);
    if (!target && typeof runSnapshot?.pid === 'number' && runSnapshot.pid > 0) {
      for (const candidate of this.managedByChild.values()) {
        if (candidate.child.pid === runSnapshot.pid) {
          target = candidate;
          break;
        }
      }
    }
    if (!target) {
      return false;
    }

    const signaled = signalProcessGroupOrChild(target.child, target.detached, 'SIGTERM');
    if (!target.forceKillTimer) {
      target.forceKillTimer = setTimeout(() => {
        target.forceKillTimer = null;
        signalProcessGroupOrChild(target.child, target.detached, 'SIGKILL');
      }, 2000);
      target.forceKillTimer.unref();
    }
    return signaled;
  }

  close(): void {
    this.closed = true;
    for (const managed of this.managedByChild.values()) {
      if (managed.forceKillTimer) {
        clearTimeout(managed.forceKillTimer);
        managed.forceKillTimer = null;
      }
      signalProcessGroupOrChild(managed.child, managed.detached, 'SIGTERM');
    }
    this.activeChildren.clear();
    this.activeByProject.clear();
    this.managedByRunId.clear();
    this.managedByChild.clear();
  }

  private registerProjectSource(project: OnboardedProject, active: boolean): void {
    this.store.registerSource({
      id: `project:${project.id}`,
      kind: project.evidenceDirs.length > 0 ? 'file_watch' : 'process-watcher',
      label: project.name,
      path: project.rootPath,
      active,
    });
  }

  private syncStore(broadcast: boolean): void {
    this.store.setProjects(this.projects);
    this.onProjectsChanged?.(this.listProjects());
    if (broadcast) {
      this.onOverviewChanged?.();
    }
  }

  private cloneProject(project: OnboardedProject): OnboardedProject {
    return {
      ...project,
      frameworks: [...project.frameworks],
      presets: project.presets.map((p) => ({ ...p })),
      evidenceDirs: [...project.evidenceDirs],
      appliedSteps: project.appliedSteps.map((s) => ({ ...s })),
    };
  }
}
