import { buildAgentFailureContext } from './reducer.js';
import {
  ALERT_SEVERITIES,
  LOG_STREAMS,
  PROTOCOL_VERSION,
  RESOURCE_BUDGET_MODES,
  RUN_PHASES,
  STUDIO_EVENT_PREFIX,
  SUITE_STATUSES,
  TESTDOMETER_EVENT_PREFIX,
  isTerminalPhase,
  type ActiveSuite,
  type AlertSeverity,
  type CompletedSuite,
  type CompletedSuiteStatus,
  type FailureRecord,
  type HostMetrics,
  type IdleGraceState,
  type LogEntry,
  type LogStream,
  type ResourceBudget,
  type ResourceBudgetMode,
  type RunAlert,
  type RunCounts,
  type RunPhase,
  type RunSnapshot,
  type SuiteStatus,
  type TestEvent,
} from './types.js';

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; path?: string };

export interface NormalizeStudioOptions {
  source?: string;
  host?: string;
  framework?: string;
  pidAlive?: boolean;
  sourcePath?: string;
  branch?: string;
  gitSha?: string;
  candidatePath?: string;
  resourceBudget?: ResourceBudget;
  idleGrace?: IdleGraceState;
}

function ok<T>(value: T): ParseResult<T> {
  return { ok: true, value };
}

function fail<T>(error: string, path?: string): ParseResult<T> {
  return path ? { ok: false, error, path } : { ok: false, error };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isOneOf<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
): value is T[number] {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const val = record[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function readOptionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const val = record[key];
  return isFiniteNumber(val) ? val : undefined;
}

function readOptionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const val = record[key];
  return typeof val === 'boolean' ? val : undefined;
}

function readOptionalStringArray(record: Record<string, unknown>, key: string): string[] | undefined {
  const val = record[key];
  if (!Array.isArray(val)) {
    return undefined;
  }
  return val.map((item) => String(item));
}

function parsePartialCounts(value: unknown, path: string): ParseResult<Partial<RunCounts>> {
  if (!isRecord(value)) {
    return fail('Expected counts object', path);
  }
  const out: Partial<RunCounts> = {};
  const keys = ['total', 'completed', 'passed', 'failed', 'skipped', 'stalled', 'running', 'notVerified'] as const;
  for (const key of keys) {
    const raw = value[key];
    if (raw === undefined || raw === null) {
      continue;
    }
    if (!isFiniteNumber(raw) || raw < 0) {
      return fail(`Expected non-negative number for ${key}`, `${path}.${key}`);
    }
    out[key] = raw;
  }
  return ok(out);
}

function parseRunCounts(value: unknown, path: string): ParseResult<RunCounts> {
  if (!isRecord(value)) {
    return fail('Expected counts object', path);
  }
  const required = ['total', 'completed', 'passed', 'failed', 'skipped', 'stalled', 'running'] as const;
  for (const key of required) {
    const raw = value[key];
    if (!isFiniteNumber(raw) || raw < 0) {
      return fail(`Expected non-negative number for ${key}`, `${path}.${key}`);
    }
  }
  const counts: RunCounts = {
    total: value['total'] as number,
    completed: value['completed'] as number,
    passed: value['passed'] as number,
    failed: value['failed'] as number,
    skipped: value['skipped'] as number,
    stalled: value['stalled'] as number,
    running: value['running'] as number,
  };
  const notVerified = value['notVerified'];
  if (notVerified !== undefined && notVerified !== null) {
    if (!isFiniteNumber(notVerified) || notVerified < 0) {
      return fail('Expected non-negative number for notVerified', `${path}.notVerified`);
    }
    counts.notVerified = notVerified;
  }
  return ok(counts);
}

function parseResourceBudget(value: unknown, path: string): ParseResult<ResourceBudget> {
  if (!isRecord(value)) {
    return fail('Expected resourceBudget object', path);
  }
  if (!isOneOf(value['mode'], RESOURCE_BUDGET_MODES)) {
    return fail(`Invalid mode; expected one of ${RESOURCE_BUDGET_MODES.join(', ')}`, `${path}.mode`);
  }
  const budget: ResourceBudget = {
    mode: value['mode'] as ResourceBudgetMode,
  };
  for (const key of ['cpuLimit', 'memoryMiB', 'workers', 'parallelLanes'] as const) {
    const raw = value[key];
    if (raw !== undefined && raw !== null) {
      if (!isFiniteNumber(raw) || raw < 0) {
        return fail(`Expected non-negative number for ${key}`, `${path}.${key}`);
      }
      budget[key] = raw;
    }
  }
  return ok(budget);
}

function parseIdleGrace(value: unknown, path: string): ParseResult<IdleGraceState> {
  if (!isRecord(value)) {
    return fail('Expected idleGrace object', path);
  }
  if (typeof value['active'] !== 'boolean') {
    return fail('Expected boolean for active', `${path}.active`);
  }
  if (!isFiniteNumber(value['remainingSec']) || value['remainingSec'] < 0) {
    return fail('Expected non-negative number for remainingSec', `${path}.remainingSec`);
  }
  if (!isFiniteNumber(value['totalSec']) || value['totalSec'] < 0) {
    return fail('Expected non-negative number for totalSec', `${path}.totalSec`);
  }
  return ok({
    active: value['active'],
    remainingSec: value['remainingSec'],
    totalSec: value['totalSec'],
    expiresAt: readOptionalString(value, 'expiresAt'),
  });
}

function parseHostMetrics(value: unknown, path: string): ParseResult<HostMetrics> {
  if (!isRecord(value)) {
    return fail('Expected metrics object', path);
  }
  if (!isNonEmptyString(value['recordedAt'])) {
    return fail('Expected non-empty recordedAt timestamp', `${path}.recordedAt`);
  }
  const metrics: HostMetrics = {
    recordedAt: value['recordedAt'],
  };
  for (const key of ['cpuUsagePct', 'memoryUsedMiB', 'memoryTotalMiB', 'loadAvg1m', 'dockerContainers'] as const) {
    const raw = value[key];
    if (raw !== undefined && raw !== null) {
      if (!isFiniteNumber(raw) || raw < 0) {
        return fail(`Expected non-negative number for ${key}`, `${path}.${key}`);
      }
      metrics[key] = raw;
    }
  }
  if (value['dockerRunning'] !== undefined && value['dockerRunning'] !== null) {
    if (typeof value['dockerRunning'] !== 'boolean') {
      return fail('Expected boolean for dockerRunning', `${path}.dockerRunning`);
    }
    metrics.dockerRunning = value['dockerRunning'];
  }
  return ok(metrics);
}

function parseActiveSuite(value: unknown, path: string): ParseResult<ActiveSuite> {
  if (!isRecord(value)) {
    return fail('Expected active suite object', path);
  }
  if (!isNonEmptyString(value['id'])) {
    return fail('Expected non-empty id', `${path}.id`);
  }
  if (!isNonEmptyString(value['name'])) {
    return fail('Expected non-empty name', `${path}.name`);
  }
  if (!isNonEmptyString(value['lane'])) {
    return fail('Expected non-empty lane', `${path}.lane`);
  }
  if (!isNonEmptyString(value['startedAt'])) {
    return fail('Expected non-empty startedAt', `${path}.startedAt`);
  }
  if (!isFiniteNumber(value['durationMs']) || value['durationMs'] < 0) {
    return fail('Expected non-negative durationMs', `${path}.durationMs`);
  }
  if (!isNonEmptyString(value['lastOutputAt'])) {
    return fail('Expected non-empty lastOutputAt', `${path}.lastOutputAt`);
  }
  if (!isOneOf(value['status'], SUITE_STATUSES)) {
    return fail(`Invalid status; expected one of ${SUITE_STATUSES.join(', ')}`, `${path}.status`);
  }
  if (!isStringArray(value['logTail'])) {
    return fail('Expected string[] for logTail', `${path}.logTail`);
  }
  return ok({
    id: value['id'],
    name: value['name'],
    lane: value['lane'],
    worker: readOptionalString(value, 'worker'),
    framework: readOptionalString(value, 'framework'),
    stageId: readOptionalString(value, 'stageId'),
    startedAt: value['startedAt'],
    durationMs: value['durationMs'],
    expectedDurationMs: readOptionalNumber(value, 'expectedDurationMs'),
    lastOutputAt: value['lastOutputAt'],
    stallWarnSec: readOptionalNumber(value, 'stallWarnSec'),
    stallTimeoutSec: readOptionalNumber(value, 'stallTimeoutSec'),
    timeoutSec: readOptionalNumber(value, 'timeoutSec'),
    status: value['status'] as SuiteStatus,
    progress: readOptionalNumber(value, 'progress'),
    lastActivity: readOptionalString(value, 'lastActivity'),
    logTail: [...value['logTail']],
  });
}

function parseCompletedSuite(value: unknown, path: string): ParseResult<CompletedSuite> {
  if (!isRecord(value)) {
    return fail('Expected completed suite object', path);
  }
  if (!isNonEmptyString(value['id'])) {
    return fail('Expected non-empty id', `${path}.id`);
  }
  if (!isNonEmptyString(value['name'])) {
    return fail('Expected non-empty name', `${path}.name`);
  }
  if (!isNonEmptyString(value['lane'])) {
    return fail('Expected non-empty lane', `${path}.lane`);
  }
  if (!isNonEmptyString(value['finishedAt'])) {
    return fail('Expected non-empty finishedAt', `${path}.finishedAt`);
  }
  if (!isFiniteNumber(value['durationMs']) || value['durationMs'] < 0) {
    return fail('Expected non-negative durationMs', `${path}.durationMs`);
  }
  const completedStatuses = ['passed', 'failed', 'skipped', 'stalled'] as const;
  if (!isOneOf(value['status'], completedStatuses)) {
    return fail(`Invalid completed suite status`, `${path}.status`);
  }
  let counts: Partial<RunCounts> | undefined;
  if (value['counts'] !== undefined && value['counts'] !== null) {
    const parsedCounts = parsePartialCounts(value['counts'], `${path}.counts`);
    if (!parsedCounts.ok) {
      return parsedCounts;
    }
    counts = parsedCounts.value;
  }
  return ok({
    id: value['id'],
    name: value['name'],
    lane: value['lane'],
    worker: readOptionalString(value, 'worker'),
    framework: readOptionalString(value, 'framework'),
    stageId: readOptionalString(value, 'stageId'),
    startedAt: readOptionalString(value, 'startedAt'),
    finishedAt: value['finishedAt'],
    durationMs: value['durationMs'],
    status: value['status'] as CompletedSuiteStatus,
    reason: readOptionalString(value, 'reason'),
    counts,
  });
}

function parseFailureRecord(value: unknown, path: string): ParseResult<FailureRecord> {
  if (!isRecord(value)) {
    return fail('Expected failure record object', path);
  }
  if (!isNonEmptyString(value['suiteId'])) {
    return fail('Expected non-empty suiteId', `${path}.suiteId`);
  }
  if (!isNonEmptyString(value['suiteName'])) {
    return fail('Expected non-empty suiteName', `${path}.suiteName`);
  }
  if (typeof value['message'] !== 'string') {
    return fail('Expected string message', `${path}.message`);
  }
  if (!isStringArray(value['logTail'])) {
    return fail('Expected string[] logTail', `${path}.logTail`);
  }
  if (!isNonEmptyString(value['occurredAt'])) {
    return fail('Expected non-empty occurredAt', `${path}.occurredAt`);
  }
  if (typeof value['agentPromptContext'] !== 'string') {
    return fail('Expected string agentPromptContext', `${path}.agentPromptContext`);
  }
  return ok({
    suiteId: value['suiteId'],
    suiteName: value['suiteName'],
    testName: readOptionalString(value, 'testName'),
    status: readOptionalString(value, 'status'),
    stalled: readOptionalBoolean(value, 'stalled'),
    message: value['message'],
    stack: readOptionalString(value, 'stack'),
    logTail: [...value['logTail']],
    rerunCommand: readOptionalString(value, 'rerunCommand'),
    filePath: readOptionalString(value, 'filePath'),
    occurredAt: value['occurredAt'],
    processSnapshot: readOptionalString(value, 'processSnapshot'),
    agentPromptContext: value['agentPromptContext'],
  });
}

function parseAlert(value: unknown, path: string): ParseResult<RunAlert> {
  if (!isRecord(value)) {
    return fail('Expected alert object', path);
  }
  if (!isNonEmptyString(value['id'])) {
    return fail('Expected non-empty id', `${path}.id`);
  }
  if (!isNonEmptyString(value['type'])) {
    return fail('Expected non-empty type', `${path}.type`);
  }
  if (!isOneOf(value['severity'], ALERT_SEVERITIES)) {
    return fail(`Invalid severity`, `${path}.severity`);
  }
  if (typeof value['message'] !== 'string') {
    return fail('Expected string message', `${path}.message`);
  }
  if (!isNonEmptyString(value['occurredAt'])) {
    return fail('Expected non-empty occurredAt', `${path}.occurredAt`);
  }
  return ok({
    id: value['id'],
    seq: readOptionalNumber(value, 'seq'),
    type: value['type'],
    severity: value['severity'] as AlertSeverity,
    suiteId: readOptionalString(value, 'suiteId'),
    message: value['message'],
    occurredAt: value['occurredAt'],
    detail: readOptionalString(value, 'detail'),
    logTail: isStringArray(value['logTail']) ? [...value['logTail']] : undefined,
    processSnapshot: readOptionalString(value, 'processSnapshot'),
  });
}

function parseLogEntry(value: unknown, path: string): ParseResult<LogEntry> {
  if (!isRecord(value)) {
    return fail('Expected log entry object', path);
  }
  if (!isNonEmptyString(value['at'])) {
    return fail('Expected non-empty at', `${path}.at`);
  }
  if (!isOneOf(value['stream'], LOG_STREAMS)) {
    return fail(`Invalid stream`, `${path}.stream`);
  }
  if (typeof value['line'] !== 'string') {
    return fail('Expected string line', `${path}.line`);
  }
  return ok({
    at: value['at'],
    stream: value['stream'] as LogStream,
    suiteId: readOptionalString(value, 'suiteId'),
    lane: readOptionalString(value, 'lane'),
    line: value['line'],
  });
}

export function parseTestEvent(input: unknown): ParseResult<TestEvent> {
  if (!isRecord(input)) {
    return fail('Expected event object');
  }
  if (!isNonEmptyString(input['type'])) {
    return fail('Expected non-empty event type', 'type');
  }
  if (!isNonEmptyString(input['runId'])) {
    return fail('Expected non-empty runId', 'runId');
  }
  if (!isNonEmptyString(input['project'])) {
    return fail('Expected non-empty project', 'project');
  }
  if (!isNonEmptyString(input['at'])) {
    return fail('Expected non-empty ISO timestamp at', 'at');
  }

  const base = {
    schemaVersion: readOptionalNumber(input, 'schemaVersion'),
    seq: readOptionalNumber(input, 'seq'),
    at: input['at'],
    runId: input['runId'],
    project: input['project'],
    source: readOptionalString(input, 'source'),
    service: readOptionalString(input, 'service'),
    framework: readOptionalString(input, 'framework'),
  };

  switch (input['type']) {
    case 'run_started': {
      let phase: RunPhase | undefined;
      if (input['phase'] !== undefined && input['phase'] !== null) {
        if (!isOneOf(input['phase'], RUN_PHASES)) {
          return fail(`Invalid phase`, 'phase');
        }
        phase = input['phase'] as RunPhase;
      }
      let resourceBudget: ResourceBudget | undefined;
      if (input['resourceBudget'] !== undefined && input['resourceBudget'] !== null) {
        const parsed = parseResourceBudget(input['resourceBudget'], 'resourceBudget');
        if (!parsed.ok) {
          return parsed;
        }
        resourceBudget = parsed.value;
      }
      if (input['command'] !== undefined && input['command'] !== null && !isStringArray(input['command'])) {
        return fail('Expected string[] command', 'command');
      }
      return ok({
        ...base,
        type: 'run_started',
        phase,
        detail: readOptionalString(input, 'detail'),
        command: isStringArray(input['command']) ? [...input['command']] : undefined,
        pid: readOptionalNumber(input, 'pid'),
        host: readOptionalString(input, 'host'),
        branch: readOptionalString(input, 'branch'),
        gitSha: readOptionalString(input, 'gitSha'),
        candidatePath: readOptionalString(input, 'candidatePath'),
        resourceBudget,
      });
    }

    case 'phase_changed': {
      if (!isOneOf(input['phase'], RUN_PHASES)) {
        return fail(`Invalid phase; expected one of ${RUN_PHASES.join(', ')}`, 'phase');
      }
      return ok({
        ...base,
        type: 'phase_changed',
        phase: input['phase'] as RunPhase,
        detail: readOptionalString(input, 'detail'),
        phaseIndex: readOptionalNumber(input, 'phaseIndex'),
        phaseTotal: readOptionalNumber(input, 'phaseTotal'),
      });
    }

    case 'plan_ready': {
      if (!isFiniteNumber(input['total']) || input['total'] < 0) {
        return fail('Expected non-negative number total', 'total');
      }
      if (input['lanes'] !== undefined && input['lanes'] !== null && !isStringArray(input['lanes'])) {
        return fail('Expected string[] lanes', 'lanes');
      }
      return ok({
        ...base,
        type: 'plan_ready',
        total: input['total'],
        estimatedTotalMs: readOptionalNumber(input, 'estimatedTotalMs'),
        lanes: isStringArray(input['lanes']) ? [...input['lanes']] : undefined,
        scope: readOptionalString(input, 'scope'),
      });
    }

    case 'suite_started': {
      if (!isNonEmptyString(input['suiteId'])) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      return ok({
        ...base,
        type: 'suite_started',
        suiteId: input['suiteId'],
        suiteName: readOptionalString(input, 'suiteName'),
        lane: readOptionalString(input, 'lane'),
        worker: readOptionalString(input, 'worker'),
        stageId: readOptionalString(input, 'stageId'),
        startedAt: readOptionalString(input, 'startedAt'),
        expectedDurationMs: readOptionalNumber(input, 'expectedDurationMs'),
        stallWarnSec: readOptionalNumber(input, 'stallWarnSec'),
        stallTimeoutSec: readOptionalNumber(input, 'stallTimeoutSec'),
        timeoutSec: readOptionalNumber(input, 'timeoutSec'),
        detail: readOptionalString(input, 'detail'),
      });
    }

    case 'suite_progress': {
      if (!isNonEmptyString(input['suiteId'])) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      return ok({
        ...base,
        type: 'suite_progress',
        suiteId: input['suiteId'],
        suiteName: readOptionalString(input, 'suiteName'),
        lane: readOptionalString(input, 'lane'),
        detail: readOptionalString(input, 'detail'),
        progress: readOptionalNumber(input, 'progress'),
        durationMs: readOptionalNumber(input, 'durationMs'),
        logLine: readOptionalString(input, 'logLine'),
      });
    }

    case 'suite_finished': {
      if (!isNonEmptyString(input['suiteId'])) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      const statuses = ['passed', 'failed', 'skipped', 'stalled'] as const;
      if (!isOneOf(input['status'], statuses)) {
        return fail(`Invalid status; expected one of ${statuses.join(', ')}`, 'status');
      }
      let counts: Partial<RunCounts> | undefined;
      if (input['counts'] !== undefined && input['counts'] !== null) {
        const parsed = parsePartialCounts(input['counts'], 'counts');
        if (!parsed.ok) {
          return parsed;
        }
        counts = parsed.value;
      }
      return ok({
        ...base,
        type: 'suite_finished',
        suiteId: input['suiteId'],
        suiteName: readOptionalString(input, 'suiteName'),
        lane: readOptionalString(input, 'lane'),
        status: input['status'] as CompletedSuiteStatus,
        stalled: readOptionalBoolean(input, 'stalled'),
        durationMs: readOptionalNumber(input, 'durationMs'),
        reason: readOptionalString(input, 'reason'),
        counts,
        logTail: isStringArray(input['logTail']) ? [...input['logTail']] : undefined,
        filePath: readOptionalString(input, 'filePath'),
        rerunCommand: readOptionalString(input, 'rerunCommand'),
      });
    }

    case 'suite_failed': {
      if (!isNonEmptyString(input['suiteId'])) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      if (typeof input['message'] !== 'string') {
        return fail('Expected string message', 'message');
      }
      return ok({
        ...base,
        type: 'suite_failed',
        suiteId: input['suiteId'],
        suiteName: readOptionalString(input, 'suiteName'),
        testName: readOptionalString(input, 'testName'),
        lane: readOptionalString(input, 'lane'),
        status: readOptionalString(input, 'status'),
        stalled: readOptionalBoolean(input, 'stalled'),
        isFirstFailure: readOptionalBoolean(input, 'isFirstFailure'),
        message: input['message'],
        stack: readOptionalString(input, 'stack'),
        logTail: isStringArray(input['logTail']) ? [...input['logTail']] : undefined,
        filePath: readOptionalString(input, 'filePath'),
        rerunCommand: readOptionalString(input, 'rerunCommand'),
        processSnapshot: readOptionalString(input, 'processSnapshot'),
      });
    }

    case 'suite_stall_warning': {
      if (!isNonEmptyString(input['suiteId'])) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      if (!isFiniteNumber(input['idleSec']) || input['idleSec'] < 0) {
        return fail('Expected non-negative number idleSec', 'idleSec');
      }
      return ok({
        ...base,
        type: 'suite_stall_warning',
        suiteId: input['suiteId'],
        suiteName: readOptionalString(input, 'suiteName'),
        lane: readOptionalString(input, 'lane'),
        idleSec: input['idleSec'],
        durationMs: readOptionalNumber(input, 'durationMs'),
        stallWarnSec: readOptionalNumber(input, 'stallWarnSec'),
        stallTimeoutSec: readOptionalNumber(input, 'stallTimeoutSec'),
        message: readOptionalString(input, 'message'),
        logTail: isStringArray(input['logTail']) ? [...input['logTail']] : undefined,
        processSnapshot: readOptionalString(input, 'processSnapshot'),
      });
    }

    case 'suite_stalled': {
      if (!isNonEmptyString(input['suiteId'])) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      if (!isFiniteNumber(input['idleSec']) || input['idleSec'] < 0) {
        return fail('Expected non-negative number idleSec', 'idleSec');
      }
      return ok({
        ...base,
        type: 'suite_stalled',
        suiteId: input['suiteId'],
        suiteName: readOptionalString(input, 'suiteName'),
        lane: readOptionalString(input, 'lane'),
        idleSec: input['idleSec'],
        durationMs: readOptionalNumber(input, 'durationMs'),
        consecutiveStalls: readOptionalNumber(input, 'consecutiveStalls'),
        abortingRun: readOptionalBoolean(input, 'abortingRun'),
        message: readOptionalString(input, 'message'),
        logTail: isStringArray(input['logTail']) ? [...input['logTail']] : undefined,
        processSnapshot: readOptionalString(input, 'processSnapshot'),
      });
    }

    case 'log_chunk': {
      if (!isOneOf(input['stream'], LOG_STREAMS)) {
        return fail(`Invalid stream; expected one of ${LOG_STREAMS.join(', ')}`, 'stream');
      }
      if (!isStringArray(input['lines'])) {
        return fail('Expected string[] lines', 'lines');
      }
      return ok({
        ...base,
        type: 'log_chunk',
        stream: input['stream'] as LogStream,
        lines: [...input['lines']],
        suiteId: readOptionalString(input, 'suiteId'),
        lane: readOptionalString(input, 'lane'),
      });
    }

    case 'alert': {
      if (!isOneOf(input['severity'], ALERT_SEVERITIES)) {
        return fail(`Invalid severity; expected one of ${ALERT_SEVERITIES.join(', ')}`, 'severity');
      }
      if (typeof input['message'] !== 'string') {
        return fail('Expected string message', 'message');
      }
      let phase: RunPhase | undefined;
      if (input['phase'] !== undefined && input['phase'] !== null) {
        if (!isOneOf(input['phase'], RUN_PHASES)) {
          return fail('Invalid phase', 'phase');
        }
        phase = input['phase'] as RunPhase;
      }
      return ok({
        ...base,
        type: 'alert',
        severity: input['severity'] as AlertSeverity,
        category: readOptionalString(input, 'category'),
        suiteId: readOptionalString(input, 'suiteId'),
        phase,
        message: input['message'],
        detail: readOptionalString(input, 'detail'),
        idleSec: readOptionalNumber(input, 'idleSec'),
        elapsedMs: readOptionalNumber(input, 'elapsedMs'),
        logTail: isStringArray(input['logTail']) ? [...input['logTail']] : undefined,
        processSnapshot: readOptionalString(input, 'processSnapshot'),
      });
    }

    case 'host_metrics': {
      const parsed = parseHostMetrics(input['metrics'], 'metrics');
      if (!parsed.ok) {
        return parsed;
      }
      return ok({
        ...base,
        type: 'host_metrics',
        metrics: parsed.value,
      });
    }

    case 'run_finished': {
      if (!isFiniteNumber(input['exitStatus'])) {
        return fail('Expected numeric exitStatus', 'exitStatus');
      }
      const terminal = ['passed', 'failed', 'aborted'] as const;
      let phase: 'passed' | 'failed' | 'aborted' | undefined;
      if (input['phase'] !== undefined && input['phase'] !== null) {
        if (!isOneOf(input['phase'], terminal)) {
          return fail(`Invalid terminal phase`, 'phase');
        }
        phase = input['phase'];
      }
      let counts: Partial<RunCounts> | undefined;
      if (input['counts'] !== undefined && input['counts'] !== null) {
        const parsed = parsePartialCounts(input['counts'], 'counts');
        if (!parsed.ok) {
          return parsed;
        }
        counts = parsed.value;
      }
      return ok({
        ...base,
        type: 'run_finished',
        exitStatus: input['exitStatus'],
        phase,
        detail: readOptionalString(input, 'detail'),
        elapsedMs: readOptionalNumber(input, 'elapsedMs'),
        counts,
      });
    }

    case 'run_aborted': {
      if (!isNonEmptyString(input['reason'])) {
        return fail('Expected non-empty reason', 'reason');
      }
      return ok({
        ...base,
        type: 'run_aborted',
        reason: input['reason'],
        message: readOptionalString(input, 'message'),
        consecutiveStalls: readOptionalNumber(input, 'consecutiveStalls'),
        exitStatus: readOptionalNumber(input, 'exitStatus'),
      });
    }

    case 'idle_grace_tick': {
      if (typeof input['active'] !== 'boolean') {
        return fail('Expected boolean active', 'active');
      }
      if (!isFiniteNumber(input['remainingSec']) || input['remainingSec'] < 0) {
        return fail('Expected non-negative number remainingSec', 'remainingSec');
      }
      if (!isFiniteNumber(input['totalSec']) || input['totalSec'] < 0) {
        return fail('Expected non-negative number totalSec', 'totalSec');
      }
      return ok({
        ...base,
        type: 'idle_grace_tick',
        active: input['active'],
        remainingSec: input['remainingSec'],
        totalSec: input['totalSec'],
        expiresAt: readOptionalString(input, 'expiresAt'),
      });
    }

    case 'heartbeat': {
      let phase: RunPhase | undefined;
      if (input['phase'] !== undefined && input['phase'] !== null) {
        if (!isOneOf(input['phase'], RUN_PHASES)) {
          return fail('Invalid phase', 'phase');
        }
        phase = input['phase'] as RunPhase;
      }
      let counts: Partial<RunCounts> | undefined;
      if (input['counts'] !== undefined && input['counts'] !== null) {
        const parsed = parsePartialCounts(input['counts'], 'counts');
        if (!parsed.ok) {
          return parsed;
        }
        counts = parsed.value;
      }
      let activeSuites: Array<{ id: string; idleSec?: number; durationMs?: number }> | undefined;
      if (input['activeSuites'] !== undefined && input['activeSuites'] !== null) {
        if (!Array.isArray(input['activeSuites'])) {
          return fail('Expected array activeSuites', 'activeSuites');
        }
        activeSuites = [];
        for (let i = 0; i < input['activeSuites'].length; i++) {
          const item = input['activeSuites'][i];
          if (!isRecord(item) || !isNonEmptyString(item['id'])) {
            return fail('Expected active suite sample with non-empty id', `activeSuites[${i}].id`);
          }
          activeSuites.push({
            id: item['id'],
            idleSec: readOptionalNumber(item, 'idleSec'),
            durationMs: readOptionalNumber(item, 'durationMs'),
          });
        }
      }
      return ok({
        ...base,
        type: 'heartbeat',
        phase,
        counts,
        activeSuites,
      });
    }

    default:
      return fail(`Unsupported event type: ${input['type']}`, 'type');
  }
}

export function parseRunSnapshot(input: unknown): ParseResult<RunSnapshot> {
  if (!isRecord(input)) {
    return fail('Expected run snapshot object');
  }
  if (!isNonEmptyString(input['runId'])) {
    return fail('Expected non-empty runId', 'runId');
  }
  if (!isNonEmptyString(input['project'])) {
    return fail('Expected non-empty project', 'project');
  }
  if (!isNonEmptyString(input['source'])) {
    return fail('Expected non-empty source', 'source');
  }
  if (!isNonEmptyString(input['framework'])) {
    return fail('Expected non-empty framework', 'framework');
  }
  if (!isNonEmptyString(input['host'])) {
    return fail('Expected non-empty host', 'host');
  }
  if (!isStringArray(input['command'])) {
    return fail('Expected string[] command', 'command');
  }
  if (!isOneOf(input['phase'], RUN_PHASES)) {
    return fail(`Invalid phase; expected one of ${RUN_PHASES.join(', ')}`, 'phase');
  }
  if (typeof input['phaseDetail'] !== 'string') {
    return fail('Expected string phaseDetail', 'phaseDetail');
  }
  if (!isNonEmptyString(input['startedAt'])) {
    return fail('Expected non-empty startedAt', 'startedAt');
  }
  if (!isNonEmptyString(input['updatedAt'])) {
    return fail('Expected non-empty updatedAt', 'updatedAt');
  }
  if (input['finishedAt'] !== null && !isNonEmptyString(input['finishedAt'])) {
    return fail('Expected string or null for finishedAt', 'finishedAt');
  }
  if (typeof input['pidAlive'] !== 'boolean') {
    return fail('Expected boolean pidAlive', 'pidAlive');
  }
  if (!isFiniteNumber(input['elapsedMs']) || input['elapsedMs'] < 0) {
    return fail('Expected non-negative number elapsedMs', 'elapsedMs');
  }

  const counts = parseRunCounts(input['counts'], 'counts');
  if (!counts.ok) {
    return counts;
  }

  if (!Array.isArray(input['activeSuites'])) {
    return fail('Expected array activeSuites', 'activeSuites');
  }
  const activeSuites: ActiveSuite[] = [];
  for (let i = 0; i < input['activeSuites'].length; i++) {
    const parsed = parseActiveSuite(input['activeSuites'][i], `activeSuites[${i}]`);
    if (!parsed.ok) {
      return parsed;
    }
    activeSuites.push(parsed.value);
  }

  if (!Array.isArray(input['completedSuites'])) {
    return fail('Expected array completedSuites', 'completedSuites');
  }
  const completedSuites: CompletedSuite[] = [];
  for (let i = 0; i < input['completedSuites'].length; i++) {
    const parsed = parseCompletedSuite(input['completedSuites'][i], `completedSuites[${i}]`);
    if (!parsed.ok) {
      return parsed;
    }
    completedSuites.push(parsed.value);
  }

  if (!Array.isArray(input['recentFailures'])) {
    return fail('Expected array recentFailures', 'recentFailures');
  }
  const recentFailures: FailureRecord[] = [];
  for (let i = 0; i < input['recentFailures'].length; i++) {
    const parsed = parseFailureRecord(input['recentFailures'][i], `recentFailures[${i}]`);
    if (!parsed.ok) {
      return parsed;
    }
    recentFailures.push(parsed.value);
  }

  if (!Array.isArray(input['alerts'])) {
    return fail('Expected array alerts', 'alerts');
  }
  const alerts: RunAlert[] = [];
  for (let i = 0; i < input['alerts'].length; i++) {
    const parsed = parseAlert(input['alerts'][i], `alerts[${i}]`);
    if (!parsed.ok) {
      return parsed;
    }
    alerts.push(parsed.value);
  }

  if (!Array.isArray(input['recentLogs'])) {
    return fail('Expected array recentLogs', 'recentLogs');
  }
  const recentLogs: LogEntry[] = [];
  for (let i = 0; i < input['recentLogs'].length; i++) {
    const parsed = parseLogEntry(input['recentLogs'][i], `recentLogs[${i}]`);
    if (!parsed.ok) {
      return parsed;
    }
    recentLogs.push(parsed.value);
  }

  let resourceBudget: ResourceBudget | undefined;
  if (input['resourceBudget'] !== undefined && input['resourceBudget'] !== null) {
    const parsed = parseResourceBudget(input['resourceBudget'], 'resourceBudget');
    if (!parsed.ok) {
      return parsed;
    }
    resourceBudget = parsed.value;
  }

  let idleGrace: IdleGraceState | undefined;
  if (input['idleGrace'] !== undefined && input['idleGrace'] !== null) {
    const parsed = parseIdleGrace(input['idleGrace'], 'idleGrace');
    if (!parsed.ok) {
      return parsed;
    }
    idleGrace = parsed.value;
  }

  let hostMetrics: HostMetrics | undefined;
  if (input['hostMetrics'] !== undefined && input['hostMetrics'] !== null) {
    const parsed = parseHostMetrics(input['hostMetrics'], 'hostMetrics');
    if (!parsed.ok) {
      return parsed;
    }
    hostMetrics = parsed.value;
  }

  const schemaVersion = readOptionalNumber(input, 'schemaVersion') ?? PROTOCOL_VERSION;
  const pid =
    input['pid'] === null || input['pid'] === undefined
      ? null
      : isFiniteNumber(input['pid'])
        ? input['pid']
        : undefined;
  if (pid === undefined) {
    return fail('Expected number or null for pid', 'pid');
  }

  const exitStatus =
    input['exitStatus'] === null || input['exitStatus'] === undefined
      ? null
      : isFiniteNumber(input['exitStatus'])
        ? input['exitStatus']
        : undefined;
  if (exitStatus === undefined) {
    return fail('Expected number or null for exitStatus', 'exitStatus');
  }

  return ok({
    schemaVersion,
    runId: input['runId'],
    project: input['project'],
    source: input['source'],
    service: readOptionalString(input, 'service'),
    framework: input['framework'],
    host: input['host'],
    branch: readOptionalString(input, 'branch'),
    gitSha: readOptionalString(input, 'gitSha'),
    candidatePath: readOptionalString(input, 'candidatePath'),
    command: [...input['command']],
    phase: input['phase'] as RunPhase,
    phaseDetail: input['phaseDetail'],
    phaseStartedAt: readOptionalString(input, 'phaseStartedAt'),
    startedAt: input['startedAt'],
    updatedAt: input['updatedAt'],
    finishedAt: input['finishedAt'] as string | null,
    exitStatus,
    pid,
    pidAlive: input['pidAlive'],
    counts: counts.value,
    estimatedTotalMs:
      input['estimatedTotalMs'] === null ? null : readOptionalNumber(input, 'estimatedTotalMs'),
    elapsedMs: input['elapsedMs'],
    etaMs: input['etaMs'] === null ? null : readOptionalNumber(input, 'etaMs'),
    laneNames: isStringArray(input['laneNames']) ? [...input['laneNames']] : undefined,
    activeSuites,
    completedSuites,
    recentFailures,
    alerts,
    recentLogs,
    resourceBudget,
    idleGrace,
    hostMetrics,
    lastEventSeq: readOptionalNumber(input, 'lastEventSeq'),
    lastOutputAt: readOptionalString(input, 'lastOutputAt'),
    protocolActive: readOptionalBoolean(input, 'protocolActive'),
    sourcePath: readOptionalString(input, 'sourcePath'),
  });
}

function mapStudioPhase(
  rawPhase: unknown,
  exitStatus: number | null | undefined,
  alerts: readonly RunAlert[],
): RunPhase {
  if (typeof rawPhase !== 'string' || !rawPhase.trim()) {
    return 'running';
  }
  const normalized = rawPhase.trim().toLowerCase();
  if (normalized === 'finished') {
    if (alerts.some((item) => item.type === 'run_aborted')) {
      return 'aborted';
    }
    return exitStatus === 0 ? 'passed' : 'failed';
  }
  if (normalized === 'cleanup') {
    return 'cleaning';
  }
  if (normalized === 'idle-grace' || normalized === 'idle_grace') {
    return 'idle_grace';
  }
  if (isOneOf(normalized, RUN_PHASES)) {
    return normalized as RunPhase;
  }
  return 'running';
}

function mapStudioSuiteStatus(rawStatus: unknown, stalled?: boolean): CompletedSuiteStatus {
  if (stalled) {
    return 'stalled';
  }
  const upper = String(rawStatus ?? 'UNKNOWN').toUpperCase();
  if (upper === 'PASS' || upper === 'PASS_SUBSET' || upper === 'PASSED') {
    return 'passed';
  }
  if (upper === 'NOT_VERIFIED' || upper === 'SKIP' || upper === 'SKIPPED') {
    return 'skipped';
  }
  if (upper === 'STALLED') {
    return 'stalled';
  }
  return 'failed';
}

function mapStudioProgressCounts(rawProgress: unknown): {
  counts: Partial<RunCounts>;
  elapsedMs?: number;
  etaMs?: number | null;
} {
  if (!isRecord(rawProgress)) {
    return { counts: {} };
  }
  const counts: Partial<RunCounts> = {};
  const total = readOptionalNumber(rawProgress, 'total');
  const completed = readOptionalNumber(rawProgress, 'completed');
  const passed = readOptionalNumber(rawProgress, 'passed');
  const failed = readOptionalNumber(rawProgress, 'failed');
  const stalled = readOptionalNumber(rawProgress, 'stalled');
  const notVerified = readOptionalNumber(rawProgress, 'notVerified');
  const skipped = readOptionalNumber(rawProgress, 'skipped');
  const running = readOptionalNumber(rawProgress, 'running');

  if (total !== undefined) counts.total = total;
  if (completed !== undefined) counts.completed = completed;
  if (passed !== undefined) counts.passed = passed;
  if (failed !== undefined) counts.failed = failed;
  if (stalled !== undefined) counts.stalled = stalled;
  if (skipped !== undefined) {
    counts.skipped = skipped;
  } else if (notVerified !== undefined) {
    counts.skipped = notVerified;
  }
  if (notVerified !== undefined) counts.notVerified = notVerified;
  if (running !== undefined) counts.running = running;

  const elapsedSec = readOptionalNumber(rawProgress, 'elapsedSeconds');
  const etaSec = rawProgress['etaSeconds'];
  return {
    counts,
    elapsedMs: elapsedSec !== undefined ? Math.round(elapsedSec * 1000) : undefined,
    etaMs: isFiniteNumber(etaSec) ? Math.round(etaSec * 1000) : etaSec === null ? null : undefined,
  };
}

/**
 * Losslessly normalizes a generic file-backed test monitor live-status.json payload
 * (StudioTestFormat) into a canonical Testdometer RunSnapshot.
 */
export function normalizeStudioLiveStatus(
  input: unknown,
  options: NormalizeStudioOptions = {},
): ParseResult<RunSnapshot> {
  if (!isRecord(input)) {
    return fail('Expected studio live-status object');
  }
  if (!isNonEmptyString(input['runId'])) {
    return fail('Expected non-empty runId in live-status', 'runId');
  }
  if (!isNonEmptyString(input['project'])) {
    return fail('Expected non-empty project in live-status', 'project');
  }

  const startedAt = readOptionalString(input, 'startedAt') ?? new Date().toISOString();
  const updatedAt = readOptionalString(input, 'updatedAt') ?? startedAt;
  const updatedMs = Date.parse(updatedAt);
  const service = readOptionalString(input, 'service');
  const framework = options.framework ?? service ?? 'generic';
  const host = options.host ?? 'localhost';
  const command = isStringArray(input['command'])
    ? [...input['command']]
    : typeof input['command'] === 'string' && input['command'].trim()
      ? [input['command']]
      : [];

  const rawAlerts = Array.isArray(input['alerts']) ? input['alerts'] : [];
  const alerts: RunAlert[] = [];
  for (let i = 0; i < rawAlerts.length; i++) {
    const item = rawAlerts[i];
    if (!isRecord(item)) {
      continue;
    }
    const seq = readOptionalNumber(item, 'seq');
    const sev = item['severity'];
    const severity: AlertSeverity = isOneOf(sev, ALERT_SEVERITIES) ? (sev as AlertSeverity) : 'warning';
    alerts.push({
      id: seq !== undefined ? `alert-${seq}` : `alert-${i + 1}`,
      seq,
      type: readOptionalString(item, 'type') ?? 'alert',
      severity,
      suiteId: readOptionalString(item, 'suiteId'),
      message: typeof item['message'] === 'string' ? item['message'] : 'Alert',
      occurredAt: readOptionalString(item, 'at') ?? updatedAt,
      logTail: readOptionalStringArray(item, 'tail'),
      processSnapshot: readOptionalString(item, 'processSnapshot'),
    });
  }

  const exitStatus = isFiniteNumber(input['exitStatus']) ? input['exitStatus'] : null;
  const phase = mapStudioPhase(input['phase'], exitStatus, alerts);
  const finishedAt =
    readOptionalString(input, 'finishedAt') ?? (isTerminalPhase(phase) ? updatedAt : null);

  const rawActive = Array.isArray(input['activeSuites']) ? input['activeSuites'] : [];
  const laneNames: string[] = [];
  const activeSuites: ActiveSuite[] = [];
  for (const item of rawActive) {
    if (!isRecord(item) || !isNonEmptyString(item['id'])) {
      continue;
    }
    const lane = readOptionalString(item, 'lane') ?? 'default';
    if (!laneNames.includes(lane)) {
      laneNames.push(lane);
    }
    const elapsedSec = readOptionalNumber(item, 'elapsedSeconds') ?? 0;
    const idleSec = readOptionalNumber(item, 'idleSeconds') ?? 0;
    const stallWarnSec = readOptionalNumber(item, 'stallWarnSeconds');
    const stallTimeoutSec = readOptionalNumber(item, 'stallKillSeconds');
    const timeoutSec = readOptionalNumber(item, 'timeoutSeconds');
    const suiteStartedAt = readOptionalString(item, 'startedAt') ?? startedAt;
    const lastOutputAt = Number.isFinite(updatedMs)
      ? new Date(Math.max(0, updatedMs - idleSec * 1000)).toISOString()
      : updatedAt;

    let status: SuiteStatus = 'running';
    if (stallTimeoutSec !== undefined && idleSec >= stallTimeoutSec) {
      status = 'stalled';
    } else if (stallWarnSec !== undefined && idleSec >= stallWarnSec) {
      status = 'stall_warning';
    }

    activeSuites.push({
      id: item['id'],
      name: item['id'],
      lane,
      framework,
      stageId: readOptionalString(item, 'stageId'),
      startedAt: suiteStartedAt,
      durationMs: Math.max(0, Math.round(elapsedSec * 1000)),
      lastOutputAt,
      stallWarnSec,
      stallTimeoutSec,
      timeoutSec,
      status,
      lastActivity: readOptionalString(item, 'lastActivity'),
      logTail: [],
    });
  }

  const progress = mapStudioProgressCounts(input['progress']);
  const counts: RunCounts = {
    total: progress.counts.total ?? 0,
    completed: progress.counts.completed ?? 0,
    passed: progress.counts.passed ?? 0,
    failed: progress.counts.failed ?? 0,
    skipped: progress.counts.skipped ?? 0,
    stalled: progress.counts.stalled ?? 0,
    running: progress.counts.running ?? activeSuites.length,
    ...(progress.counts.notVerified !== undefined ? { notVerified: progress.counts.notVerified } : {}),
  };

  const startedMs = Date.parse(startedAt);
  const fallbackElapsedMs =
    Number.isFinite(startedMs) && Number.isFinite(updatedMs) && updatedMs >= startedMs
      ? updatedMs - startedMs
      : 0;

  const baseMeta = {
    runId: input['runId'],
    project: input['project'],
    framework,
    branch: options.branch,
    gitSha: options.gitSha,
    candidatePath: options.candidatePath,
    command,
  };

  const rawFailures = Array.isArray(input['recentFailures']) ? input['recentFailures'] : [];
  const recentFailures: FailureRecord[] = [];
  for (const item of rawFailures) {
    if (!isRecord(item) || !isNonEmptyString(item['id'])) {
      continue;
    }
    const stalled = Boolean(item['stalled']);
    const status = readOptionalString(item, 'status') ?? (stalled ? 'STALLED' : 'FAIL');
    const message = readOptionalString(item, 'reason') ?? (stalled ? 'Suite stalled' : 'Suite failed');
    const logTail = readOptionalStringArray(item, 'tail') ?? [];
    const occurredAt = readOptionalString(item, 'finishedAt') ?? updatedAt;
    const recordBase = {
      suiteId: item['id'],
      suiteName: item['id'],
      status,
      stalled,
      message,
      logTail,
      occurredAt,
    };
    recentFailures.push({
      ...recordBase,
      agentPromptContext: buildAgentFailureContext(baseMeta, recordBase),
    });
  }

  return ok({
    schemaVersion: readOptionalNumber(input, 'schemaVersion') ?? PROTOCOL_VERSION,
    runId: input['runId'],
    project: input['project'],
    source: options.source ?? 'file_watch:studio',
    service,
    framework,
    host,
    branch: options.branch,
    gitSha: options.gitSha,
    candidatePath: options.candidatePath,
    command,
    phase,
    phaseDetail: readOptionalString(input, 'phaseDetail') ?? phase,
    phaseStartedAt: readOptionalString(input, 'phaseStartedAt'),
    startedAt,
    updatedAt,
    finishedAt,
    exitStatus,
    pid: readOptionalNumber(input, 'pid') ?? null,
    pidAlive: options.pidAlive ?? !isTerminalPhase(phase),
    counts,
    estimatedTotalMs: null,
    elapsedMs: progress.elapsedMs ?? fallbackElapsedMs,
    etaMs: progress.etaMs ?? null,
    laneNames,
    activeSuites,
    completedSuites: [],
    recentFailures,
    alerts,
    recentLogs: [],
    resourceBudget: options.resourceBudget ? { ...options.resourceBudget } : undefined,
    idleGrace: options.idleGrace ? { ...options.idleGrace } : undefined,
    lastEventSeq: readOptionalNumber(input, 'lastEventSeq'),
    lastOutputAt: readOptionalString(input, 'lastOutputAt') ?? updatedAt,
    protocolActive: readOptionalBoolean(input, 'protocolActive') ?? true,
    sourcePath: options.sourcePath,
  });
}

/**
 * Losslessly normalizes a generic events.jsonl / @@STUDIO_EVENT record
 * (StudioTestFormat) into a canonical Testdometer TestEvent.
 */
export function normalizeStudioEvent(
  input: unknown,
  options: Pick<NormalizeStudioOptions, 'source' | 'host' | 'framework'> & {
    runId?: string;
    project?: string;
  } = {},
): ParseResult<TestEvent> {
  if (!isRecord(input)) {
    return fail('Expected studio event object');
  }
  if (!isNonEmptyString(input['type'])) {
    return fail('Expected non-empty event type', 'type');
  }

  const runId = readOptionalString(input, 'runId') ?? options.runId;
  if (!runId) {
    return fail('Expected non-empty runId', 'runId');
  }
  const project = readOptionalString(input, 'project') ?? options.project;
  if (!project) {
    return fail('Expected non-empty project', 'project');
  }
  const at = readOptionalString(input, 'at') ?? new Date().toISOString();
  const service = readOptionalString(input, 'service');
  const base = {
    schemaVersion: PROTOCOL_VERSION,
    seq: readOptionalNumber(input, 'seq'),
    at,
    runId,
    project,
    source: options.source ?? 'file_watch:studio',
    service,
    framework: options.framework ?? service,
  };

  switch (input['type']) {
    case 'run_started': {
      const phase = mapStudioPhase(input['phase'] ?? 'starting', null, []);
      return ok({
        ...base,
        type: 'run_started',
        phase,
        detail: readOptionalString(input, 'detail'),
        command: isStringArray(input['command']) ? [...input['command']] : undefined,
        pid: readOptionalNumber(input, 'pid'),
        host: options.host,
      });
    }

    case 'phase_changed': {
      const phase = mapStudioPhase(input['phase'], null, []);
      return ok({
        ...base,
        type: 'phase_changed',
        phase,
        detail: readOptionalString(input, 'detail'),
        phaseIndex: readOptionalNumber(input, 'phaseIndex'),
        phaseTotal: readOptionalNumber(input, 'phaseTotal'),
      });
    }

    case 'plan_ready': {
      const total = readOptionalNumber(input, 'total');
      if (total === undefined || total < 0) {
        return fail('Expected non-negative number total', 'total');
      }
      const estSec = readOptionalNumber(input, 'estimatedTotalSeconds');
      return ok({
        ...base,
        type: 'plan_ready',
        total,
        estimatedTotalMs: estSec !== undefined ? Math.round(estSec * 1000) : undefined,
        scope: readOptionalString(input, 'scope'),
      });
    }

    case 'suite_started': {
      const suiteId = readOptionalString(input, 'suiteId');
      if (!suiteId) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      return ok({
        ...base,
        type: 'suite_started',
        suiteId,
        suiteName: readOptionalString(input, 'suiteName') ?? suiteId,
        lane: readOptionalString(input, 'lane'),
        stageId: readOptionalString(input, 'stageId'),
        startedAt: readOptionalString(input, 'startedAt'),
        stallWarnSec: readOptionalNumber(input, 'stallWarnSeconds'),
        stallTimeoutSec: readOptionalNumber(input, 'stallKillSeconds'),
        timeoutSec: readOptionalNumber(input, 'timeoutSeconds'),
        detail: readOptionalString(input, 'detail'),
      });
    }

    case 'suite_progress': {
      const suiteId = readOptionalString(input, 'suiteId');
      if (!suiteId) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      const elapsedSec = readOptionalNumber(input, 'elapsedSeconds');
      return ok({
        ...base,
        type: 'suite_progress',
        suiteId,
        detail: readOptionalString(input, 'detail'),
        durationMs: elapsedSec !== undefined ? Math.round(elapsedSec * 1000) : undefined,
      });
    }

    case 'suite_finished': {
      const suiteId = readOptionalString(input, 'suiteId');
      if (!suiteId) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      const stalled = Boolean(input['stalled']);
      const durationSec = readOptionalNumber(input, 'durationSeconds');
      const rawCounts = mapStudioProgressCounts(input['counts']);
      return ok({
        ...base,
        type: 'suite_finished',
        suiteId,
        status: mapStudioSuiteStatus(input['status'], stalled),
        stalled,
        durationMs: durationSec !== undefined ? Math.round(durationSec * 1000) : undefined,
        reason: readOptionalString(input, 'reason'),
        counts: Object.keys(rawCounts.counts).length > 0 ? rawCounts.counts : undefined,
        logTail: readOptionalStringArray(input, 'tail'),
      });
    }

    case 'suite_failed': {
      const suiteId = readOptionalString(input, 'suiteId');
      if (!suiteId) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      const stalled = Boolean(input['stalled']);
      return ok({
        ...base,
        type: 'suite_failed',
        suiteId,
        status: readOptionalString(input, 'status') ?? (stalled ? 'STALLED' : 'FAIL'),
        stalled,
        isFirstFailure: readOptionalBoolean(input, 'isFirstFailure'),
        message: readOptionalString(input, 'reason') ?? readOptionalString(input, 'message') ?? 'Suite failed',
        logTail: readOptionalStringArray(input, 'tail'),
      });
    }

    case 'suite_stall_warning': {
      const suiteId = readOptionalString(input, 'suiteId');
      if (!suiteId) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      const idleSec = readOptionalNumber(input, 'idleSeconds') ?? 0;
      const elapsedSec = readOptionalNumber(input, 'elapsedSeconds');
      return ok({
        ...base,
        type: 'suite_stall_warning',
        suiteId,
        idleSec,
        durationMs: elapsedSec !== undefined ? Math.round(elapsedSec * 1000) : undefined,
        stallTimeoutSec: readOptionalNumber(input, 'stallKillSeconds'),
        message: readOptionalString(input, 'message'),
        logTail: readOptionalStringArray(input, 'tail'),
        processSnapshot: readOptionalString(input, 'processSnapshot'),
      });
    }

    case 'suite_stalled': {
      const suiteId = readOptionalString(input, 'suiteId');
      if (!suiteId) {
        return fail('Expected non-empty suiteId', 'suiteId');
      }
      const idleSec = readOptionalNumber(input, 'idleSeconds') ?? 0;
      const elapsedSec = readOptionalNumber(input, 'elapsedSeconds');
      return ok({
        ...base,
        type: 'suite_stalled',
        suiteId,
        idleSec,
        durationMs: elapsedSec !== undefined ? Math.round(elapsedSec * 1000) : undefined,
        consecutiveStalls: readOptionalNumber(input, 'consecutiveStalls'),
        abortingRun: readOptionalBoolean(input, 'abortingRun'),
        message: readOptionalString(input, 'message'),
        logTail: readOptionalStringArray(input, 'tail'),
        processSnapshot: readOptionalString(input, 'processSnapshot'),
      });
    }

    case 'phase_stalled': {
      const sev = input['severity'];
      const severity: AlertSeverity = isOneOf(sev, ALERT_SEVERITIES) ? (sev as AlertSeverity) : 'warning';
      const elapsedSec = readOptionalNumber(input, 'elapsedSeconds');
      return ok({
        ...base,
        type: 'alert',
        severity,
        category: 'phase_stalled',
        phase: mapStudioPhase(input['phase'], null, []),
        detail: readOptionalString(input, 'detail'),
        idleSec: readOptionalNumber(input, 'idleSeconds'),
        elapsedMs: elapsedSec !== undefined ? Math.round(elapsedSec * 1000) : undefined,
        message: readOptionalString(input, 'message') ?? 'Phase stalled without advancing',
        logTail: readOptionalStringArray(input, 'tail'),
      });
    }

    case 'run_aborted': {
      const reason = readOptionalString(input, 'reason') ?? 'Run aborted';
      return ok({
        ...base,
        type: 'run_aborted',
        reason,
        message: readOptionalString(input, 'message'),
        consecutiveStalls: readOptionalNumber(input, 'consecutiveStalls'),
      });
    }

    case 'run_finished': {
      const exitStatus = readOptionalNumber(input, 'exitStatus');
      if (exitStatus === undefined) {
        return fail('Expected numeric exitStatus', 'exitStatus');
      }
      const elapsedSec = readOptionalNumber(input, 'elapsedSeconds');
      const progress = mapStudioProgressCounts(input['progress']);
      return ok({
        ...base,
        type: 'run_finished',
        exitStatus,
        elapsedMs: elapsedSec !== undefined ? Math.round(elapsedSec * 1000) : progress.elapsedMs,
        counts: Object.keys(progress.counts).length > 0 ? progress.counts : undefined,
      });
    }

    case 'heartbeat': {
      const progress = mapStudioProgressCounts(input['progress']);
      const rawSuites = Array.isArray(input['activeSuites']) ? input['activeSuites'] : undefined;
      const activeSuites = rawSuites
        ?.filter((item): item is Record<string, unknown> => isRecord(item) && isNonEmptyString(item['id']))
        .map((item) => {
          const elapsedSec = readOptionalNumber(item, 'elapsedSeconds');
          return {
            id: item['id'] as string,
            idleSec: readOptionalNumber(item, 'idleSeconds'),
            durationMs: elapsedSec !== undefined ? Math.round(elapsedSec * 1000) : undefined,
          };
        });
      return ok({
        ...base,
        type: 'heartbeat',
        phase: input['phase'] !== undefined ? mapStudioPhase(input['phase'], null, []) : undefined,
        counts: Object.keys(progress.counts).length > 0 ? progress.counts : undefined,
        activeSuites,
      });
    }

    default:
      return fail(`Unsupported studio event type: ${input['type']}`, 'type');
  }
}

/**
 * Parses a prefixed stdout protocol line (either @@TESTDOMETER_EVENT or @@STUDIO_EVENT).
 * Returns null if the line does not carry a recognized protocol prefix.
 */
export function parsePrefixedEventLine(
  line: string,
  fallback?: { runId?: string; project?: string; source?: string; framework?: string },
): ParseResult<TestEvent> | null {
  const trimmed = line.trim();
  if (trimmed.startsWith(TESTDOMETER_EVENT_PREFIX)) {
    const rawJson = trimmed.slice(TESTDOMETER_EVENT_PREFIX.length).trim();
    try {
      const parsed: unknown = JSON.parse(rawJson);
      return parseTestEvent(parsed);
    } catch {
      return fail('Invalid JSON payload after @@TESTDOMETER_EVENT prefix');
    }
  }
  if (trimmed.startsWith(STUDIO_EVENT_PREFIX)) {
    const rawJson = trimmed.slice(STUDIO_EVENT_PREFIX.length).trim();
    try {
      const parsed: unknown = JSON.parse(rawJson);
      return normalizeStudioEvent(parsed, fallback);
    } catch {
      return fail('Invalid JSON payload after @@STUDIO_EVENT prefix');
    }
  }
  return null;
}
