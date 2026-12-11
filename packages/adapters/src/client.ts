import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  API_ROUTES,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_URL,
  ENV_DAEMON_PORT,
  ENV_DAEMON_URL,
  PROTOCOL_VERSION,
  type IngestEventRequest,
  type RunSnapshot,
  type TestEvent,
} from '@testdometer/protocol';

const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_FLUSH_INTERVAL_MS = 150;
const DEFAULT_MAX_BATCH_SIZE = 25;
const DEFAULT_MAX_BUFFERED_EVENTS = 500;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001B\[[0-9;?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g;

export interface GitContext {
  branch?: string;
  gitSha?: string;
}

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type ReporterEventPayload = DistributiveOmit<
  TestEvent,
  'at' | 'runId' | 'project' | 'source' | 'framework'
>;

export interface TestdometerClientOptions {
  daemonUrl?: string;
  timeoutMs?: number;
  flushIntervalMs?: number;
  maxBatchSize?: number;
  maxBufferedEvents?: number;
  enabled?: boolean;
  onError?: (error: Error) => void;
}

export interface HttpJsonResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

export function resolveDaemonUrl(explicitUrl?: string): string {
  const fromArg = explicitUrl?.trim();
  if (fromArg) {
    return fromArg.replace(/\/+$/, '');
  }
  const fromEnv = process.env[ENV_DAEMON_URL]?.trim();
  if (fromEnv) {
    return fromEnv.replace(/\/+$/, '');
  }
  const portEnv = process.env[ENV_DAEMON_PORT]?.trim();
  if (portEnv && /^\d+$/.test(portEnv)) {
    return `http://${DEFAULT_DAEMON_HOST}:${portEnv}`;
  }
  return DEFAULT_DAEMON_URL;
}

export function generateRunId(prefix = 'run'): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24) || 'run';
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand = randomBytes(4).toString('hex');
  return `${cleanPrefix}-${stamp}-${rand}`;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

export function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => stripAnsi(line).trimEnd())
    .filter((line) => line.length > 0);
}

export function defaultProjectName(cwd: string = process.cwd()): string {
  try {
    const pkgPath = path.join(cwd, 'package.json');
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown };
      if (typeof parsed.name === 'string' && parsed.name.trim()) {
        return parsed.name.trim();
      }
    }
  } catch {
    // Best-effort lookup only.
  }
  return path.basename(path.resolve(cwd)) || 'project';
}

export function getHostName(): string {
  try {
    return os.hostname() || 'localhost';
  } catch {
    return 'localhost';
  }
}

function findGitDir(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 10; depth++) {
    const candidate = path.join(current, '.git');
    try {
      if (existsSync(candidate)) {
        const stats = statSync(candidate);
        if (stats.isDirectory()) {
          return candidate;
        }
        if (stats.isFile()) {
          const content = readFileSync(candidate, 'utf8');
          const match = /^gitdir:\s*(.+)$/im.exec(content);
          const rawDir = match?.[1]?.trim();
          if (rawDir) {
            return path.resolve(current, rawDir);
          }
        }
      }
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

function resolveRefSha(gitDir: string, refName: string): string | undefined {
  const candidates = [gitDir];
  try {
    const commonDirFile = path.join(gitDir, 'commondir');
    if (existsSync(commonDirFile)) {
      const rel = readFileSync(commonDirFile, 'utf8').trim();
      if (rel) {
        candidates.push(path.resolve(gitDir, rel));
      }
    }
  } catch {
    // Ignore worktree commondir read errors.
  }

  for (const dir of candidates) {
    const looseRef = path.join(dir, refName);
    try {
      if (existsSync(looseRef)) {
        const sha = readFileSync(looseRef, 'utf8').trim();
        if (/^[0-9a-f]{7,40}$/i.test(sha)) {
          return sha.slice(0, 12);
        }
      }
    } catch {
      // Ignore loose ref read errors.
    }

    const packedRefs = path.join(dir, 'packed-refs');
    try {
      if (existsSync(packedRefs)) {
        const content = readFileSync(packedRefs, 'utf8');
        for (const line of content.split(/\r?\n/)) {
          if (!line || line.startsWith('#') || line.startsWith('^')) {
            continue;
          }
          const spaceIdx = line.indexOf(' ');
          if (spaceIdx > 0 && line.slice(spaceIdx + 1).trim() === refName) {
            const sha = line.slice(0, spaceIdx).trim();
            if (/^[0-9a-f]{7,40}$/i.test(sha)) {
              return sha.slice(0, 12);
            }
          }
        }
      }
    } catch {
      // Ignore packed-refs read errors.
    }
  }

  return undefined;
}

/**
 * Best-effort, fast detection of current Git branch and short SHA.
 * Reads .git metadata directly to avoid spawning subprocesses whenever possible.
 */
export function detectGitContext(cwd: string = process.cwd()): GitContext {
  const gitDir = findGitDir(cwd);
  if (gitDir) {
    try {
      const headPath = path.join(gitDir, 'HEAD');
      if (existsSync(headPath)) {
        const head = readFileSync(headPath, 'utf8').trim();
        if (head.startsWith('ref:')) {
          const refName = head.slice(4).trim();
          const branch = refName.startsWith('refs/heads/')
            ? refName.slice('refs/heads/'.length)
            : refName;
          const gitSha = resolveRefSha(gitDir, refName);
          if (branch || gitSha) {
            return { branch, gitSha };
          }
        } else if (/^[0-9a-f]{7,40}$/i.test(head)) {
          return { gitSha: head.slice(0, 12) };
        }
      }
    } catch {
      // Fall through to fast git CLI fallback.
    }
  }

  // Fallback for reftable or unusual git setups, strictly bounded by a 300ms timeout.
  try {
    const sha = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd,
      timeout: 300,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    let branch: string | undefined;
    try {
      const rawBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd,
        timeout: 300,
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
      }).trim();
      if (rawBranch && rawBranch !== 'HEAD') {
        branch = rawBranch;
      }
    } catch {
      // Detached HEAD or unavailable.
    }
    return {
      ...(branch ? { branch } : {}),
      ...(sha ? { gitSha: sha } : {}),
    };
  } catch {
    return {};
  }
}

export function httpJsonRequest<T = unknown>(
  targetUrl: string,
  options: {
    method?: 'GET' | 'POST';
    body?: unknown;
    timeoutMs?: number;
    unref?: boolean;
    onRefHandle?: (ref: () => void) => void;
  } = {},
): Promise<HttpJsonResult<T>> {
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let shouldUnref = options.unref ?? false;

  return new Promise<HttpJsonResult<T>>((resolve) => {
    let settled = false;
    let activeSocket: import('node:net').Socket | null = null;
    const finish = (result: HttpJsonResult<T>): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (guardTimer) {
        clearTimeout(guardTimer);
      }
      resolve(result);
    };

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(targetUrl);
    } catch (err) {
      finish({
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : 'Invalid URL',
      });
      return;
    }

    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const headers: Record<string, string | number> = {
      Accept: 'application/json',
      Connection: 'close',
    };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const transport = parsedUrl.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || undefined,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers,
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          let data: T | undefined;
          if (raw.length > 0) {
            try {
              data = JSON.parse(raw) as T;
            } catch {
              // Non-JSON response body.
            }
          }
          if (status >= 200 && status < 300) {
            finish({ ok: true, status, data });
          } else {
            const errMsg =
              typeof (data as { error?: unknown } | undefined)?.error === 'string'
                ? (data as { error: string }).error
                : raw || `HTTP ${status}`;
            finish({ ok: false, status, data, error: errMsg });
          }
        });
        res.on('error', (err) => {
          finish({ ok: false, status: 0, error: err.message });
        });
      },
    );

    const guardTimer = setTimeout(() => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      finish({ ok: false, status: 0, error: `Request timed out after ${timeoutMs}ms` });
    }, timeoutMs + 50);

    if (shouldUnref) {
      guardTimer.unref();
    }

    req.on('socket', (socket) => {
      activeSocket = socket;
      if (shouldUnref) {
        socket.unref();
      }
    });

    options.onRefHandle?.(() => {
      shouldUnref = false;
      if (!settled) {
        guardTimer.ref();
        activeSocket?.ref();
      }
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      finish({ ok: false, status: 0, error: `Request timed out after ${timeoutMs}ms` });
    });

    req.on('error', (err) => {
      finish({ ok: false, status: 0, error: err.message });
    });

    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

export class TestdometerClient {
  readonly daemonUrl: string;
  private readonly timeoutMs: number;
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly maxBufferedEvents: number;
  private readonly enabled: boolean;
  private readonly onError?: (error: Error) => void;

  private readonly queue: TestEvent[] = [];
  private readonly seqByRun = new Map<string, number>();
  private readonly inFlight = new Set<{ promise: Promise<void>; ref: () => void }>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: TestdometerClientOptions = {}) {
    this.daemonUrl = resolveDaemonUrl(options.daemonUrl);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE);
    this.maxBufferedEvents = Math.max(
      this.maxBatchSize,
      options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS,
    );
    this.enabled = options.enabled ?? process.env['TESTDOMETER_DISABLED'] !== '1';
    this.onError = options.onError;
  }

  emit(event: TestEvent): void {
    if (!this.enabled) {
      return;
    }
    const normalized = this.prepareEvent(event);
    if (this.queue.length >= this.maxBufferedEvents) {
      this.queue.shift();
    }
    this.queue.push(normalized);

    if (
      this.queue.length >= this.maxBatchSize ||
      normalized.type === 'run_finished' ||
      normalized.type === 'run_aborted'
    ) {
      this.triggerBackgroundFlush();
    } else {
      this.scheduleFlush();
    }
  }

  emitBatch(events: readonly TestEvent[]): void {
    if (!this.enabled || events.length === 0) {
      return;
    }
    let shouldFlushNow = false;
    for (const event of events) {
      const normalized = this.prepareEvent(event);
      if (this.queue.length >= this.maxBufferedEvents) {
        this.queue.shift();
      }
      this.queue.push(normalized);
      if (normalized.type === 'run_finished' || normalized.type === 'run_aborted') {
        shouldFlushNow = true;
      }
    }

    if (shouldFlushNow || this.queue.length >= this.maxBatchSize) {
      this.triggerBackgroundFlush();
    } else {
      this.scheduleFlush();
    }
  }

  async pushSnapshot(snapshot: RunSnapshot): Promise<boolean> {
    if (!this.enabled) {
      return false;
    }
    const result = await this.postJson(API_ROUTES.snapshots, snapshot);
    if (!result.ok) {
      this.reportError(new Error(result.error ?? `Failed to push snapshot (HTTP ${result.status})`));
    }
    return result.ok;
  }

  async flush(): Promise<void> {
    this.clearFlushTimer();
    for (const entry of this.inFlight) {
      entry.ref();
    }
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.maxBatchSize);
      await this.sendEventBatch(batch, { unref: false });
    }
    while (this.inFlight.size > 0) {
      const entries = [...this.inFlight];
      for (const entry of entries) {
        entry.ref();
      }
      await Promise.allSettled(entries.map((entry) => entry.promise));
    }
  }

  async close(): Promise<void> {
    await this.flush();
  }

  async getJson<T = unknown>(routePath: string, timeoutMs?: number): Promise<HttpJsonResult<T>> {
    return httpJsonRequest<T>(`${this.daemonUrl}${routePath}`, {
      method: 'GET',
      timeoutMs: timeoutMs ?? this.timeoutMs,
    });
  }

  async postJson<T = unknown>(
    routePath: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<HttpJsonResult<T>> {
    return httpJsonRequest<T>(`${this.daemonUrl}${routePath}`, {
      method: 'POST',
      body,
      timeoutMs: timeoutMs ?? this.timeoutMs,
    });
  }

  private prepareEvent(event: TestEvent): TestEvent {
    const prevSeq = this.seqByRun.get(event.runId) ?? 0;
    const nextSeq = event.seq !== undefined ? Math.max(prevSeq, event.seq) : prevSeq + 1;
    this.seqByRun.set(event.runId, nextSeq);
    return {
      ...event,
      schemaVersion: event.schemaVersion ?? PROTOCOL_VERSION,
      seq: nextSeq,
      at: event.at || new Date().toISOString(),
    };
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) {
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.triggerBackgroundFlush();
    }, this.flushIntervalMs);
    this.flushTimer.unref();
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private triggerBackgroundFlush(): void {
    this.clearFlushTimer();
    if (this.queue.length === 0) {
      return;
    }
    const batch = this.queue.splice(0, this.maxBatchSize);
    let refFn: () => void = () => {};
    const entry = {
      promise: Promise.resolve(),
      ref: () => refFn(),
    };
    entry.promise = this.sendEventBatch(batch, {
      unref: true,
      onRefHandle: (fn) => {
        refFn = fn;
      },
    }).finally(() => {
      this.inFlight.delete(entry);
      if (this.queue.length > 0 && this.flushTimer === null) {
        this.scheduleFlush();
      }
    });
    this.inFlight.add(entry);
  }

  private async sendEventBatch(
    batch: TestEvent[],
    requestOptions: { unref?: boolean; onRefHandle?: (ref: () => void) => void } = {},
  ): Promise<void> {
    if (batch.length === 0) {
      return;
    }
    const body: IngestEventRequest = batch.length === 1 ? batch[0]! : { events: batch };
    const result = await httpJsonRequest(`${this.daemonUrl}${API_ROUTES.events}`, {
      method: 'POST',
      body,
      timeoutMs: this.timeoutMs,
      unref: requestOptions.unref,
      onRefHandle: requestOptions.onRefHandle,
    });
    if (!result.ok) {
      this.reportError(new Error(result.error ?? `Failed to emit events (HTTP ${result.status})`));
    }
  }

  private reportError(error: Error): void {
    if (this.onError) {
      try {
        this.onError(error);
      } catch {
        // Never allow user error callback to break test runs.
      }
    }
  }
}
