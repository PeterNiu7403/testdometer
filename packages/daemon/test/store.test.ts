import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { StreamEnvelope, TestEvent } from '@testdometer/protocol';
import {
  checkPidAlive,
  computeCpuUsagePct,
  TelemetryStore,
  type CpuSample,
} from '../src/store.js';

async function makeTempDir(prefix: string): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('TelemetryStore reduces multi-run events, persists terminal history, and reloads cleanly', async () => {
  const tmpDir = await makeTempDir('testdometer-store-');
  const historyPath = path.join(tmpDir, 'history.jsonl');

  try {
    const store = new TelemetryStore({ historyPath, enableBackgroundRefresh: false });
    await store.init();

    const received: StreamEnvelope[] = [];
    const unsub = store.subscribe((env) => received.push(env));

    const t0 = '2026-12-11T10:00:00.000Z';
    const t1 = '2026-12-11T10:00:02.000Z';
    const t2 = '2026-12-11T10:00:05.000Z';

    const events: TestEvent[] = [
      {
        type: 'run_started',
        at: t0,
        runId: 'run-alpha',
        project: 'alpha',
        framework: 'vitest',
        pid: process.pid,
      },
      {
        type: 'plan_ready',
        at: t0,
        runId: 'run-alpha',
        project: 'alpha',
        total: 1,
        lanes: ['L1-unit'],
      },
      {
        type: 'suite_started',
        at: t1,
        runId: 'run-alpha',
        project: 'alpha',
        suiteId: 's-1',
        lane: 'L1-unit',
      },
      {
        type: 'suite_finished',
        at: t2,
        runId: 'run-alpha',
        project: 'alpha',
        suiteId: 's-1',
        status: 'passed',
        durationMs: 3000,
      },
      {
        type: 'run_finished',
        at: t2,
        runId: 'run-alpha',
        project: 'alpha',
        exitStatus: 0,
      },
    ];

    for (const ev of events) {
      store.ingestEvent(ev);
    }

    // Active run alongside completed run
    store.ingestEvent({
      type: 'run_started',
      at: t2,
      runId: 'run-beta',
      project: 'beta',
      framework: 'playwright',
      pid: process.pid,
    });

    const runs = store.getRuns();
    assert.equal(runs.activeRuns.length, 1);
    assert.equal(runs.activeRuns[0]?.runId, 'run-beta');
    assert.equal(runs.activeRuns[0]?.pidAlive, true);
    assert.equal(runs.recentRuns.length, 1);
    assert.equal(runs.recentRuns[0]?.runId, 'run-alpha');
    assert.equal(runs.recentRuns[0]?.phase, 'passed');

    const detail = store.getRunDetail('run-alpha');
    assert.ok(detail);
    assert.equal(detail.events.length, 5);
    assert.ok(received.some((e) => e.type === 'run_updated'));
    assert.ok(received.some((e) => e.type === 'event'));

    unsub();
    await store.close();

    // Append a malformed trailing line to verify resilient JSONL loading
    await fsp.appendFile(historyPath, '{truncated-json\n', 'utf8');

    const reloaded = new TelemetryStore({ historyPath, enableBackgroundRefresh: false });
    await reloaded.init();
    const reloadedRuns = reloaded.getRuns();
    assert.equal(reloadedRuns.recentRuns.length, 1);
    assert.equal(reloadedRuns.recentRuns[0]?.runId, 'run-alpha');
    assert.equal(reloadedRuns.recentRuns[0]?.counts.passed, 1);

    const cleared = await reloaded.clearCompletedRuns();
    assert.equal(cleared.cleared, 1);
    assert.equal(reloaded.getRuns().recentRuns.length, 0);
    await reloaded.close();
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('TelemetryStore supports abortRun, stopIdleGrace, PID liveness, and HostHealth', async () => {
  const tmpDir = await makeTempDir('testdometer-store-actions-');
  const historyPath = path.join(tmpDir, 'history.jsonl');

  try {
    const store = new TelemetryStore({ historyPath, enableBackgroundRefresh: false });
    await store.init();

    const now = new Date().toISOString();
    store.ingestEvent({
      type: 'run_started',
      at: now,
      runId: 'run-idle',
      project: 'demo-proj',
      framework: 'vitest',
    });
    store.ingestEvent({
      type: 'idle_grace_tick',
      at: now,
      runId: 'run-idle',
      project: 'demo-proj',
      active: true,
      remainingSec: 180,
      totalSec: 300,
    });
    assert.equal(store.getRun('run-idle')?.phase, 'idle_grace');

    const released = store.stopIdleGrace({ runId: 'run-idle' });
    assert.equal(released.ok, true);
    assert.equal(released.stopped, 1);
    assert.equal(store.getRun('run-idle')?.phase, 'passed');
    assert.equal(store.getRun('run-idle')?.idleGrace?.active, false);

    store.ingestEvent({
      type: 'run_started',
      at: now,
      runId: 'run-abort',
      project: 'demo-proj',
      framework: 'jest',
    });
    const aborted = store.abortRun('run-abort', 'Cancelled in test');
    assert.equal(aborted.aborted, true);
    assert.equal(store.getRun('run-abort')?.phase, 'aborted');

    assert.equal(checkPidAlive(process.pid), true);
    assert.equal(checkPidAlive(99999999), false);
    assert.equal(checkPidAlive(0), false);

    const health = store.getHostHealth();
    assert.ok(health.hostname.length > 0);
    assert.ok(health.cpuCores >= 1);
    assert.ok(health.memoryTotalMiB > 0);

    await store.close();
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('computeCpuUsagePct and TelemetryStore compute bounded incremental CPU % from tick deltas', async () => {
  // Pure delta edge cases
  assert.equal(computeCpuUsagePct({ idle: 100, total: 200 }, { idle: 100, total: 200 }), null);
  assert.equal(computeCpuUsagePct({ idle: 100, total: 200 }, { idle: 150, total: 250 }), 0);
  assert.equal(computeCpuUsagePct({ idle: 100, total: 200 }, { idle: 125, total: 250 }), 50);
  assert.equal(computeCpuUsagePct({ idle: 100, total: 200 }, { idle: 100, total: 250 }), 100);
  // Clamping if OS reports noisy idle delta > total delta or negative idle delta
  assert.equal(computeCpuUsagePct({ idle: 100, total: 200 }, { idle: 300, total: 250 }), 0);
  assert.equal(computeCpuUsagePct({ idle: 100, total: 200 }, { idle: 50, total: 250 }), 100);

  const tmpDir = await makeTempDir('testdometer-store-cpu-');
  const historyPath = path.join(tmpDir, 'history.jsonl');
  const samples: CpuSample[] = [
    { idle: 1000, total: 2000 }, // constructor initial baseline
    { idle: 1000, total: 2000 }, // constructor initial collect (zero delta -> 0%)
    { idle: 1060, total: 2100 }, // delta total=100, idle=60 -> 40%
    { idle: 1060, total: 2100 }, // zero delta -> retains 40%
    { idle: 1075, total: 2200 }, // delta total=100, idle=15 -> 85%
  ];
  let idx = 0;

  try {
    const store = new TelemetryStore({
      historyPath,
      enableBackgroundRefresh: false,
      cpuSampler: () => samples[Math.min(idx++, samples.length - 1)]!,
    });
    await store.init();

    const hostHealthEvents: number[] = [];
    const unsub = store.subscribe((env) => {
      if (env.type === 'host_health' && typeof env.data.cpuUsagePct === 'number') {
        hostHealthEvents.push(env.data.cpuUsagePct);
      }
    });

    const initial = store.getHostHealth();
    assert.equal(initial.cpuUsagePct, 0);

    const h1 = store.updateHostHealth();
    assert.equal(h1.cpuUsagePct, 40);

    const h2 = store.updateHostHealth();
    assert.equal(h2.cpuUsagePct, 40);

    const h3 = store.updateHostHealth();
    assert.equal(h3.cpuUsagePct, 85);

    assert.deepEqual(hostHealthEvents, [40, 40, 85]);
    for (const pct of hostHealthEvents) {
      assert.ok(pct >= 0 && pct <= 100);
    }

    unsub();
    await store.close();
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('TelemetryStore bounds abandoned non-terminal runs, caps sources at 64, and counts corrupted history lines toward compaction', async () => {
  const tmpDir = await makeTempDir('testdometer-store-bounds-');
  const historyPath = path.join(tmpDir, 'history.jsonl');

  try {
    // Pre-seed history.jsonl with corrupted lines exceeding 2x maxHistoryRuns (maxHistoryRuns = 3)
    const corrupted = Array.from({ length: 8 }, (_, i) => `{corrupt-line-${i}`).join('\n') + '\n';
    await fsp.writeFile(historyPath, corrupted, 'utf8');

    const store = new TelemetryStore({
      historyPath,
      maxHistoryRuns: 3,
      maxActiveRuns: 4,
      enableBackgroundRefresh: false,
    });
    await store.init();

    // 1. Cap sources at 64 entries
    for (let i = 0; i < 80; i += 1) {
      store.registerSource({
        id: `src-${i}`,
        kind: 'http',
        label: `Source ${i}`,
        active: i >= 70,
      });
    }
    const sources = store.getConnectedSources();
    assert.equal(sources.length, 64);

    // 2. Evict stale/abandoned non-terminal runs when active runs exceed maxActiveRuns
    for (let i = 0; i < 8; i += 1) {
      const ts = new Date(Date.parse('2026-12-11T10:00:00.000Z') + i * 1000).toISOString();
      store.ingestEvent({
        type: 'run_started',
        at: ts,
        runId: `abandoned-${i}`,
        project: 'demo',
        framework: 'vitest',
        pid: 99999990 + i, // dead PID
      });
    }
    const runs = store.getRuns();
    assert.equal(runs.activeRuns.length, 4);
    assert.equal(store.getRun('abandoned-0'), undefined);
    assert.equal(store.getRunDetail('abandoned-0'), null);
    assert.ok(store.getRun('abandoned-7'));

    // 3. Completing 1 run triggers compaction because the 8 corrupted lines counted toward persistedLinesCount (> 3 * 2)
    store.ingestEvent({
      type: 'run_finished',
      at: '2026-12-11T10:05:00.000Z',
      runId: 'abandoned-7',
      project: 'demo',
      exitStatus: 0,
    });
    await store.close();

    const compactedLines = (await fsp.readFile(historyPath, 'utf8'))
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    assert.equal(compactedLines.length, 1, 'Expected corrupted history lines to trigger compaction');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
