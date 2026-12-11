import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { StreamEnvelope } from '@testdometer/protocol';
import { TelemetryStore } from '../src/store.js';
import {
  FileTelemetryWatcher,
  parseEnvStatusOutput,
  readGitHeadInfo,
  stripAnsi,
} from '../src/watchers/file-watcher.js';

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Condition not satisfied within ${timeoutMs}ms`);
}

test('FileTelemetryWatcher discovers evidence subdirs, reads live-status.json, and tails events.jsonl by seq', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-watch-'));
  const evidenceRoot = path.join(tmpDir, 'evidence');
  const projectDir = path.join(evidenceRoot, 'sample-service');
  await fsp.mkdir(projectDir, { recursive: true });

  const store = new TelemetryStore({
    historyPath: path.join(tmpDir, 'history.jsonl'),
    enableBackgroundRefresh: false,
  });
  await store.init();

  const watcher = new FileTelemetryWatcher({
    store,
    dataDir: tmpDir,
    watchDirs: [evidenceRoot],
    includeStandardRoots: false,
    pollIntervalMs: 60,
    envStatusCmd: null,
  });

  try {
    // Write initial Studio-format live-status.json via atomic rename
    const statusPayload = {
      schemaVersion: 1,
      runId: 'studio-run-1',
      project: 'sample-service',
      service: 'vitest',
      phase: 'running',
      phaseDetail: 'Executing L2 suites',
      startedAt: '2026-12-11T10:00:00.000Z',
      updatedAt: '2026-12-11T10:00:05.000Z',
      pid: process.pid,
      progress: {
        total: 4,
        completed: 1,
        passed: 1,
        failed: 0,
        stalled: 0,
        running: 1,
        elapsedSeconds: 5,
      },
      activeSuites: [
        {
          id: 'api/orders.spec.ts',
          lane: 'L2-api',
          elapsedSeconds: 3,
          idleSeconds: 1,
          stallWarnSeconds: 45,
          stallKillSeconds: 90,
        },
      ],
    };

    const statusTmp = path.join(projectDir, 'live-status.json.tmp');
    const statusFile = path.join(projectDir, 'live-status.json');
    await fsp.writeFile(statusTmp, JSON.stringify(statusPayload), 'utf8');
    await fsp.rename(statusTmp, statusFile);

    await watcher.start();

    await waitFor(() => store.getRun('studio-run-1') !== undefined);
    const snap = store.getRun('studio-run-1');
    assert.ok(snap);
    assert.equal(snap.project, 'sample-service');
    assert.equal(snap.phase, 'running');
    assert.equal(snap.pidAlive, true);
    assert.equal(snap.counts.total, 4);
    assert.equal(snap.activeSuites.length, 1);

    // Append studio events.jsonl with seq 1 and seq 2 (and duplicate seq 1 to verify dedup)
    const eventsFile = path.join(projectDir, 'events.jsonl');
    const lines = [
      JSON.stringify({
        seq: 1,
        type: 'suite_finished',
        runId: 'studio-run-1',
        project: 'sample-service',
        at: '2026-12-11T10:00:08.000Z',
        suiteId: 'api/orders.spec.ts',
        status: 'PASS',
        durationSeconds: 3.2,
      }),
      JSON.stringify({
        seq: 1,
        type: 'suite_finished',
        runId: 'studio-run-1',
        project: 'sample-service',
        at: '2026-12-11T10:00:08.500Z',
        suiteId: 'api/orders.spec.ts',
        status: 'PASS',
        durationSeconds: 3.2,
      }),
      JSON.stringify({
        seq: 2,
        type: 'run_finished',
        runId: 'studio-run-1',
        project: 'sample-service',
        at: '2026-12-11T10:00:09.000Z',
        exitStatus: 0,
        elapsedSeconds: 9,
      }),
    ].join('\n') + '\n';

    await fsp.writeFile(eventsFile, lines, 'utf8');
    await waitFor(() => store.getRun('studio-run-1')?.phase === 'passed');

    const finalSnap = store.getRun('studio-run-1');
    assert.ok(finalSnap);
    assert.equal(finalSnap.phase, 'passed');
    // Seq 1 deduplicated: only 1 completed suite entry recorded from events.jsonl
    assert.equal(finalSnap.completedSuites.length, 1);
    assert.equal(finalSnap.lastEventSeq, 2);
  } finally {
    watcher.close();
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('parseEnvStatusOutput parses JSON and text idle-grace / docker summaries', () => {
  const fromJson = parseEnvStatusOutput(
    JSON.stringify({ dockerRunning: true, idleGraceRemainingSec: 420, idleGraceTotalSec: 1800 }),
  );
  assert.ok(fromJson);
  assert.equal(fromJson.dockerRunning, true);
  assert.equal(fromJson.idleGrace?.active, true);
  assert.equal(fromJson.idleGrace?.remainingSec, 420);
  assert.equal(fromJson.idleGrace?.totalSec, 1800);

  const fromText = parseEnvStatusOutput('Docker: running (3 containers)\nIdle grace: 12 min remaining');
  assert.ok(fromText);
  assert.equal(fromText.dockerRunning, true);
  assert.equal(fromText.idleGrace?.remainingSec, 720);

  assert.equal(parseEnvStatusOutput('   '), null);
});

test('FileTelemetryWatcher does not double-count suites when both live-status.json and events.jsonl exist', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-watch-dedup-'));
  const evidenceRoot = path.join(tmpDir, 'evidence');
  const projectDir = path.join(evidenceRoot, 'billing-svc');
  await fsp.mkdir(projectDir, { recursive: true });

  const store = new TelemetryStore({
    historyPath: path.join(tmpDir, 'history.jsonl'),
    enableBackgroundRefresh: false,
  });
  await store.init();

  const watcher = new FileTelemetryWatcher({
    store,
    dataDir: tmpDir,
    watchDirs: [evidenceRoot],
    includeStandardRoots: false,
    pollIntervalMs: 50,
    envStatusCmd: null,
  });

  try {
    // Write BOTH live-status.json (counts: 2/2 passed) AND events.jsonl (2 suite_finished events + run_finished)
    // BEFORE watcher starts (simulating cold hydration of an existing evidence dir)
    await fsp.writeFile(
      path.join(projectDir, 'live-status.json'),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'studio-dedup-1',
        project: 'billing-svc',
        service: 'vitest',
        phase: 'finished',
        exitStatus: 0,
        startedAt: '2026-12-11T11:00:00.000Z',
        updatedAt: '2026-12-11T11:00:10.000Z',
        finishedAt: '2026-12-11T11:00:10.000Z',
        lastEventSeq: 6,
        progress: {
          total: 2,
          completed: 2,
          passed: 2,
          failed: 0,
          stalled: 0,
          running: 0,
          elapsedSeconds: 10,
        },
        activeSuites: [],
      }),
      'utf8',
    );

    const events = [
      { seq: 1, type: 'run_started', runId: 'studio-dedup-1', project: 'billing-svc', at: '2026-12-11T11:00:00.000Z' },
      { seq: 2, type: 'plan_ready', runId: 'studio-dedup-1', project: 'billing-svc', at: '2026-12-11T11:00:01.000Z', total: 2 },
      { seq: 3, type: 'suite_started', runId: 'studio-dedup-1', project: 'billing-svc', at: '2026-12-11T11:00:02.000Z', suiteId: 'suite-a', lane: 'L1' },
      { seq: 4, type: 'suite_finished', runId: 'studio-dedup-1', project: 'billing-svc', at: '2026-12-11T11:00:05.000Z', suiteId: 'suite-a', status: 'PASS', durationSeconds: 3 },
      { seq: 5, type: 'suite_finished', runId: 'studio-dedup-1', project: 'billing-svc', at: '2026-12-11T11:00:09.000Z', suiteId: 'suite-b', status: 'PASS', durationSeconds: 4 },
      { seq: 6, type: 'run_finished', runId: 'studio-dedup-1', project: 'billing-svc', at: '2026-12-11T11:00:10.000Z', exitStatus: 0, elapsedSeconds: 10 },
    ];
    await fsp.writeFile(
      path.join(projectDir, 'events.jsonl'),
      `${events.map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf8',
    );

    await watcher.start();

    await waitFor(() => store.getRun('studio-dedup-1')?.phase === 'passed');
    const snap = store.getRun('studio-dedup-1');
    assert.ok(snap);
    assert.equal(snap.counts.total, 2);
    assert.equal(snap.counts.completed, 2);
    assert.equal(snap.counts.passed, 2);
    assert.equal(snap.counts.failed, 0);
    assert.equal(snap.completedSuites.length, 2);

    const detail = store.getRunDetail('studio-dedup-1');
    assert.ok(detail);
    assert.equal(detail.events.length, 6);
  } finally {
    watcher.close();
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('FileTelemetryWatcher tails test-output.log incrementally with ANSI cleanup, 200-line bound, and truncation reset', async () => {
  assert.equal(stripAnsi('\u001b[32mPASS\u001b[0m suite-a'), 'PASS suite-a');

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-watch-logs-'));
  const evidenceRoot = path.join(tmpDir, 'evidence');
  const projectDir = path.join(evidenceRoot, 'acme-sim');
  await fsp.mkdir(projectDir, { recursive: true });

  const store = new TelemetryStore({
    historyPath: path.join(tmpDir, 'history.jsonl'),
    enableBackgroundRefresh: false,
  });
  await store.init();

  const logChunks: string[][] = [];
  const unsub = store.subscribe((env: StreamEnvelope) => {
    if (env.type === 'event' && env.data.type === 'log_chunk') {
      logChunks.push(env.data.lines);
    }
  });

  const watcher = new FileTelemetryWatcher({
    store,
    dataDir: tmpDir,
    watchDirs: [evidenceRoot],
    includeStandardRoots: false,
    pollIntervalMs: 50,
    envStatusCmd: null,
  });

  try {
    await fsp.writeFile(
      path.join(projectDir, 'live-status.json'),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'log-run-1',
        project: 'acme-sim',
        service: 'l1',
        phase: 'running',
        startedAt: '2026-12-11T12:00:00.000Z',
        updatedAt: '2026-12-11T12:00:01.000Z',
        progress: { total: 1, completed: 0, passed: 0, failed: 0, stalled: 0, running: 1 },
        activeSuites: [],
      }),
      'utf8',
    );

    const logFile = path.join(projectDir, 'test-output.log');
    await fsp.writeFile(
      logFile,
      '\u001b[36m[l1]\u001b[0m starting grading tests\nprogress 10%\rprogress 50%\n',
      'utf8',
    );

    await watcher.start();

    await waitFor(() => (store.getRun('log-run-1')?.recentLogs.length ?? 0) === 2);
    const snap1 = store.getRun('log-run-1')!;
    assert.deepEqual(
      snap1.recentLogs.map((l) => l.line),
      ['[l1] starting grading tests', 'progress 50%'],
    );
    assert.equal(logChunks.length, 1);
    assert.deepEqual(logChunks[0], ['[l1] starting grading tests', 'progress 50%']);

    // Append more lines incrementally -> only new lines emitted in next log_chunk
    await fsp.appendFile(logFile, '\u001b[32m[l1] PASS\u001b[0m 2139 tests\n', 'utf8');
    await waitFor(() => (store.getRun('log-run-1')?.recentLogs.length ?? 0) === 3);
    assert.equal(store.getRun('log-run-1')!.recentLogs[2]!.line, '[l1] PASS 2139 tests');
    assert.deepEqual(logChunks[logChunks.length - 1], ['[l1] PASS 2139 tests']);

    // Flood 230 lines -> bounded to latest 200 lines
    const flood = Array.from({ length: 230 }, (_, i) => `line-${i + 1}`).join('\n') + '\n';
    await fsp.appendFile(logFile, flood, 'utf8');
    await waitFor(
      () => store.getRun('log-run-1')?.recentLogs.at(-1)?.line === 'line-230',
    );
    const boundedLogs = store.getRun('log-run-1')!.recentLogs;
    assert.equal(boundedLogs.length, 200);
    assert.equal(boundedLogs[0]!.line, 'line-31');
    assert.equal(boundedLogs[199]!.line, 'line-230');

    // Truncate test-output.log (smaller size than previous offset) -> resets byte offset & recentLogs
    await fsp.writeFile(logFile, 'fresh-line-after-truncate\n', 'utf8');
    await waitFor(
      () =>
        store.getRun('log-run-1')?.recentLogs.length === 1 &&
        store.getRun('log-run-1')?.recentLogs[0]?.line === 'fresh-line-after-truncate',
    );

    // Truncate to 0 bytes -> clears recentLogs immediately
    await fsp.writeFile(logFile, '', 'utf8');
    await waitFor(() => (store.getRun('log-run-1')?.recentLogs.length ?? -1) === 0);
  } finally {
    unsub();
    watcher.close();
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('FileTelemetryWatcher extracts git branch and gitSha via live-status metadata, receipt.json, and pure .git/HEAD reads', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-watch-git-'));
  const evidenceRoot = path.join(tmpDir, 'evidence');
  const projectDir = path.join(evidenceRoot, 'repo-watch');
  const fakeRepo = path.join(tmpDir, 'my-repo');
  await fsp.mkdir(projectDir, { recursive: true });
  await fsp.mkdir(path.join(fakeRepo, '.git', 'refs', 'heads', 'feat'), { recursive: true });
  await fsp.writeFile(path.join(fakeRepo, '.git', 'HEAD'), 'ref: refs/heads/feat/cockpit\n', 'utf8');
  await fsp.writeFile(
    path.join(fakeRepo, '.git', 'refs', 'heads', 'feat', 'cockpit'),
    'abcdef1234567890abcdef1234567890abcdef12\n',
    'utf8',
  );

  // Also test packed-refs and detached HEAD directly via readGitHeadInfo
  const packedRepo = path.join(tmpDir, 'packed-repo');
  await fsp.mkdir(path.join(packedRepo, '.git'), { recursive: true });
  await fsp.writeFile(path.join(packedRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  await fsp.writeFile(
    path.join(packedRepo, '.git', 'packed-refs'),
    '# pack-refs with: peeled\n11223344556677889900aabbccddeeff00112233 refs/heads/main\n',
    'utf8',
  );
  const packedInfo = await readGitHeadInfo(packedRepo);
  assert.deepEqual(packedInfo, {
    branch: 'main',
    gitSha: '11223344556677889900aabbccddeeff00112233',
  });

  const detachedRepo = path.join(tmpDir, 'detached-repo');
  await fsp.mkdir(path.join(detachedRepo, '.git'), { recursive: true });
  await fsp.writeFile(
    path.join(detachedRepo, '.git', 'HEAD'),
    'deadbeefcafebabe1234567890abcdef12345678\n',
    'utf8',
  );
  const detachedInfo = await readGitHeadInfo(detachedRepo);
  assert.deepEqual(detachedInfo, {
    gitSha: 'deadbeefcafebabe1234567890abcdef12345678',
  });

  const store = new TelemetryStore({
    historyPath: path.join(tmpDir, 'history.jsonl'),
    enableBackgroundRefresh: false,
  });
  await store.init();

  const watcher = new FileTelemetryWatcher({
    store,
    dataDir: tmpDir,
    watchDirs: [evidenceRoot],
    includeStandardRoots: false,
    pollIntervalMs: 50,
    envStatusCmd: null,
  });

  try {
    // 1. Resolve branch & gitSha from candidatePath -> .git/HEAD
    await fsp.writeFile(
      path.join(projectDir, 'live-status.json'),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'git-run-1',
        project: 'my-repo',
        service: 'l1',
        candidatePath: fakeRepo,
        phase: 'running',
        startedAt: '2026-12-11T12:10:00.000Z',
        updatedAt: '2026-12-11T12:10:01.000Z',
        progress: { total: 1, completed: 0, passed: 0, failed: 0, stalled: 0, running: 1 },
        activeSuites: [],
      }),
      'utf8',
    );

    await watcher.start();

    await waitFor(() => store.getRun('git-run-1')?.gitSha !== undefined);
    const snap1 = store.getRun('git-run-1')!;
    assert.equal(snap1.branch, 'feat/cockpit');
    assert.equal(snap1.gitSha, 'abcdef1234567890abcdef1234567890abcdef12');

    // 2. New run with sibling receipt.json checkout SHA and explicit branch metadata
    await fsp.writeFile(
      path.join(projectDir, 'receipt.json'),
      JSON.stringify({
        runId: 'git-run-2',
        checkout: '99887766554433221100ffeeddccbbaa99887766',
      }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(projectDir, 'live-status.json'),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'git-run-2',
        project: 'my-repo',
        service: 'l1',
        branch: 'release/v2',
        phase: 'finished',
        exitStatus: 0,
        startedAt: '2026-12-11T12:12:00.000Z',
        updatedAt: '2026-12-11T12:12:05.000Z',
        finishedAt: '2026-12-11T12:12:05.000Z',
        progress: { total: 1, completed: 1, passed: 1, failed: 0, stalled: 0, running: 0 },
        activeSuites: [],
      }),
      'utf8',
    );

    await waitFor(() => store.getRun('git-run-2')?.gitSha === '99887766554433221100ffeeddccbbaa99887766');
    const snap2 = store.getRun('git-run-2')!;
    assert.equal(snap2.branch, 'release/v2');
    assert.equal(snap2.gitSha, '99887766554433221100ffeeddccbbaa99887766');
  } finally {
    watcher.close();
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('FileTelemetryWatcher ignores symlinked status/events files and skips oversized live-status.json safely', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-watch-bounds-'));
  const evidenceRoot = path.join(tmpDir, 'evidence');
  const projectDir = path.join(evidenceRoot, 'guarded-proj');
  const outsideFile = path.join(tmpDir, 'outside-status.json');
  await fsp.mkdir(projectDir, { recursive: true });
  await fsp.writeFile(
    outsideFile,
    JSON.stringify({
      schemaVersion: 1,
      runId: 'symlink-escaped-run',
      project: 'guarded-proj',
      phase: 'running',
      startedAt: '2026-12-11T12:00:00.000Z',
      updatedAt: '2026-12-11T12:00:01.000Z',
      progress: { total: 1, completed: 0, passed: 0, failed: 0, stalled: 0, running: 1 },
      activeSuites: [],
    }),
    'utf8',
  );
  await fsp.symlink(outsideFile, path.join(projectDir, 'live-status.json'));

  const store = new TelemetryStore({
    historyPath: path.join(tmpDir, 'history.jsonl'),
    enableBackgroundRefresh: false,
  });
  await store.init();

  const watcher = new FileTelemetryWatcher({
    store,
    dataDir: tmpDir,
    watchDirs: [evidenceRoot],
    includeStandardRoots: false,
    pollIntervalMs: 40,
    envStatusCmd: null,
  });

  try {
    await watcher.start();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(store.getRun('symlink-escaped-run'), undefined, 'Symlinked live-status.json must be ignored');

    // Replace symlink with oversized >4 MiB regular file -> must be ignored without OOM
    await fsp.unlink(path.join(projectDir, 'live-status.json'));
    const oversizedPayload = JSON.stringify({
      schemaVersion: 1,
      runId: 'giant-status-run',
      project: 'guarded-proj',
      phase: 'running',
      startedAt: '2026-12-11T12:00:00.000Z',
      updatedAt: '2026-12-11T12:00:02.000Z',
      pad: 'x'.repeat(4 * 1024 * 1024 + 1024),
    });
    await fsp.writeFile(path.join(projectDir, 'live-status.json'), oversizedPayload, 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(store.getRun('giant-status-run'), undefined, 'Oversized live-status.json (>4 MiB) must be skipped');
  } finally {
    watcher.close();
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
