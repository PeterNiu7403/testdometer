import { execFile } from 'node:child_process';
import fs, { type FSWatcher } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  createEmptyRunSnapshot,
  isTerminalPhase,
  normalizeStudioEvent,
  normalizeStudioLiveStatus,
  parseRunSnapshot,
  parseTestEvent,
  reduceRunSnapshot,
  type IdleGraceState,
  type LogChunkEvent,
  type LogEntry,
  type RunSnapshot,
  type TestEvent,
} from '@testdometer/protocol';
import { expandHome, splitEnvPaths } from '../config.js';
import { checkPidAlive, type TelemetryStore } from '../store.js';

const execFileAsync = promisify(execFile);

const LIVE_STATUS_FILENAME = 'live-status.json';
const EVENTS_FILENAME = 'events.jsonl';
const LOG_FILENAME = 'test-output.log';
const RECEIPT_FILENAME = 'receipt.json';
const MAX_RECENT_LOGS = 200;
const MAX_LOG_TAIL_READ_BYTES = 256 * 1024;
const MAX_STATUS_FILE_BYTES = 4 * 1024 * 1024;
const MAX_EVENTS_CHUNK_BYTES = 1 * 1024 * 1024;
const MAX_EVENTS_PARTIAL_BYTES = 1 * 1024 * 1024;

async function readBoundedRegularFile(filePath: string, maxBytes: number): Promise<string | null> {
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > maxBytes) {
    return null;
  }
  const handle = await fsp.open(filePath, 'r');
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.size > maxBytes) {
      return null;
    }
    const toRead = Math.min(fdStat.size, maxBytes);
    if (toRead <= 0) {
      return '';
    }
    const buffer = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buffer, offset, toRead - offset, offset);
      if (bytesRead <= 0) {
        break;
      }
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
}

// Strip ANSI CSI, OSC, and single-character ESC sequences
const ANSI_ESCAPE_RE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

export interface GitHeadInfo {
  branch?: string;
  gitSha?: string;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function cleanLogLine(rawLine: string): string | null {
  const stripped = stripAnsi(rawLine);
  const segments = stripped.split('\r');
  let chosen = '';
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!;
    if (seg.trim().length > 0) {
      chosen = seg;
      break;
    }
  }
  const trimmedEnd = chosen.trimEnd();
  return trimmedEnd.trim().length > 0 ? trimmedEnd : null;
}

function readFirstNonEmptyString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function extractRawStatusMetadata(parsedJson: unknown): {
  branch?: string;
  gitSha?: string;
  candidatePath?: string;
} {
  if (typeof parsedJson !== 'object' || parsedJson === null || Array.isArray(parsedJson)) {
    return {};
  }
  const rec = parsedJson as Record<string, unknown>;
  const nestedGit =
    typeof rec['git'] === 'object' && rec['git'] !== null && !Array.isArray(rec['git'])
      ? (rec['git'] as Record<string, unknown>)
      : undefined;
  const nestedMeta =
    typeof rec['metadata'] === 'object' &&
    rec['metadata'] !== null &&
    !Array.isArray(rec['metadata'])
      ? (rec['metadata'] as Record<string, unknown>)
      : undefined;

  const branch =
    readFirstNonEmptyString(rec, ['branch', 'gitBranch', 'ref']) ??
    (nestedGit ? readFirstNonEmptyString(nestedGit, ['branch', 'ref']) : undefined) ??
    (nestedMeta ? readFirstNonEmptyString(nestedMeta, ['branch', 'gitBranch', 'ref']) : undefined);

  const gitSha =
    readFirstNonEmptyString(rec, ['gitSha', 'checkout', 'commit', 'sha', 'revision', 'gitCommit']) ??
    (nestedGit
      ? readFirstNonEmptyString(nestedGit, ['sha', 'commit', 'gitSha', 'checkout'])
      : undefined) ??
    (nestedMeta
      ? readFirstNonEmptyString(nestedMeta, ['gitSha', 'checkout', 'commit', 'sha', 'revision'])
      : undefined);

  const candidatePath =
    readFirstNonEmptyString(rec, ['candidatePath', 'repoPath', 'projectPath', 'cwd', 'workdir']) ??
    (nestedMeta
      ? readFirstNonEmptyString(nestedMeta, ['candidatePath', 'repoPath', 'projectPath', 'cwd'])
      : undefined);

  return { branch, gitSha, candidatePath };
}

async function resolveGitDirs(
  startPath: string,
): Promise<{ gitDir: string; commonDir: string } | null> {
  let dir = path.resolve(startPath);
  for (let depth = 0; depth < 8; depth += 1) {
    const dotGitPath = path.join(dir, '.git');
    try {
      const stat = await fsp.stat(dotGitPath);
      if (stat.isDirectory()) {
        return { gitDir: dotGitPath, commonDir: dotGitPath };
      }
      if (stat.isFile()) {
        const raw = await fsp.readFile(dotGitPath, 'utf8');
        const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/im);
        if (match && match[1]) {
          const gitDir = path.resolve(dir, match[1]);
          let commonDir = gitDir;
          try {
            const commonRaw = (await fsp.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
            if (commonRaw) {
              commonDir = path.resolve(gitDir, commonRaw);
            }
          } catch {
            // No commondir file; gitDir is self-contained.
          }
          return { gitDir, commonDir };
        }
      }
    } catch {
      // Continue walking up to parent directory
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return null;
}

export async function readGitHeadInfo(startPath: string): Promise<GitHeadInfo | null> {
  const dirs = await resolveGitDirs(startPath);
  if (!dirs) {
    return null;
  }

  let headRaw: string;
  try {
    headRaw = (await fsp.readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8')).trim();
  } catch {
    return null;
  }
  if (!headRaw) {
    return null;
  }

  if (headRaw.startsWith('ref:')) {
    const refName = headRaw.slice('ref:'.length).trim();
    if (!refName) {
      return null;
    }
    const branch = refName.startsWith('refs/heads/')
      ? refName.slice('refs/heads/'.length)
      : refName;

    let gitSha: string | undefined;
    const looseCandidates =
      dirs.commonDir === dirs.gitDir
        ? [path.join(dirs.gitDir, refName)]
        : [path.join(dirs.gitDir, refName), path.join(dirs.commonDir, refName)];

    for (const refPath of looseCandidates) {
      try {
        const refVal = (await fsp.readFile(refPath, 'utf8')).trim();
        if (HEX_SHA_RE.test(refVal)) {
          gitSha = refVal;
          break;
        }
      } catch {
        // Try next candidate or packed-refs
      }
    }

    if (!gitSha) {
      try {
        const packed = await fsp.readFile(path.join(dirs.commonDir, 'packed-refs'), 'utf8');
        for (const line of packed.split(/\r?\n/)) {
          if (!line || line.startsWith('#') || line.startsWith('^')) {
            continue;
          }
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2 && parts[1] === refName && HEX_SHA_RE.test(parts[0]!)) {
            gitSha = parts[0];
            break;
          }
        }
      } catch {
        // No packed-refs file present
      }
    }

    return { branch, ...(gitSha ? { gitSha } : {}) };
  }

  if (HEX_SHA_RE.test(headRaw)) {
    return { gitSha: headRaw };
  }

  return null;
}

async function readSiblingReceiptGitMeta(
  dirPath: string,
  expectedRunId: string | null,
): Promise<{ branch?: string; gitSha?: string; candidatePath?: string }> {
  try {
    const raw = await readBoundedRegularFile(
      path.join(dirPath, RECEIPT_FILENAME),
      MAX_STATUS_FILE_BYTES,
    );
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const rec = parsed as Record<string, unknown>;
    const receiptRunId = typeof rec['runId'] === 'string' ? rec['runId'] : undefined;
    if (expectedRunId && receiptRunId && receiptRunId !== expectedRunId) {
      return {};
    }
    return extractRawStatusMetadata(rec);
  } catch {
    return {};
  }
}

async function findProjectDirInStandardProjects(projectName: string): Promise<string | null> {
  if (!projectName.trim()) {
    return null;
  }
  const projectsRoot = path.join(os.homedir(), 'Projects');
  const directPath = path.join(projectsRoot, projectName);
  try {
    const stat = await fsp.stat(directPath);
    if (stat.isDirectory()) {
      return directPath;
    }
  } catch {
    // Fall back to case-insensitive directory match under ~/Projects
  }
  try {
    const entries = await fsp.readdir(projectsRoot, { withFileTypes: true });
    const targetLower = projectName.toLowerCase();
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.toLowerCase() === targetLower) {
        return path.join(projectsRoot, entry.name);
      }
    }
  } catch {
    // ~/Projects absent or unreadable
  }
  return null;
}

export interface FileWatcherOptions {
  store: TelemetryStore;
  dataDir: string;
  watchDirs?: string[];
  includeStandardRoots?: boolean;
  pollIntervalMs?: number;
  envProbeIntervalMs?: number;
  envStatusCmd?: string | null;
}

interface WatchedDirectoryState {
  dirPath: string;
  watcher: FSWatcher | null;
  lastStatusRaw: string | null;
  lastRunId: string | null;
  lastProject: string | null;
  statusSnapshot: RunSnapshot | null;
  eventSnapshot: RunSnapshot | null;
  eventsOffset: number;
  eventsPartial: string;
  lastEventSeq: number;
  logOffset: number;
  logPartial: string;
  logEntries: LogEntry[];
  gitCacheKey: string | null;
  gitMeta: { branch?: string; gitSha?: string; candidatePath?: string };
  reading: boolean;
  readPending: boolean;
}

export function mergeFileWatchSnapshots(
  eventSnap: RunSnapshot | null,
  statusSnap: RunSnapshot | null,
): RunSnapshot | null {
  if (!eventSnap) {
    return statusSnap;
  }
  if (!statusSnap) {
    return eventSnap;
  }
  if (eventSnap.runId !== statusSnap.runId) {
    const eventMs = Date.parse(eventSnap.updatedAt);
    const statusMs = Date.parse(statusSnap.updatedAt);
    if (Number.isFinite(statusMs) && (!Number.isFinite(eventMs) || statusMs >= eventMs)) {
      return statusSnap;
    }
    return eventSnap;
  }

  const eventSeq = eventSnap.lastEventSeq ?? 0;
  const statusSeq = statusSnap.lastEventSeq ?? 0;
  const statusAheadBySeq = statusSeq > eventSeq;
  const statusTerminalOverride =
    isTerminalPhase(statusSnap.phase) && !isTerminalPhase(eventSnap.phase) && statusSeq >= eventSeq;

  const laneNames = [...new Set([...(statusSnap.laneNames ?? []), ...(eventSnap.laneNames ?? [])])];

  if (statusAheadBySeq || statusTerminalOverride) {
    return {
      ...statusSnap,
      branch: statusSnap.branch ?? eventSnap.branch,
      gitSha: statusSnap.gitSha ?? eventSnap.gitSha,
      candidatePath: statusSnap.candidatePath ?? eventSnap.candidatePath,
      laneNames,
      completedSuites:
        statusSnap.completedSuites.length > 0
          ? statusSnap.completedSuites
          : eventSnap.completedSuites,
      recentLogs: statusSnap.recentLogs.length > 0 ? statusSnap.recentLogs : eventSnap.recentLogs,
      recentFailures:
        statusSnap.recentFailures.length > 0 ? statusSnap.recentFailures : eventSnap.recentFailures,
      alerts: statusSnap.alerts.length > 0 ? statusSnap.alerts : eventSnap.alerts,
      lastEventSeq: Math.max(eventSeq, statusSeq) || undefined,
    };
  }

  // Event stream is caught up or ahead: use event-reduced counts so live-status counts are never added twice.
  const counts = {
    ...eventSnap.counts,
    total: Math.max(eventSnap.counts.total, statusSnap.counts.total),
  };

  return {
    ...eventSnap,
    sourcePath: statusSnap.sourcePath ?? eventSnap.sourcePath,
    branch: eventSnap.branch ?? statusSnap.branch,
    gitSha: eventSnap.gitSha ?? statusSnap.gitSha,
    candidatePath: eventSnap.candidatePath ?? statusSnap.candidatePath,
    command: eventSnap.command.length > 0 ? eventSnap.command : statusSnap.command,
    pid: eventSnap.pid ?? statusSnap.pid,
    pidAlive: isTerminalPhase(eventSnap.phase) ? false : (statusSnap.pidAlive ?? eventSnap.pidAlive),
    counts,
    etaMs: eventSnap.etaMs ?? statusSnap.etaMs,
    laneNames,
    activeSuites:
      isTerminalPhase(eventSnap.phase)
        ? []
        : eventSnap.activeSuites.length > 0
          ? eventSnap.activeSuites
          : statusSnap.activeSuites,
    recentFailures:
      eventSnap.recentFailures.length > 0 ? eventSnap.recentFailures : statusSnap.recentFailures,
    alerts: eventSnap.alerts.length > 0 ? eventSnap.alerts : statusSnap.alerts,
    resourceBudget: eventSnap.resourceBudget ?? statusSnap.resourceBudget,
    idleGrace: eventSnap.idleGrace ?? statusSnap.idleGrace,
    hostMetrics: eventSnap.hostMetrics ?? statusSnap.hostMetrics,
    lastEventSeq: Math.max(eventSeq, statusSeq) || undefined,
  };
}

export interface EnvProbeSnapshot {
  dockerRunning?: boolean;
  idleGrace?: IdleGraceState;
  project?: string;
}

export function getStandardEvidenceRoots(dataDir: string): string[] {
  const home = os.homedir();
  const roots = [path.join(dataDir, 'evidence')];
  if (process.platform === 'darwin') {
    roots.unshift(
      path.join(
        home,
        'Library',
        'Application Support',
        'Project Test Environments',
        'workdata',
        'evidence',
      ),
    );
  } else {
    roots.unshift(
      path.join(home, '.local', 'share', 'project-test-environments', 'workdata', 'evidence'),
    );
  }
  return [...new Set(roots.map((dir) => path.resolve(dir)))];
}

export function parseEnvStatusOutput(stdout: string): EnvProbeSnapshot | null {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }

  // 1. Try JSON payload first
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const dockerRunning =
          typeof rec['dockerRunning'] === 'boolean'
            ? rec['dockerRunning']
            : typeof rec['running'] === 'boolean'
              ? rec['running']
              : typeof rec['containers'] === 'number'
                ? rec['containers'] > 0
                : undefined;

        const remainingSec =
          typeof rec['idleGraceRemainingSec'] === 'number'
            ? rec['idleGraceRemainingSec']
            : typeof rec['remainingSec'] === 'number'
              ? rec['remainingSec']
              : undefined;
        const totalSec =
          typeof rec['idleGraceTotalSec'] === 'number'
            ? rec['idleGraceTotalSec']
            : typeof rec['totalSec'] === 'number'
              ? rec['totalSec']
              : remainingSec;

        let idleGrace: IdleGraceState | undefined;
        if (remainingSec !== undefined && remainingSec >= 0) {
          idleGrace = {
            active: remainingSec > 0,
            remainingSec: Math.round(remainingSec),
            totalSec: Math.max(Math.round(remainingSec), Math.round(totalSec ?? remainingSec)),
            expiresAt: typeof rec['expiresAt'] === 'string' ? rec['expiresAt'] : undefined,
          };
        }
        return {
          dockerRunning,
          idleGrace,
          project: typeof rec['project'] === 'string' ? rec['project'] : undefined,
        };
      }
    } catch {
      // Fall through to text parsing
    }
  }

  // 2. Fallback key/value or human-readable output parsing
  const result: EnvProbeSnapshot = {};
  if (/docker[^\n]*running|containers?:\s*[1-9]\d*/i.test(trimmed)) {
    result.dockerRunning = true;
  } else if (/docker[^\n]*(stopped|down|not running)|containers?:\s*0\b/i.test(trimmed)) {
    result.dockerRunning = false;
  }

  const idleMatch = trimmed.match(/idle[_ -]?grace[^0-9]*(\d+)\s*(s|sec|seconds|m|min|minutes)?/i);
  if (idleMatch && idleMatch[1]) {
    const rawVal = Number(idleMatch[1]);
    const unit = (idleMatch[2] ?? 's').toLowerCase();
    const remainingSec = unit.startsWith('m') ? rawVal * 60 : rawVal;
    result.idleGrace = {
      active: remainingSec > 0,
      remainingSec,
      totalSec: Math.max(remainingSec, 1800),
    };
  }

  return result.dockerRunning !== undefined || result.idleGrace !== undefined ? result : null;
}

export class FileTelemetryWatcher {
  private readonly store: TelemetryStore;
  private readonly dataDir: string;
  private readonly includeStandardRoots: boolean;
  private readonly pollIntervalMs: number;
  private readonly envProbeIntervalMs: number;
  private readonly explicitEnvStatusCmd: string | null | undefined;

  private readonly rootDirs = new Set<string>();
  private readonly rootWatchers = new Map<string, FSWatcher>();
  private readonly watchedDirs = new Map<string, WatchedDirectoryState>();

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private envProbeTimer: ReturnType<typeof setInterval> | null = null;
  private envProbeCmd: string | null = null;
  private envProbeInFlight = false;
  private closed = false;

  constructor(options: FileWatcherOptions) {
    this.store = options.store;
    this.dataDir = options.dataDir;
    this.includeStandardRoots = options.includeStandardRoots ?? true;
    this.pollIntervalMs = options.pollIntervalMs ?? 1500;
    this.envProbeIntervalMs = options.envProbeIntervalMs ?? 15000;
    this.explicitEnvStatusCmd = options.envStatusCmd;

    for (const dir of options.watchDirs ?? []) {
      this.rootDirs.add(expandHome(dir));
    }
    for (const dir of splitEnvPaths(process.env['TESTDOMETER_WATCH_DIRS'])) {
      this.rootDirs.add(dir);
    }
    if (this.includeStandardRoots) {
      for (const dir of getStandardEvidenceRoots(this.dataDir)) {
        this.rootDirs.add(dir);
      }
    }
  }

  getWatchedDirs(): string[] {
    return [...new Set([...this.rootDirs, ...this.watchedDirs.keys()])];
  }

  async start(): Promise<void> {
    if (this.closed) {
      return;
    }

    await this.scanAllRoots();

    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.pollAll();
      }, this.pollIntervalMs);
      this.pollTimer.unref();
    }

    this.envProbeCmd = await this.resolveEnvStatusCmd();
    if (this.envProbeCmd) {
      void this.runEnvProbe();
      if (!this.envProbeTimer) {
        this.envProbeTimer = setInterval(() => {
          void this.runEnvProbe();
        }, this.envProbeIntervalMs);
        this.envProbeTimer.unref();
      }
    }
  }

  async addWatchDir(dir: string): Promise<void> {
    const resolved = expandHome(dir);
    this.rootDirs.add(resolved);
    await this.scanRoot(resolved);
  }

  async pollAll(): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.scanAllRoots();
    const tasks: Promise<void>[] = [];
    for (const state of this.watchedDirs.values()) {
      tasks.push(this.readDirectoryState(state));
    }
    await Promise.all(tasks);
  }

  async tryReleaseIdleEnv(project?: string): Promise<{ invoked: boolean; message?: string }> {
    if (!this.envProbeCmd) {
      return { invoked: false };
    }
    const args = project ? ['stop', '--project', project] : ['stop'];
    try {
      const { stdout } = await execFileAsync(this.envProbeCmd, args, {
        timeout: 2500,
        killSignal: 'SIGKILL',
        maxBuffer: 128 * 1024,
      });
      return {
        invoked: true,
        message: stdout.trim() || 'Invoked host environment idle-release helper',
      };
    } catch {
      return { invoked: false };
    }
  }

  close(): void {
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.envProbeTimer) {
      clearInterval(this.envProbeTimer);
      this.envProbeTimer = null;
    }
    for (const watcher of this.rootWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors
      }
    }
    this.rootWatchers.clear();
    for (const state of this.watchedDirs.values()) {
      try {
        state.watcher?.close();
      } catch {
        // Ignore close errors
      }
      state.watcher = null;
    }
    this.watchedDirs.clear();
  }

  private async scanAllRoots(): Promise<void> {
    const roots = [...this.rootDirs];
    await Promise.all(roots.map((root) => this.scanRoot(root)));
  }

  private async scanRoot(rootDir: string): Promise<void> {
    if (this.closed) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(rootDir, { withFileTypes: true });
    } catch {
      return;
    }

    this.attachRootWatcher(rootDir);

    const hasDirectTelemetry = entries.some(
      (entry) =>
        entry.isFile() && (entry.name === LIVE_STATUS_FILENAME || entry.name === EVENTS_FILENAME),
    );
    if (hasDirectTelemetry) {
      await this.ensureWatchedDir(rootDir);
    }

    // Dynamically inspect child directories (never hardcode private project names)
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }
      const childDir = path.join(rootDir, entry.name);
      if (this.watchedDirs.has(childDir)) {
        continue;
      }
      if (await this.dirContainsTelemetryFiles(childDir)) {
        await this.ensureWatchedDir(childDir);
      }
    }
  }

  private attachRootWatcher(rootDir: string): void {
    if (this.closed || this.rootWatchers.has(rootDir)) {
      return;
    }
    try {
      const watcher = fs.watch(rootDir, () => {
        if (!this.closed) {
          void this.scanRoot(rootDir);
        }
      });
      watcher.on('error', () => {
        watcher.close();
        this.rootWatchers.delete(rootDir);
      });
      this.rootWatchers.set(rootDir, watcher);
    } catch {
      // Fallback polling will continue handling this root.
    }
  }

  private async dirContainsTelemetryFiles(dirPath: string): Promise<boolean> {
    try {
      const entries = await fsp.readdir(dirPath);
      return entries.includes(LIVE_STATUS_FILENAME) || entries.includes(EVENTS_FILENAME);
    } catch {
      return false;
    }
  }

  private async ensureWatchedDir(dirPath: string): Promise<void> {
    if (this.closed) {
      return;
    }
    let state = this.watchedDirs.get(dirPath);
    if (!state) {
      state = {
        dirPath,
        watcher: null,
        lastStatusRaw: null,
        lastRunId: null,
        lastProject: null,
        statusSnapshot: null,
        eventSnapshot: null,
        eventsOffset: 0,
        eventsPartial: '',
        lastEventSeq: 0,
        logOffset: 0,
        logPartial: '',
        logEntries: [],
        gitCacheKey: null,
        gitMeta: {},
        reading: false,
        readPending: false,
      };
      this.watchedDirs.set(dirPath, state);
      this.store.registerSource({
        id: `file_watch:${dirPath}`,
        kind: 'file_watch',
        label: `File Watch (${path.basename(dirPath)})`,
        path: dirPath,
        active: true,
      });

      try {
        const watcher = fs.watch(dirPath, (_eventType, filename) => {
          if (this.closed) {
            return;
          }
          if (
            !filename ||
            filename === LIVE_STATUS_FILENAME ||
            filename === EVENTS_FILENAME ||
            filename === LOG_FILENAME ||
            filename === RECEIPT_FILENAME
          ) {
            void this.readDirectoryState(state!);
          }
        });
        watcher.on('error', () => {
          watcher.close();
          if (state) {
            state.watcher = null;
          }
        });
        state.watcher = watcher;
      } catch {
        // Fallback polling covers this directory cleanly.
      }
    }
    await this.readDirectoryState(state);
  }

  private async readDirectoryState(state: WatchedDirectoryState): Promise<void> {
    if (this.closed) {
      return;
    }
    if (state.reading) {
      state.readPending = true;
      return;
    }
    state.reading = true;
    try {
      do {
        state.readPending = false;
        const statusChanged = await this.readLiveStatus(state);
        const newEvents = await this.tailEventsFile(state);
        const currentMerged = mergeFileWatchSnapshots(state.eventSnapshot, state.statusSnapshot);
        const gitUpdated = currentMerged
          ? await this.enrichGitMetadata(state, currentMerged)
          : false;
        const isTerminal = currentMerged ? isTerminalPhase(currentMerged.phase) : false;
        const logResult = await this.tailLogFile(state, isTerminal);

        if (
          statusChanged ||
          newEvents.length > 0 ||
          gitUpdated ||
          logResult.lines.length > 0 ||
          logResult.truncated
        ) {
          const mergedBase = mergeFileWatchSnapshots(state.eventSnapshot, state.statusSnapshot);
          if (mergedBase) {
            const recentLogs =
              state.logEntries.length > 0
                ? mergedBase.recentLogs.length > 0
                  ? [...mergedBase.recentLogs, ...state.logEntries].slice(-MAX_RECENT_LOGS)
                  : [...state.logEntries]
                : logResult.truncated
                  ? []
                  : mergedBase.recentLogs;

            const merged: RunSnapshot = {
              ...mergedBase,
              branch: mergedBase.branch ?? state.gitMeta.branch,
              gitSha: mergedBase.gitSha ?? state.gitMeta.gitSha,
              candidatePath: mergedBase.candidatePath ?? state.gitMeta.candidatePath,
              recentLogs,
              lastOutputAt: logResult.lastAt ?? mergedBase.lastOutputAt,
            };

            const eventsToEmit: TestEvent[] = [...newEvents];
            if (logResult.lines.length > 0) {
              const logChunkEvent: LogChunkEvent = {
                type: 'log_chunk',
                at: logResult.lastAt ?? new Date().toISOString(),
                runId: merged.runId,
                project: merged.project,
                source: merged.source,
                service: merged.service,
                framework: merged.framework,
                stream: 'stdout',
                lines: logResult.lines,
              };
              eventsToEmit.push(logChunkEvent);
            }

            this.store.upsertSnapshot(
              merged,
              eventsToEmit.length > 0 || logResult.truncated
                ? {
                    ...(eventsToEmit.length > 0 ? { events: eventsToEmit } : {}),
                    ...(logResult.truncated ? { replaceRecentLogs: true } : {}),
                  }
                : undefined,
            );
          }
        }
      } while (state.readPending && !this.closed);
    } finally {
      state.reading = false;
    }
  }

  private resetRunTailState(state: WatchedDirectoryState): void {
    state.eventsOffset = 0;
    state.eventsPartial = '';
    state.lastEventSeq = 0;
    state.eventSnapshot = null;
    state.logOffset = 0;
    state.logPartial = '';
    state.logEntries = [];
    state.gitCacheKey = null;
    state.gitMeta = {};
  }

  private async enrichGitMetadata(
    state: WatchedDirectoryState,
    snapshot: RunSnapshot,
  ): Promise<boolean> {
    const cacheKey = `${snapshot.runId}::${snapshot.candidatePath ?? ''}::${snapshot.branch ?? ''}::${snapshot.gitSha ?? ''}`;
    if (
      state.gitCacheKey === cacheKey &&
      (state.gitMeta.branch || snapshot.branch) &&
      (state.gitMeta.gitSha || snapshot.gitSha)
    ) {
      return false;
    }

    let branch = snapshot.branch ?? state.gitMeta.branch;
    let gitSha = snapshot.gitSha ?? state.gitMeta.gitSha;
    let candidatePath = snapshot.candidatePath ?? state.gitMeta.candidatePath;

    if (!gitSha || !branch || !candidatePath) {
      const receiptMeta = await readSiblingReceiptGitMeta(state.dirPath, snapshot.runId);
      if (!branch && receiptMeta.branch) {
        branch = receiptMeta.branch;
      }
      if (!gitSha && receiptMeta.gitSha) {
        gitSha = receiptMeta.gitSha;
      }
      if (!candidatePath && receiptMeta.candidatePath) {
        candidatePath = receiptMeta.candidatePath;
      }
    }

    if (!branch || !gitSha) {
      const explicitCandidates: string[] = [];
      if (candidatePath) {
        explicitCandidates.push(expandHome(candidatePath));
      }
      explicitCandidates.push(state.dirPath);

      for (const dirCandidate of explicitCandidates) {
        const headInfo = await readGitHeadInfo(dirCandidate);
        if (headInfo) {
          if (!branch && headInfo.branch) {
            branch = headInfo.branch;
          }
          if (!gitSha && headInfo.gitSha) {
            gitSha = headInfo.gitSha;
          }
          if (branch && gitSha) {
            break;
          }
        }
      }
    }

    if ((!branch || !gitSha) && this.includeStandardRoots && snapshot.project) {
      const projectDir = await findProjectDirInStandardProjects(snapshot.project);
      if (projectDir) {
        const headInfo = await readGitHeadInfo(projectDir);
        if (headInfo) {
          const shaMatchesOrMissing =
            !gitSha ||
            !headInfo.gitSha ||
            headInfo.gitSha.startsWith(gitSha) ||
            gitSha.startsWith(headInfo.gitSha);
          if (!gitSha && headInfo.gitSha) {
            gitSha = headInfo.gitSha;
          }
          if (!branch && headInfo.branch && shaMatchesOrMissing) {
            branch = headInfo.branch;
          }
        }
      }
    }

    const changed =
      branch !== state.gitMeta.branch ||
      gitSha !== state.gitMeta.gitSha ||
      candidatePath !== state.gitMeta.candidatePath;

    state.gitMeta = { branch, gitSha, candidatePath };
    state.gitCacheKey = cacheKey;
    return changed;
  }

  private async tailLogFile(
    state: WatchedDirectoryState,
    flushPartial: boolean,
  ): Promise<{ lines: string[]; truncated: boolean; lastAt?: string }> {
    const logPath = path.join(state.dirPath, LOG_FILENAME);
    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(logPath);
    } catch {
      return { lines: [], truncated: false };
    }
    if (!stat.isFile()) {
      return { lines: [], truncated: false };
    }

    let truncated = false;
    if (stat.size < state.logOffset) {
      state.logOffset = 0;
      state.logPartial = '';
      state.logEntries = [];
      truncated = true;
    }

    let chunkText = '';
    if (stat.size > state.logOffset) {
      let readFrom = state.logOffset;
      let skipFirstLine = false;
      if (stat.size - readFrom > MAX_LOG_TAIL_READ_BYTES) {
        readFrom = stat.size - MAX_LOG_TAIL_READ_BYTES;
        skipFirstLine = true;
        state.logPartial = '';
      }
      const bytesToRead = stat.size - readFrom;
      const handle = await fsp.open(logPath, 'r');
      try {
        const fdStat = await handle.stat();
        if (!fdStat.isFile()) {
          return { lines: [], truncated: false };
        }
        const buffer = Buffer.alloc(bytesToRead);
        const { bytesRead } = await handle.read(buffer, 0, bytesToRead, readFrom);
        state.logOffset = readFrom + bytesRead;
        chunkText = buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
      if (skipFirstLine) {
        const firstNewline = chunkText.indexOf('\n');
        chunkText = firstNewline >= 0 ? chunkText.slice(firstNewline + 1) : '';
      }
    }

    if (!chunkText && !(flushPartial && state.logPartial.trim().length > 0)) {
      return { lines: [], truncated };
    }

    const combined = state.logPartial + chunkText;
    const rawLines = combined.split('\n');
    if (combined.endsWith('\n') || flushPartial) {
      state.logPartial = '';
    } else {
      state.logPartial = rawLines.pop() ?? '';
    }

    const cleanedLines: string[] = [];
    for (const rawLine of rawLines) {
      const cleaned = cleanLogLine(rawLine);
      if (cleaned !== null) {
        cleanedLines.push(cleaned);
      }
    }

    if (cleanedLines.length === 0) {
      return { lines: [], truncated };
    }

    const boundedLines =
      cleanedLines.length > MAX_RECENT_LOGS
        ? cleanedLines.slice(cleanedLines.length - MAX_RECENT_LOGS)
        : cleanedLines;

    const now = new Date().toISOString();
    const newEntries: LogEntry[] = boundedLines.map((line) => ({
      at: now,
      stream: 'stdout',
      line,
    }));
    const combinedEntries = [...state.logEntries, ...newEntries];
    state.logEntries =
      combinedEntries.length > MAX_RECENT_LOGS
        ? combinedEntries.slice(combinedEntries.length - MAX_RECENT_LOGS)
        : combinedEntries;

    return {
      lines: boundedLines,
      truncated,
      lastAt: now,
    };
  }

  private async readLiveStatus(state: WatchedDirectoryState): Promise<boolean> {
    const statusPath = path.join(state.dirPath, LIVE_STATUS_FILENAME);
    const raw = await readBoundedRegularFile(statusPath, MAX_STATUS_FILE_BYTES);
    if (raw === null) {
      return false;
    }
    if (!raw.trim() || raw === state.lastStatusRaw) {
      return false;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      // Mid-write partial JSON; next watch event or poll tick will catch the complete file.
      return false;
    }

    const pidFromRaw =
      typeof parsedJson === 'object' &&
      parsedJson !== null &&
      typeof (parsedJson as Record<string, unknown>)['pid'] === 'number'
        ? ((parsedJson as Record<string, unknown>)['pid'] as number)
        : undefined;
    const pidAlive = pidFromRaw !== undefined ? checkPidAlive(pidFromRaw) : undefined;
    const rawMeta = extractRawStatusMetadata(parsedJson);

    let snapshot: RunSnapshot | null = null;
    const canonical = parseRunSnapshot(parsedJson);
    if (canonical.ok) {
      snapshot = {
        ...canonical.value,
        sourcePath: state.dirPath,
        branch: canonical.value.branch ?? rawMeta.branch,
        gitSha: canonical.value.gitSha ?? rawMeta.gitSha,
        candidatePath: canonical.value.candidatePath ?? rawMeta.candidatePath,
        ...(pidAlive !== undefined ? { pidAlive } : {}),
      };
    } else {
      const normalized = normalizeStudioLiveStatus(parsedJson, {
        source: 'file_watch:studio',
        host: os.hostname(),
        sourcePath: state.dirPath,
        pidAlive,
        branch: rawMeta.branch,
        gitSha: rawMeta.gitSha,
        candidatePath: rawMeta.candidatePath,
      });
      if (normalized.ok) {
        snapshot = normalized.value;
      }
    }

    if (!snapshot) {
      return false;
    }

    state.lastStatusRaw = raw;
    if (state.lastRunId && state.lastRunId !== snapshot.runId) {
      // New run detected in same evidence folder: reset event and log tail state.
      this.resetRunTailState(state);
    }
    state.lastRunId = snapshot.runId;
    state.lastProject = snapshot.project;
    state.statusSnapshot = snapshot;
    return true;
  }

  private async tailEventsFile(state: WatchedDirectoryState): Promise<TestEvent[]> {
    const eventsPath = path.join(state.dirPath, EVENTS_FILENAME);
    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(eventsPath);
    } catch {
      return [];
    }
    if (!stat.isFile()) {
      return [];
    }

    // Handle file truncation/rotation cleanly
    if (stat.size < state.eventsOffset) {
      state.eventsOffset = 0;
      state.eventsPartial = '';
      state.lastEventSeq = 0;
      state.eventSnapshot = null;
    }
    if (stat.size === state.eventsOffset) {
      return [];
    }

    const remainingBytes = stat.size - state.eventsOffset;
    const bytesToRead = Math.min(remainingBytes, MAX_EVENTS_CHUNK_BYTES);
    const handle = await fsp.open(eventsPath, 'r');
    let chunkText: string;
    try {
      const fdStat = await handle.stat();
      if (!fdStat.isFile()) {
        return [];
      }
      const buffer = Buffer.alloc(bytesToRead);
      const { bytesRead } = await handle.read(buffer, 0, bytesToRead, state.eventsOffset);
      state.eventsOffset += bytesRead;
      chunkText = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }

    if (state.eventsOffset < stat.size) {
      state.readPending = true;
    }

    const combined = state.eventsPartial + chunkText;
    const lines = combined.split(/\r?\n/);
    // Keep last segment if it doesn't end with newline (in-progress write), bounded to prevent OOM
    const trailing = combined.endsWith('\n') ? '' : (lines.pop() ?? '');
    state.eventsPartial = trailing.length <= MAX_EVENTS_PARTIAL_BYTES ? trailing : '';

    const accepted: TestEvent[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(trimmed);
      } catch {
        continue;
      }

      let eventResult = parseTestEvent(parsedJson);
      if (!eventResult.ok) {
        eventResult = normalizeStudioEvent(parsedJson, {
          source: 'file_watch:studio',
          host: os.hostname(),
          runId: state.lastRunId ?? undefined,
          project: state.lastProject ?? path.basename(state.dirPath),
        });
      }
      if (!eventResult.ok) {
        continue;
      }

      const event = eventResult.value;
      if (state.lastRunId && event.runId !== state.lastRunId) {
        state.lastRunId = event.runId;
        state.lastProject = event.project;
        state.lastEventSeq = 0;
        state.eventSnapshot = null;
        state.logOffset = 0;
        state.logPartial = '';
        state.logEntries = [];
        state.gitCacheKey = null;
        state.gitMeta = {};
      } else {
        state.lastRunId = event.runId;
        state.lastProject = event.project;
      }

      if (event.seq !== undefined) {
        if (event.seq <= state.lastEventSeq) {
          continue;
        }
        state.lastEventSeq = event.seq;
      }

      const baseSnapshot =
        state.eventSnapshot && state.eventSnapshot.runId === event.runId
          ? state.eventSnapshot
          : createEmptyRunSnapshot({
              runId: event.runId,
              project: event.project,
              source: event.source ?? 'file_watch:studio',
              service: event.service ?? state.statusSnapshot?.service,
              framework: event.framework ?? state.statusSnapshot?.framework ?? 'generic',
              host: event.type === 'run_started' && event.host ? event.host : os.hostname(),
              startedAt: state.statusSnapshot?.startedAt ?? event.at,
              sourcePath: state.dirPath,
            });

      state.eventSnapshot = reduceRunSnapshot(baseSnapshot, event);
      accepted.push(event);
    }

    return accepted;
  }

  private async resolveEnvStatusCmd(): Promise<string | null> {
    if (this.explicitEnvStatusCmd === null) {
      return null;
    }
    const candidates = [
      this.explicitEnvStatusCmd,
      process.env['TESTDOMETER_ENV_STATUS_CMD'],
      path.join(os.homedir(), '.local', 'bin', 'studio-test-env'),
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);

    for (const candidate of candidates) {
      const resolved = expandHome(candidate);
      try {
        await fsp.access(resolved, fs.constants.X_OK);
        return resolved;
      } catch {
        // Candidate absent or not executable; keep probing quietly.
      }
    }
    return null;
  }

  private async runEnvProbe(): Promise<void> {
    if (this.closed || !this.envProbeCmd || this.envProbeInFlight) {
      return;
    }
    this.envProbeInFlight = true;
    try {
      const { stdout } = await execFileAsync(this.envProbeCmd, ['status', '--json'], {
        timeout: 2500,
        killSignal: 'SIGKILL',
        maxBuffer: 256 * 1024,
      });
      const parsed = parseEnvStatusOutput(stdout);
      if (!parsed) {
        return;
      }
      if (parsed.dockerRunning !== undefined) {
        this.store.updateHostHealth({ dockerRunning: parsed.dockerRunning });
      }
      if (parsed.idleGrace) {
        const { activeRuns } = this.store.getRuns();
        const targetRun = parsed.project
          ? activeRuns.find((run) => run.project === parsed.project)
          : activeRuns[0];
        if (targetRun && parsed.idleGrace.active) {
          this.store.ingestEvent({
            type: 'idle_grace_tick',
            at: new Date().toISOString(),
            runId: targetRun.runId,
            project: targetRun.project,
            source: targetRun.source,
            framework: targetRun.framework,
            active: parsed.idleGrace.active,
            remainingSec: parsed.idleGrace.remainingSec,
            totalSec: parsed.idleGrace.totalSec,
            expiresAt: parsed.idleGrace.expiresAt,
          });
        }
      }
    } catch {
      // Never block or spam errors if helper returns non-zero or times out.
    } finally {
      this.envProbeInFlight = false;
    }
  }
}
