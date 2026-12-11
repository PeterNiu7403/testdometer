import {
  PROTOCOL_VERSION,
  isTerminalPhase,
  type ActiveSuite,
  type CompletedSuite,
  type FailureRecord,
  type LogEntry,
  type ResourceBudget,
  type RunAlert,
  type RunCounts,
  type RunPhase,
  type RunSnapshot,
  type StallAssessment,
  type TestEvent,
} from './types.js';

const MAX_SUITE_LOG_TAIL = 30;
const MAX_RECENT_LOGS = 200;
const MAX_RECENT_FAILURES = 50;
const MAX_ALERTS = 100;
const MAX_COMPLETED_SUITES = 500;

export interface CreateRunSnapshotInit {
  runId: string;
  project: string;
  source?: string;
  service?: string;
  framework?: string;
  host?: string;
  branch?: string;
  gitSha?: string;
  candidatePath?: string;
  command?: string[];
  phase?: RunPhase;
  phaseDetail?: string;
  startedAt?: string;
  pid?: number | null;
  pidAlive?: boolean;
  resourceBudget?: ResourceBudget;
  sourcePath?: string;
}

export function createEmptyRunCounts(): RunCounts {
  return {
    total: 0,
    completed: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    stalled: 0,
    running: 0,
  };
}

export function createEmptyRunSnapshot(init: CreateRunSnapshotInit): RunSnapshot {
  const startedAt = init.startedAt ?? new Date().toISOString();
  const phase = init.phase ?? 'starting';
  return {
    schemaVersion: PROTOCOL_VERSION,
    runId: init.runId,
    project: init.project,
    source: init.source ?? 'http',
    service: init.service,
    framework: init.framework ?? 'generic',
    host: init.host ?? 'localhost',
    branch: init.branch,
    gitSha: init.gitSha,
    candidatePath: init.candidatePath,
    command: init.command ? [...init.command] : [],
    phase,
    phaseDetail: init.phaseDetail ?? 'Initializing test run',
    phaseStartedAt: startedAt,
    startedAt,
    updatedAt: startedAt,
    finishedAt: isTerminalPhase(phase) ? startedAt : null,
    exitStatus: null,
    pid: init.pid ?? null,
    pidAlive: init.pidAlive ?? !isTerminalPhase(phase),
    counts: createEmptyRunCounts(),
    estimatedTotalMs: null,
    elapsedMs: 0,
    etaMs: null,
    laneNames: [],
    activeSuites: [],
    completedSuites: [],
    recentFailures: [],
    alerts: [],
    recentLogs: [],
    resourceBudget: init.resourceBudget ? { ...init.resourceBudget } : undefined,
    lastOutputAt: startedAt,
    protocolActive: true,
    sourcePath: init.sourcePath,
  };
}

function parseTimestampMs(iso: string | undefined | null): number | null {
  if (!iso) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

function appendCapped<T>(list: readonly T[], items: readonly T[], limit: number): T[] {
  if (items.length === 0) {
    return [...list];
  }
  const combined = [...list, ...items];
  return combined.length > limit ? combined.slice(combined.length - limit) : combined;
}

function addLaneName(existing: readonly string[] | undefined, lane: string | undefined): string[] {
  const list = existing ? [...existing] : [];
  if (lane && !list.includes(lane)) {
    list.push(lane);
  }
  return list;
}

function computeEtaMs(
  counts: RunCounts,
  elapsedMs: number,
  estimatedTotalMs: number | null | undefined,
): number | null {
  if (counts.total <= 0 || counts.completed >= counts.total) {
    return null;
  }
  if (counts.completed > 0 && elapsedMs > 0) {
    return Math.round((elapsedMs / counts.completed) * (counts.total - counts.completed));
  }
  if (typeof estimatedTotalMs === 'number' && estimatedTotalMs > elapsedMs) {
    return Math.round(estimatedTotalMs - elapsedMs);
  }
  return null;
}

function computeElapsedMs(
  snapshot: RunSnapshot,
  eventAt: string,
  explicitElapsedMs?: number,
): number {
  if (typeof explicitElapsedMs === 'number' && Number.isFinite(explicitElapsedMs) && explicitElapsedMs >= 0) {
    return Math.round(explicitElapsedMs);
  }
  const startMs = parseTimestampMs(snapshot.startedAt);
  const atMs = parseTimestampMs(eventAt);
  if (startMs !== null && atMs !== null && atMs >= startMs) {
    return Math.max(snapshot.elapsedMs, atMs - startMs);
  }
  return snapshot.elapsedMs;
}

function mergeCounts(base: RunCounts, patch: Partial<RunCounts> | undefined, activeCount: number): RunCounts {
  const merged: RunCounts = {
    total: patch?.total ?? base.total,
    completed: patch?.completed ?? base.completed,
    passed: patch?.passed ?? base.passed,
    failed: patch?.failed ?? base.failed,
    skipped: patch?.skipped ?? base.skipped,
    stalled: patch?.stalled ?? base.stalled,
    running: activeCount,
  };
  const notVerified = patch?.notVerified ?? base.notVerified;
  if (notVerified !== undefined) {
    merged.notVerified = notVerified;
  }
  return merged;
}

export function computeStallRatio(
  suite: Pick<ActiveSuite, 'lastOutputAt' | 'stallWarnSec' | 'stallTimeoutSec' | 'status'>,
  nowMs: number = Date.now(),
): StallAssessment {
  const lastMs = parseTimestampMs(suite.lastOutputAt);
  const rawIdleSec = lastMs === null ? 0 : Math.max(0, (nowMs - lastMs) / 1000);
  const idleSec = roundTwo(rawIdleSec);

  const warnSec =
    typeof suite.stallWarnSec === 'number' && Number.isFinite(suite.stallWarnSec) && suite.stallWarnSec > 0
      ? suite.stallWarnSec
      : null;
  const timeoutSec =
    typeof suite.stallTimeoutSec === 'number' &&
    Number.isFinite(suite.stallTimeoutSec) &&
    suite.stallTimeoutSec > 0
      ? suite.stallTimeoutSec
      : null;

  const warnRatio = warnSec !== null ? roundTwo(rawIdleSec / warnSec) : 0;
  const denominator = timeoutSec ?? warnSec;
  const ratio = denominator !== null ? roundTwo(rawIdleSec / denominator) : 0;

  let level: StallAssessment['level'] = 'healthy';
  if (suite.status === 'stalled' || (timeoutSec !== null && rawIdleSec >= timeoutSec)) {
    level = 'stalled';
  } else if (suite.status === 'stall_warning' || (warnSec !== null && rawIdleSec >= warnSec)) {
    level = 'warning';
  }

  return {
    idleSec,
    warnSec,
    timeoutSec,
    ratio,
    warnRatio,
    level,
  };
}

export type AgentFailureInput = Omit<FailureRecord, 'agentPromptContext'> & {
  agentPromptContext?: string;
};

export function buildAgentFailureContext(
  run: Pick<
    RunSnapshot,
    'runId' | 'project' | 'framework' | 'branch' | 'gitSha' | 'candidatePath' | 'command'
  >,
  failure: AgentFailureInput,
): string {
  const lines: string[] = [];
  const label = failure.stalled ? 'Test stall' : 'Test failure';
  lines.push(`### ${label}: ${failure.suiteName}`);
  lines.push(`- Project: ${run.project} (${run.framework})`);
  lines.push(`- Run ID: ${run.runId}`);
  lines.push(`- Suite ID: ${failure.suiteId}`);
  if (failure.testName) {
    lines.push(`- Test: ${failure.testName}`);
  }
  if (failure.filePath) {
    lines.push(`- File: ${failure.filePath}`);
  }
  if (run.branch || run.gitSha) {
    const refParts = [run.branch, run.gitSha ? run.gitSha.slice(0, 12) : undefined].filter(Boolean);
    lines.push(`- Git: ${refParts.join(' @ ')}`);
  }
  if (run.candidatePath) {
    lines.push(`- Path: ${run.candidatePath}`);
  }
  if (failure.status) {
    lines.push(`- Status: ${failure.status}`);
  }
  lines.push(`- Occurred: ${failure.occurredAt}`);

  const rerun = failure.rerunCommand ?? (run.command.length > 0 ? run.command.join(' ') : undefined);
  if (rerun) {
    lines.push(`- Re-run: \`${rerun}\``);
  }

  lines.push('');
  lines.push('Error:');
  lines.push(failure.message);

  if (failure.stack) {
    const stackLines = failure.stack.split(/\r?\n/).slice(0, 20);
    lines.push('');
    lines.push('Stack:');
    lines.push('```');
    lines.push(...stackLines);
    lines.push('```');
  }

  if (failure.logTail.length > 0) {
    lines.push('');
    lines.push('Recent log tail:');
    lines.push('```');
    lines.push(...failure.logTail.slice(-15));
    lines.push('```');
  }

  if (failure.processSnapshot) {
    lines.push('');
    lines.push('Process snapshot:');
    lines.push('```');
    lines.push(...failure.processSnapshot.split(/\r?\n/).slice(0, 10));
    lines.push('```');
  }

  return lines.join('\n');
}

function upsertFailure(
  run: RunSnapshot,
  existing: readonly FailureRecord[],
  input: AgentFailureInput,
): FailureRecord[] {
  const agentPromptContext = input.agentPromptContext || buildAgentFailureContext(run, input);
  const record: FailureRecord = {
    suiteId: input.suiteId,
    suiteName: input.suiteName,
    testName: input.testName,
    status: input.status,
    stalled: input.stalled,
    message: input.message,
    stack: input.stack,
    logTail: input.logTail.slice(-15),
    rerunCommand: input.rerunCommand,
    filePath: input.filePath,
    occurredAt: input.occurredAt,
    processSnapshot: input.processSnapshot,
    agentPromptContext,
  };

  const matchIndex = existing.findIndex(
    (item) =>
      item.suiteId === record.suiteId &&
      (item.testName ?? '') === (record.testName ?? ''),
  );
  if (matchIndex >= 0) {
    const next = [...existing];
    next[matchIndex] = record;
    return next;
  }
  return appendCapped(existing, [record], MAX_RECENT_FAILURES);
}

function makeAlertId(event: TestEvent, fallbackIndex: number): string {
  return event.seq !== undefined ? `alert-${event.seq}` : `alert-${event.type}-${fallbackIndex}`;
}

export function reduceRunSnapshot(snapshot: RunSnapshot, event: TestEvent): RunSnapshot {
  const nextSeq =
    event.seq !== undefined
      ? Math.max(snapshot.lastEventSeq ?? 0, event.seq)
      : snapshot.lastEventSeq;

  const base: RunSnapshot = {
    ...snapshot,
    source: event.source ?? snapshot.source,
    service: event.service ?? snapshot.service,
    framework: event.framework ?? snapshot.framework,
    updatedAt: event.at,
    lastEventSeq: nextSeq,
    protocolActive: true,
  };

  switch (event.type) {
    case 'run_started': {
      const phase = event.phase ?? 'starting';
      const startedAt = event.at || base.startedAt;
      return {
        ...base,
        phase,
        phaseDetail: event.detail ?? 'Starting test run',
        phaseStartedAt: startedAt,
        startedAt,
        finishedAt: isTerminalPhase(phase) ? startedAt : null,
        exitStatus: null,
        command: event.command ? [...event.command] : base.command,
        pid: event.pid ?? base.pid,
        pidAlive: !isTerminalPhase(phase),
        host: event.host ?? base.host,
        branch: event.branch ?? base.branch,
        gitSha: event.gitSha ?? base.gitSha,
        candidatePath: event.candidatePath ?? base.candidatePath,
        resourceBudget: event.resourceBudget ? { ...event.resourceBudget } : base.resourceBudget,
        lastOutputAt: startedAt,
        elapsedMs: 0,
        etaMs: computeEtaMs(base.counts, 0, base.estimatedTotalMs),
      };
    }

    case 'phase_changed': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const idleGrace =
        event.phase !== 'idle_grace' && base.idleGrace?.active
          ? { ...base.idleGrace, active: false, remainingSec: 0 }
          : base.idleGrace;
      return {
        ...base,
        phase: event.phase,
        phaseDetail: event.detail ?? event.phase,
        phaseStartedAt: event.at,
        finishedAt: isTerminalPhase(event.phase) ? (base.finishedAt ?? event.at) : base.finishedAt,
        pidAlive: isTerminalPhase(event.phase) ? false : base.pidAlive,
        elapsedMs,
        etaMs: computeEtaMs(base.counts, elapsedMs, base.estimatedTotalMs),
        lastOutputAt: event.at,
        idleGrace,
      };
    }

    case 'plan_ready': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const counts: RunCounts = {
        ...base.counts,
        total: Math.max(0, Math.round(event.total)),
        running: base.activeSuites.length,
      };
      const estimatedTotalMs =
        event.estimatedTotalMs !== undefined ? event.estimatedTotalMs : base.estimatedTotalMs;
      let laneNames = base.laneNames ? [...base.laneNames] : [];
      if (event.lanes) {
        for (const lane of event.lanes) {
          laneNames = addLaneName(laneNames, lane);
        }
      }
      return {
        ...base,
        counts,
        estimatedTotalMs,
        elapsedMs,
        etaMs: computeEtaMs(counts, elapsedMs, estimatedTotalMs),
        laneNames,
        lastOutputAt: event.at,
      };
    }

    case 'suite_started': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const lane = event.lane ?? 'default';
      const startedAt = event.startedAt ?? event.at;
      const newSuite: ActiveSuite = {
        id: event.suiteId,
        name: event.suiteName ?? event.suiteId,
        lane,
        worker: event.worker,
        framework: event.framework ?? base.framework,
        stageId: event.stageId,
        startedAt,
        durationMs: 0,
        expectedDurationMs: event.expectedDurationMs,
        lastOutputAt: event.at,
        stallWarnSec: event.stallWarnSec,
        stallTimeoutSec: event.stallTimeoutSec,
        timeoutSec: event.timeoutSec,
        status: 'running',
        progress: 0,
        lastActivity: event.detail ?? 'started',
        logTail: [],
      };
      const activeSuites = [
        ...base.activeSuites.filter((item) => item.id !== event.suiteId),
        newSuite,
      ];
      const counts: RunCounts = {
        ...base.counts,
        running: activeSuites.length,
      };
      const nextPhase: RunPhase =
        base.phase === 'queued' || base.phase === 'starting' || base.phase === 'preparing'
          ? 'running'
          : base.phase;
      return {
        ...base,
        phase: nextPhase,
        phaseDetail: nextPhase !== base.phase ? 'Running test suites' : base.phaseDetail,
        counts,
        elapsedMs,
        etaMs: computeEtaMs(counts, elapsedMs, base.estimatedTotalMs),
        laneNames: addLaneName(base.laneNames, lane),
        activeSuites,
        lastOutputAt: event.at,
      };
    }

    case 'suite_progress': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const activeSuites = base.activeSuites.map((suite) => {
        if (suite.id !== event.suiteId) {
          return suite;
        }
        const startMs = parseTimestampMs(suite.startedAt);
        const atMs = parseTimestampMs(event.at);
        const computedDuration =
          event.durationMs !== undefined
            ? Math.max(0, Math.round(event.durationMs))
            : startMs !== null && atMs !== null && atMs >= startMs
              ? Math.max(suite.durationMs, atMs - startMs)
              : suite.durationMs;
        const logTail = event.logLine
          ? appendCapped(suite.logTail, [event.logLine], MAX_SUITE_LOG_TAIL)
          : suite.logTail;
        return {
          ...suite,
          name: event.suiteName ?? suite.name,
          lane: event.lane ?? suite.lane,
          durationMs: computedDuration,
          lastOutputAt: event.at,
          progress: event.progress !== undefined ? event.progress : suite.progress,
          lastActivity: event.detail ?? suite.lastActivity,
          status: suite.status === 'stall_warning' ? 'running' : suite.status,
          logTail,
        };
      });
      return {
        ...base,
        elapsedMs,
        etaMs: computeEtaMs(base.counts, elapsedMs, base.estimatedTotalMs),
        activeSuites,
        lastOutputAt: event.at,
      };
    }

    case 'suite_finished': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const existingActive = base.activeSuites.find((item) => item.id === event.suiteId);
      const activeSuites = base.activeSuites.filter((item) => item.id !== event.suiteId);

      const startMs = parseTimestampMs(existingActive?.startedAt);
      const atMs = parseTimestampMs(event.at);
      const durationMs =
        event.durationMs !== undefined
          ? Math.max(0, Math.round(event.durationMs))
          : startMs !== null && atMs !== null && atMs >= startMs
            ? atMs - startMs
            : (existingActive?.durationMs ?? 0);

      const effectiveStatus = event.stalled ? 'stalled' : event.status;
      const priorStalledIndex = base.completedSuites.findIndex(
        (item) => item.id === event.suiteId && item.status === 'stalled',
      );
      const alreadyCountedAsStalled = effectiveStatus === 'stalled' && priorStalledIndex >= 0;

      const completedEntry: CompletedSuite = {
        id: event.suiteId,
        name: event.suiteName ?? existingActive?.name ?? event.suiteId,
        lane: event.lane ?? existingActive?.lane ?? 'default',
        worker: existingActive?.worker,
        framework: event.framework ?? existingActive?.framework ?? base.framework,
        stageId: existingActive?.stageId,
        startedAt: existingActive?.startedAt,
        finishedAt: event.at,
        durationMs,
        status: effectiveStatus,
        reason: event.reason,
        counts: event.counts,
      };

      let completedSuites: CompletedSuite[];
      if (alreadyCountedAsStalled) {
        completedSuites = [...base.completedSuites];
        completedSuites[priorStalledIndex] = completedEntry;
      } else {
        completedSuites = appendCapped(base.completedSuites, [completedEntry], MAX_COMPLETED_SUITES);
      }

      const counts: RunCounts = {
        ...base.counts,
        running: activeSuites.length,
      };
      if (!alreadyCountedAsStalled) {
        counts.completed += 1;
        if (effectiveStatus === 'passed') {
          counts.passed += 1;
        } else if (effectiveStatus === 'skipped') {
          counts.skipped += 1;
        } else if (effectiveStatus === 'stalled') {
          counts.failed += 1;
          counts.stalled += 1;
        } else {
          counts.failed += 1;
        }
      }

      let recentFailures = base.recentFailures;
      const alreadyRecordedFailure = recentFailures.some((item) => item.suiteId === event.suiteId);
      if ((effectiveStatus === 'failed' || effectiveStatus === 'stalled') && !alreadyRecordedFailure) {
        recentFailures = upsertFailure(base, recentFailures, {
          suiteId: event.suiteId,
          suiteName: completedEntry.name,
          status: effectiveStatus.toUpperCase(),
          stalled: effectiveStatus === 'stalled',
          message: event.reason ?? (effectiveStatus === 'stalled' ? 'Suite stalled' : 'Suite failed'),
          logTail: event.logTail ?? existingActive?.logTail ?? [],
          filePath: event.filePath,
          rerunCommand: event.rerunCommand,
          occurredAt: event.at,
        });
      }

      return {
        ...base,
        counts,
        elapsedMs,
        etaMs: computeEtaMs(counts, elapsedMs, base.estimatedTotalMs),
        laneNames: addLaneName(base.laneNames, completedEntry.lane),
        activeSuites,
        completedSuites,
        recentFailures,
        lastOutputAt: event.at,
      };
    }

    case 'suite_failed': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const activeMatch = base.activeSuites.find((item) => item.id === event.suiteId);
      const activeSuites = base.activeSuites.map((suite) =>
        suite.id === event.suiteId ? { ...suite, status: 'failed' as const, lastOutputAt: event.at } : suite,
      );
      const recentFailures = upsertFailure(base, base.recentFailures, {
        suiteId: event.suiteId,
        suiteName: event.suiteName ?? activeMatch?.name ?? event.suiteId,
        testName: event.testName,
        status: event.status ?? (event.stalled ? 'STALLED' : 'FAIL'),
        stalled: event.stalled,
        message: event.message,
        stack: event.stack,
        logTail: event.logTail ?? activeMatch?.logTail ?? [],
        rerunCommand: event.rerunCommand,
        filePath: event.filePath,
        occurredAt: event.at,
        processSnapshot: event.processSnapshot,
      });
      return {
        ...base,
        elapsedMs,
        etaMs: computeEtaMs(base.counts, elapsedMs, base.estimatedTotalMs),
        activeSuites,
        recentFailures,
        lastOutputAt: event.at,
      };
    }

    case 'suite_stall_warning': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const message =
        event.message ??
        `${event.suiteName ?? event.suiteId} has produced no output for ${Math.round(event.idleSec)}s`;
      const activeSuites = base.activeSuites.map((suite) => {
        if (suite.id !== event.suiteId) {
          return suite;
        }
        return {
          ...suite,
          status: 'stall_warning' as const,
          durationMs: event.durationMs !== undefined ? Math.round(event.durationMs) : suite.durationMs,
          stallWarnSec: event.stallWarnSec ?? suite.stallWarnSec,
          stallTimeoutSec: event.stallTimeoutSec ?? suite.stallTimeoutSec,
          lastActivity: `STALL WARNING (${Math.round(event.idleSec)}s idle)`,
          logTail: event.logTail ? event.logTail.slice(-MAX_SUITE_LOG_TAIL) : suite.logTail,
        };
      });
      const alert: RunAlert = {
        id: makeAlertId(event, base.alerts.length + 1),
        seq: event.seq,
        type: 'suite_stall_warning',
        severity: 'warning',
        suiteId: event.suiteId,
        message,
        occurredAt: event.at,
        logTail: event.logTail,
        processSnapshot: event.processSnapshot,
      };
      return {
        ...base,
        elapsedMs,
        etaMs: computeEtaMs(base.counts, elapsedMs, base.estimatedTotalMs),
        activeSuites,
        alerts: appendCapped(base.alerts, [alert], MAX_ALERTS),
      };
    }

    case 'suite_stalled': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const existingActive = base.activeSuites.find((item) => item.id === event.suiteId);
      const activeSuites = base.activeSuites.filter((item) => item.id !== event.suiteId);
      const suiteName = event.suiteName ?? existingActive?.name ?? event.suiteId;
      const lane = event.lane ?? existingActive?.lane ?? 'default';
      const message =
        event.message ?? `${suiteName} stalled after ${Math.round(event.idleSec)}s idle and was terminated`;

      const alreadyCompletedStalled = base.completedSuites.some(
        (item) => item.id === event.suiteId && item.status === 'stalled',
      );
      const completedEntry: CompletedSuite = {
        id: event.suiteId,
        name: suiteName,
        lane,
        worker: existingActive?.worker,
        framework: event.framework ?? existingActive?.framework ?? base.framework,
        stageId: existingActive?.stageId,
        startedAt: existingActive?.startedAt,
        finishedAt: event.at,
        durationMs: event.durationMs !== undefined ? Math.round(event.durationMs) : (existingActive?.durationMs ?? 0),
        status: 'stalled',
        reason: message,
      };
      const completedSuites = alreadyCompletedStalled
        ? base.completedSuites
        : appendCapped(base.completedSuites, [completedEntry], MAX_COMPLETED_SUITES);

      const counts: RunCounts = {
        ...base.counts,
        running: activeSuites.length,
        completed: alreadyCompletedStalled ? base.counts.completed : base.counts.completed + 1,
        failed: alreadyCompletedStalled ? base.counts.failed : base.counts.failed + 1,
        stalled: alreadyCompletedStalled ? base.counts.stalled : base.counts.stalled + 1,
      };

      const alert: RunAlert = {
        id: makeAlertId(event, base.alerts.length + 1),
        seq: event.seq,
        type: 'suite_stalled',
        severity: 'critical',
        suiteId: event.suiteId,
        message,
        occurredAt: event.at,
        logTail: event.logTail,
        processSnapshot: event.processSnapshot,
      };

      const recentFailures = upsertFailure(base, base.recentFailures, {
        suiteId: event.suiteId,
        suiteName,
        status: 'STALLED',
        stalled: true,
        message,
        logTail: event.logTail ?? existingActive?.logTail ?? [],
        occurredAt: event.at,
        processSnapshot: event.processSnapshot,
      });

      return {
        ...base,
        counts,
        elapsedMs,
        etaMs: computeEtaMs(counts, elapsedMs, base.estimatedTotalMs),
        activeSuites,
        completedSuites,
        recentFailures,
        alerts: appendCapped(base.alerts, [alert], MAX_ALERTS),
      };
    }

    case 'log_chunk': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const entries: LogEntry[] = event.lines.map((line) => ({
        at: event.at,
        stream: event.stream,
        suiteId: event.suiteId,
        lane: event.lane,
        line,
      }));
      const recentLogs = appendCapped(base.recentLogs, entries, MAX_RECENT_LOGS);
      const activeSuites = event.suiteId
        ? base.activeSuites.map((suite) => {
            if (suite.id !== event.suiteId) {
              return suite;
            }
            const lastLine = event.lines[event.lines.length - 1];
            return {
              ...suite,
              lastOutputAt: event.at,
              lastActivity: lastLine ?? suite.lastActivity,
              status: suite.status === 'stall_warning' ? 'running' : suite.status,
              logTail: appendCapped(suite.logTail, event.lines, MAX_SUITE_LOG_TAIL),
            };
          })
        : base.activeSuites;
      return {
        ...base,
        elapsedMs,
        etaMs: computeEtaMs(base.counts, elapsedMs, base.estimatedTotalMs),
        activeSuites,
        recentLogs,
        lastOutputAt: event.at,
      };
    }

    case 'alert': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const alert: RunAlert = {
        id: makeAlertId(event, base.alerts.length + 1),
        seq: event.seq,
        type: event.category ?? 'alert',
        severity: event.severity,
        suiteId: event.suiteId,
        message: event.message,
        occurredAt: event.at,
        detail: event.detail,
        logTail: event.logTail,
        processSnapshot: event.processSnapshot,
      };
      return {
        ...base,
        elapsedMs,
        etaMs: computeEtaMs(base.counts, elapsedMs, base.estimatedTotalMs),
        alerts: appendCapped(base.alerts, [alert], MAX_ALERTS),
      };
    }

    case 'host_metrics': {
      return {
        ...base,
        hostMetrics: { ...event.metrics },
      };
    }

    case 'run_finished': {
      const elapsedMs = computeElapsedMs(base, event.at, event.elapsedMs);
      const counts = mergeCounts(base.counts, event.counts, 0);
      const phase: RunPhase =
        event.phase ??
        (base.phase === 'aborted'
          ? 'aborted'
          : event.exitStatus === 0 && counts.failed === 0 && counts.stalled === 0
            ? 'passed'
            : 'failed');
      const phaseDetail =
        event.detail ??
        (phase === 'passed' ? 'Passed' : `Exited with status ${event.exitStatus}`);
      return {
        ...base,
        phase,
        phaseDetail,
        finishedAt: event.at,
        exitStatus: event.exitStatus,
        pidAlive: false,
        counts,
        elapsedMs,
        etaMs: null,
        activeSuites: [],
      };
    }

    case 'run_aborted': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const message = event.message ?? `Run aborted: ${event.reason}`;
      const alert: RunAlert = {
        id: makeAlertId(event, base.alerts.length + 1),
        seq: event.seq,
        type: 'run_aborted',
        severity: 'critical',
        message,
        occurredAt: event.at,
        detail: event.reason,
      };
      return {
        ...base,
        phase: 'aborted',
        phaseDetail: message,
        finishedAt: event.at,
        exitStatus: event.exitStatus ?? base.exitStatus ?? 130,
        pidAlive: false,
        counts: { ...base.counts, running: 0 },
        elapsedMs,
        etaMs: null,
        activeSuites: [],
        alerts: appendCapped(base.alerts, [alert], MAX_ALERTS),
      };
    }

    case 'idle_grace_tick': {
      const remainingSec = Math.max(0, Math.round(event.remainingSec));
      const totalSec = Math.max(remainingSec, Math.round(event.totalSec));
      const active = event.active && remainingSec > 0;
      const idleGrace = {
        active,
        remainingSec,
        totalSec,
        expiresAt: event.expiresAt,
      };
      const phase: RunPhase =
        active && !base.finishedAt
          ? 'idle_grace'
          : !active && base.phase === 'idle_grace'
            ? base.counts.failed > 0 || base.counts.stalled > 0
              ? 'failed'
              : 'passed'
            : base.phase;
      return {
        ...base,
        phase,
        phaseDetail:
          phase === 'idle_grace'
            ? `Warm environment idle grace (${remainingSec}s remaining)`
            : base.phaseDetail,
        idleGrace,
      };
    }

    case 'heartbeat': {
      const elapsedMs = computeElapsedMs(base, event.at);
      const atMs = parseTimestampMs(event.at);
      let activeSuites = base.activeSuites;
      if (event.activeSuites && event.activeSuites.length > 0) {
        const sampleMap = new Map(event.activeSuites.map((item) => [item.id, item]));
        activeSuites = base.activeSuites.map((suite) => {
          const sample = sampleMap.get(suite.id);
          if (!sample) {
            return suite;
          }
          const lastOutputAt =
            atMs !== null && sample.idleSec !== undefined
              ? new Date(Math.max(0, atMs - sample.idleSec * 1000)).toISOString()
              : suite.lastOutputAt;
          return {
            ...suite,
            durationMs:
              sample.durationMs !== undefined
                ? Math.max(suite.durationMs, Math.round(sample.durationMs))
                : suite.durationMs,
            lastOutputAt,
          };
        });
      }
      const counts = mergeCounts(base.counts, event.counts, activeSuites.length);
      return {
        ...base,
        phase: event.phase ?? base.phase,
        counts,
        elapsedMs,
        etaMs: computeEtaMs(counts, elapsedMs, base.estimatedTotalMs),
        activeSuites,
      };
    }
  }
}
