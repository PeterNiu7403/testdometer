export const PROTOCOL_VERSION = 1 as const;

export const TESTDOMETER_EVENT_PREFIX = '@@TESTDOMETER_EVENT ' as const;
export const STUDIO_EVENT_PREFIX = '@@STUDIO_EVENT ' as const;

export const RUN_PHASES = [
  'queued',
  'starting',
  'preparing',
  'running',
  'cleaning',
  'idle_grace',
  'passed',
  'failed',
  'aborted',
] as const;

export type RunPhase = (typeof RUN_PHASES)[number];

export const TERMINAL_RUN_PHASES = ['passed', 'failed', 'aborted'] as const;
export type TerminalRunPhase = (typeof TERMINAL_RUN_PHASES)[number];

export function isTerminalPhase(phase: RunPhase): phase is TerminalRunPhase {
  return phase === 'passed' || phase === 'failed' || phase === 'aborted';
}

export const SUITE_STATUSES = [
  'queued',
  'running',
  'passed',
  'failed',
  'skipped',
  'stall_warning',
  'stalled',
] as const;

export type SuiteStatus = (typeof SUITE_STATUSES)[number];
export type CompletedSuiteStatus = 'passed' | 'failed' | 'skipped' | 'stalled';

export const ALERT_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

export const LOG_STREAMS = ['stdout', 'stderr', 'system'] as const;
export type LogStream = (typeof LOG_STREAMS)[number];

export const INTEGRATION_STATUSES = ['connected', 'available', 'auto_watched'] as const;
export type IntegrationStatus = (typeof INTEGRATION_STATUSES)[number];

export const RESOURCE_BUDGET_MODES = ['shared', 'exclusive'] as const;
export type ResourceBudgetMode = (typeof RESOURCE_BUDGET_MODES)[number];

export const TEST_EVENT_TYPES = [
  'run_started',
  'phase_changed',
  'plan_ready',
  'suite_started',
  'suite_progress',
  'suite_finished',
  'suite_failed',
  'suite_stall_warning',
  'suite_stalled',
  'log_chunk',
  'alert',
  'host_metrics',
  'run_finished',
  'run_aborted',
  'idle_grace_tick',
  'heartbeat',
] as const;

export type TestEventType = (typeof TEST_EVENT_TYPES)[number];

export interface RunCounts {
  total: number;
  completed: number;
  passed: number;
  failed: number;
  skipped: number;
  stalled: number;
  running: number;
  notVerified?: number;
}

export interface ActiveSuite {
  id: string;
  name: string;
  lane: string;
  worker?: string;
  framework?: string;
  stageId?: string;
  startedAt: string;
  durationMs: number;
  expectedDurationMs?: number;
  lastOutputAt: string;
  stallWarnSec?: number;
  stallTimeoutSec?: number;
  timeoutSec?: number;
  status: SuiteStatus;
  progress?: number;
  lastActivity?: string;
  logTail: string[];
}

export type LaneSlot = ActiveSuite;

export interface CompletedSuite {
  id: string;
  name: string;
  lane: string;
  worker?: string;
  framework?: string;
  stageId?: string;
  startedAt?: string;
  finishedAt: string;
  durationMs: number;
  status: CompletedSuiteStatus;
  reason?: string;
  counts?: Partial<RunCounts>;
}

export interface FailureRecord {
  suiteId: string;
  suiteName: string;
  testName?: string;
  status?: string;
  stalled?: boolean;
  message: string;
  stack?: string;
  logTail: string[];
  rerunCommand?: string;
  filePath?: string;
  occurredAt: string;
  processSnapshot?: string;
  agentPromptContext: string;
}

export interface RunAlert {
  id: string;
  seq?: number;
  type: string;
  severity: AlertSeverity;
  suiteId?: string;
  message: string;
  occurredAt: string;
  detail?: string;
  logTail?: string[];
  processSnapshot?: string;
}

export interface LogEntry {
  at: string;
  stream: LogStream;
  suiteId?: string;
  lane?: string;
  line: string;
}

export interface ResourceBudget {
  cpuLimit?: number;
  memoryMiB?: number;
  workers?: number;
  parallelLanes?: number;
  mode: ResourceBudgetMode;
}

export interface IdleGraceState {
  active: boolean;
  remainingSec: number;
  totalSec: number;
  expiresAt?: string;
}

export interface HostMetrics {
  recordedAt: string;
  cpuUsagePct?: number;
  memoryUsedMiB?: number;
  memoryTotalMiB?: number;
  loadAvg1m?: number;
  dockerRunning?: boolean;
  dockerContainers?: number;
}

export interface HostHealth {
  hostname: string;
  platform: string;
  arch: string;
  cpuCores: number;
  memoryTotalMiB: number;
  memoryUsedMiB?: number;
  memoryAvailableMiB?: number;
  memoryAppMiB?: number;
  memoryWiredMiB?: number;
  memoryCompressedMiB?: number;
  memoryCachedMiB?: number;
  cpuUsagePct?: number;
  testPressurePct?: number;
  testCpuPct?: number;
  testMemoryMiB?: number;
  loadAvg1m?: number;
  dockerRunning?: boolean;
  uptimeSec?: number;
  sampledAt: string;
}

export interface RunSnapshot {
  schemaVersion: number;
  runId: string;
  project: string;
  source: string;
  service?: string;
  framework: string;
  host: string;
  branch?: string;
  gitSha?: string;
  candidatePath?: string;
  command: string[];
  phase: RunPhase;
  phaseDetail: string;
  phaseStartedAt?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  exitStatus?: number | null;
  pid?: number | null;
  pidAlive: boolean;
  counts: RunCounts;
  estimatedTotalMs?: number | null;
  elapsedMs: number;
  etaMs?: number | null;
  laneNames?: string[];
  activeSuites: ActiveSuite[];
  completedSuites: CompletedSuite[];
  recentFailures: FailureRecord[];
  alerts: RunAlert[];
  recentLogs: LogEntry[];
  resourceBudget?: ResourceBudget;
  idleGrace?: IdleGraceState;
  hostMetrics?: HostMetrics;
  lastEventSeq?: number;
  lastOutputAt?: string;
  protocolActive?: boolean;
  sourcePath?: string;
}

export interface TestEventBase {
  schemaVersion?: number;
  seq?: number;
  at: string;
  runId: string;
  project: string;
  source?: string;
  service?: string;
  framework?: string;
}

export interface RunStartedEvent extends TestEventBase {
  type: 'run_started';
  phase?: RunPhase;
  detail?: string;
  command?: string[];
  pid?: number;
  host?: string;
  branch?: string;
  gitSha?: string;
  candidatePath?: string;
  resourceBudget?: ResourceBudget;
}

export interface PhaseChangedEvent extends TestEventBase {
  type: 'phase_changed';
  phase: RunPhase;
  detail?: string;
  phaseIndex?: number;
  phaseTotal?: number;
}

export interface PlanReadyEvent extends TestEventBase {
  type: 'plan_ready';
  total: number;
  estimatedTotalMs?: number;
  lanes?: string[];
  scope?: string;
}

export interface SuiteStartedEvent extends TestEventBase {
  type: 'suite_started';
  suiteId: string;
  suiteName?: string;
  lane?: string;
  worker?: string;
  stageId?: string;
  startedAt?: string;
  expectedDurationMs?: number;
  stallWarnSec?: number;
  stallTimeoutSec?: number;
  timeoutSec?: number;
  detail?: string;
}

export interface SuiteProgressEvent extends TestEventBase {
  type: 'suite_progress';
  suiteId: string;
  suiteName?: string;
  lane?: string;
  detail?: string;
  progress?: number;
  durationMs?: number;
  logLine?: string;
}

export interface SuiteFinishedEvent extends TestEventBase {
  type: 'suite_finished';
  suiteId: string;
  suiteName?: string;
  lane?: string;
  status: CompletedSuiteStatus;
  stalled?: boolean;
  durationMs?: number;
  reason?: string;
  counts?: Partial<RunCounts>;
  logTail?: string[];
  filePath?: string;
  rerunCommand?: string;
}

export interface SuiteFailedEvent extends TestEventBase {
  type: 'suite_failed';
  suiteId: string;
  suiteName?: string;
  testName?: string;
  lane?: string;
  status?: string;
  stalled?: boolean;
  isFirstFailure?: boolean;
  message: string;
  stack?: string;
  logTail?: string[];
  filePath?: string;
  rerunCommand?: string;
  processSnapshot?: string;
}

export interface SuiteStallWarningEvent extends TestEventBase {
  type: 'suite_stall_warning';
  suiteId: string;
  suiteName?: string;
  lane?: string;
  idleSec: number;
  durationMs?: number;
  stallWarnSec?: number;
  stallTimeoutSec?: number;
  message?: string;
  logTail?: string[];
  processSnapshot?: string;
}

export interface SuiteStalledEvent extends TestEventBase {
  type: 'suite_stalled';
  suiteId: string;
  suiteName?: string;
  lane?: string;
  idleSec: number;
  durationMs?: number;
  consecutiveStalls?: number;
  abortingRun?: boolean;
  message?: string;
  logTail?: string[];
  processSnapshot?: string;
}

export interface LogChunkEvent extends TestEventBase {
  type: 'log_chunk';
  stream: LogStream;
  lines: string[];
  suiteId?: string;
  lane?: string;
}

export interface AlertEvent extends TestEventBase {
  type: 'alert';
  severity: AlertSeverity;
  category?: string;
  suiteId?: string;
  phase?: RunPhase;
  message: string;
  detail?: string;
  idleSec?: number;
  elapsedMs?: number;
  logTail?: string[];
  processSnapshot?: string;
}

export interface HostMetricsEvent extends TestEventBase {
  type: 'host_metrics';
  metrics: HostMetrics;
}

export interface RunFinishedEvent extends TestEventBase {
  type: 'run_finished';
  exitStatus: number;
  phase?: TerminalRunPhase;
  detail?: string;
  elapsedMs?: number;
  counts?: Partial<RunCounts>;
}

export interface RunAbortedEvent extends TestEventBase {
  type: 'run_aborted';
  reason: string;
  message?: string;
  consecutiveStalls?: number;
  exitStatus?: number;
}

export interface IdleGraceTickEvent extends TestEventBase {
  type: 'idle_grace_tick';
  active: boolean;
  remainingSec: number;
  totalSec: number;
  expiresAt?: string;
}

export interface HeartbeatSuiteSample {
  id: string;
  idleSec?: number;
  durationMs?: number;
}

export interface HeartbeatEvent extends TestEventBase {
  type: 'heartbeat';
  phase?: RunPhase;
  counts?: Partial<RunCounts>;
  activeSuites?: HeartbeatSuiteSample[];
}

export type TestEvent =
  | RunStartedEvent
  | PhaseChangedEvent
  | PlanReadyEvent
  | SuiteStartedEvent
  | SuiteProgressEvent
  | SuiteFinishedEvent
  | SuiteFailedEvent
  | SuiteStallWarningEvent
  | SuiteStalledEvent
  | LogChunkEvent
  | AlertEvent
  | HostMetricsEvent
  | RunFinishedEvent
  | RunAbortedEvent
  | IdleGraceTickEvent
  | HeartbeatEvent;

export interface DiscoveredTarget {
  id: string;
  projectName: string;
  rootPath: string;
  framework: string;
  detectedBy: string;
  configPath?: string;
  commandHint: string;
  integrationStatus: IntegrationStatus;
  quickSetupSnippet: string;
  cliWrapCommand: string;
  mcpSnippet: string;
}

export type ConnectedSourceKind =
  | 'http'
  | 'file_watch'
  | 'cli_wrap'
  | 'demo'
  | 'mcp'
  | 'process-watcher'
  | 'file-watcher'
  | 'http-push'
  | 'cli-wrap';

export interface ConnectedSource {
  id: string;
  kind: ConnectedSourceKind;
  label: string;
  path?: string;
  connectedAt: string;
  lastSeenAt: string;
  active: boolean;
}

export type ShellHookShell = 'zsh' | 'bash' | 'unknown';

export interface ShellHookStatus {
  installed: boolean;
  shell: ShellHookShell;
  hookScriptPath: string;
  rcFilePath: string;
  supportedCommands: string[];
  detail?: string;
}

export type ProjectPresetScope = 'quick' | 'full';

export interface ProjectTestPreset {
  id: string;
  label: string;
  framework: string;
  command: string;
  cwd: string;
  estimatedScope: ProjectPresetScope;
}

export type AdaptationStepKind =
  | 'auto_process_watch'
  | 'watch_evidence'
  | 'register_runner'
  | 'link_cli'
  | 'agent_mcp';
export type AdaptationStepStatus = 'ready' | 'applied' | 'skipped';

export interface AdaptationStep {
  id: string;
  kind: AdaptationStepKind;
  title: string;
  detail: string;
  status: AdaptationStepStatus;
}

export interface ProjectInspection {
  projectName: string;
  rootPath: string;
  branch?: string;
  gitSha?: string;
  frameworks: string[];
  presets: ProjectTestPreset[];
  evidenceDirs: string[];
  alreadyConnected: boolean;
  connectedProjectId?: string;
  adaptationPlan: AdaptationStep[];
}

export type OnboardedProjectStatus = 'watching' | 'ready' | 'running';

export interface OnboardedProject {
  id: string;
  name: string;
  rootPath: string;
  branch?: string;
  gitSha?: string;
  frameworks: string[];
  presets: ProjectTestPreset[];
  evidenceDirs: string[];
  connectedAt: string;
  lastRunAt?: string;
  status: OnboardedProjectStatus;
  appliedSteps: AdaptationStep[];
}

export interface DaemonOverview {
  version: string;
  daemonUrl: string;
  connectedSources: ConnectedSource[];
  activeRuns: RunSnapshot[];
  recentRuns: RunSnapshot[];
  discoveredTargets: DiscoveredTarget[];
  projects?: OnboardedProject[];
  shellHook?: ShellHookStatus;
  hostHealth: HostHealth;
}

export interface StallAssessment {
  idleSec: number;
  warnSec: number | null;
  timeoutSec: number | null;
  ratio: number;
  warnRatio: number;
  level: 'healthy' | 'warning' | 'stalled';
}
