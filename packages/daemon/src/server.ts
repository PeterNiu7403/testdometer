import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_ROUTES,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  parseRunSnapshot,
  parseTestEvent,
  type AbortRunRequest,
  type ApiErrorResponse,
  type ConnectTargetRequest,
  type DemoStopRequest,
  type DiscoverRequest,
  type HealthResponse,
  type IngestEventResponse,
  type IngestSnapshotResponse,
  type ProjectInspectResponse,
  type ProjectListResponse,
  type ShellHookResponse,
  type StopIdleRequest,
  type StreamEnvelope,
  type TestEvent,
} from '@testdometer/protocol';
import {
  DAEMON_VERSION,
  loadDaemonConfig,
  resolveDaemonPaths,
  type DaemonPaths,
} from './config.js';
import { DiscoveryService } from './discovery.js';
import { OnboardingError, OnboardingService } from './onboarding.js';
import {
  getShellHookStatus,
  installShellHook,
  uninstallShellHook,
  type ShellHookOptions,
} from './shell-hook.js';
import { DemoSimulator, type StartDemoOptions } from './simulator.js';
import { TelemetryStore } from './store.js';
import { FileTelemetryWatcher } from './watchers/file-watcher.js';
import { ProcessTelemetryWatcher } from './watchers/process-watcher.js';

const MAX_BODY_BYTES = 5 * 1024 * 1024;

const ALLOWED_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

const ALLOWED_LOCAL_ORIGIN_PATTERNS = [
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i,
  /^tauri:\/\/localhost$/i,
  /^https?:\/\/tauri\.localhost$/i,
];

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  watchDirs?: string[];
  includeStandardRoots?: boolean;
  pollIntervalMs?: number;
  processPollIntervalMs?: number;
  enableProcessWatcher?: boolean;
  shellHookHomeDir?: string;
  shellHookShell?: string;
  envStatusCmd?: string | null;
  sseHeartbeatMs?: number;
  hostHealthIntervalMs?: number;
  uiDistDir?: string | null;
  enableBackgroundRefresh?: boolean;
}

export function isAllowedLoopbackHost(host: string | undefined): boolean {
  if (host === undefined) {
    return true;
  }
  return ALLOWED_HOST_RE.test(host.trim());
}

export function isAllowedLocalOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return false;
  }
  return ALLOWED_LOCAL_ORIGIN_PATTERNS.some((pattern) => pattern.test(origin));
}

export function formatSseMessage(eventType: string, payload: unknown): string {
  return `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export function resolveDefaultUiDistDir(options?: {
  envUiDistDir?: string;
  envResourcesDir?: string;
  moduleDir?: string;
}): string {
  const envDir = (options?.envUiDistDir ?? process.env['TESTDOMETER_UI_DIST_DIR'])?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }

  const resourcesDir = (options?.envResourcesDir ?? process.env['TESTDOMETER_RESOURCES_DIR'])?.trim();
  if (resourcesDir) {
    for (const candidate of [
      path.resolve(resourcesDir, 'ui', 'dist'),
      path.resolve(resourcesDir, 'runtime', 'ui', 'dist'),
    ]) {
      try {
        if (fs.statSync(candidate).isDirectory()) {
          return candidate;
        }
      } catch {
        // Keep checking fallback paths
      }
    }
  }

  const baseDir = options?.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));
  // 1. Standalone bundled .app layout:
  //    Contents/Resources/resources/runtime/daemon/cli.mjs -> ../ui/dist
  const siblingUiDist = path.resolve(baseDir, '..', 'ui', 'dist');
  try {
    if (fs.statSync(siblingUiDist).isDirectory()) {
      return siblingUiDist;
    }
  } catch {
    // Fall through to monorepo layout
  }

  // 2. Monorepo layout: packages/daemon/dist/server.js -> packages/ui/dist
  return path.resolve(baseDir, '../../ui/dist');
}

function defaultUiDistDir(): string {
  return resolveDefaultUiDistDir();
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  statusCode: number,
  error: string,
  extra?: { code?: string; path?: string },
): void {
  const body: ApiErrorResponse = {
    ok: false,
    error,
    ...(extra?.code ? { code: extra.code } : {}),
    ...(extra?.path ? { path: extra.path } : {}),
  };
  sendJson(res, statusCode, body);
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds maximum allowed size');
  }
}

class UnsupportedMediaTypeError extends Error {
  constructor(message = 'Unsupported Content-Type: expected application/json') {
    super(message);
  }
}

function getRequestMediaType(req: IncomingMessage): string {
  const raw = req.headers['content-type'];
  if (typeof raw !== 'string') {
    return '';
  }
  return (raw.split(';')[0] ?? '').trim().toLowerCase();
}

function isAllowedMutatingMediaType(mediaType: string, allowNdjson: boolean): boolean {
  if (mediaType === 'application/json') {
    return true;
  }
  if (allowNdjson && (mediaType === 'application/x-ndjson' || mediaType === 'application/ndjson')) {
    return true;
  }
  return false;
}

async function readBodyText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readOptionalJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readBodyText(req)).trim();
  if (!raw) {
    return {};
  }
  const mediaType = getRequestMediaType(req);
  if (!isAllowedMutatingMediaType(mediaType, false)) {
    throw new UnsupportedMediaTypeError();
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SyntaxError('Expected JSON object body');
  }
  return parsed as Record<string, unknown>;
}

export class DaemonServer {
  readonly paths: DaemonPaths;
  readonly store: TelemetryStore;
  readonly watcher: FileTelemetryWatcher;
  readonly processWatcher: ProcessTelemetryWatcher;
  readonly discovery: DiscoveryService;
  readonly onboarding: OnboardingService;
  readonly simulator: DemoSimulator;

  private readonly host: string;
  private readonly requestedPort: number;
  private readonly sseHeartbeatMs: number;
  private readonly hostHealthIntervalMs: number;
  private readonly uiDistDir: string | null;
  private readonly enableProcessWatcher: boolean;
  private readonly shellHookHomeDir?: string;
  private readonly shellHookShell?: string;

  private server: http.Server | null = null;
  private boundPort: number;
  private readonly sseClients = new Set<ServerResponse>();
  private unsubscribeStore: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private hostHealthTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  constructor(options: DaemonServerOptions = {}) {
    this.host = options.host ?? process.env['TESTDOMETER_HOST'] ?? DEFAULT_DAEMON_HOST;
    const envPortRaw = process.env['TESTDOMETER_PORT'];
    const envPort = envPortRaw !== undefined ? Number(envPortRaw) : undefined;
    this.requestedPort =
      options.port !== undefined
        ? options.port
        : envPort !== undefined && Number.isInteger(envPort) && envPort >= 0
          ? envPort
          : DEFAULT_DAEMON_PORT;
    this.boundPort = this.requestedPort;
    this.sseHeartbeatMs = options.sseHeartbeatMs ?? 15000;
    this.hostHealthIntervalMs = Math.max(50, options.hostHealthIntervalMs ?? 2000);
    this.uiDistDir = options.uiDistDir === undefined ? defaultUiDistDir() : options.uiDistDir;
    this.enableProcessWatcher = options.enableProcessWatcher ?? true;
    this.shellHookHomeDir = options.shellHookHomeDir;
    this.shellHookShell = options.shellHookShell;

    this.paths = resolveDaemonPaths(options.dataDir);
    this.store = new TelemetryStore({
      historyPath: this.paths.historyPath,
      enableBackgroundRefresh: options.enableBackgroundRefresh ?? true,
    });
    this.watcher = new FileTelemetryWatcher({
      store: this.store,
      dataDir: this.paths.dataDir,
      watchDirs: options.watchDirs,
      includeStandardRoots: options.includeStandardRoots ?? true,
      pollIntervalMs: options.pollIntervalMs,
      envStatusCmd: options.envStatusCmd,
    });
    this.discovery = new DiscoveryService({
      store: this.store,
      watcher: this.watcher,
      configPath: this.paths.configPath,
      daemonUrlProvider: () => this.url,
    });
    this.processWatcher = new ProcessTelemetryWatcher({
      store: this.store,
      pollIntervalMs: options.processPollIntervalMs,
      getExcludedPids: () => this.onboarding.getManagedPids(),
      onOverviewChanged: () => {
        this.broadcastEnvelope({
          type: 'overview',
          data: this.store.getOverview(this.url, DAEMON_VERSION),
        });
      },
    });
    this.onboarding = new OnboardingService({
      store: this.store,
      watcher: this.watcher,
      dataDir: this.paths.dataDir,
      projectsPath: this.paths.projectsPath,
      daemonUrlProvider: () => this.url,
      onProjectsChanged: (projects) => {
        this.processWatcher.setProjects(projects);
      },
      onOverviewChanged: () => {
        this.broadcastEnvelope({
          type: 'overview',
          data: this.store.getOverview(this.url, DAEMON_VERSION),
        });
      },
    });
    this.simulator = new DemoSimulator(this.store);
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  getActiveSseClientCount(): number {
    return this.sseClients.size;
  }

  isHostHealthTickerActive(): boolean {
    return this.hostHealthTimer !== null;
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.started) {
      return { host: this.host, port: this.boundPort, url: this.url };
    }

    await this.store.init();

    // Load persisted watch dirs and onboarded projects before starting file watcher
    const config = await loadDaemonConfig(this.paths.configPath);
    for (const dir of config.watchDirs) {
      await this.watcher.addWatchDir(dir);
    }
    await this.onboarding.init();
    this.processWatcher.setProjects(this.onboarding.listProjects());

    // Read-only shell hook status hydration (never auto-installs on boot)
    const hookStatus = await getShellHookStatus(this.getShellHookOptions()).catch(() => undefined);
    if (hookStatus) {
      this.store.setShellHookStatus(hookStatus);
    }

    await this.watcher.start();
    if (this.enableProcessWatcher) {
      this.processWatcher.start();
    }

    this.unsubscribeStore = this.store.subscribe((envelope) => {
      this.broadcastEnvelope(envelope);
    });

    this.heartbeatTimer = setInterval(() => {
      this.broadcastRaw(formatSseMessage('ping', { at: new Date().toISOString() }));
    }, this.sseHeartbeatMs);
    this.heartbeatTimer.unref();

    const server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent && !res.writableEnded) {
          const message = err instanceof Error ? err.message : 'Internal daemon error';
          sendError(res, 500, message, { code: 'INTERNAL_ERROR' });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.host, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });

    this.started = true;
    return { host: this.host, port: this.boundPort, url: this.url };
  }

  async close(): Promise<void> {
    this.started = false;
    this.processWatcher.stop();
    this.onboarding.close();
    this.simulator.stopAll();
    this.watcher.close();

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.stopHostHealthTicker();
    if (this.unsubscribeStore) {
      this.unsubscribeStore();
      this.unsubscribeStore = null;
    }

    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already-closed clients
      }
    }
    this.sseClients.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }

    await this.store.close();
  }

  private getShellHookOptions(): ShellHookOptions {
    return {
      homeDir: this.shellHookHomeDir,
      dataDir: this.paths.dataDir,
      projectsPath: this.paths.projectsPath,
      shellEnv: this.shellHookShell,
      daemonUrl: this.url,
    };
  }

  private startHostHealthTicker(): void {
    if (this.hostHealthTimer || !this.server) {
      return;
    }
    this.hostHealthTimer = setInterval(() => {
      if (this.sseClients.size === 0 || !this.server) {
        this.stopHostHealthTicker();
        return;
      }
      void this.store.refreshHostHealthAsync();
    }, this.hostHealthIntervalMs);
    this.hostHealthTimer.unref();
  }

  private stopHostHealthTicker(): void {
    if (this.hostHealthTimer) {
      clearInterval(this.hostHealthTimer);
      this.hostHealthTimer = null;
    }
  }

  private syncHostHealthTicker(): void {
    if (this.sseClients.size > 0 && this.server) {
      this.startHostHealthTicker();
    } else {
      this.stopHostHealthTicker();
    }
  }

  private broadcastEnvelope(envelope: StreamEnvelope): void {
    this.broadcastRaw(formatSseMessage(envelope.type, envelope.data));
  }

  private broadcastRaw(frame: string): void {
    let removed = false;
    for (const client of this.sseClients) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        removed = true;
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
        removed = true;
      }
    }
    if (removed && this.sseClients.size === 0) {
      this.stopHostHealthTicker();
    }
  }

  private applyCors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && isAllowedLocalOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Last-Event-ID');
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 1. DNS Rebinding protection: strictly validate Host header when present
    const rawHost = req.headers.host;
    if (!isAllowedLoopbackHost(rawHost)) {
      sendError(res, 403, 'Forbidden Host header', { code: 'FORBIDDEN_HOST' });
      return;
    }

    // 2. Cross-origin CSRF protection: reject cross-site Fetch metadata and non-local Origins
    const rawSecFetchSite = req.headers['sec-fetch-site'];
    const secFetchSite =
      typeof rawSecFetchSite === 'string' ? rawSecFetchSite.trim().toLowerCase() : undefined;
    const rawOrigin = req.headers.origin;
    const origin = typeof rawOrigin === 'string' ? rawOrigin.trim() : undefined;
    if (secFetchSite === 'cross-site' || (origin && !isAllowedLocalOrigin(origin))) {
      sendError(res, 403, 'Cross-origin request forbidden', { code: 'FORBIDDEN_ORIGIN' });
      return;
    }

    this.applyCors(req, res);

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', this.url);
    } catch {
      sendError(res, 400, 'Malformed request URL', { code: 'INVALID_URL' });
      return;
    }
    const pathname = parsedUrl.pathname;

    try {
      // API routes
      if (pathname.startsWith('/api/')) {
        await this.handleApiRoute(method, pathname, parsedUrl, req, res);
        return;
      }

      // Static UI serving (GET / HEAD only)
      if (method === 'GET' || method === 'HEAD') {
        await this.serveStaticUi(req.url ?? '/', pathname, method, res);
        return;
      }

      sendError(res, 405, `Method ${method} not allowed`);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendError(res, 413, err.message, { code: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      if (err instanceof UnsupportedMediaTypeError) {
        sendError(res, 415, err.message, { code: 'UNSUPPORTED_MEDIA_TYPE' });
        return;
      }
      if (err instanceof OnboardingError) {
        sendError(res, err.statusCode, err.message, {
          code: err.code,
          path: err.fieldPath,
        });
        return;
      }
      if (err instanceof SyntaxError) {
        sendError(res, 400, `Invalid JSON: ${err.message}`, { code: 'INVALID_JSON' });
        return;
      }
      const message = err instanceof Error ? err.message : 'Internal daemon error';
      sendError(res, 500, message, { code: 'INTERNAL_ERROR' });
    }
  }

  private async handleApiRoute(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (method === 'POST' || method === 'DELETE') {
      const mediaType = getRequestMediaType(req);
      const allowNdjson = pathname === API_ROUTES.events;
      if (mediaType && !isAllowedMutatingMediaType(mediaType, allowNdjson)) {
        sendError(
          res,
          415,
          allowNdjson
            ? 'Unsupported Content-Type: expected application/json or application/x-ndjson'
            : 'Unsupported Content-Type: expected application/json',
          { code: 'UNSUPPORTED_MEDIA_TYPE' },
        );
        return;
      }
    }

    if (method === 'GET' && pathname === API_ROUTES.health) {
      const { activeRuns } = this.store.getRuns();
      const response: HealthResponse = {
        ok: true,
        version: DAEMON_VERSION,
        uptimeSec: this.store.getUptimeSec(),
        activeRuns: activeRuns.length,
      };
      sendJson(res, 200, response);
      return;
    }

    if (method === 'GET' && pathname === API_ROUTES.overview) {
      sendJson(res, 200, this.store.getOverview(this.url, DAEMON_VERSION));
      return;
    }

    if (method === 'GET' && pathname === API_ROUTES.runs) {
      sendJson(res, 200, this.store.getRuns());
      return;
    }

    if (method === 'GET' && pathname.startsWith(`${API_ROUTES.runs}/`)) {
      const encodedId = pathname.slice(`${API_ROUTES.runs}/`.length);
      if (encodedId && !encodedId.includes('/')) {
        let runId: string;
        try {
          runId = decodeURIComponent(encodedId);
        } catch {
          sendError(res, 400, 'Malformed runId encoding', { code: 'INVALID_RUN_ID' });
          return;
        }
        const detail = this.store.getRunDetail(runId);
        if (!detail) {
          sendError(res, 404, `Run not found: ${runId}`, { code: 'NOT_FOUND' });
          return;
        }
        sendJson(res, 200, detail);
        return;
      }
    }

    if (method === 'POST' && pathname === API_ROUTES.events) {
      await this.handleIngestEvents(req, res);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.snapshots) {
      await this.handleIngestSnapshot(req, res);
      return;
    }

    if (method === 'GET' && pathname === API_ROUTES.stream) {
      this.handleSseStream(req, res);
      return;
    }

    if (method === 'GET' && pathname === API_ROUTES.discover) {
      const rootsParam = url.searchParams.get('roots');
      const maxDepthParam = url.searchParams.get('maxDepth');
      if (rootsParam || maxDepthParam || !this.discovery.getLastResponse()) {
        const roots = rootsParam
          ? rootsParam
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const maxDepth = maxDepthParam ? Number(maxDepthParam) : undefined;
        const result = await this.discovery.discover({
          roots,
          maxDepth: maxDepth !== undefined && Number.isFinite(maxDepth) ? maxDepth : undefined,
        });
        sendJson(res, 200, result);
      } else {
        sendJson(res, 200, this.discovery.getLastResponse());
      }
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.discover) {
      const body = await readOptionalJsonBody(req);
      const request: DiscoverRequest = {
        roots: Array.isArray(body['roots'])
          ? body['roots'].filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
          : undefined,
        maxDepth:
          typeof body['maxDepth'] === 'number' && Number.isFinite(body['maxDepth'])
            ? body['maxDepth']
            : undefined,
      };
      const result = await this.discovery.discover(request);
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.discoverConnect) {
      const body = await readOptionalJsonBody(req);
      if (typeof body['targetId'] !== 'string' || !body['targetId'].trim()) {
        sendError(res, 400, 'Expected non-empty targetId', {
          code: 'VALIDATION_ERROR',
          path: 'targetId',
        });
        return;
      }
      const mode =
        body['mode'] === 'auto_watch' || body['mode'] === 'cli_wrap' || body['mode'] === 'mcp'
          ? body['mode']
          : undefined;
      const reqPayload: ConnectTargetRequest = {
        targetId: body['targetId'].trim(),
        mode,
      };
      const connected = await this.discovery.connectTarget(reqPayload);
      if (!connected) {
        sendError(res, 404, `Target not found: ${reqPayload.targetId}`, { code: 'NOT_FOUND' });
        return;
      }
      sendJson(res, 200, connected);
      return;
    }

    if (method === 'GET' && pathname === API_ROUTES.projects) {
      const response: ProjectListResponse = {
        projects: this.onboarding.listProjects(),
      };
      sendJson(res, 200, response);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.projectInspect) {
      const body = await readOptionalJsonBody(req);
      if (typeof body['path'] !== 'string' || !body['path'].trim()) {
        sendError(res, 400, 'Expected non-empty path', {
          code: 'VALIDATION_ERROR',
          path: 'path',
        });
        return;
      }
      const inspection = await this.onboarding.inspectProjectFolder(body['path']);
      const response: ProjectInspectResponse = {
        ok: true,
        inspection,
      };
      sendJson(res, 200, response);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.projectOnboard) {
      const body = await readOptionalJsonBody(req);
      if (typeof body['path'] !== 'string' || !body['path'].trim()) {
        sendError(res, 400, 'Expected non-empty path', {
          code: 'VALIDATION_ERROR',
          path: 'path',
        });
        return;
      }
      const result = await this.onboarding.onboardProjectFolder(body['path']);
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname.startsWith(`${API_ROUTES.projects}/`) && pathname.endsWith('/run')) {
      const encodedId = pathname.slice(`${API_ROUTES.projects}/`.length, -'/run'.length);
      if (encodedId && !encodedId.includes('/')) {
        let projectId: string;
        try {
          projectId = decodeURIComponent(encodedId);
        } catch {
          sendError(res, 400, 'Malformed projectId encoding', { code: 'INVALID_PROJECT_ID' });
          return;
        }
        const body = await readOptionalJsonBody(req);
        const presetId =
          typeof body['presetId'] === 'string' && body['presetId'].trim()
            ? body['presetId'].trim()
            : undefined;
        const result = await this.onboarding.runProjectPreset(projectId, presetId);
        sendJson(res, 200, result);
        return;
      }
    }

    if (method === 'DELETE' && pathname.startsWith(`${API_ROUTES.projects}/`)) {
      const encodedId = pathname.slice(`${API_ROUTES.projects}/`.length);
      if (encodedId && !encodedId.includes('/')) {
        let projectId: string;
        try {
          projectId = decodeURIComponent(encodedId);
        } catch {
          sendError(res, 400, 'Malformed projectId encoding', { code: 'INVALID_PROJECT_ID' });
          return;
        }
        const removed = await this.onboarding.removeProject(projectId);
        if (!removed) {
          sendError(res, 404, `Project not found: ${projectId}`, { code: 'NOT_FOUND' });
          return;
        }
        sendJson(res, 200, removed);
        return;
      }
    }

    if (method === 'GET' && pathname === API_ROUTES.shellHookStatus) {
      const hook = await getShellHookStatus(this.getShellHookOptions());
      this.store.setShellHookStatus(hook);
      const response: ShellHookResponse = { ok: true, hook };
      sendJson(res, 200, response);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.shellHookInstall) {
      const hook = await installShellHook(this.getShellHookOptions());
      this.store.setShellHookStatus(hook);
      this.broadcastEnvelope({
        type: 'overview',
        data: this.store.getOverview(this.url, DAEMON_VERSION),
      });
      const response: ShellHookResponse = { ok: true, hook };
      sendJson(res, 200, response);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.shellHookUninstall) {
      const hook = await uninstallShellHook(this.getShellHookOptions());
      this.store.setShellHookStatus(hook);
      this.broadcastEnvelope({
        type: 'overview',
        data: this.store.getOverview(this.url, DAEMON_VERSION),
      });
      const response: ShellHookResponse = { ok: true, hook };
      sendJson(res, 200, response);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.demoStart) {
      const body = await readOptionalJsonBody(req);
      const demoOpts: StartDemoOptions = {
        scenario: typeof body['scenario'] === 'string' ? (body['scenario'] as StartDemoOptions['scenario']) : undefined,
        laneCount:
          typeof body['laneCount'] === 'number' && Number.isFinite(body['laneCount'])
            ? body['laneCount']
            : undefined,
        suiteCount:
          typeof body['suiteCount'] === 'number' && Number.isFinite(body['suiteCount'])
            ? body['suiteCount']
            : undefined,
        tickScale:
          typeof body['tickScale'] === 'number' && Number.isFinite(body['tickScale'])
            ? body['tickScale']
            : undefined,
      };
      const result = this.simulator.startDemo(demoOpts);
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.demoStop) {
      const body = await readOptionalJsonBody(req);
      const stopReq: DemoStopRequest = {
        runId: typeof body['runId'] === 'string' && body['runId'].trim() ? body['runId'].trim() : undefined,
      };
      const result = this.simulator.stopDemo(stopReq.runId);
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.actionStopIdle) {
      const body = await readOptionalJsonBody(req);
      const stopReq: StopIdleRequest = {
        runId: typeof body['runId'] === 'string' && body['runId'].trim() ? body['runId'].trim() : undefined,
        project:
          typeof body['project'] === 'string' && body['project'].trim() ? body['project'].trim() : undefined,
      };
      const result = this.store.stopIdleGrace(stopReq);
      // Optionally release host test environment if an env helper exists (non-blocking best effort)
      const envResult = await this.watcher.tryReleaseIdleEnv(stopReq.project);
      if (envResult.invoked && result.stopped === 0) {
        sendJson(res, 200, {
          ok: true,
          stopped: 1,
          message: envResult.message ?? 'Released host idle stack',
        });
        return;
      }
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.actionAbortRun) {
      const body = await readOptionalJsonBody(req);
      if (typeof body['runId'] !== 'string' || !body['runId'].trim()) {
        sendError(res, 400, 'Expected non-empty runId', {
          code: 'VALIDATION_ERROR',
          path: 'runId',
        });
        return;
      }
      const abortReq: AbortRunRequest = {
        runId: body['runId'].trim(),
        reason: typeof body['reason'] === 'string' && body['reason'].trim() ? body['reason'].trim() : undefined,
      };
      if (this.simulator.isDemoRun(abortReq.runId)) {
        this.simulator.stopDemo(abortReq.runId);
        sendJson(res, 200, {
          ok: true,
          runId: abortReq.runId,
          aborted: true,
          message: `Aborted demo run ${abortReq.runId}`,
        });
        return;
      }
      const existingRun = this.store.getRun(abortReq.runId);
      const terminatedManaged = this.onboarding.abortManagedRun(abortReq.runId, existingRun);
      const result = this.store.abortRun(abortReq.runId, abortReq.reason);
      if (terminatedManaged && !result.aborted) {
        sendJson(res, 200, {
          ok: true,
          runId: abortReq.runId,
          aborted: true,
          message: `Terminated managed run process for ${abortReq.runId}`,
        });
        return;
      }
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.actionClearRuns) {
      const result = await this.store.clearCompletedRuns();
      this.broadcastEnvelope({
        type: 'overview',
        data: this.store.getOverview(this.url, DAEMON_VERSION),
      });
      sendJson(res, 200, result);
      return;
    }

    sendError(res, 404, `Route not found: ${method} ${pathname}`, { code: 'NOT_FOUND' });
  }

  private async handleIngestEvents(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawText = (await readBodyText(req)).trim();
    if (!rawText) {
      sendError(res, 400, 'Empty request body', { code: 'EMPTY_BODY' });
      return;
    }

    const mediaType = getRequestMediaType(req);
    if (!isAllowedMutatingMediaType(mediaType, true)) {
      throw new UnsupportedMediaTypeError(
        'Unsupported Content-Type: expected application/json or application/x-ndjson',
      );
    }

    const contentType = (req.headers['content-type'] ?? '').toLowerCase();
    const rawItems: unknown[] = [];

    if (contentType.includes('ndjson') || contentType.includes('x-ndjson')) {
      for (const line of rawText.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        rawItems.push(JSON.parse(trimmed));
      }
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch (err) {
        // Fallback: accept newline-delimited JSON even if Content-Type header was omitted
        const lines = rawText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        if (lines.length > 1) {
          for (const line of lines) {
            rawItems.push(JSON.parse(line));
          }
          parsed = undefined;
        } else {
          throw err;
        }
      }

      if (parsed !== undefined) {
        if (Array.isArray(parsed)) {
          rawItems.push(...parsed);
        } else if (
          typeof parsed === 'object' &&
          parsed !== null &&
          Array.isArray((parsed as Record<string, unknown>)['events'])
        ) {
          rawItems.push(...((parsed as Record<string, unknown>)['events'] as unknown[]));
        } else {
          rawItems.push(parsed);
        }
      }
    }

    if (rawItems.length === 0) {
      sendError(res, 400, 'No events provided', { code: 'EMPTY_EVENTS' });
      return;
    }

    const validated: TestEvent[] = [];
    for (let i = 0; i < rawItems.length; i++) {
      const parsed = parseTestEvent(rawItems[i]);
      if (!parsed.ok) {
        sendError(res, 400, parsed.error, {
          code: 'VALIDATION_ERROR',
          path: rawItems.length > 1 ? `events[${i}]${parsed.path ? `.${parsed.path}` : ''}` : parsed.path,
        });
        return;
      }
      validated.push(parsed.value);
    }

    const runIds = new Set<string>();
    for (const event of validated) {
      this.store.ingestEvent(event);
      runIds.add(event.runId);
    }

    const response: IngestEventResponse = {
      ok: true,
      accepted: validated.length,
      runIds: [...runIds],
    };
    sendJson(res, 200, response);
  }

  private async handleIngestSnapshot(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawText = (await readBodyText(req)).trim();
    if (!rawText) {
      sendError(res, 400, 'Empty request body', { code: 'EMPTY_BODY' });
      return;
    }
    const mediaType = getRequestMediaType(req);
    if (!isAllowedMutatingMediaType(mediaType, false)) {
      throw new UnsupportedMediaTypeError();
    }
    const parsedJson: unknown = JSON.parse(rawText);
    const parsed = parseRunSnapshot(parsedJson);
    if (!parsed.ok) {
      sendError(res, 400, parsed.error, {
        code: 'VALIDATION_ERROR',
        path: parsed.path,
      });
      return;
    }

    this.store.upsertSnapshot(parsed.value);
    const response: IngestSnapshotResponse = {
      ok: true,
      runId: parsed.value.runId,
    };
    sendJson(res, 200, response);
  }

  private handleSseStream(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    this.sseClients.add(res);
    this.syncHostHealthTicker();

    // Refresh host health sample and send immediate initial overview snapshot on connect
    this.store.sampleHostHealth();
    const overview = this.store.getOverview(this.url, DAEMON_VERSION);
    res.write(formatSseMessage('overview', overview));

    const cleanup = () => {
      this.sseClients.delete(res);
      this.syncHostHealthTicker();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  private async serveStaticUi(
    rawUrl: string,
    pathname: string,
    method: string,
    res: ServerResponse,
  ): Promise<void> {
    const rawPathOnly = rawUrl.split('?')[0] ?? '/';
    if (/(^|[\\/])(\.\.|%2e%2e|%2e\.|\.%2e)([\\/]|$)/i.test(rawPathOnly) || rawPathOnly.includes('\\')) {
      sendError(res, 403, 'Forbidden path');
      return;
    }

    if (!this.uiDistDir) {
      this.sendFallbackDashboardNotice(res, method);
      return;
    }

    const rootDir = path.resolve(this.uiDistDir);
    let realRootDir: string;
    try {
      realRootDir = await fsp.realpath(rootDir);
    } catch {
      const hasExtension = path.extname(pathname).length > 0;
      if (!hasExtension) {
        this.sendFallbackDashboardNotice(res, method);
        return;
      }
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Not Found');
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      sendError(res, 400, 'Malformed URL path');
      return;
    }

    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      sendError(res, 400, 'Invalid path');
      return;
    }

    const relativePath = decodedPath.replace(/^\/+/, '');
    const candidatePath = path.resolve(rootDir, relativePath || 'index.html');

    // Prevent directory traversal outside uiDistDir
    if (candidatePath !== rootDir && !candidatePath.startsWith(`${rootDir}${path.sep}`)) {
      sendError(res, 403, 'Forbidden path');
      return;
    }

    const served = await this.trySendStaticFile(candidatePath, realRootDir, method, res);
    if (served === 'served') {
      return;
    }
    if (served === 'forbidden') {
      sendError(res, 403, 'Forbidden path', { code: 'FORBIDDEN_PATH' });
      return;
    }

    // SPA fallback to index.html for routes without a concrete missing asset extension
    const hasExtension = path.extname(relativePath).length > 0;
    if (!hasExtension) {
      const indexPath = path.join(rootDir, 'index.html');
      const servedIndex = await this.trySendStaticFile(indexPath, realRootDir, method, res);
      if (servedIndex === 'served') {
        return;
      }
      if (servedIndex === 'forbidden') {
        sendError(res, 403, 'Forbidden path', { code: 'FORBIDDEN_PATH' });
        return;
      }
      this.sendFallbackDashboardNotice(res, method);
      return;
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
  }

  private async trySendStaticFile(
    filePath: string,
    realRootDir: string,
    method: string,
    res: ServerResponse,
  ): Promise<'served' | 'not_found' | 'forbidden'> {
    try {
      const realFilePath = await fsp.realpath(filePath);
      if (realFilePath !== realRootDir && !realFilePath.startsWith(`${realRootDir}${path.sep}`)) {
        return 'forbidden';
      }
      const stat = await fsp.stat(realFilePath);
      if (!stat.isFile()) {
        return 'not_found';
      }
      const ext = path.extname(realFilePath).toLowerCase();
      const mimeType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const relFromRoot = path.relative(realRootDir, realFilePath).replace(/\\/g, '/');
      res.statusCode = 200;
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Length', stat.size);
      if (ext === '.html') {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (relFromRoot.startsWith('assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
      if (method === 'HEAD') {
        res.end();
        return 'served';
      }
      const content = await fsp.readFile(realFilePath);
      res.end(content);
      return 'served';
    } catch {
      return 'not_found';
    }
  }

  private sendFallbackDashboardNotice(res: ServerResponse, method: string): void {
    const html = [
      '<!doctype html>',
      '<html lang="en"><head><meta charset="utf-8"><title>Testdometer Daemon</title></head>',
      '<body style="font-family:system-ui,sans-serif;background:#090b0e;color:#e5e7eb;padding:32px">',
      '<h1>Testdometer Daemon Online</h1>',
      `<p>API ready at <code>${this.url}/api/v1/overview</code>. Build <code>@testdometer/ui</code> to serve the dashboard here.</p>`,
      '</body></html>',
    ].join('');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(html));
    if (method === 'HEAD') {
      res.end();
      return;
    }
    res.end(html);
  }
}

export function createDaemonServer(options: DaemonServerOptions = {}): DaemonServer {
  return new DaemonServer(options);
}
