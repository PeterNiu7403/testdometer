import type {
  DaemonOverview,
  DiscoveredTarget,
  HostHealth,
  OnboardedProject,
  ProjectInspection,
  RunSnapshot,
  ShellHookStatus,
  TestEvent,
} from './types.js';

export const DEFAULT_DAEMON_HOST = '127.0.0.1' as const;
export const DEFAULT_DAEMON_PORT = 47890 as const;
export const DEFAULT_DAEMON_URL = `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}` as const;

export const ENV_DAEMON_URL = 'TESTDOMETER_URL' as const;
export const ENV_DAEMON_PORT = 'TESTDOMETER_PORT' as const;

export const API_PREFIX = '/api/v1' as const;

export const API_ROUTES = {
  health: `${API_PREFIX}/health`,
  overview: `${API_PREFIX}/overview`,
  runs: `${API_PREFIX}/runs`,
  runDetail: `${API_PREFIX}/runs/:runId`,
  events: `${API_PREFIX}/events`,
  snapshots: `${API_PREFIX}/snapshots`,
  stream: `${API_PREFIX}/stream`,
  discover: `${API_PREFIX}/discover`,
  discoverConnect: `${API_PREFIX}/discover/connect`,
  projects: `${API_PREFIX}/projects`,
  projectInspect: `${API_PREFIX}/projects/inspect`,
  projectOnboard: `${API_PREFIX}/projects/onboard`,
  projectRemove: `${API_PREFIX}/projects/:projectId`,
  projectRun: `${API_PREFIX}/projects/:projectId/run`,
  shellHookStatus: `${API_PREFIX}/hooks/shell`,
  shellHookInstall: `${API_PREFIX}/hooks/shell/install`,
  shellHookUninstall: `${API_PREFIX}/hooks/shell/uninstall`,
  demoStart: `${API_PREFIX}/demo/start`,
  demoStop: `${API_PREFIX}/demo/stop`,
  actionStopIdle: `${API_PREFIX}/actions/stop-idle`,
  actionAbortRun: `${API_PREFIX}/actions/abort-run`,
  actionClearRuns: `${API_PREFIX}/actions/clear-runs`,
} as const;

export type ApiRouteKey = keyof typeof API_ROUTES;
export type ApiRoutePath = (typeof API_ROUTES)[ApiRouteKey];

export function buildRunDetailPath(runId: string): string {
  return `${API_ROUTES.runs}/${encodeURIComponent(runId)}`;
}

export function buildProjectRemovePath(projectId: string): string {
  return `${API_ROUTES.projects}/${encodeURIComponent(projectId)}`;
}

export function buildProjectRunPath(projectId: string): string {
  return `${API_ROUTES.projects}/${encodeURIComponent(projectId)}/run`;
}

export interface HealthResponse {
  ok: true;
  version: string;
  uptimeSec: number;
  activeRuns: number;
}

export type IngestEventRequest = TestEvent | { events: TestEvent[] };

export interface IngestEventResponse {
  ok: true;
  accepted: number;
  runIds: string[];
}

export type IngestSnapshotRequest = RunSnapshot;

export interface IngestSnapshotResponse {
  ok: true;
  runId: string;
}

export interface RunListResponse {
  activeRuns: RunSnapshot[];
  recentRuns: RunSnapshot[];
}

export interface RunDetailResponse {
  run: RunSnapshot;
  events: TestEvent[];
}

export interface DiscoverRequest {
  roots?: string[];
  maxDepth?: number;
}

export interface DiscoverResponse {
  targets: DiscoveredTarget[];
  scannedRoots: string[];
  scannedAt: string;
}

export interface ConnectTargetRequest {
  targetId: string;
  mode?: 'auto_watch' | 'cli_wrap' | 'mcp';
}

export interface ConnectTargetResponse {
  ok: true;
  target: DiscoveredTarget;
}

export interface ProjectListResponse {
  projects: OnboardedProject[];
}

export interface ProjectInspectRequest {
  path: string;
}

export interface ProjectInspectResponse {
  ok: true;
  inspection: ProjectInspection;
}

export interface ProjectOnboardRequest {
  path: string;
}

export interface ProjectOnboardResponse {
  ok: true;
  project: OnboardedProject;
  inspection: ProjectInspection;
}

export interface ProjectRemoveResponse {
  ok: true;
  projectId: string;
  removed: boolean;
}

export interface ProjectRunRequest {
  presetId?: string;
}

export interface ProjectRunResponse {
  ok: true;
  projectId: string;
  presetId: string;
  pid: number;
  command: string;
}

export interface ShellHookResponse {
  ok: true;
  hook: ShellHookStatus;
}

export type DemoScenario = 'mixed' | 'passing' | 'stall_recovery' | 'fast';

export interface DemoStartRequest {
  scenario?: DemoScenario;
  laneCount?: number;
  suiteCount?: number;
}

export interface DemoStartResponse {
  ok: true;
  runId: string;
  scenario: DemoScenario;
}

export interface DemoStopRequest {
  runId?: string;
}

export interface DemoStopResponse {
  ok: true;
  stoppedRunIds: string[];
}

export interface StopIdleRequest {
  runId?: string;
  project?: string;
}

export interface StopIdleResponse {
  ok: true;
  stopped: number;
  message: string;
}

export interface AbortRunRequest {
  runId: string;
  reason?: string;
}

export interface AbortRunResponse {
  ok: true;
  runId: string;
  aborted: boolean;
  message: string;
}

export interface ClearRunsResponse {
  ok: true;
  cleared: number;
}

export interface ApiErrorResponse {
  ok: false;
  error: string;
  code?: string;
  path?: string;
}

export type StreamEventType =
  | 'overview'
  | 'run_updated'
  | 'event'
  | 'host_health'
  | 'targets_updated'
  | 'ping';

export type StreamEnvelope =
  | { type: 'overview'; data: DaemonOverview }
  | { type: 'run_updated'; data: RunSnapshot }
  | { type: 'event'; data: TestEvent }
  | { type: 'host_health'; data: HostHealth }
  | { type: 'targets_updated'; data: DiscoveredTarget[] }
  | { type: 'ping'; data: { at: string } };
