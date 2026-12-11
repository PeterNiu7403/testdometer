import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isTerminalPhase,
  type OnboardedProject,
  type RunSnapshot,
} from '@testdometer/protocol';
import type { TelemetryStore } from '../store.js';
import { readGitHeadInfo } from './file-watcher.js';

const execFileAsync = promisify(execFile);

export const PROCESS_WATCHER_SOURCE = 'process-watcher' as const;
const DEFAULT_POLL_INTERVAL_MS = 1200;
const PS_TIMEOUT_MS = 1500;
const LSOF_TIMEOUT_MS = 1500;
const PERIODIC_LOG_INTERVAL_MS = 5000;
const MAX_JUNIT_BYTES = 2 * 1024 * 1024;

export interface PsProcess {
  pid: number;
  ppid: number;
  cpuPct: number;
  rssKiB: number;
  command: string;
}

export interface DetectedTestRunner {
  framework: string;
  label: string;
}

export interface CollapsedProcessTree {
  root: PsProcess;
  framework: string;
  label: string;
  matchedProcesses: PsProcess[];
  workers: PsProcess[];
  allPids: Set<number>;
  totalCpuPct: number;
  totalRssKiB: number;
}

export interface ParsedJunitFailure {
  suiteName: string;
  testName: string;
  message: string;
  stack?: string;
}

export interface ParsedJunitReport {
  filePath: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  failures: ParsedJunitFailure[];
}

export interface ProcessWatcherOptions {
  store: TelemetryStore;
  pollIntervalMs?: number;
  selfPid?: number;
  getExcludedPids?: () => ReadonlySet<number>;
  onOverviewChanged?: () => void;
  execPs?: () => Promise<string>;
  execLsof?: (pids: readonly number[]) => Promise<string>;
  now?: () => number;
}

const GENERIC_WRAPPER_FRAMEWORKS = new Set(['npm', 'pnpm', 'yarn']);

const SELF_PROCESS_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s/\\])packages[/\\]daemon(?:[/\\]|$)/i,
  /(?:^|[\s/\\])@testdometer[/\\]daemon(?:[/\\]|$)/i,
  /(?:^|[\s/\\])testdometer-desktop(?:\.exe|\b)/i,
  /(?:^|[\s/\\])testdometer-mcp(?:\.js|\.cjs|\.mjs)?(?:\s|$)/i,
];

const WRAPPER_PROCESS_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s/\\])testdometer-wrap(?:\.js|\.cjs|\.mjs)?(?:\s|$)/i,
];

function tokenizeCommand(command: string): string[] {
  // ps -axo command= emits raw argv joined by whitespace (never shell-quoted).
  // Splitting strictly on whitespace preserves bare apostrophes (e.g. /Users/bob/O'Brien/app).
  return command
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length > 0);
}

function commandBasename(token: string): string {
  const cleaned = token.replace(/\\/g, '/');
  const idx = cleaned.lastIndexOf('/');
  return (idx >= 0 ? cleaned.slice(idx + 1) : cleaned).toLowerCase();
}

function isNodeBinary(base: string): boolean {
  return /^node(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(base);
}

function isPythonBinary(base: string): boolean {
  return /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(base);
}

function hasNodeModuleRunner(token: string, runnerPattern: RegExp): boolean {
  const normalized = token.replace(/\\/g, '/');
  return runnerPattern.test(normalized);
}

function findPositionalSubcommand(
  tokens: readonly string[],
  startIndex: number,
  flagsWithValue: ReadonlySet<string>,
): { token: string; index: number } | null {
  let i = startIndex;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === '--') {
      return null;
    }
    if (tok.startsWith('-')) {
      if (flagsWithValue.has(tok) && !tok.includes('=')) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    return { token: tok, index: i };
  }
  return null;
}

function isTestScriptName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'test' || lower.startsWith('test:') || lower.startsWith('test-');
}

export function isSelfExcludedCommand(command: string): boolean {
  return (
    SELF_PROCESS_PATTERNS.some((pattern) => pattern.test(command)) ||
    WRAPPER_PROCESS_PATTERNS.some((pattern) => pattern.test(command))
  );
}

function isWrapperExcludedCommand(command: string): boolean {
  return WRAPPER_PROCESS_PATTERNS.some((pattern) => pattern.test(command));
}

export function parsePsOutput(stdout: string): PsProcess[] {
  const results: PsProcess[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    // Format: PID PPID %CPU RSS COMMAND...
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+(?:[.,]\d+)?)\s+(\d+)\s+(.+)$/);
    if (!match) {
      continue;
    }
    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    const cpuPct = Number.parseFloat(match[3]!.replace(',', '.'));
    const rssKiB = Number.parseInt(match[4]!, 10);
    const command = match[5]!.trim();

    if (
      !Number.isInteger(pid) ||
      pid <= 0 ||
      !Number.isInteger(ppid) ||
      ppid < 0 ||
      !Number.isFinite(cpuPct) ||
      !Number.isInteger(rssKiB) ||
      rssKiB < 0 ||
      !command
    ) {
      continue;
    }

    results.push({ pid, ppid, cpuPct, rssKiB, command });
  }
  return results;
}

function detectRunnerFromTokens(effectiveTokens: readonly string[]): DetectedTestRunner | null {
  if (effectiveTokens.length === 0) {
    return null;
  }
  const first = effectiveTokens[0]!;
  const base = commandBasename(first);
  const rest = effectiveTokens.slice(1);

  // 1. studio-test-run (direct or via shell wrapper)
  if (
    base === 'studio-test-run' ||
    effectiveTokens.some((tok) => commandBasename(tok) === 'studio-test-run')
  ) {
    return { framework: 'studio-test-run', label: 'studio-test-run' };
  }

  // 2. Direct test runner executables
  if (base === 'vitest') {
    return { framework: 'vitest', label: 'vitest' };
  }
  if (base === 'playwright') {
    return { framework: 'playwright', label: 'playwright' };
  }
  if (base === 'jest') {
    return { framework: 'jest', label: 'jest' };
  }
  if (base === 'mocha' || base === '_mocha') {
    return { framework: 'mocha', label: 'mocha' };
  }
  if (base === 'pytest' || base === 'py.test') {
    return { framework: 'pytest', label: base };
  }
  if (base === 'cargo-nextest') {
    return { framework: 'cargo', label: 'cargo nextest' };
  }

  // 3. Go test
  if (base === 'go') {
    const sub = findPositionalSubcommand(effectiveTokens, 1, new Set(['-C']));
    if (sub?.token === 'test') {
      return { framework: 'go', label: 'go test' };
    }
  }

  // 4. Cargo test / cargo nextest
  if (base === 'cargo') {
    const sub = findPositionalSubcommand(
      effectiveTokens,
      1,
      new Set(['-C', '--manifest-path', '--target-dir', '--config', '--color']),
    );
    if (sub?.token === 'test') {
      return { framework: 'cargo', label: 'cargo test' };
    }
    if (sub?.token === 'nextest') {
      return { framework: 'cargo', label: 'cargo nextest' };
    }
  }

  // 5. Bun test / bunx runners
  if (base === 'bun') {
    const sub = findPositionalSubcommand(effectiveTokens, 1, new Set(['--cwd', '-c', '--config']));
    if (sub?.token === 'test') {
      return { framework: 'bun', label: 'bun test' };
    }
    if (sub?.token === 'run' && effectiveTokens[sub.index + 1] && isTestScriptName(effectiveTokens[sub.index + 1]!)) {
      return { framework: 'bun', label: `bun run ${effectiveTokens[sub.index + 1]!}` };
    }
  }
  if (base === 'bunx' || base === 'npx') {
    const sub = findPositionalSubcommand(
      effectiveTokens,
      1,
      new Set(['-p', '--package', '-c', '--call', '--prefix']),
    );
    if (sub) {
      const subBase = commandBasename(sub.token);
      if (subBase === 'vitest') return { framework: 'vitest', label: 'vitest' };
      if (subBase === 'playwright' || sub.token === '@playwright/test') {
        return { framework: 'playwright', label: 'playwright' };
      }
      if (subBase === 'jest') return { framework: 'jest', label: 'jest' };
      if (subBase === 'mocha') return { framework: 'mocha', label: 'mocha' };
    }
  }

  // 6. Python pytest / unittest
  if (isPythonBinary(base)) {
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i]!;
      if (tok === '-m' && rest[i + 1]) {
        const mod = rest[i + 1]!.toLowerCase();
        if (mod === 'pytest') {
          return { framework: 'pytest', label: 'python -m pytest' };
        }
        if (mod === 'unittest') {
          return { framework: 'pytest', label: 'python -m unittest' };
        }
      }
      if (!tok.startsWith('-')) {
        const scriptBase = commandBasename(tok);
        if (scriptBase === 'pytest' || scriptBase === 'py.test') {
          return { framework: 'pytest', label: 'pytest' };
        }
        if (tok.startsWith('/')) {
          // Handle unquoted script paths containing spaces (e.g. /Users/alice/My Venv/bin/pytest)
          const limit = Math.min(rest.length - 1, i + 8);
          for (let k = i + 1; k <= limit; k += 1) {
            const seg = rest[k]!;
            if (seg.startsWith('-')) {
              break;
            }
            const segBase = commandBasename(seg);
            if (segBase === 'pytest' || segBase === 'py.test') {
              return { framework: 'pytest', label: 'pytest' };
            }
          }
        }
        break;
      }
    }
  }

  // 7. Node.js runners (vitest, playwright, jest, mocha, node --test, npm/pnpm/yarn via node)
  if (isNodeBinary(base)) {
    let hasNodeTestFlag = false;
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i]!;
      if (tok === '--test' || tok.startsWith('--test=')) {
        hasNodeTestFlag = true;
      }
      if (
        hasNodeModuleRunner(
          tok,
          /(?:^|\/)node_modules\/(?:\.bin\/vitest|vitest\/(?:vitest\.mjs|dist\/|bin\/))/i,
        )
      ) {
        return { framework: 'vitest', label: 'vitest' };
      }
      if (
        hasNodeModuleRunner(
          tok,
          /(?:^|\/)node_modules\/(?:\.bin\/playwright|(?:@playwright\/test|playwright|playwright-core)\/(?:cli\.js|lib\/common\/process\.js))/i,
        )
      ) {
        return { framework: 'playwright', label: 'playwright' };
      }
      if (
        hasNodeModuleRunner(
          tok,
          /(?:^|\/)node_modules\/(?:\.bin\/jest|jest(?:-cli)?\/bin\/jest\.js|jest-worker\/build\/workers\/)/i,
        )
      ) {
        return { framework: 'jest', label: 'jest' };
      }
      if (
        hasNodeModuleRunner(
          tok,
          /(?:^|\/)node_modules\/(?:\.bin\/_?mocha|mocha\/bin\/)/i,
        )
      ) {
        return { framework: 'mocha', label: 'mocha' };
      }
      // npm / pnpm / yarn launched via node script
      if (/(?:^|\/)(?:npm-cli\.js|npm\.js)$/i.test(tok.replace(/\\/g, '/'))) {
        return detectPackageManagerTest('npm', rest.slice(i + 1));
      }
      if (/(?:^|\/)(?:pnpm\.cjs|pnpm\.mjs|pnpm\.js)$/i.test(tok.replace(/\\/g, '/'))) {
        return detectPackageManagerTest('pnpm', rest.slice(i + 1));
      }
      if (/(?:^|\/)(?:yarn\.js|yarn\.cjs)$/i.test(tok.replace(/\\/g, '/'))) {
        return detectPackageManagerTest('yarn', rest.slice(i + 1));
      }
    }
    if (hasNodeTestFlag) {
      return { framework: 'node:test', label: 'node --test' };
    }
  }

  // 8. Package manager test commands (npm / pnpm / yarn)
  if (base === 'npm' || base === 'pnpm' || base === 'yarn') {
    return detectPackageManagerTest(base, rest);
  }

  return null;
}

export function detectTestRunner(command: string): DetectedTestRunner | null {
  const trimmed = command.trim();
  if (!trimmed || isSelfExcludedCommand(trimmed)) {
    return null;
  }

  const tokens = tokenizeCommand(trimmed);
  if (tokens.length === 0) {
    return null;
  }

  // Skip leading env / timeout wrappers like `env FOO=1 vitest run`
  let cmdIdx = 0;
  while (cmdIdx < tokens.length) {
    const base = commandBasename(tokens[cmdIdx]!);
    if (base === 'env') {
      cmdIdx += 1;
      while (cmdIdx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx]!) || tokens[cmdIdx]!.startsWith('-'))) {
        cmdIdx += 1;
      }
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx]!)) {
      cmdIdx += 1;
      continue;
    }
    break;
  }

  if (cmdIdx >= tokens.length) {
    return null;
  }

  const effectiveTokens = tokens.slice(cmdIdx);
  const direct = detectRunnerFromTokens(effectiveTokens);
  if (direct) {
    return direct;
  }

  // Fallback for unquoted executable paths containing spaces in raw `ps` output
  // e.g. `/Users/alice/My Tools/bin/vitest run` or `/Users/alice/My Tools/bin/node .../vitest`
  const first = effectiveTokens[0]!;
  if (first.startsWith('/') || first.startsWith('~/')) {
    const limit = Math.min(effectiveTokens.length - 1, 8);
    for (let k = 1; k <= limit; k += 1) {
      const seg = effectiveTokens[k]!;
      if (seg.startsWith('-')) {
        break;
      }
      const joinedExe = effectiveTokens.slice(0, k + 1).join(' ');
      const matched = detectRunnerFromTokens([joinedExe, ...effectiveTokens.slice(k + 1)]);
      if (matched) {
        return matched;
      }
    }
  }

  return null;
}

function detectPackageManagerTest(
  pm: 'npm' | 'pnpm' | 'yarn',
  args: readonly string[],
): DetectedTestRunner | null {
  const flagsWithValue = new Set([
    '-w',
    '--workspace',
    '--prefix',
    '-C',
    '--dir',
    '--filter',
    '-F',
    '--cwd',
    '--reporter',
  ]);
  const sub = findPositionalSubcommand(args, 0, flagsWithValue);
  if (!sub) {
    return null;
  }
  const cmd = sub.token.toLowerCase();
  if (cmd === 'test' || (pm === 'npm' && cmd === 't')) {
    return { framework: pm, label: `${pm} test` };
  }
  if (cmd === 'run' || cmd === 'run-script') {
    const scriptName = args[sub.index + 1];
    if (scriptName && isTestScriptName(scriptName)) {
      return { framework: pm, label: `${pm} run ${scriptName}` };
    }
    return null;
  }
  if (cmd === 'exec' || (pm === 'pnpm' && cmd === 'dlx')) {
    const execTarget = args[sub.index + 1];
    if (execTarget) {
      const targetBase = commandBasename(execTarget);
      if (targetBase === 'vitest') return { framework: 'vitest', label: 'vitest' };
      if (targetBase === 'playwright') return { framework: 'playwright', label: 'playwright' };
      if (targetBase === 'jest') return { framework: 'jest', label: 'jest' };
      if (targetBase === 'mocha') return { framework: 'mocha', label: 'mocha' };
    }
    return null;
  }
  if ((pm === 'pnpm' || pm === 'yarn') && isTestScriptName(cmd)) {
    return { framework: pm, label: `${pm} ${sub.token}` };
  }
  if (cmd === 'vitest') return { framework: 'vitest', label: 'vitest' };
  if (cmd === 'playwright') return { framework: 'playwright', label: 'playwright' };
  if (cmd === 'jest') return { framework: 'jest', label: 'jest' };
  if (cmd === 'mocha') return { framework: 'mocha', label: 'mocha' };

  return null;
}

function isLikelyWorkerChild(proc: PsProcess): boolean {
  const tokens = tokenizeCommand(proc.command);
  if (tokens.length === 0) {
    return false;
  }
  const base = commandBasename(tokens[0]!);
  if (base === 'sh' || base === 'bash' || base === 'zsh' || base === 'ps' || base === 'lsof') {
    return false;
  }
  if (isNodeBinary(base) || isPythonBinary(base) || base === 'bun') {
    return true;
  }
  if (/\.test$/i.test(base) && proc.command.includes('-test.')) {
    return true;
  }
  if (/(?:tinypool|jest-worker|vitest|playwright|pytest|worker)/i.test(proc.command)) {
    return true;
  }
  return false;
}

export interface CollapseTreesOptions {
  selfPid?: number;
  excludedPids?: ReadonlySet<number>;
}

export function collapseProcessTrees(
  processes: readonly PsProcess[],
  options: CollapseTreesOptions = {},
): CollapsedProcessTree[] {
  const selfPid = options.selfPid ?? process.pid;
  const excludedPids = options.excludedPids ?? new Set<number>();

  const byPid = new Map<number, PsProcess>();
  for (const proc of processes) {
    byPid.set(proc.pid, proc);
  }

  // A process is excluded if it is selfPid, in excludedPids, matches a self-excluded command,
  // or has an ancestor that is in excludedPids or is testdometer-wrap (which reports structured telemetry).
  const excludedCache = new Map<number, boolean>();
  const isExcluded = (pid: number): boolean => {
    const cached = excludedCache.get(pid);
    if (cached !== undefined) {
      return cached;
    }
    const proc = byPid.get(pid);
    if (!proc) {
      return false;
    }
    if (pid === selfPid || excludedPids.has(pid) || isSelfExcludedCommand(proc.command)) {
      excludedCache.set(pid, true);
      return true;
    }

    let cursor = proc.ppid;
    const visited = new Set<number>([pid]);
    let depth = 0;
    while (cursor > 1 && cursor !== selfPid && !visited.has(cursor) && depth < 32) {
      visited.add(cursor);
      if (excludedPids.has(cursor)) {
        excludedCache.set(pid, true);
        return true;
      }
      const parent = byPid.get(cursor);
      if (!parent) {
        break;
      }
      if (isWrapperExcludedCommand(parent.command)) {
        excludedCache.set(pid, true);
        return true;
      }
      cursor = parent.ppid;
      depth += 1;
    }
    excludedCache.set(pid, false);
    return false;
  };

  const matchedByPid = new Map<number, { proc: PsProcess; detected: DetectedTestRunner }>();
  for (const proc of processes) {
    if (isExcluded(proc.pid)) {
      continue;
    }
    const detected = detectTestRunner(proc.command);
    if (detected) {
      matchedByPid.set(proc.pid, { proc, detected });
    }
  }

  if (matchedByPid.size === 0) {
    return [];
  }

  // Walk up ppid to find the highest matched ancestor for every matched process (never crossing selfPid).
  const rootPidForMatched = new Map<number, number>();
  for (const [pid, entry] of matchedByPid.entries()) {
    let highestRoot = pid;
    let cursor = entry.proc.ppid;
    const visited = new Set<number>([pid]);
    let depth = 0;
    while (cursor > 1 && cursor !== selfPid && !visited.has(cursor) && depth < 32) {
      visited.add(cursor);
      if (matchedByPid.has(cursor)) {
        highestRoot = cursor;
      }
      const parent = byPid.get(cursor);
      if (!parent) {
        break;
      }
      cursor = parent.ppid;
      depth += 1;
    }
    rootPidForMatched.set(pid, highestRoot);
  }

  interface MutableTree {
    root: PsProcess;
    rootDetected: DetectedTestRunner;
    matchedProcesses: PsProcess[];
    matchedDetected: DetectedTestRunner[];
    extraWorkers: PsProcess[];
    allPids: Set<number>;
  }

  const trees = new Map<number, MutableTree>();
  for (const [pid, rootPid] of rootPidForMatched.entries()) {
    const rootEntry = matchedByPid.get(rootPid)!;
    let tree = trees.get(rootPid);
    if (!tree) {
      tree = {
        root: rootEntry.proc,
        rootDetected: rootEntry.detected,
        matchedProcesses: [],
        matchedDetected: [],
        extraWorkers: [],
        allPids: new Set<number>([rootPid]),
      };
      trees.set(rootPid, tree);
    }
    const entry = matchedByPid.get(pid)!;
    tree.matchedProcesses.push(entry.proc);
    tree.matchedDetected.push(entry.detected);
    tree.allPids.add(pid);

    // Also include intermediate PIDs strictly between pid and rootPid (like `sh -c`) in allPids
    if (pid !== rootPid) {
      let cursor = entry.proc.ppid;
      const visited = new Set<number>([pid]);
      let depth = 0;
      while (cursor > 1 && cursor !== rootPid && !visited.has(cursor) && depth < 16) {
        visited.add(cursor);
        tree.allPids.add(cursor);
        const parent = byPid.get(cursor);
        if (!parent) break;
        cursor = parent.ppid;
        depth += 1;
      }
    }
  }

  // Attach unmatched worker children (e.g., vitest tinypool forks, jest workers, go *.test binaries)
  for (const proc of processes) {
    if (matchedByPid.has(proc.pid) || isExcluded(proc.pid)) {
      continue;
    }
    if (!isLikelyWorkerChild(proc)) {
      continue;
    }
    let cursor = proc.ppid;
    const visited = new Set<number>([proc.pid]);
    let depth = 0;
    let owningRoot: number | null = null;
    while (cursor > 1 && !visited.has(cursor) && depth < 4) {
      visited.add(cursor);
      const maybeRoot = rootPidForMatched.get(cursor);
      if (maybeRoot !== undefined) {
        owningRoot = maybeRoot;
        break;
      }
      const parent = byPid.get(cursor);
      if (!parent) break;
      cursor = parent.ppid;
      depth += 1;
    }
    if (owningRoot !== null) {
      const tree = trees.get(owningRoot);
      if (tree) {
        tree.extraWorkers.push(proc);
        tree.allPids.add(proc.pid);
      }
    }
  }

  const collapsed: CollapsedProcessTree[] = [];
  for (const tree of trees.values()) {
    // Promote a specific test framework over a generic package-manager wrapper (e.g. npm test -> vitest)
    let framework = tree.rootDetected.framework;
    let label = tree.rootDetected.label;
    if (GENERIC_WRAPPER_FRAMEWORKS.has(framework)) {
      const specific = tree.matchedDetected.find((d) => !GENERIC_WRAPPER_FRAMEWORKS.has(d.framework));
      if (specific) {
        framework = specific.framework;
        label = specific.label;
      }
    }

    // Collect worker processes: prefer leaf worker processes (extraWorkers + matched non-root workers)
    const nonRootMatched = tree.matchedProcesses.filter((p) => p.pid !== tree.root.pid);
    // If root is npm -> vitest -> 4 tinypool workers, the 4 tinypool workers are the leaf parallel lanes.
    // Otherwise non-root matched processes (like vitest worker processes) are the lanes.
    const workerCandidates =
      tree.extraWorkers.length > 0
        ? tree.extraWorkers
        : nonRootMatched.filter((p) => {
            // Skip intermediate wrapper that itself has matched children
            const hasMatchedChild = nonRootMatched.some((other) => other.ppid === p.pid);
            return !hasMatchedChild;
          });

    const workers = [...workerCandidates].sort((a, b) => a.pid - b.pid);

    // Aggregate CPU & RSS across unique processes in the tree
    const counted = new Map<number, PsProcess>();
    for (const p of tree.matchedProcesses) {
      counted.set(p.pid, p);
    }
    for (const p of tree.extraWorkers) {
      counted.set(p.pid, p);
    }
    let totalCpuPct = 0;
    let totalRssKiB = 0;
    for (const p of counted.values()) {
      totalCpuPct += p.cpuPct;
      totalRssKiB += p.rssKiB;
    }

    collapsed.push({
      root: tree.root,
      framework,
      label,
      matchedProcesses: tree.matchedProcesses,
      workers,
      allPids: tree.allPids,
      totalCpuPct: Math.round(totalCpuPct * 10) / 10,
      totalRssKiB,
    });
  }

  collapsed.sort((a, b) => a.root.pid - b.root.pid);
  return collapsed;
}

function unescapeLsofPath(raw: string): string {
  if (!raw.includes('\\')) {
    return raw;
  }
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === 'x' && i + 3 < raw.length) {
        const hex = raw.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          bytes.push(Number.parseInt(hex, 16));
          i += 3;
          continue;
        }
      }
      if (next === '\\') {
        bytes.push(0x5c);
        i += 1;
        continue;
      }
    }
    const cp = raw.codePointAt(i)!;
    const charStr = String.fromCodePoint(cp);
    const buf = Buffer.from(charStr, 'utf8');
    for (const b of buf) {
      bytes.push(b);
    }
    if (cp > 0xffff) {
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export function parseLsofCwdOutput(stdout: string): Map<number, string> {
  const result = new Map<number, string>();
  let currentPid: number | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) {
      continue;
    }
    const tag = rawLine[0];
    const rawValue = rawLine.slice(1);
    if (tag === 'p') {
      const parsed = Number.parseInt(rawValue.trim(), 10);
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    } else if (tag === 'n' && currentPid !== null && rawValue.length > 0) {
      if (!result.has(currentPid)) {
        result.set(currentPid, unescapeLsofPath(rawValue));
      }
    }
  }
  return result;
}

function normalizePathForPrefix(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  // Normalize macOS /private/var and /private/tmp aliases so /var/... and /private/var/... match cleanly.
  if (process.platform === 'darwin') {
    if (resolved === '/private/var' || resolved.startsWith('/private/var/')) {
      return resolved.slice('/private'.length);
    }
    if (resolved === '/private/tmp' || resolved.startsWith('/private/tmp/')) {
      return resolved.slice('/private'.length);
    }
  }
  return resolved;
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  const normCandidate = normalizePathForPrefix(candidate);
  const normRoot = normalizePathForPrefix(root);
  if (normCandidate === normRoot) {
    return true;
  }
  const sep = normRoot.endsWith(path.sep) ? '' : path.sep;
  return normCandidate.startsWith(`${normRoot}${sep}`);
}

function extractPathArgsFromCommand(command: string): string[] {
  const paths: string[] = [];
  for (const token of tokenizeCommand(command)) {
    if (token.startsWith('/') && token.length > 1) {
      paths.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    if (eqIdx > 0) {
      const rhs = token.slice(eqIdx + 1);
      if (rhs.startsWith('/') && rhs.length > 1) {
        paths.push(rhs);
      }
    }
  }
  return paths;
}

function commandReferencesProjectRoot(command: string, projectRoot: string): boolean {
  const candidates = new Set<string>([path.resolve(projectRoot), normalizePathForPrefix(projectRoot)]);
  if (process.platform === 'darwin') {
    const norm = normalizePathForPrefix(projectRoot);
    if (norm === '/var' || norm.startsWith('/var/') || norm === '/tmp' || norm.startsWith('/tmp/')) {
      candidates.add(`/private${norm}`);
    }
  }
  for (const root of candidates) {
    const cleanRoot = root.length > 1 && root.endsWith(path.sep) ? root.slice(0, -1) : root;
    if (!cleanRoot) {
      continue;
    }
    let fromIdx = 0;
    while (fromIdx <= command.length - cleanRoot.length) {
      const idx = command.indexOf(cleanRoot, fromIdx);
      if (idx < 0) {
        break;
      }
      const before = idx === 0 ? '' : command[idx - 1]!;
      const afterIdx = idx + cleanRoot.length;
      const after = afterIdx >= command.length ? '' : command[afterIdx]!;
      const validBefore = idx === 0 || /[\s="'(:]/.test(before);
      const validAfter =
        afterIdx === command.length ||
        after === '/' ||
        after === path.sep ||
        /[\s"'():,]/.test(after);
      if (validBefore && validAfter) {
        return true;
      }
      fromIdx = idx + 1;
    }
  }
  return false;
}

export function matchProjectForProcessTree(
  tree: CollapsedProcessTree,
  cwdByPid: ReadonlyMap<number, string>,
  projects: readonly OnboardedProject[],
): OnboardedProject | null {
  if (projects.length === 0) {
    return null;
  }

  // Sort projects longest-prefix first so nested repos match the most specific rootPath
  const sortedProjects = [...projects].sort(
    (a, b) => normalizePathForPrefix(b.rootPath).length - normalizePathForPrefix(a.rootPath).length,
  );

  // 1. Check resolved CWDs (root first, then matched children / workers)
  const pidPriority = [
    tree.root.pid,
    ...tree.matchedProcesses.map((p) => p.pid),
    ...tree.workers.map((p) => p.pid),
  ];
  const seenPids = new Set<number>();
  for (const pid of pidPriority) {
    if (seenPids.has(pid)) continue;
    seenPids.add(pid);
    const cwd = cwdByPid.get(pid);
    if (!cwd) continue;
    for (const project of sortedProjects) {
      if (isPathInsideRoot(cwd, project.rootPath)) {
        return project;
      }
    }
  }

  // 2. Check absolute command-line path arguments (root first, then matched processes)
  const commands = [tree.root.command, ...tree.matchedProcesses.map((p) => p.command)];
  for (const cmd of commands) {
    // Direct longest-prefix match against raw command handles paths with spaces & apostrophes
    for (const project of sortedProjects) {
      if (commandReferencesProjectRoot(cmd, project.rootPath)) {
        return project;
      }
    }
    const pathArgs = extractPathArgsFromCommand(cmd);
    for (const argPath of pathArgs) {
      for (const project of sortedProjects) {
        if (isPathInsideRoot(argPath, project.rootPath)) {
          return project;
        }
      }
    }
  }

  return null;
}

export function findCoveringStructuredRun(
  tree: Pick<CollapsedProcessTree, 'allPids'>,
  project: Pick<OnboardedProject, 'name' | 'rootPath'>,
  activeRuns: readonly RunSnapshot[],
): RunSnapshot | null {
  const projectNameLower = project.name.trim().toLowerCase();
  for (const run of activeRuns) {
    if (isTerminalPhase(run.phase)) {
      continue;
    }
    if (run.source === PROCESS_WATCHER_SOURCE) {
      continue;
    }
    if (typeof run.pid === 'number' && run.pid > 0 && tree.allPids.has(run.pid)) {
      return run;
    }
    if (
      run.candidatePath &&
      (isPathInsideRoot(run.candidatePath, project.rootPath) ||
        isPathInsideRoot(project.rootPath, run.candidatePath))
    ) {
      return run;
    }
    if (run.project.trim().toLowerCase() === projectNameLower) {
      return run;
    }
  }
  return null;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number.parseInt(dec, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function parseXmlAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrText)) !== null) {
    const key = match[1]!;
    const rawVal = match[2] ?? match[3] ?? '';
    attrs[key] = decodeXmlEntities(rawVal);
  }
  return attrs;
}

export function parseJunitXml(xml: string, filePath: string = 'junit.xml'): ParsedJunitReport | null {
  if (!/<(?:testsuites|testsuite)\b/i.test(xml)) {
    return null;
  }

  let total = 0;
  let failed = 0;
  let skipped = 0;
  let sawSuiteHeader = false;

  // Prefer aggregating <testsuite ...> elements when present; otherwise fall back to <testsuites ...>
  const suiteRe = /<testsuite\b([^>]*)>/gi;
  let suiteMatch: RegExpExecArray | null;
  while ((suiteMatch = suiteRe.exec(xml)) !== null) {
    const attrs = parseXmlAttributes(suiteMatch[1] ?? '');
    const t = Number.parseInt(attrs['tests'] ?? '', 10);
    if (Number.isInteger(t) && t >= 0) {
      sawSuiteHeader = true;
      total += t;
      const f = Number.parseInt(attrs['failures'] ?? '0', 10);
      const e = Number.parseInt(attrs['errors'] ?? '0', 10);
      const s = Number.parseInt(attrs['skipped'] ?? attrs['disabled'] ?? '0', 10);
      failed += (Number.isInteger(f) && f > 0 ? f : 0) + (Number.isInteger(e) && e > 0 ? e : 0);
      skipped += Number.isInteger(s) && s > 0 ? s : 0;
    }
  }

  if (!sawSuiteHeader) {
    const rootMatch = xml.match(/<testsuites\b([^>]*)>/i);
    if (rootMatch) {
      const attrs = parseXmlAttributes(rootMatch[1] ?? '');
      const t = Number.parseInt(attrs['tests'] ?? '', 10);
      if (Number.isInteger(t) && t >= 0) {
        total = t;
        const f = Number.parseInt(attrs['failures'] ?? '0', 10);
        const e = Number.parseInt(attrs['errors'] ?? '0', 10);
        const s = Number.parseInt(attrs['skipped'] ?? attrs['disabled'] ?? '0', 10);
        failed = (Number.isInteger(f) && f > 0 ? f : 0) + (Number.isInteger(e) && e > 0 ? e : 0);
        skipped = Number.isInteger(s) && s > 0 ? s : 0;
      }
    }
  }

  // Extract concrete failures from <testcase ...>...</testcase>
  const failures: ParsedJunitFailure[] = [];
  let countedTestcases = 0;
  let countedSkipped = 0;
  const testcaseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gi;
  let tcMatch: RegExpExecArray | null;
  while ((tcMatch = testcaseRe.exec(xml)) !== null) {
    countedTestcases += 1;
    const tcAttrs = parseXmlAttributes(tcMatch[1] ?? '');
    const body = tcMatch[2] ?? '';
    if (/<skipped\b/i.test(body)) {
      countedSkipped += 1;
    }
    const failMatch = body.match(/<(?:failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/i);
    if (failMatch) {
      const fAttrs = parseXmlAttributes(failMatch[1] ?? '');
      const bodyText = decodeXmlEntities((failMatch[2] ?? '').trim());
      const message = (fAttrs['message'] ?? bodyText.split(/\r?\n/)[0] ?? 'Test failed').trim();
      failures.push({
        suiteName: tcAttrs['classname'] || tcAttrs['file'] || 'junit',
        testName: tcAttrs['name'] || 'test',
        message: message || 'Test failed',
        ...(bodyText && bodyText !== message ? { stack: bodyText.slice(0, 2000) } : {}),
      });
    }
  }

  if (total === 0 && countedTestcases > 0) {
    total = countedTestcases;
    failed = failures.length;
    skipped = countedSkipped;
  }
  if (total === 0) {
    return null;
  }

  const normalizedFailed = Math.max(failed, failures.length);
  const normalizedSkipped = Math.min(skipped, Math.max(0, total - normalizedFailed));
  const passed = Math.max(0, total - normalizedFailed - normalizedSkipped);

  return {
    filePath,
    total,
    passed,
    failed: normalizedFailed,
    skipped: normalizedSkipped,
    failures,
  };
}

async function findRecentJunitReport(
  rootPath: string,
  runStartMs: number,
  nowMs: number,
): Promise<ParsedJunitReport | null> {
  const candidates: string[] = [
    path.join(rootPath, 'junit.xml'),
    path.join(rootPath, 'reports', 'junit.xml'),
    path.join(rootPath, 'report', 'junit.xml'),
  ];

  for (const subDir of ['test-results', 'reports']) {
    const dirPath = path.join(rootPath, subDir);
    try {
      const entries = await fsp.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
          candidates.push(path.join(dirPath, entry.name));
        }
      }
    } catch {
      // Directory absent
    }
  }

  const uniqueCandidates = [...new Set(candidates)];
  const freshFiles: Array<{ filePath: string; mtimeMs: number }> = [];
  const lowerBound = runStartMs - 1000;
  const upperBound = nowMs + 5000;

  for (const filePath of uniqueCandidates) {
    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_JUNIT_BYTES) {
        continue;
      }
      if (stat.mtimeMs >= lowerBound && stat.mtimeMs <= upperBound) {
        freshFiles.push({ filePath, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // File absent
    }
  }

  freshFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const file of freshFiles) {
    try {
      const content = await fsp.readFile(file.filePath, 'utf8');
      const parsed = parseJunitXml(content, file.filePath);
      if (parsed && parsed.total > 0) {
        return parsed;
      }
    } catch {
      // Unreadable XML
    }
  }
  return null;
}

interface TrackedExternalRun {
  runId: string;
  rootPid: number;
  project: OnboardedProject;
  framework: string;
  label: string;
  command: string[];
  startedAtMs: number;
  lastLogAtMs: number;
  lastWorkerCount: number;
  activeLanes: Map<number, { suiteId: string; lane: string; startedAtMs: number }>;
  nextWorkerSeq: number;
  totalPlannedSuites: number;
}

function formatRssMiB(rssKiB: number): number {
  return Math.max(1, Math.round(rssKiB / 1024));
}

function formatPhaseDetail(
  framework: string,
  workerCount: number,
  cpuPct: number,
  rssKiB: number,
): string {
  const cpuText = `${cpuPct.toFixed(1)}% CPU`;
  const memText = `${formatRssMiB(rssKiB)} MiB`;
  if (workerCount > 1) {
    return `Monitoring external ${framework} process (${workerCount} workers, ${cpuText}, ${memText})`;
  }
  return `Monitoring external ${framework} process (${cpuText}, ${memText})`;
}

async function defaultExecPs(): Promise<string> {
  const { stdout } = await execFileAsync(
    'ps',
    ['-axo', 'pid=,ppid=,pcpu=,rss=,command='],
    {
      timeout: PS_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  return stdout;
}

async function defaultExecLsof(pids: readonly number[]): Promise<string> {
  if (pids.length === 0) {
    return '';
  }
  try {
    const { stdout } = await execFileAsync(
      'lsof',
      ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')],
      {
        timeout: LSOF_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        env: { ...process.env, LC_CTYPE: 'UTF-8' },
      },
    );
    return stdout;
  } catch (err) {
    // lsof exits with code 1 if one PID exited mid-flight, while still writing valid stdout for others.
    const partialStdout = (err as { stdout?: unknown } | undefined)?.stdout;
    if (typeof partialStdout === 'string' && partialStdout.length > 0) {
      return partialStdout;
    }
    throw err;
  }
}

export class ProcessTelemetryWatcher {
  private readonly store: TelemetryStore;
  private readonly pollIntervalMs: number;
  private readonly selfPid: number;
  private readonly getExcludedPids: () => ReadonlySet<number>;
  private readonly onOverviewChanged?: () => void;
  private readonly execPs: () => Promise<string>;
  private readonly execLsof: (pids: readonly number[]) => Promise<string>;
  private readonly now: () => number;

  private projects: OnboardedProject[] = [];
  private readonly trackedByRootPid = new Map<number, TrackedExternalRun>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private closed = false;

  constructor(options: ProcessWatcherOptions) {
    this.store = options.store;
    this.pollIntervalMs = Math.max(100, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.selfPid = options.selfPid ?? process.pid;
    this.getExcludedPids = options.getExcludedPids ?? (() => new Set<number>());
    this.onOverviewChanged = options.onOverviewChanged;
    this.execPs = options.execPs ?? defaultExecPs;
    this.execLsof = options.execLsof ?? defaultExecLsof;
    this.now = options.now ?? (() => Date.now());
  }

  setProjects(projects: readonly OnboardedProject[]): void {
    this.projects = projects.map((p) => ({
      ...p,
      frameworks: [...p.frameworks],
      presets: p.presets.map((preset) => ({ ...preset })),
      evidenceDirs: [...p.evidenceDirs],
      appliedSteps: p.appliedSteps.map((step) => ({ ...step })),
    }));
  }

  getProjects(): OnboardedProject[] {
    return this.projects.map((p) => ({ ...p }));
  }

  getTrackedRunIds(): string[] {
    return [...this.trackedByRootPid.values()].map((t) => t.runId);
  }

  start(): void {
    if (this.closed) {
      return;
    }
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.pollOnce();
      }, this.pollIntervalMs);
      this.pollTimer.unref();
    }
    void this.pollOnce();
  }

  stop(): void {
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.trackedByRootPid.clear();
    this.store.setTrackedTestResources({
      testCpuPct: 0,
      testMemoryMiB: 0,
      trackedWorkerCount: 0,
    });
  }

  close(): void {
    this.stop();
  }

  async pollOnce(): Promise<void> {
    if (this.closed || this.polling) {
      return;
    }
    if (this.projects.length === 0 && this.trackedByRootPid.size === 0) {
      return;
    }

    this.polling = true;
    try {
      let psStdout: string;
      try {
        psStdout = await this.execPs();
      } catch {
        return;
      }
      if (this.closed) {
        return;
      }

      const processes = parsePsOutput(psStdout);
      const excludedPids = this.getExcludedPids();
      const trees = collapseProcessTrees(processes, {
        selfPid: this.selfPid,
        excludedPids,
      });

      const activeStructuredRuns = this.store.getActiveRuns();
      const seenRootPids = new Set<number>();

      // Resolve CWDs ONLY for candidate test PIDs in one batched lsof call
      const candidatePids = new Set<number>();
      for (const tree of trees) {
        candidatePids.add(tree.root.pid);
        for (const p of tree.matchedProcesses) {
          candidatePids.add(p.pid);
        }
      }

      let cwdByPid = new Map<number, string>();
      if (candidatePids.size > 0 && this.projects.length > 0) {
        try {
          const lsofStdout = await this.execLsof([...candidatePids]);
          cwdByPid = parseLsofCwdOutput(lsofStdout);
        } catch {
          // Fall back to command-line path matching cleanly
          cwdByPid = new Map<number, string>();
        }
      }

      if (this.closed) {
        return;
      }

      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      let liveTestCpuPct = 0;
      let liveTestRssKiB = 0;
      let liveWorkerCount = 0;

      for (const tree of trees) {
        const existing = this.trackedByRootPid.get(tree.root.pid);
        const project = existing?.project ?? matchProjectForProcessTree(tree, cwdByPid, this.projects);
        if (!project) {
          continue;
        }

        // Accumulate real live CPU, RSS & worker count for ALL matched test processes in onboarded projects
        liveTestCpuPct += tree.totalCpuPct;
        liveTestRssKiB += tree.totalRssKiB;
        liveWorkerCount += Math.max(1, tree.workers.length);

        // Deduplicate against rich structured runs (FileTelemetryWatcher, testdometer-wrap, reporters)
        const structured = findCoveringStructuredRun(tree, project, activeStructuredRuns);
        if (structured) {
          if (existing) {
            this.retireSupersededRun(existing);
          }
          continue;
        }

        seenRootPids.add(tree.root.pid);

        if (!existing) {
          await this.startTrackedRun(tree, project, nowMs, nowIso);
        } else {
          this.updateTrackedRun(existing, tree, nowMs, nowIso);
        }
      }

      this.store.setTrackedTestResources({
        testCpuPct: Math.round(liveTestCpuPct * 10) / 10,
        testMemoryMiB: Math.round(liveTestRssKiB / 1024),
        trackedWorkerCount: liveWorkerCount,
      });

      // Finalize any previously tracked external runs whose root PID exited
      for (const [rootPid, tracked] of [...this.trackedByRootPid.entries()]) {
        if (seenRootPids.has(rootPid)) {
          continue;
        }
        // Check if a structured run arrived right as it exited
        const structured = findCoveringStructuredRun(
          { allPids: new Set([rootPid]) },
          tracked.project,
          this.store.getActiveRuns(),
        );
        if (structured) {
          this.retireSupersededRun(tracked);
          continue;
        }
        await this.finishTrackedRun(tracked, nowMs, nowIso);
      }
    } finally {
      this.polling = false;
    }
  }

  private retireSupersededRun(tracked: TrackedExternalRun): void {
    this.trackedByRootPid.delete(tracked.rootPid);
    const removed = this.store.removeRun(tracked.runId);
    if (removed) {
      this.onOverviewChanged?.();
    }
  }

  private async startTrackedRun(
    tree: CollapsedProcessTree,
    project: OnboardedProject,
    nowMs: number,
    nowIso: string,
  ): Promise<void> {
    const runId = `proc-${project.id}-${tree.root.pid}-${nowMs}`;
    const git = await readGitHeadInfo(project.rootPath).catch(() => null);
    if (this.closed) {
      return;
    }

    const command = tokenizeCommand(tree.root.command);
    const laneProcesses = tree.workers.length > 0 ? tree.workers : [tree.root];
    const activeLanes = new Map<number, { suiteId: string; lane: string; startedAtMs: number }>();
    const laneNames: string[] = [];

    let nextWorkerSeq = 1;
    for (const proc of laneProcesses) {
      const lane = `worker-${nextWorkerSeq}`;
      const suiteId = `${tree.framework}:${lane}`;
      activeLanes.set(proc.pid, { suiteId, lane, startedAtMs: nowMs });
      laneNames.push(lane);
      nextWorkerSeq += 1;
    }

    const detail = formatPhaseDetail(
      tree.framework,
      laneProcesses.length,
      tree.totalCpuPct,
      tree.totalRssKiB,
    );

    const tracked: TrackedExternalRun = {
      runId,
      rootPid: tree.root.pid,
      project,
      framework: tree.framework,
      label: tree.label,
      command,
      startedAtMs: nowMs,
      lastLogAtMs: nowMs,
      lastWorkerCount: laneProcesses.length,
      activeLanes,
      nextWorkerSeq,
      totalPlannedSuites: laneProcesses.length,
    };
    this.trackedByRootPid.set(tree.root.pid, tracked);

    this.store.ingestEvent({
      type: 'run_started',
      at: nowIso,
      runId,
      project: project.name,
      source: PROCESS_WATCHER_SOURCE,
      framework: tree.framework,
      phase: 'running',
      detail,
      command,
      pid: tree.root.pid,
      host: os.hostname(),
      branch: git?.branch ?? project.branch,
      gitSha: git?.gitSha ?? project.gitSha,
      candidatePath: project.rootPath,
      resourceBudget: {
        workers: laneProcesses.length,
        parallelLanes: laneProcesses.length,
        mode: 'shared',
      },
    });

    this.store.ingestEvent({
      type: 'plan_ready',
      at: nowIso,
      runId,
      project: project.name,
      source: PROCESS_WATCHER_SOURCE,
      framework: tree.framework,
      total: laneProcesses.length,
      lanes: laneNames,
    });

    for (const proc of laneProcesses) {
      const laneInfo = activeLanes.get(proc.pid)!;
      this.store.ingestEvent({
        type: 'suite_started',
        at: nowIso,
        runId,
        project: project.name,
        source: PROCESS_WATCHER_SOURCE,
        framework: tree.framework,
        suiteId: laneInfo.suiteId,
        suiteName: `${tree.label} (${laneInfo.lane}, PID ${proc.pid})`,
        lane: laneInfo.lane,
        worker: `pid-${proc.pid}`,
        startedAt: nowIso,
        detail: `${proc.cpuPct.toFixed(1)}% CPU · ${formatRssMiB(proc.rssKiB)} MiB`,
      });
    }

    this.store.ingestEvent({
      type: 'log_chunk',
      at: nowIso,
      runId,
      project: project.name,
      source: PROCESS_WATCHER_SOURCE,
      framework: tree.framework,
      stream: 'system',
      lines: [
        `[process-watcher] Detected external ${tree.label} (PID ${tree.root.pid}) in ${project.rootPath}`,
        `[process-watcher] ${detail}`,
      ],
    });
  }

  private updateTrackedRun(
    tracked: TrackedExternalRun,
    tree: CollapsedProcessTree,
    nowMs: number,
    nowIso: string,
  ): void {
    // Promote framework if a more specific runner spawned after npm/pnpm/yarn started
    if (GENERIC_WRAPPER_FRAMEWORKS.has(tracked.framework) && !GENERIC_WRAPPER_FRAMEWORKS.has(tree.framework)) {
      tracked.framework = tree.framework;
      tracked.label = tree.label;
    }

    const laneProcesses = tree.workers.length > 0 ? tree.workers : [tree.root];
    const currentLanePids = new Set(laneProcesses.map((p) => p.pid));
    let lanesChanged = false;

    // Close lanes for workers that exited
    for (const [pid, laneInfo] of [...tracked.activeLanes.entries()]) {
      if (!currentLanePids.has(pid)) {
        tracked.activeLanes.delete(pid);
        lanesChanged = true;
        this.store.ingestEvent({
          type: 'suite_finished',
          at: nowIso,
          runId: tracked.runId,
          project: tracked.project.name,
          source: PROCESS_WATCHER_SOURCE,
          framework: tracked.framework,
          suiteId: laneInfo.suiteId,
          suiteName: `${tracked.label} (${laneInfo.lane}, PID ${pid})`,
          lane: laneInfo.lane,
          status: 'passed',
          durationMs: Math.max(0, nowMs - laneInfo.startedAtMs),
        });
      }
    }

    // Start lanes for newly spawned workers
    const newLanes: string[] = [];
    for (const proc of laneProcesses) {
      if (!tracked.activeLanes.has(proc.pid)) {
        const lane = `worker-${tracked.nextWorkerSeq}`;
        const suiteId = `${tracked.framework}:${lane}`;
        tracked.nextWorkerSeq += 1;
        tracked.totalPlannedSuites += 1;
        tracked.activeLanes.set(proc.pid, { suiteId, lane, startedAtMs: nowMs });
        newLanes.push(lane);
        lanesChanged = true;

        this.store.ingestEvent({
          type: 'suite_started',
          at: nowIso,
          runId: tracked.runId,
          project: tracked.project.name,
          source: PROCESS_WATCHER_SOURCE,
          framework: tracked.framework,
          suiteId,
          suiteName: `${tracked.label} (${lane}, PID ${proc.pid})`,
          lane,
          worker: `pid-${proc.pid}`,
          startedAt: nowIso,
          detail: `${proc.cpuPct.toFixed(1)}% CPU · ${formatRssMiB(proc.rssKiB)} MiB`,
        });
      } else {
        const laneInfo = tracked.activeLanes.get(proc.pid)!;
        this.store.ingestEvent({
          type: 'suite_progress',
          at: nowIso,
          runId: tracked.runId,
          project: tracked.project.name,
          source: PROCESS_WATCHER_SOURCE,
          framework: tracked.framework,
          suiteId: laneInfo.suiteId,
          lane: laneInfo.lane,
          durationMs: Math.max(0, nowMs - laneInfo.startedAtMs),
          detail: `${proc.cpuPct.toFixed(1)}% CPU · ${formatRssMiB(proc.rssKiB)} MiB`,
        });
      }
    }

    if (newLanes.length > 0) {
      this.store.ingestEvent({
        type: 'plan_ready',
        at: nowIso,
        runId: tracked.runId,
        project: tracked.project.name,
        source: PROCESS_WATCHER_SOURCE,
        framework: tracked.framework,
        total: tracked.totalPlannedSuites,
        lanes: newLanes,
      });
    }

    const detail = formatPhaseDetail(
      tracked.framework,
      laneProcesses.length,
      tree.totalCpuPct,
      tree.totalRssKiB,
    );

    this.store.ingestEvent({
      type: 'phase_changed',
      at: nowIso,
      runId: tracked.runId,
      project: tracked.project.name,
      source: PROCESS_WATCHER_SOURCE,
      framework: tracked.framework,
      phase: 'running',
      detail,
    });

    if (
      lanesChanged ||
      laneProcesses.length !== tracked.lastWorkerCount ||
      nowMs - tracked.lastLogAtMs >= PERIODIC_LOG_INTERVAL_MS
    ) {
      tracked.lastLogAtMs = nowMs;
      tracked.lastWorkerCount = laneProcesses.length;
      this.store.ingestEvent({
        type: 'log_chunk',
        at: nowIso,
        runId: tracked.runId,
        project: tracked.project.name,
        source: PROCESS_WATCHER_SOURCE,
        framework: tracked.framework,
        stream: 'system',
        lines: [`[process-watcher] ${detail}`],
      });
    }
  }

  private async finishTrackedRun(
    tracked: TrackedExternalRun,
    nowMs: number,
    nowIso: string,
  ): Promise<void> {
    this.trackedByRootPid.delete(tracked.rootPid);
    const elapsedMs = Math.max(0, nowMs - tracked.startedAtMs);

    const junit = await findRecentJunitReport(tracked.project.rootPath, tracked.startedAtMs, nowMs);

    // Finish any still-active worker lanes
    const laneStatus = junit && junit.failed > 0 && junit.failures.length === 0 ? 'failed' : 'passed';
    for (const [pid, laneInfo] of tracked.activeLanes.entries()) {
      this.store.ingestEvent({
        type: 'suite_finished',
        at: nowIso,
        runId: tracked.runId,
        project: tracked.project.name,
        source: PROCESS_WATCHER_SOURCE,
        framework: tracked.framework,
        suiteId: laneInfo.suiteId,
        suiteName: `${tracked.label} (${laneInfo.lane}, PID ${pid})`,
        lane: laneInfo.lane,
        status: laneStatus,
        durationMs: Math.max(0, nowMs - laneInfo.startedAtMs),
        ...(laneStatus === 'failed'
          ? { reason: `External ${tracked.framework} reported ${junit!.failed} failure(s)` }
          : {}),
      });
    }
    tracked.activeLanes.clear();

    if (junit) {
      for (const failure of junit.failures) {
        this.store.ingestEvent({
          type: 'suite_failed',
          at: nowIso,
          runId: tracked.runId,
          project: tracked.project.name,
          source: PROCESS_WATCHER_SOURCE,
          framework: tracked.framework,
          suiteId: failure.suiteName,
          suiteName: failure.suiteName,
          testName: failure.testName,
          message: failure.message,
          stack: failure.stack,
          filePath: junit.filePath,
        });
      }

      const relReport = path.relative(tracked.project.rootPath, junit.filePath) || path.basename(junit.filePath);
      const summary = `External ${tracked.framework} finished (${relReport}: ${junit.passed} passed, ${junit.failed} failed${junit.skipped > 0 ? `, ${junit.skipped} skipped` : ''})`;

      this.store.ingestEvent({
        type: 'log_chunk',
        at: nowIso,
        runId: tracked.runId,
        project: tracked.project.name,
        source: PROCESS_WATCHER_SOURCE,
        framework: tracked.framework,
        stream: 'system',
        lines: [`[process-watcher] ${summary}`],
      });

      this.store.ingestEvent({
        type: 'run_finished',
        at: nowIso,
        runId: tracked.runId,
        project: tracked.project.name,
        source: PROCESS_WATCHER_SOURCE,
        framework: tracked.framework,
        exitStatus: junit.failed > 0 ? 1 : 0,
        phase: junit.failed > 0 ? 'failed' : 'passed',
        detail: summary,
        elapsedMs,
        counts: {
          total: junit.total,
          completed: junit.total,
          passed: junit.passed,
          failed: junit.failed,
          skipped: junit.skipped,
          stalled: 0,
          running: 0,
        },
      });
      return;
    }

    this.store.ingestEvent({
      type: 'log_chunk',
      at: nowIso,
      runId: tracked.runId,
      project: tracked.project.name,
      source: PROCESS_WATCHER_SOURCE,
      framework: tracked.framework,
      stream: 'system',
      lines: [
        `[process-watcher] External ${tracked.label} process (PID ${tracked.rootPid}) exited after ${Math.round(elapsedMs / 1000)}s`,
      ],
    });

    this.store.ingestEvent({
      type: 'run_finished',
      at: nowIso,
      runId: tracked.runId,
      project: tracked.project.name,
      source: PROCESS_WATCHER_SOURCE,
      framework: tracked.framework,
      exitStatus: 0,
      phase: 'passed',
      detail: 'External test process finished (process monitor)',
      elapsedMs,
    });
  }
}
