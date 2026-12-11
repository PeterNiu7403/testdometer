import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAgentFailureContext,
  computeStallRatio,
  createEmptyRunSnapshot,
  reduceRunSnapshot,
  type TestEvent,
} from '../src/index.js';

const T0 = '2026-12-11T10:00:00.000Z';
const T1 = '2026-12-11T10:00:05.000Z';
const T2 = '2026-12-11T10:00:10.000Z';
const T3 = '2026-12-11T10:00:40.000Z';
const T4 = '2026-12-11T10:01:25.000Z';
const T5 = '2026-12-11T10:01:40.000Z';
const T6 = '2026-12-11T10:02:00.000Z';

test('reduceRunSnapshot transitions through full multi-lane lifecycle without mutating input', () => {
  const initial = createEmptyRunSnapshot({
    runId: 'run-001',
    project: 'demo-app',
    framework: 'vitest',
    host: 'mac-studio',
    startedAt: T0,
  });
  const initialCopy = structuredClone(initial);

  const events: TestEvent[] = [
    {
      type: 'run_started',
      seq: 1,
      at: T0,
      runId: 'run-001',
      project: 'demo-app',
      phase: 'preparing',
      detail: 'Booting databases',
      command: ['npm', 'test'],
      pid: 4242,
      branch: 'feat/lanes',
      gitSha: 'abcdef1234567890',
      resourceBudget: { cpuLimit: 12, memoryMiB: 24576, workers: 6, parallelLanes: 3, mode: 'shared' },
    },
    {
      type: 'plan_ready',
      seq: 2,
      at: T1,
      runId: 'run-001',
      project: 'demo-app',
      total: 3,
      estimatedTotalMs: 90_000,
      lanes: ['lane-api', 'lane-web'],
    },
    {
      type: 'suite_started',
      seq: 3,
      at: T2,
      runId: 'run-001',
      project: 'demo-app',
      suiteId: 'auth.spec.ts',
      suiteName: 'Auth Spec',
      lane: 'lane-api',
      worker: 'worker-1',
      stallWarnSec: 30,
      stallTimeoutSec: 60,
    },
    {
      type: 'suite_started',
      seq: 4,
      at: T2,
      runId: 'run-001',
      project: 'demo-app',
      suiteId: 'checkout.spec.ts',
      suiteName: 'Checkout Spec',
      lane: 'lane-web',
      worker: 'worker-2',
      stallWarnSec: 30,
      stallTimeoutSec: 60,
    },
    {
      type: 'suite_stall_warning',
      seq: 5,
      at: T3,
      runId: 'run-001',
      project: 'demo-app',
      suiteId: 'checkout.spec.ts',
      idleSec: 30,
      durationMs: 30_000,
      message: 'checkout.spec.ts silent for 30s',
    },
    {
      type: 'suite_progress',
      seq: 6,
      at: T4,
      runId: 'run-001',
      project: 'demo-app',
      suiteId: 'checkout.spec.ts',
      detail: 'Submitting payment form',
      progress: 65,
      logLine: 'POST /api/pay 200 OK',
    },
    {
      type: 'suite_finished',
      seq: 7,
      at: T4,
      runId: 'run-001',
      project: 'demo-app',
      suiteId: 'auth.spec.ts',
      status: 'passed',
      durationMs: 75_000,
    },
    {
      type: 'suite_failed',
      seq: 8,
      at: T5,
      runId: 'run-001',
      project: 'demo-app',
      suiteId: 'checkout.spec.ts',
      testName: 'handles 3DS retry',
      message: 'Expected status 200, received 502',
      filePath: 'tests/checkout.spec.ts',
      rerunCommand: 'npx vitest run tests/checkout.spec.ts',
      logTail: ['POST /api/pay 502 Bad Gateway'],
    },
    {
      type: 'suite_finished',
      seq: 9,
      at: T5,
      runId: 'run-001',
      project: 'demo-app',
      suiteId: 'checkout.spec.ts',
      status: 'failed',
      durationMs: 90_000,
      reason: '1 test failed',
    },
    {
      type: 'suite_started',
      seq: 10,
      at: T5,
      runId: 'run-001',
      project: 'demo-app',
      suiteId: 'billing.spec.ts',
      lane: 'lane-api',
    },
    {
      type: 'suite_finished',
      seq: 11,
      at: T6,
      runId: 'run-001',
      project: 'demo-app',
      suiteId: 'billing.spec.ts',
      status: 'skipped',
      durationMs: 2_000,
    },
    {
      type: 'run_finished',
      seq: 12,
      at: T6,
      runId: 'run-001',
      project: 'demo-app',
      exitStatus: 1,
      elapsedMs: 120_000,
    },
  ];

  let state = initial;
  for (const event of events) {
    state = reduceRunSnapshot(state, event);
  }

  // Original input untouched
  assert.deepEqual(initial, initialCopy);

  // Final state assertions
  assert.equal(state.phase, 'failed');
  assert.equal(state.exitStatus, 1);
  assert.equal(state.pidAlive, false);
  assert.equal(state.finishedAt, T6);
  assert.equal(state.elapsedMs, 120_000);
  assert.equal(state.etaMs, null);
  assert.equal(state.lastEventSeq, 12);
  assert.equal(state.branch, 'feat/lanes');
  assert.equal(state.resourceBudget?.parallelLanes, 3);
  assert.deepEqual(state.laneNames, ['lane-api', 'lane-web']);
  assert.deepEqual(state.counts, {
    total: 3,
    completed: 3,
    passed: 1,
    failed: 1,
    skipped: 1,
    stalled: 0,
    running: 0,
  });
  assert.equal(state.activeSuites.length, 0);
  assert.equal(state.completedSuites.length, 3);
  assert.equal(state.alerts.length, 1);
  assert.equal(state.alerts[0]?.type, 'suite_stall_warning');
  assert.equal(state.recentFailures.length, 1);
  assert.equal(state.recentFailures[0]?.testName, 'handles 3DS retry');
  assert.match(state.recentFailures[0]?.agentPromptContext ?? '', /npx vitest run tests\/checkout\.spec\.ts/);
});

test('suite_progress clears stall_warning back to running', () => {
  let state = createEmptyRunSnapshot({ runId: 'r-warn', project: 'app', startedAt: T0 });
  state = reduceRunSnapshot(state, {
    type: 'suite_started',
    at: T0,
    runId: 'r-warn',
    project: 'app',
    suiteId: 's1',
    stallWarnSec: 30,
    stallTimeoutSec: 60,
  });
  state = reduceRunSnapshot(state, {
    type: 'suite_stall_warning',
    at: T3,
    runId: 'r-warn',
    project: 'app',
    suiteId: 's1',
    idleSec: 35,
  });
  assert.equal(state.activeSuites[0]?.status, 'stall_warning');

  state = reduceRunSnapshot(state, {
    type: 'suite_progress',
    at: T4,
    runId: 'r-warn',
    project: 'app',
    suiteId: 's1',
    logLine: 'Recovered output',
  });
  assert.equal(state.activeSuites[0]?.status, 'running');
  assert.deepEqual(state.activeSuites[0]?.logTail, ['Recovered output']);
});

test('suite_stalled followed by suite_finished does not double count stalled suite', () => {
  let state = createEmptyRunSnapshot({ runId: 'r-stall', project: 'app', startedAt: T0 });
  state = reduceRunSnapshot(state, {
    type: 'plan_ready',
    at: T0,
    runId: 'r-stall',
    project: 'app',
    total: 2,
  });
  state = reduceRunSnapshot(state, {
    type: 'suite_started',
    at: T0,
    runId: 'r-stall',
    project: 'app',
    suiteId: 'hung.spec.ts',
    lane: 'lane-1',
  });
  state = reduceRunSnapshot(state, {
    type: 'suite_stalled',
    at: T4,
    runId: 'r-stall',
    project: 'app',
    suiteId: 'hung.spec.ts',
    idleSec: 120,
    durationMs: 125_000,
    message: 'hung.spec.ts exceeded 120s idle limit',
    processSnapshot: 'PID 991 node vitest',
  });

  assert.equal(state.activeSuites.length, 0);
  assert.equal(state.counts.completed, 1);
  assert.equal(state.counts.failed, 1);
  assert.equal(state.counts.stalled, 1);
  assert.equal(state.recentFailures.length, 1);
  assert.equal(state.recentFailures[0]?.stalled, true);

  // Emulating studio_monitor.py emitting suite_finished right after suite_stalled
  state = reduceRunSnapshot(state, {
    type: 'suite_finished',
    at: T4,
    runId: 'r-stall',
    project: 'app',
    suiteId: 'hung.spec.ts',
    status: 'stalled',
    stalled: true,
    durationMs: 125_000,
    reason: 'stalled',
  });

  assert.equal(state.counts.completed, 1);
  assert.equal(state.counts.failed, 1);
  assert.equal(state.counts.stalled, 1);
  assert.equal(state.completedSuites.length, 1);
  assert.equal(state.recentFailures.length, 1);
});

test('run_aborted, idle_grace_tick, host_metrics, log_chunk, and heartbeat update state cleanly', () => {
  let state = createEmptyRunSnapshot({ runId: 'r-misc', project: 'app', startedAt: T0 });
  state = reduceRunSnapshot(state, {
    type: 'suite_started',
    at: T0,
    runId: 'r-misc',
    project: 'app',
    suiteId: 's1',
  });
  state = reduceRunSnapshot(state, {
    type: 'log_chunk',
    at: T1,
    runId: 'r-misc',
    project: 'app',
    stream: 'stdout',
    suiteId: 's1',
    lines: ['line 1', 'line 2'],
  });
  assert.equal(state.recentLogs.length, 2);
  assert.deepEqual(state.activeSuites[0]?.logTail, ['line 1', 'line 2']);

  state = reduceRunSnapshot(state, {
    type: 'heartbeat',
    at: T3,
    runId: 'r-misc',
    project: 'app',
    activeSuites: [{ id: 's1', idleSec: 20, durationMs: 40_000 }],
  });
  assert.equal(state.activeSuites[0]?.durationMs, 40_000);
  assert.equal(state.activeSuites[0]?.lastOutputAt, '2026-12-11T10:00:20.000Z');

  state = reduceRunSnapshot(state, {
    type: 'host_metrics',
    at: T3,
    runId: 'r-misc',
    project: 'app',
    metrics: { recordedAt: T3, cpuUsagePct: 48.2, memoryUsedMiB: 16384, dockerRunning: true },
  });
  assert.equal(state.hostMetrics?.cpuUsagePct, 48.2);
  assert.equal(state.hostMetrics?.dockerRunning, true);

  state = reduceRunSnapshot(state, {
    type: 'idle_grace_tick',
    at: T4,
    runId: 'r-misc',
    project: 'app',
    active: true,
    remainingSec: 1180,
    totalSec: 1200,
  });
  assert.equal(state.phase, 'idle_grace');
  assert.equal(state.idleGrace?.remainingSec, 1180);

  state = reduceRunSnapshot(state, {
    type: 'run_aborted',
    at: T5,
    runId: 'r-misc',
    project: 'app',
    reason: 'max_consecutive_stalls',
    consecutiveStalls: 2,
  });
  assert.equal(state.phase, 'aborted');
  assert.equal(state.pidAlive, false);
  assert.equal(state.activeSuites.length, 0);
  assert.equal(state.alerts[state.alerts.length - 1]?.severity, 'critical');
});

test('computeStallRatio classifies healthy, warning, and stalled thresholds accurately', () => {
  const baseMs = Date.parse('2026-12-11T10:00:00.000Z');

  const healthy = computeStallRatio(
    {
      lastOutputAt: '2026-12-11T10:00:00.000Z',
      stallWarnSec: 60,
      stallTimeoutSec: 120,
      status: 'running',
    },
    baseMs + 30_000,
  );
  assert.equal(healthy.idleSec, 30);
  assert.equal(healthy.warnRatio, 0.5);
  assert.equal(healthy.ratio, 0.25);
  assert.equal(healthy.level, 'healthy');

  const warning = computeStallRatio(
    {
      lastOutputAt: '2026-12-11T10:00:00.000Z',
      stallWarnSec: 60,
      stallTimeoutSec: 120,
      status: 'running',
    },
    baseMs + 75_000,
  );
  assert.equal(warning.idleSec, 75);
  assert.equal(warning.warnRatio, 1.25);
  assert.equal(warning.ratio, 0.63);
  assert.equal(warning.level, 'warning');

  const stalled = computeStallRatio(
    {
      lastOutputAt: '2026-12-11T10:00:00.000Z',
      stallWarnSec: 60,
      stallTimeoutSec: 120,
      status: 'running',
    },
    baseMs + 132_000,
  );
  assert.equal(stalled.idleSec, 132);
  assert.equal(stalled.ratio, 1.1);
  assert.equal(stalled.level, 'stalled');

  const noThresholds = computeStallRatio(
    {
      lastOutputAt: 'invalid-date',
      status: 'running',
    },
    baseMs + 50_000,
  );
  assert.equal(noThresholds.idleSec, 0);
  assert.equal(noThresholds.ratio, 0);
  assert.equal(noThresholds.level, 'healthy');
});

test('buildAgentFailureContext produces compact agent-ready markdown context', () => {
  const ctx = buildAgentFailureContext(
    {
      runId: 'run-99',
      project: 'acme-web',
      framework: 'playwright',
      branch: 'main',
      gitSha: '1234567890abcdef',
      candidatePath: '/workspace/acme-web',
      command: ['npx', 'playwright', 'test'],
    },
    {
      suiteId: 'login.e2e.ts',
      suiteName: 'Login E2E',
      testName: 'redirects after OAuth callback',
      filePath: 'e2e/login.e2e.ts',
      status: 'FAIL',
      message: 'Timed out waiting for [data-testid="dashboard"]',
      stack: 'Error: Timed out\n    at e2e/login.e2e.ts:42:11',
      logTail: ['GET /auth/callback 500', 'Session cookie missing'],
      rerunCommand: 'npx playwright test e2e/login.e2e.ts',
      occurredAt: T5,
    },
  );

  assert.match(ctx, /### Test failure: Login E2E/);
  assert.match(ctx, /Project: acme-web \(playwright\)/);
  assert.match(ctx, /Git: main @ 1234567890ab/);
  assert.match(ctx, /Re-run: `npx playwright test e2e\/login\.e2e\.ts`/);
  assert.match(ctx, /Session cookie missing/);
});
