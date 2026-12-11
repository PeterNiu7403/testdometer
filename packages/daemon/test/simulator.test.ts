import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DemoSimulator, normalizeDemoScenario } from '../src/simulator.js';
import { TelemetryStore } from '../src/store.js';

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(`Condition not satisfied within ${timeoutMs}ms`);
}

test('normalizeDemoScenario maps both canonical and friendly alias names', () => {
  assert.deepEqual(normalizeDemoScenario('parallel-showcase'), {
    canonical: 'mixed',
    mode: 'parallel-showcase',
  });
  assert.deepEqual(normalizeDemoScenario('healthy-fast'), {
    canonical: 'fast',
    mode: 'healthy-fast',
  });
  assert.deepEqual(normalizeDemoScenario('stall-abort'), {
    canonical: 'stall_recovery',
    mode: 'stall-abort',
  });
  assert.deepEqual(normalizeDemoScenario('passing'), {
    canonical: 'passing',
    mode: 'healthy-fast',
  });
});

test('DemoSimulator parallel-showcase triggers stall warning, failure context, and idle_grace', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-sim-mixed-'));
  const store = new TelemetryStore({
    historyPath: path.join(tmpDir, 'history.jsonl'),
    enableBackgroundRefresh: false,
  });
  await store.init();
  const simulator = new DemoSimulator(store);

  try {
    const started = simulator.startDemo({ scenario: 'parallel-showcase', tickScale: 0.004 });
    assert.equal(started.ok, true);
    assert.equal(started.scenario, 'mixed');

    await waitFor(() => store.getRun(started.runId)?.phase === 'idle_grace');
    const run = store.getRun(started.runId);
    assert.ok(run);
    assert.equal(run.idleGrace?.active, true);
    assert.ok(run.alerts.some((a) => a.type === 'suite_stall_warning'));
    assert.equal(run.recentFailures.length, 1);
    assert.ok(run.recentFailures[0]!.agentPromptContext.includes('billing-webhook.spec.ts'));
    assert.equal(run.counts.passed, 9);
    assert.equal(run.counts.failed, 1);

    // Stopping cancels remaining countdown timers cleanly
    const stopped = simulator.stopDemo(started.runId);
    assert.deepEqual(stopped.stoppedRunIds, [started.runId]);
    assert.equal(store.getRun(started.runId)?.phase, 'aborted');
  } finally {
    simulator.stopAll();
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('DemoSimulator healthy-fast completes all green and stall-abort aborts on stall timeout', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-sim-other-'));
  const store = new TelemetryStore({
    historyPath: path.join(tmpDir, 'history.jsonl'),
    enableBackgroundRefresh: false,
  });
  await store.init();
  const simulator = new DemoSimulator(store);

  try {
    const fast = simulator.startDemo({ scenario: 'healthy-fast', tickScale: 0.004 });
    await waitFor(() => store.getRun(fast.runId)?.phase === 'passed');
    const fastRun = store.getRun(fast.runId);
    assert.ok(fastRun);
    assert.equal(fastRun.counts.passed, 4);
    assert.equal(fastRun.counts.failed, 0);

    const stall = simulator.startDemo({ scenario: 'stall-abort', tickScale: 0.004 });
    await waitFor(() => store.getRun(stall.runId)?.phase === 'aborted');
    const stallRun = store.getRun(stall.runId);
    assert.ok(stallRun);
    assert.ok(stallRun.alerts.some((a) => a.type === 'suite_stall_warning'));
    assert.ok(stallRun.alerts.some((a) => a.type === 'suite_stalled'));
    assert.ok(stallRun.alerts.some((a) => a.type === 'run_aborted'));
    assert.equal(stallRun.counts.stalled, 1);
  } finally {
    simulator.stopAll();
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
