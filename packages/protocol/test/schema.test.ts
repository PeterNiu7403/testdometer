import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_ROUTES,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_URL,
  STUDIO_EVENT_PREFIX,
  TESTDOMETER_EVENT_PREFIX,
  buildProjectRemovePath,
  buildProjectRunPath,
  buildRunDetailPath,
  createEmptyRunSnapshot,
  normalizeStudioEvent,
  normalizeStudioLiveStatus,
  parsePrefixedEventLine,
  parseRunSnapshot,
  parseTestEvent,
  reduceRunSnapshot,
} from '../src/index.js';

const NOW = '2026-12-11T12:00:00.000Z';

test('parseTestEvent validates canonical events and rejects invalid payloads with field path', () => {
  const valid = parseTestEvent({
    type: 'suite_started',
    at: NOW,
    runId: 'run-1',
    project: 'sample-service',
    suiteId: 'orders.spec.ts',
    lane: 'lane-1',
    stallWarnSec: 60,
    stallTimeoutSec: 120,
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.value.type, 'suite_started');
    if (valid.value.type === 'suite_started') {
      assert.equal(valid.value.suiteId, 'orders.spec.ts');
      assert.equal(valid.value.stallTimeoutSec, 120);
    }
  }

  const badType = parseTestEvent({
    type: 'unknown_event',
    at: NOW,
    runId: 'run-1',
    project: 'sample-service',
  });
  assert.equal(badType.ok, false);
  if (!badType.ok) {
    assert.equal(badType.path, 'type');
  }

  const badPlan = parseTestEvent({
    type: 'plan_ready',
    at: NOW,
    runId: 'run-1',
    project: 'sample-service',
    total: -5,
  });
  assert.equal(badPlan.ok, false);
  if (!badPlan.ok) {
    assert.equal(badPlan.path, 'total');
  }

  const badStream = parseTestEvent({
    type: 'log_chunk',
    at: NOW,
    runId: 'run-1',
    project: 'sample-service',
    stream: 'bogus',
    lines: ['hello'],
  });
  assert.equal(badStream.ok, false);
  if (!badStream.ok) {
    assert.equal(badStream.path, 'stream');
  }
});

test('parseRunSnapshot round-trips a reduced RunSnapshot and rejects malformed snapshots', () => {
  let snap = createEmptyRunSnapshot({
    runId: 'run-rt',
    project: 'demo',
    framework: 'pytest',
    startedAt: NOW,
  });
  snap = reduceRunSnapshot(snap, {
    type: 'plan_ready',
    at: NOW,
    runId: 'run-rt',
    project: 'demo',
    total: 4,
    lanes: ['default'],
  });
  snap = reduceRunSnapshot(snap, {
    type: 'suite_started',
    at: NOW,
    runId: 'run-rt',
    project: 'demo',
    suiteId: 'test_math.py',
    lane: 'default',
  });

  const parsed = parseRunSnapshot(JSON.parse(JSON.stringify(snap)));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.runId, 'run-rt');
    assert.equal(parsed.value.counts.total, 4);
    assert.equal(parsed.value.activeSuites.length, 1);
  }

  const invalid = parseRunSnapshot({ ...snap, phase: 'bogus_phase' });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.path, 'phase');
  }
});

test('normalizeStudioLiveStatus losslessly maps live-status.json fields', () => {
  const studioPayload = {
    schemaVersion: 1,
    project: 'example-platform',
    service: 'acceptance',
    runId: '20261211-120000',
    pid: 88123,
    command: ['runner', 'example-platform', 'acceptance'],
    phase: 'running',
    phaseDetail: 'Executing acceptance suites',
    phaseStartedAt: '2026-12-11T11:55:00.000Z',
    phaseElapsedSeconds: 300,
    startedAt: '2026-12-11T11:54:00.000Z',
    updatedAt: '2026-12-11T12:00:00.000Z',
    finishedAt: null,
    exitStatus: null,
    progress: {
      total: 12,
      completed: 5,
      passed: 3,
      failed: 1,
      stalled: 1,
      notVerified: 1,
      running: 2,
      percent: 41.7,
      elapsedSeconds: 360,
      etaSeconds: 504,
    },
    activeSuites: [
      {
        id: 'api-auth-part1',
        startedAt: '2026-12-11T11:58:00.000Z',
        elapsedSeconds: 120,
        idleSeconds: 70,
        stallWarnSeconds: 60,
        stallKillSeconds: 120,
        timeoutSeconds: 300,
        lane: 'lane-1',
        stageId: 'l2',
        lastActivity: 'running auth tests',
      },
      {
        id: 'web-dashboard',
        startedAt: '2026-12-11T11:59:30.000Z',
        elapsedSeconds: 30,
        idleSeconds: 5,
        stallWarnSeconds: 90,
        stallKillSeconds: 180,
        timeoutSeconds: 420,
        lane: 'lane-2',
        stageId: 'l3',
        lastActivity: 'navigating to /dashboard',
      },
    ],
    recentFailures: [
      {
        id: 'api-billing',
        status: 'FAIL',
        stalled: false,
        reason: 'AssertionError: invoice total mismatch',
        finishedAt: '2026-12-11T11:57:30.000Z',
        tail: ['expected 100, got 99'],
      },
    ],
    alerts: [
      {
        seq: 19,
        type: 'suite_stall_warning',
        severity: 'warning',
        suiteId: 'api-auth-part1',
        message: 'api-auth-part1 has produced no output for 70s',
        at: '2026-12-11T11:59:55.000Z',
      },
    ],
    lastEventSeq: 22,
    lastOutputAt: '2026-12-11T11:59:55.000Z',
    lastOutputIdleSeconds: 5,
    protocolActive: true,
  };

  const result = normalizeStudioLiveStatus(studioPayload, {
    host: 'mac-studio',
    pidAlive: true,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const snap = result.value;
  assert.equal(snap.phase, 'running');
  assert.equal(snap.service, 'acceptance');
  assert.equal(snap.pid, 88123);
  assert.equal(snap.pidAlive, true);
  assert.equal(snap.elapsedMs, 360_000);
  assert.equal(snap.etaMs, 504_000);
  assert.equal(snap.counts.total, 12);
  assert.equal(snap.counts.completed, 5);
  assert.equal(snap.counts.passed, 3);
  assert.equal(snap.counts.failed, 1);
  assert.equal(snap.counts.stalled, 1);
  assert.equal(snap.counts.skipped, 1);
  assert.equal(snap.counts.notVerified, 1);
  assert.equal(snap.counts.running, 2);
  assert.deepEqual(snap.laneNames, ['lane-1', 'lane-2']);
  assert.equal(snap.activeSuites[0]?.status, 'stall_warning');
  assert.equal(snap.activeSuites[0]?.stallWarnSec, 60);
  assert.equal(snap.activeSuites[0]?.stallTimeoutSec, 120);
  assert.equal(snap.activeSuites[0]?.stageId, 'l2');
  assert.equal(snap.activeSuites[1]?.status, 'running');
  assert.equal(snap.recentFailures.length, 1);
  assert.match(snap.recentFailures[0]?.agentPromptContext ?? '', /invoice total mismatch/);
  assert.equal(snap.alerts.length, 1);
  assert.equal(snap.lastEventSeq, 22);

  // Also ensure the normalized snapshot passes strict RunSnapshot validation
  const validated = parseRunSnapshot(snap);
  assert.equal(validated.ok, true);
});

test('normalizeStudioLiveStatus maps finished phase to passed, failed, or aborted', () => {
  const passed = normalizeStudioLiveStatus({
    runId: 'r1',
    project: 'p1',
    phase: 'finished',
    exitStatus: 0,
    startedAt: NOW,
    updatedAt: NOW,
    finishedAt: NOW,
  });
  assert.equal(passed.ok, true);
  if (passed.ok) {
    assert.equal(passed.value.phase, 'passed');
    assert.equal(passed.value.pidAlive, false);
  }

  const failed = normalizeStudioLiveStatus({
    runId: 'r2',
    project: 'p1',
    phase: 'finished',
    exitStatus: 1,
    startedAt: NOW,
    updatedAt: NOW,
    finishedAt: NOW,
  });
  assert.equal(failed.ok, true);
  if (failed.ok) {
    assert.equal(failed.value.phase, 'failed');
  }

  const aborted = normalizeStudioLiveStatus({
    runId: 'r3',
    project: 'p1',
    phase: 'finished',
    exitStatus: 2,
    startedAt: NOW,
    updatedAt: NOW,
    finishedAt: NOW,
    alerts: [{ seq: 5, type: 'run_aborted', severity: 'critical', message: '2 consecutive stalls', at: NOW }],
  });
  assert.equal(aborted.ok, true);
  if (aborted.ok) {
    assert.equal(aborted.value.phase, 'aborted');
  }
});

test('normalizeStudioEvent maps events.jsonl records and replays cleanly through reducer', () => {
  const studioEvents = [
    { seq: 1, at: '2026-12-11T12:00:00.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'run_started', phase: 'starting', detail: 'Init', command: ['test'], pid: 100 },
    { seq: 2, at: '2026-12-11T12:00:01.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'plan_ready', total: 3, estimatedTotalSeconds: 45 },
    { seq: 3, at: '2026-12-11T12:00:02.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'suite_started', suiteId: 's1', lane: 'lane-a', stallWarnSeconds: 60, stallKillSeconds: 120 },
    { seq: 4, at: '2026-12-11T12:00:08.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'suite_finished', suiteId: 's1', status: 'PASS_SUBSET', durationSeconds: 6 },
    { seq: 5, at: '2026-12-11T12:00:09.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'suite_started', suiteId: 's2', lane: 'lane-a' },
    { seq: 6, at: '2026-12-11T12:00:12.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'suite_finished', suiteId: 's2', status: 'NOT_VERIFIED', durationSeconds: 3 },
    { seq: 7, at: '2026-12-11T12:00:13.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'phase_stalled', severity: 'warning', phase: 'preparing', elapsedSeconds: 190, message: 'Slow startup' },
    { seq: 8, at: '2026-12-11T12:00:14.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'suite_started', suiteId: 's3', lane: 'lane-b' },
    { seq: 9, at: '2026-12-11T12:00:25.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'heartbeat', phase: 'running', activeSuites: [{ id: 's3', idleSeconds: 10, elapsedSeconds: 11 }] },
    { seq: 10, at: '2026-12-11T12:00:30.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'suite_finished', suiteId: 's3', status: 'PASS', durationSeconds: 16 },
    { seq: 11, at: '2026-12-11T12:00:31.000Z', runId: 'srun-1', project: 'app', service: 'l1', type: 'run_finished', exitStatus: 0, elapsedSeconds: 31 },
  ];

  let snap = createEmptyRunSnapshot({
    runId: 'srun-1',
    project: 'app',
    startedAt: '2026-12-11T12:00:00.000Z',
  });

  for (const raw of studioEvents) {
    const normalized = normalizeStudioEvent(raw);
    assert.equal(normalized.ok, true, `failed on ${raw.type}`);
    if (normalized.ok) {
      // Every normalized event must also satisfy canonical parseTestEvent
      const reparsed = parseTestEvent(normalized.value);
      assert.equal(reparsed.ok, true, `reparse failed on ${normalized.value.type}`);
      snap = reduceRunSnapshot(snap, normalized.value);
    }
  }

  assert.equal(snap.phase, 'passed');
  assert.equal(snap.counts.total, 3);
  assert.equal(snap.counts.completed, 3);
  assert.equal(snap.counts.passed, 2);
  assert.equal(snap.counts.skipped, 1);
  assert.equal(snap.counts.failed, 0);
  assert.equal(snap.alerts.length, 1);
  assert.equal(snap.alerts[0]?.type, 'phase_stalled');
});

test('parsePrefixedEventLine detects canonical and studio prefixed lines and ignores plain logs', () => {
  assert.equal(parsePrefixedEventLine('plain console output'), null);

  const canonicalLine = `${TESTDOMETER_EVENT_PREFIX}${JSON.stringify({
    type: 'plan_ready',
    at: NOW,
    runId: 'r-1',
    project: 'demo',
    total: 5,
  })}`;
  const canonicalRes = parsePrefixedEventLine(canonicalLine);
  assert.notEqual(canonicalRes, null);
  assert.equal(canonicalRes?.ok, true);

  const studioLine = `${STUDIO_EVENT_PREFIX}${JSON.stringify({
    type: 'suite_started',
    suiteId: 'api.spec.ts',
    lane: 'lane-1',
  })}`;
  const studioRes = parsePrefixedEventLine(studioLine, { runId: 'r-2', project: 'demo' });
  assert.notEqual(studioRes, null);
  assert.equal(studioRes?.ok, true);

  const badJson = parsePrefixedEventLine(`${TESTDOMETER_EVENT_PREFIX}{broken`);
  assert.equal(badJson?.ok, false);
});

test('parseTestEvent accepts all 16 canonical TEST_EVENT_TYPES', () => {
  const samples = [
    { type: 'run_started', at: NOW, runId: 'r1', project: 'p1', phase: 'starting', command: ['npm', 'test'], pid: 123 },
    { type: 'phase_changed', at: NOW, runId: 'r1', project: 'p1', phase: 'preparing', detail: 'Starting db' },
    { type: 'plan_ready', at: NOW, runId: 'r1', project: 'p1', total: 4, estimatedTotalMs: 60000, lanes: ['l1'] },
    { type: 'suite_started', at: NOW, runId: 'r1', project: 'p1', suiteId: 's1', lane: 'l1' },
    { type: 'suite_progress', at: NOW, runId: 'r1', project: 'p1', suiteId: 's1', progress: 50, detail: 'halfway' },
    { type: 'suite_finished', at: NOW, runId: 'r1', project: 'p1', suiteId: 's1', status: 'passed', durationMs: 1200 },
    { type: 'suite_failed', at: NOW, runId: 'r1', project: 'p1', suiteId: 's2', message: 'boom', testName: 'adds' },
    { type: 'suite_stall_warning', at: NOW, runId: 'r1', project: 'p1', suiteId: 's2', idleSec: 65 },
    { type: 'suite_stalled', at: NOW, runId: 'r1', project: 'p1', suiteId: 's2', idleSec: 125, abortingRun: false },
    { type: 'log_chunk', at: NOW, runId: 'r1', project: 'p1', stream: 'stderr', lines: ['warn: slow'] },
    { type: 'alert', at: NOW, runId: 'r1', project: 'p1', severity: 'warning', message: 'High load' },
    { type: 'host_metrics', at: NOW, runId: 'r1', project: 'p1', metrics: { recordedAt: NOW, cpuUsagePct: 22 } },
    { type: 'run_finished', at: NOW, runId: 'r1', project: 'p1', exitStatus: 0, elapsedMs: 5000 },
    { type: 'run_aborted', at: NOW, runId: 'r1', project: 'p1', reason: 'user_cancelled' },
    { type: 'idle_grace_tick', at: NOW, runId: 'r1', project: 'p1', active: true, remainingSec: 900, totalSec: 1200 },
    { type: 'heartbeat', at: NOW, runId: 'r1', project: 'p1', phase: 'running', activeSuites: [{ id: 's1', idleSec: 3 }] },
  ];

  for (const sample of samples) {
    const parsed = parseTestEvent(sample);
    assert.equal(parsed.ok, true, `Expected ${sample.type} to parse cleanly`);
  }
});

test('API route constants and path builders match canonical contract', () => {
  assert.equal(DEFAULT_DAEMON_PORT, 47890);
  assert.equal(DEFAULT_DAEMON_URL, 'http://127.0.0.1:47890');
  assert.equal(API_ROUTES.overview, '/api/v1/overview');
  assert.equal(API_ROUTES.runs, '/api/v1/runs');
  assert.equal(API_ROUTES.runDetail, '/api/v1/runs/:runId');
  assert.equal(API_ROUTES.events, '/api/v1/events');
  assert.equal(API_ROUTES.snapshots, '/api/v1/snapshots');
  assert.equal(API_ROUTES.stream, '/api/v1/stream');
  assert.equal(API_ROUTES.discover, '/api/v1/discover');
  assert.equal(API_ROUTES.projects, '/api/v1/projects');
  assert.equal(API_ROUTES.projectInspect, '/api/v1/projects/inspect');
  assert.equal(API_ROUTES.projectOnboard, '/api/v1/projects/onboard');
  assert.equal(API_ROUTES.projectRemove, '/api/v1/projects/:projectId');
  assert.equal(API_ROUTES.projectRun, '/api/v1/projects/:projectId/run');
  assert.equal(API_ROUTES.shellHookStatus, '/api/v1/hooks/shell');
  assert.equal(API_ROUTES.shellHookInstall, '/api/v1/hooks/shell/install');
  assert.equal(API_ROUTES.shellHookUninstall, '/api/v1/hooks/shell/uninstall');
  assert.equal(API_ROUTES.demoStart, '/api/v1/demo/start');
  assert.equal(API_ROUTES.demoStop, '/api/v1/demo/stop');
  assert.equal(API_ROUTES.actionStopIdle, '/api/v1/actions/stop-idle');
  assert.equal(buildRunDetailPath('run/123 456'), '/api/v1/runs/run%2F123%20456');
  assert.equal(buildProjectRemovePath('proj/a b'), '/api/v1/projects/proj%2Fa%20b');
  assert.equal(buildProjectRunPath('proj/a b'), '/api/v1/projects/proj%2Fa%20b/run');
});
