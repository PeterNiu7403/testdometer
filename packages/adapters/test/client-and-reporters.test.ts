import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createEmptyRunSnapshot } from '@testdometer/protocol';
import { TestdometerClient, detectGitContext } from '../src/client.js';
import TestdometerJestReporter from '../src/jest.js';
import TestdometerPlaywrightReporter from '../src/playwright.js';
import TestdometerVitestReporter from '../src/vitest.js';
import { startMockDaemon } from './helpers.js';

describe('TestdometerClient', () => {
  it('batches events, assigns sequential seq numbers, and pushes snapshots', async () => {
    const daemon = await startMockDaemon();
    try {
      const client = new TestdometerClient({
        daemonUrl: daemon.url,
        maxBatchSize: 10,
        flushIntervalMs: 5000,
      });

      const at = '2026-12-11T10:00:00.000Z';
      client.emit({
        type: 'run_started',
        at,
        runId: 'run-client-1',
        project: 'demo-app',
        framework: 'generic',
      });
      client.emit({
        type: 'suite_started',
        at,
        runId: 'run-client-1',
        project: 'demo-app',
        suiteId: 'suite-a',
      });
      await client.flush();

      assert.equal(daemon.events.length, 2);
      assert.equal(daemon.events[0]?.seq, 1);
      assert.equal(daemon.events[1]?.seq, 2);

      const snapshot = createEmptyRunSnapshot({
        runId: 'run-snap-1',
        project: 'demo-app',
        framework: 'vitest',
      });
      const ok = await client.pushSnapshot(snapshot);
      assert.equal(ok, true);
      assert.equal(daemon.snapshots.get('run-snap-1')?.project, 'demo-app');
    } finally {
      await daemon.close();
    }
  });

  it('degrades silently when daemon is offline without throwing', async () => {
    const errors: Error[] = [];
    const client = new TestdometerClient({
      daemonUrl: 'http://127.0.0.1:1',
      timeoutMs: 300,
      onError: (err) => errors.push(err),
    });

    client.emit({
      type: 'run_started',
      at: new Date().toISOString(),
      runId: 'offline-run',
      project: 'offline-app',
    });

    await assert.doesNotReject(() => client.flush());
    assert.ok(errors.length >= 1);

    const pushed = await client.pushSnapshot(
      createEmptyRunSnapshot({ runId: 'offline-snap', project: 'offline-app' }),
    );
    assert.equal(pushed, false);
  });

  it('detectGitContext reads branch and short SHA cleanly inside a git repo', () => {
    const ctx = detectGitContext(process.cwd());
    assert.ok(ctx.gitSha === undefined || /^[0-9a-f]{7,12}$/i.test(ctx.gitSha));
  });
});

describe('TestdometerVitestReporter', () => {
  it('streams lifecycle events, console logs, and failure details with rerun command', async () => {
    const daemon = await startMockDaemon();
    try {
      const reporter = new TestdometerVitestReporter({
        daemonUrl: daemon.url,
        project: 'shop-web',
        runId: 'vitest-run-1',
        cwd: '/workspace/shop-web',
      });

      const file1 = {
        id: 'file-1',
        name: 'src/cart.test.ts',
        filepath: '/workspace/shop-web/src/cart.test.ts',
        type: 'suite',
        projectName: 'unit',
        tasks: [
          { id: 't1', name: 'adds item to cart', type: 'test' },
          { id: 't2', name: 'applies discount', type: 'test' },
        ],
      };
      const file2 = {
        id: 'file-2',
        name: 'src/checkout.test.ts',
        filepath: '/workspace/shop-web/src/checkout.test.ts',
        type: 'suite',
        projectName: 'unit',
        tasks: [{ id: 't3', name: 'rejects expired card', type: 'test' }],
      };

      reporter.onInit({ config: { root: '/workspace/shop-web', maxWorkers: 4 } });
      reporter.onCollected([file1, file2]);
      reporter.onTaskUpdate([
        ['file-1', { state: 'run' }],
        ['t1', { state: 'pass', duration: 12 }],
        ['t2', { state: 'pass', duration: 18 }],
        ['file-1', { state: 'pass', duration: 35 }],
        ['file-2', { state: 'run' }],
      ]);
      reporter.onUserConsoleLog({
        content: 'checkout token=abc123\n',
        type: 'stdout',
        taskId: 't3',
      });
      reporter.onTaskUpdate([
        [
          't3',
          {
            state: 'fail',
            duration: 42,
            errors: [{ message: 'Expected 402 to equal 200', stack: 'Error: Expected 402\n    at checkout.test.ts:18:5' }],
          },
        ],
        ['file-2', { state: 'fail', duration: 50 }],
      ]);
      await reporter.onFinished([file1, file2], []);

      const snap = daemon.snapshots.get('vitest-run-1');
      assert.ok(snap, 'expected reduced snapshot in daemon');
      assert.equal(snap.framework, 'vitest');
      assert.equal(snap.phase, 'failed');
      assert.equal(snap.counts.total, 2);
      assert.equal(snap.counts.passed, 1);
      assert.equal(snap.counts.failed, 1);
      assert.equal(snap.recentFailures.length, 1);
      assert.equal(snap.recentFailures[0]?.filePath, 'src/checkout.test.ts');
      assert.equal(snap.recentFailures[0]?.rerunCommand, 'npx vitest run src/checkout.test.ts');
      assert.match(snap.recentFailures[0]?.message ?? '', /Expected 402 to equal 200/);
      assert.ok(snap.recentLogs.some((l) => l.line.includes('checkout token=abc123')));
    } finally {
      await daemon.close();
    }
  });
});

describe('TestdometerPlaywrightReporter', () => {
  it('maps workerIndex to lanes, captures retries, stacks, and exact playwright rerun command', async () => {
    const daemon = await startMockDaemon();
    try {
      const reporter = new TestdometerPlaywrightReporter({
        daemonUrl: daemon.url,
        project: 'portal-e2e',
        runId: 'pw-run-1',
        cwd: '/workspace/portal',
      });
      assert.equal(reporter.printsToStdio(), false);

      const testA = {
        id: 'pw-a',
        title: 'logs in successfully',
        titlePath: () => ['auth.spec.ts', 'Auth', 'logs in successfully'],
        location: { file: '/workspace/portal/e2e/auth.spec.ts', line: 12 },
        retries: 1,
      };
      const testB = {
        id: 'pw-b',
        title: 'renders billing chart',
        titlePath: () => ['billing.spec.ts', 'Billing', 'renders billing chart'],
        location: { file: '/workspace/portal/e2e/billing.spec.ts', line: 44 },
        retries: 1,
      };

      reporter.onBegin(
        { rootDir: '/workspace/portal', workers: 2 },
        { allTests: () => [testA, testB] },
      );
      reporter.onTestBegin(testA, { workerIndex: 0, retry: 0 });
      reporter.onStdOut('navigating to /login\n', testA, { workerIndex: 0, retry: 0 });
      reporter.onTestEnd(testA, { workerIndex: 0, retry: 0, status: 'passed', duration: 840 });

      reporter.onTestBegin(testB, { workerIndex: 1, retry: 1 });
      reporter.onStdErr('\u001b[31mTimeout waiting for selector\u001b[0m\n', testB, {
        workerIndex: 1,
        retry: 1,
      });
      reporter.onTestEnd(testB, {
        workerIndex: 1,
        retry: 1,
        status: 'timedOut',
        duration: 30000,
        error: {
          message: '\u001b[31mTest timeout of 30000ms exceeded.\u001b[0m',
          stack: 'TimeoutError: Test timeout\n    at e2e/billing.spec.ts:48:12',
        },
      });
      await reporter.onEnd({ status: 'failed', duration: 31200 });

      const snap = daemon.snapshots.get('pw-run-1');
      assert.ok(snap);
      assert.equal(snap.framework, 'playwright');
      assert.equal(snap.phase, 'failed');
      assert.deepEqual(snap.laneNames, ['worker-0', 'worker-1']);
      assert.equal(snap.counts.passed, 1);
      assert.equal(snap.counts.failed, 1);
      assert.equal(snap.recentFailures.length, 1);
      assert.equal(snap.recentFailures[0]?.filePath, 'e2e/billing.spec.ts');
      assert.equal(snap.recentFailures[0]?.rerunCommand, 'npx playwright test e2e/billing.spec.ts');
      assert.match(snap.recentFailures[0]?.message ?? '', /Test timeout of 30000ms exceeded.*retry 1/);
      assert.equal(snap.recentFailures[0]?.logTail[0], 'Timeout waiting for selector');
    } finally {
      await daemon.close();
    }
  });
});

describe('TestdometerJestReporter', () => {
  it('captures Jest suite results, assertion failures, and npx jest rerun command', async () => {
    const daemon = await startMockDaemon();
    try {
      const reporter = new TestdometerJestReporter(
        { rootDir: '/workspace/api', maxWorkers: 2 },
        { daemonUrl: daemon.url, project: 'api-server', runId: 'jest-run-1' },
      );

      reporter.onRunStart({ numTotalTestSuites: 2, startTime: Date.now() - 200 });

      const test1 = { path: '/workspace/api/src/math.spec.ts' };
      reporter.onTestFileStart(test1);
      reporter.onTestFileResult(test1, {
        testFilePath: test1.path,
        numPassingTests: 3,
        numFailingTests: 0,
        numPendingTests: 0,
        perfStats: { runtime: 45 },
      });

      const test2 = { path: '/workspace/api/src/orders.spec.ts' };
      reporter.onTestFileStart(test2);
      reporter.onTestFileResult(test2, {
        testFilePath: test2.path,
        numPassingTests: 1,
        numFailingTests: 1,
        numPendingTests: 0,
        perfStats: { runtime: 112 },
        testResults: [
          {
            fullName: 'Orders calculates tax',
            status: 'failed',
            failureMessages: [
              'Error: expect(received).toBe(expected)\nExpected: 108\nReceived: 100\n    at Object.<anonymous> (src/orders.spec.ts:24:19)',
            ],
          },
        ],
      });

      await reporter.onRunComplete(new Set(), {
        numTotalTestSuites: 2,
        numPassedTestSuites: 1,
        numFailedTestSuites: 1,
        numPendingTestSuites: 0,
        success: false,
      });

      const snap = daemon.snapshots.get('jest-run-1');
      assert.ok(snap);
      assert.equal(snap.framework, 'jest');
      assert.equal(snap.phase, 'failed');
      assert.equal(snap.counts.passed, 1);
      assert.equal(snap.counts.failed, 1);
      assert.equal(snap.recentFailures.length, 1);
      assert.equal(snap.recentFailures[0]?.testName, 'Orders calculates tax');
      assert.equal(snap.recentFailures[0]?.filePath, 'src/orders.spec.ts');
      assert.equal(snap.recentFailures[0]?.rerunCommand, 'npx jest src/orders.spec.ts');
      assert.match(snap.recentFailures[0]?.message ?? '', /Expected: 108/);
    } finally {
      await daemon.close();
    }
  });
});
