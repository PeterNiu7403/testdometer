import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DAEMON_URL,
  type ConnectTargetRequest,
  type ConnectTargetResponse,
  type DiscoverRequest,
  type DiscoverResponse,
  type DiscoveredTarget,
  type IntegrationStatus,
} from '@testdometer/protocol';
import {
  expandHome,
  loadDaemonConfig,
  saveDaemonConfig,
  splitEnvPaths,
  type DaemonConfig,
} from './config.js';
import type { TelemetryStore } from './store.js';
import type { FileTelemetryWatcher } from './watchers/file-watcher.js';

export const SKIPPED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-test',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  'build',
  'out',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.svelte-kit',
  '.parcel-cache',
]);

const NOISE_DIR_PATTERN = /(?:archive|backup|-old|_old|\.bak)/i;

export function isNoiseDirectoryName(name: string): boolean {
  return NOISE_DIR_PATTERN.test(name);
}

export interface ResolvedAdapterCli {
  wrapCmd: string;
  mcpCommand: string;
  mcpArgs: string[];
  daemonCmd: string;
  wrapBinPath?: string | null;
  wrapScriptPath?: string | null;
  mcpBinPath?: string | null;
  mcpScriptPath?: string | null;
  ingestScriptPath?: string | null;
}

export interface ResolveAdapterCliOptions {
  pathEnv?: string;
  moduleDir?: string;
  resourcesDir?: string;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isEphemeralNodeModulesBin(dirPath: string): boolean {
  const normalized = path.resolve(dirPath).replace(/\\/g, '/');
  return normalized.endsWith('/node_modules/.bin');
}

function findExecutableInPath(binaryName: string, pathEnv?: string): string | null {
  const rawPath = pathEnv ?? process.env['PATH'] ?? '';
  if (!rawPath) {
    return null;
  }
  const dirs = rawPath.split(path.delimiter).filter((dir) => dir.trim().length > 0);
  for (const dir of dirs) {
    if (isEphemeralNodeModulesBin(dir)) {
      continue;
    }
    const candidate = path.join(dir, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findLocalBuiltScript(relativeCandidates: readonly string[], startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 6; depth += 1) {
    for (const rel of relativeCandidates) {
      const candidate = path.join(dir, rel);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Keep searching upward
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return null;
}

function findExistingFile(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Candidate does not exist
    }
  }
  return null;
}

function findBundledAdapterScript(
  scriptBaseName: string,
  moduleDir: string,
  resourcesDir?: string,
): string | null {
  const candidates: string[] = [];
  const trimmedRes = resourcesDir?.trim();
  if (trimmedRes) {
    candidates.push(
      path.resolve(trimmedRes, 'adapters', `${scriptBaseName}.mjs`),
      path.resolve(trimmedRes, 'adapters', `${scriptBaseName}.js`),
      path.resolve(trimmedRes, 'runtime', 'adapters', `${scriptBaseName}.mjs`),
      path.resolve(trimmedRes, 'runtime', 'adapters', `${scriptBaseName}.js`),
    );
  }
  // Sibling layout inside standalone bundle:
  // Contents/Resources/resources/runtime/daemon/cli.mjs -> ../adapters/testdometer-*.mjs
  candidates.push(
    path.resolve(moduleDir, '..', 'adapters', `${scriptBaseName}.mjs`),
    path.resolve(moduleDir, '..', 'adapters', `${scriptBaseName}.js`),
  );
  return findExistingFile(candidates);
}

function findBundledDaemonScript(moduleDir: string, resourcesDir?: string): string | null {
  const candidates: string[] = [];
  const trimmedRes = resourcesDir?.trim();
  if (trimmedRes) {
    candidates.push(
      path.resolve(trimmedRes, 'daemon', 'cli.mjs'),
      path.resolve(trimmedRes, 'daemon', 'cli.js'),
      path.resolve(trimmedRes, 'runtime', 'daemon', 'cli.mjs'),
      path.resolve(trimmedRes, 'runtime', 'daemon', 'cli.js'),
    );
  }
  candidates.push(path.resolve(moduleDir, 'cli.mjs'));
  return findExistingFile(candidates);
}

export function resolveAdapterCli(options: ResolveAdapterCliOptions = {}): ResolvedAdapterCli {
  const moduleDir = options.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));
  const resourcesDir = options.resourcesDir ?? process.env['TESTDOMETER_RESOURCES_DIR'];

  const pathWrap = findExecutableInPath('testdometer-wrap', options.pathEnv);
  const bundledWrap = findBundledAdapterScript('testdometer-wrap', moduleDir, resourcesDir);
  const localWrap =
    bundledWrap ??
    findLocalBuiltScript(
      [
        path.join('packages', 'adapters', 'dist', 'bin', 'testdometer-wrap.js'),
        path.join('adapters', 'dist', 'bin', 'testdometer-wrap.js'),
      ],
      moduleDir,
    );
  const wrapCmd = pathWrap
    ? 'testdometer-wrap'
    : localWrap
      ? `node ${shellQuote(localWrap)}`
      : 'npx testdometer-wrap';

  const pathMcp = findExecutableInPath('testdometer-mcp', options.pathEnv);
  const bundledMcp = findBundledAdapterScript('testdometer-mcp', moduleDir, resourcesDir);
  const localMcp =
    bundledMcp ??
    findLocalBuiltScript(
      [
        path.join('packages', 'adapters', 'dist', 'bin', 'testdometer-mcp.js'),
        path.join('adapters', 'dist', 'bin', 'testdometer-mcp.js'),
      ],
      moduleDir,
    );
  const mcpCommand = pathMcp ? 'testdometer-mcp' : localMcp ? 'node' : 'npx';
  const mcpArgs = pathMcp
    ? []
    : localMcp
      ? [localMcp]
      : ['-y', '@testdometer/adapters', 'testdometer-mcp'];

  const bundledIngest = findBundledAdapterScript('testdometer-ingest', moduleDir, resourcesDir);
  const localIngest =
    bundledIngest ??
    findLocalBuiltScript(
      [
        path.join('packages', 'adapters', 'dist', 'bin', 'testdometer-ingest.js'),
        path.join('adapters', 'dist', 'bin', 'testdometer-ingest.js'),
      ],
      moduleDir,
    );

  const pathDaemon = findExecutableInPath('testdometer', options.pathEnv);
  const bundledDaemon = pathDaemon ? null : findBundledDaemonScript(moduleDir, resourcesDir);
  const localDaemon = pathDaemon
    ? null
    : bundledDaemon ??
      findLocalBuiltScript(
        [
          path.join('packages', 'daemon', 'dist', 'cli.js'),
          path.join('daemon', 'dist', 'cli.js'),
          'cli.js',
        ],
        moduleDir,
      );
  const daemonCmd = pathDaemon
    ? 'testdometer'
    : localDaemon
      ? `node ${shellQuote(localDaemon)}`
      : 'testdometer';

  return {
    wrapCmd,
    mcpCommand,
    mcpArgs,
    daemonCmd,
    wrapBinPath: pathWrap,
    wrapScriptPath: localWrap,
    mcpBinPath: pathMcp,
    mcpScriptPath: localMcp,
    ingestScriptPath: localIngest,
  };
}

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

function slugify(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'project';
}

function makeTargetId(projectName: string, framework: string, rootPath: string): string {
  const hash = crypto.createHash('sha1').update(`${rootPath}::${framework}`).digest('hex').slice(0, 8);
  return `${slugify(projectName)}-${slugify(framework)}-${hash}`;
}

function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9._/@:-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function buildMcpSnippet(daemonUrl: string, cli: ResolvedAdapterCli): string {
  return JSON.stringify(
    {
      mcpServers: {
        testdometer: {
          command: cli.mcpCommand,
          args: cli.mcpArgs,
          env: {
            TESTDOMETER_URL: daemonUrl,
          },
        },
      },
    },
    null,
    2,
  );
}

function buildQuickSetupSnippet(
  framework: string,
  projectName: string,
  rootPath: string,
  cli: ResolvedAdapterCli,
): string {
  switch (framework) {
    case 'vitest':
      return [
        '// vitest.config.ts',
        "import TestdometerVitestReporter from '@testdometer/adapters/vitest';",
        'export default {',
        `  test: { reporters: ['default', new TestdometerVitestReporter({ project: '${projectName}' })] },`,
        '};',
      ].join('\n');
    case 'playwright':
      return [
        '// playwright.config.ts',
        'export default {',
        `  reporter: [['list'], ['@testdometer/adapters/playwright', { project: '${projectName}' }]],`,
        '};',
      ].join('\n');
    case 'jest':
      return [
        '// jest.config.js',
        'module.exports = {',
        `  reporters: ['default', ['@testdometer/adapters/jest', { project: '${projectName}' }]],`,
        '};',
      ].join('\n');
    case 'pytest':
      return `${cli.wrapCmd} --project ${shellQuote(projectName)} --framework pytest -- pytest -v`;
    case 'go':
      return `${cli.wrapCmd} --project ${shellQuote(projectName)} --framework go -- go test -json ./...`;
    case 'cargo':
      return `${cli.wrapCmd} --project ${shellQuote(projectName)} --framework cargo -- cargo test`;
    case 'node:test':
      return `${cli.wrapCmd} --project ${shellQuote(projectName)} --framework node -- node --test`;
    case 'file-status':
      return `${cli.daemonCmd} up --watch ${shellQuote(rootPath)}`;
    default:
      return `${cli.wrapCmd} --project ${shellQuote(projectName)} -- npm test`;
  }
}

function buildCliWrapCommand(
  framework: string,
  projectName: string,
  commandHint: string,
  cli: ResolvedAdapterCli,
): string {
  const flag =
    framework === 'pytest' || framework === 'go' || framework === 'cargo'
      ? ` --framework ${framework}`
      : framework === 'node:test'
        ? ' --framework node'
        : '';
  return `${cli.wrapCmd} --project ${shellQuote(projectName)}${flag} -- ${commandHint}`;
}

interface PackageJsonInfo {
  name?: string;
  deps: Set<string>;
  scripts: Record<string, string>;
}

async function readPackageJson(filePath: string): Promise<PackageJsonInfo | null> {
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
    return {
      name: typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : undefined,
      deps,
      scripts,
    };
  } catch {
    return null;
  }
}

async function fileContains(filePath: string, needle: RegExp): Promise<boolean> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return needle.test(raw);
  } catch {
    return false;
  }
}

function isPathWatched(targetPath: string, watchedDirs: readonly string[]): boolean {
  const resolvedTarget = path.resolve(targetPath);
  for (const watched of watchedDirs) {
    const resolvedWatched = path.resolve(watched);
    if (
      resolvedTarget === resolvedWatched ||
      resolvedTarget.startsWith(`${resolvedWatched}${path.sep}`)
    ) {
      return true;
    }
  }
  return false;
}

export interface DiscoverStandaloneOptions {
  roots?: string[];
  maxDepth?: number;
  watchedDirs?: readonly string[];
  connectedTargetIds?: ReadonlySet<string>;
  daemonUrl?: string;
  adapterCli?: ResolvedAdapterCli;
}

export async function resolveDefaultScanRoots(configScanRoots: readonly string[] = []): Promise<string[]> {
  const envRoots = splitEnvPaths(process.env['TESTDOMETER_SCAN_ROOTS']);
  const candidates =
    envRoots.length > 0
      ? envRoots
      : configScanRoots.length > 0
        ? configScanRoots.map((dir) => expandHome(dir))
        : [path.join(os.homedir(), 'Projects'), process.cwd()];

  const existing: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    try {
      const stat = await fsp.stat(resolved);
      if (stat.isDirectory()) {
        existing.push(resolved);
      }
    } catch {
      // Skip non-existent roots
    }
  }
  return existing;
}

export async function discoverTargets(options: DiscoverStandaloneOptions = {}): Promise<DiscoverResponse> {
  const maxDepth = Math.max(1, Math.min(6, Math.round(options.maxDepth ?? 3)));
  const daemonUrl = options.daemonUrl ?? DEFAULT_DAEMON_URL;
  const watchedDirs = options.watchedDirs ?? [];
  const connectedTargetIds = options.connectedTargetIds ?? new Set<string>();
  const adapterCli = options.adapterCli ?? resolveAdapterCli();

  const rawRoots =
    options.roots && options.roots.length > 0
      ? options.roots.map((r) => expandHome(r))
      : await resolveDefaultScanRoots();

  const scannedRoots: string[] = [];
  const visitedDirs = new Set<string>();
  const targetsById = new Map<string, DiscoveredTarget>();

  const addTarget = (input: {
    projectName: string;
    rootPath: string;
    framework: string;
    detectedBy: string;
    configPath?: string;
    commandHint: string;
    autoWatchDefault?: boolean;
  }): void => {
    const id = makeTargetId(input.projectName, input.framework, input.rootPath);
    if (targetsById.has(id)) {
      return;
    }

    let integrationStatus: IntegrationStatus = 'available';
    if (input.framework === 'file-status') {
      if (
        input.autoWatchDefault ||
        isPathWatched(input.rootPath, watchedDirs) ||
        connectedTargetIds.has(id)
      ) {
        integrationStatus = 'auto_watched';
      }
    } else if (connectedTargetIds.has(id)) {
      integrationStatus = 'connected';
    }

    targetsById.set(id, {
      id,
      projectName: input.projectName,
      rootPath: input.rootPath,
      framework: input.framework,
      detectedBy: input.detectedBy,
      configPath: input.configPath,
      commandHint: input.commandHint,
      integrationStatus,
      quickSetupSnippet: buildQuickSetupSnippet(
        input.framework,
        input.projectName,
        input.rootPath,
        adapterCli,
      ),
      cliWrapCommand: buildCliWrapCommand(
        input.framework,
        input.projectName,
        input.commandHint,
        adapterCli,
      ),
      mcpSnippet: buildMcpSnippet(daemonUrl, adapterCli),
    });
  };

  const inspectDirectory = async (
    dirPath: string,
    depth: number,
    enclosingRepo?: { rootPath: string; projectName: string },
  ): Promise<void> => {
    const resolved = path.resolve(dirPath);
    if (visitedDirs.has(resolved)) {
      return;
    }
    visitedDirs.add(resolved);

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(resolved, { withFileTypes: true });
    } catch {
      return;
    }

    const fileNames = new Set<string>();
    const childDirs: string[] = [];
    let isGitRepoRoot = false;
    for (const entry of entries) {
      if (entry.name === '.git') {
        isGitRepoRoot = true;
        continue;
      }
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

    const activeRepo =
      enclosingRepo ??
      (isGitRepoRoot
        ? {
            rootPath: resolved,
            projectName: path.basename(resolved),
          }
        : undefined);

    let localProjectName = path.basename(resolved);
    let pkg: PackageJsonInfo | null = null;
    if (fileNames.has('package.json')) {
      pkg = await readPackageJson(path.join(resolved, 'package.json'));
      if (pkg?.name) {
        localProjectName = pkg.name;
      }
    }

    const targetProjectName = activeRepo ? activeRepo.projectName : localProjectName;
    const targetRootPath = activeRepo ? activeRepo.rootPath : resolved;

    const allScriptsText = pkg ? Object.values(pkg.scripts).join('\n') : '';
    const testScript = pkg?.scripts['test'] ?? '';

    // 1. File-backed live telemetry evidence (live-status.json / events.jsonl)
    if (fileNames.has('live-status.json') || fileNames.has('events.jsonl')) {
      const evidenceFile = fileNames.has('live-status.json') ? 'live-status.json' : 'events.jsonl';
      addTarget({
        projectName: targetProjectName,
        rootPath: resolved,
        framework: 'file-status',
        detectedBy: evidenceFile,
        configPath: path.join(resolved, evidenceFile),
        commandHint: `${adapterCli.daemonCmd} up --watch ${shellQuote(resolved)}`,
        autoWatchDefault: isPathWatched(resolved, watchedDirs),
      });
    }

    // 2. Vitest
    const vitestConfig = VITEST_CONFIGS.find((name) => fileNames.has(name));
    if (vitestConfig || pkg?.deps.has('vitest') || /\bvitest\b/.test(allScriptsText)) {
      addTarget({
        projectName: targetProjectName,
        rootPath: targetRootPath,
        framework: 'vitest',
        detectedBy: vitestConfig ?? 'package.json (vitest)',
        configPath: vitestConfig ? path.join(resolved, vitestConfig) : path.join(resolved, 'package.json'),
        commandHint: 'npx vitest run',
      });
    }

    // 3. Playwright
    const playwrightConfig = PLAYWRIGHT_CONFIGS.find((name) => fileNames.has(name));
    if (
      playwrightConfig ||
      pkg?.deps.has('@playwright/test') ||
      pkg?.deps.has('playwright') ||
      /\bplaywright\b/.test(allScriptsText)
    ) {
      addTarget({
        projectName: targetProjectName,
        rootPath: targetRootPath,
        framework: 'playwright',
        detectedBy: playwrightConfig ?? 'package.json (@playwright/test)',
        configPath: playwrightConfig
          ? path.join(resolved, playwrightConfig)
          : path.join(resolved, 'package.json'),
        commandHint: 'npx playwright test',
      });
    }

    // 4. Jest
    const jestConfig = JEST_CONFIGS.find((name) => fileNames.has(name));
    if (jestConfig || pkg?.deps.has('jest') || /\bjest\b/.test(allScriptsText)) {
      addTarget({
        projectName: targetProjectName,
        rootPath: targetRootPath,
        framework: 'jest',
        detectedBy: jestConfig ?? 'package.json (jest)',
        configPath: jestConfig ? path.join(resolved, jestConfig) : path.join(resolved, 'package.json'),
        commandHint: 'npx jest',
      });
    }

    // 5. node:test
    if (pkg && /\bnode\s+[^\n]*--test\b/.test(testScript)) {
      addTarget({
        projectName: targetProjectName,
        rootPath: targetRootPath,
        framework: 'node:test',
        detectedBy: 'package.json (node --test)',
        configPath: path.join(resolved, 'package.json'),
        commandHint: testScript,
      });
    }

    // 6. Pytest
    if (fileNames.has('pytest.ini') || fileNames.has('conftest.py')) {
      const marker = fileNames.has('pytest.ini') ? 'pytest.ini' : 'conftest.py';
      addTarget({
        projectName: targetProjectName,
        rootPath: targetRootPath,
        framework: 'pytest',
        detectedBy: marker,
        configPath: path.join(resolved, marker),
        commandHint: 'pytest -v',
      });
    } else if (fileNames.has('pyproject.toml')) {
      const pyprojectPath = path.join(resolved, 'pyproject.toml');
      if (await fileContains(pyprojectPath, /pytest/i)) {
        addTarget({
          projectName: targetProjectName,
          rootPath: targetRootPath,
          framework: 'pytest',
          detectedBy: 'pyproject.toml (pytest)',
          configPath: pyprojectPath,
          commandHint: 'pytest -v',
        });
      }
    }

    // 7. Go
    if (fileNames.has('go.mod')) {
      addTarget({
        projectName: targetProjectName,
        rootPath: targetRootPath,
        framework: 'go',
        detectedBy: 'go.mod',
        configPath: path.join(resolved, 'go.mod'),
        commandHint: 'go test -json ./...',
      });
    }

    // 8. Cargo (Rust)
    if (fileNames.has('Cargo.toml')) {
      addTarget({
        projectName: targetProjectName,
        rootPath: targetRootPath,
        framework: 'cargo',
        detectedBy: 'Cargo.toml',
        configPath: path.join(resolved, 'Cargo.toml'),
        commandHint: 'cargo test',
      });
    }

    if (depth < maxDepth) {
      await Promise.all(childDirs.map((child) => inspectDirectory(child, depth + 1, activeRepo)));
    }
  };

  for (const root of rawRoots) {
    try {
      const stat = await fsp.stat(root);
      if (stat.isDirectory()) {
        scannedRoots.push(root);
        await inspectDirectory(root, 0);
      }
    } catch {
      // Skip non-existent root cleanly
    }
  }

  const targets = [...targetsById.values()].sort((a, b) => {
    const order: Record<IntegrationStatus, number> = {
      auto_watched: 0,
      connected: 1,
      available: 2,
    };
    if (order[a.integrationStatus] !== order[b.integrationStatus]) {
      return order[a.integrationStatus] - order[b.integrationStatus];
    }
    return a.projectName.localeCompare(b.projectName) || a.framework.localeCompare(b.framework);
  });

  return {
    targets,
    scannedRoots,
    scannedAt: new Date().toISOString(),
  };
}

export interface DiscoveryServiceOptions {
  store: TelemetryStore;
  watcher: FileTelemetryWatcher;
  configPath: string;
  daemonUrlProvider: () => string;
}

export class DiscoveryService {
  private readonly store: TelemetryStore;
  private readonly watcher: FileTelemetryWatcher;
  private readonly configPath: string;
  private readonly daemonUrlProvider: () => string;
  private lastResponse: DiscoverResponse | null = null;

  constructor(options: DiscoveryServiceOptions) {
    this.store = options.store;
    this.watcher = options.watcher;
    this.configPath = options.configPath;
    this.daemonUrlProvider = options.daemonUrlProvider;
  }

  getLastResponse(): DiscoverResponse | null {
    return this.lastResponse;
  }

  async discover(request: DiscoverRequest = {}): Promise<DiscoverResponse> {
    const config: DaemonConfig = await loadDaemonConfig(this.configPath);
    const roots =
      request.roots && request.roots.length > 0
        ? request.roots
        : await resolveDefaultScanRoots(config.scanRoots);

    const watchedDirs = [...new Set([...this.watcher.getWatchedDirs(), ...config.watchDirs])];
    const connectedIds = new Set(config.connectedTargets.map((item) => item.targetId));

    const response = await discoverTargets({
      roots,
      maxDepth: request.maxDepth,
      watchedDirs,
      connectedTargetIds: connectedIds,
      daemonUrl: this.daemonUrlProvider(),
    });

    this.lastResponse = response;
    this.store.setDiscoveredTargets(response.targets);
    return response;
  }

  async connectTarget(request: ConnectTargetRequest): Promise<ConnectTargetResponse | null> {
    if (!this.lastResponse) {
      await this.discover();
    }
    const targets = this.store.getDiscoveredTargets();
    const match = targets.find((item) => item.id === request.targetId);
    if (!match) {
      return null;
    }

    const isFileStatus = match.framework === 'file-status';
    const mode = request.mode ?? (isFileStatus ? 'auto_watch' : 'cli_wrap');
    const config = await loadDaemonConfig(this.configPath);
    const now = new Date().toISOString();

    const existingIndex = config.connectedTargets.findIndex((item) => item.targetId === match.id);
    const persisted = {
      targetId: match.id,
      projectName: match.projectName,
      rootPath: match.rootPath,
      framework: match.framework,
      mode,
      connectedAt: now,
    };
    if (existingIndex >= 0) {
      config.connectedTargets[existingIndex] = persisted;
    } else {
      config.connectedTargets.push(persisted);
    }

    if (isFileStatus) {
      if (!config.watchDirs.includes(match.rootPath)) {
        config.watchDirs.push(match.rootPath);
      }
      await this.watcher.addWatchDir(match.rootPath);
    }

    await saveDaemonConfig(this.configPath, config);

    const updatedStatus: IntegrationStatus = isFileStatus ? 'auto_watched' : 'connected';
    const updatedTarget: DiscoveredTarget = {
      ...match,
      integrationStatus: updatedStatus,
    };

    const nextTargets = targets.map((item) => (item.id === updatedTarget.id ? updatedTarget : item));
    if (this.lastResponse) {
      this.lastResponse = {
        ...this.lastResponse,
        targets: nextTargets,
      };
    }
    this.store.setDiscoveredTargets(nextTargets);
    this.store.registerSource({
      id: `connected:${updatedTarget.id}`,
      kind: isFileStatus ? 'file_watch' : mode === 'mcp' ? 'mcp' : 'cli_wrap',
      label: `${updatedTarget.projectName} (${updatedTarget.framework})`,
      path: updatedTarget.rootPath,
      active: true,
    });

    return {
      ok: true,
      target: updatedTarget,
    };
  }
}
