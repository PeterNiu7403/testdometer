import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  API_ROUTES,
  type OnboardedProject,
  type ProjectOnboardResponse,
  type RunListResponse,
} from '@testdometer/protocol';
import { createDaemonServer } from '../src/server.js';
import { TelemetryStore } from '../src/store.js';
import {
  PROCESS_WATCHER_SOURCE,
  ProcessTelemetryWatcher,
  collapseProcessTrees,
  detectTestRunner,
  findCoveringStructuredRun,
  matchProjectForProcessTree,
  parseJunitXml,
  parseLsofCwdOutput,
  parsePsOutput,
} from '../src/watchers/process-watcher.js';

function makeProject(overrides: Partial<OnboardedProject> & { id: string; name: string; rootPath: string }): OnboardedProject {
  return {
    frameworks: ['vitest'],
    presets: [],
    evidenceDirs: [],
    connectedAt: '2026-12-11T00:00:00.000Z',
    status: 'watching',
    appliedSteps: [],
    ...overrides,
  };
}

test('parsePsOutput parses macOS/POSIX ps rows accurately and ignores malformed lines', () => {
  const sample = [
    '  101     1   0.0  12340 /sbin/launchd',
    ' 4201  4100  42.1  98304 /opt/homebrew/bin/node /Users/dev/app/node_modules/.bin/vitest run --reporter=verbose',
    ' 4202  4201  18,5  40960 node /Users/dev/app/node_modules/vitest/dist/workers/forks.js',
    '',
    'malformed line without numbers',
    '   0     0   0.0      0 kernel',
  ].join('\n');

  const rows = parsePsOutput(sample);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    pid: 101,
    ppid: 1,
    cpuPct: 0,
    rssKiB: 12340,
    command: '/sbin/launchd',
  });
  assert.deepEqual(rows[1], {
    pid: 4201,
    ppid: 4100,
    cpuPct: 42.1,
    rssKiB: 98304,
    command: '/opt/homebrew/bin/node /Users/dev/app/node_modules/.bin/vitest run --reporter=verbose',
  });
  assert.equal(rows[2]!.cpuPct, 18.5);
  assert.equal(rows[2]!.ppid, 4201);
});

test('detectTestRunner identifies all supported runners and rejects non-test commands', () => {
  const positives: Array<[string, string]> = [
    ['vitest run', 'vitest'],
    ['/opt/homebrew/bin/node /repo/node_modules/vitest/vitest.mjs run', 'vitest'],
    ['npx playwright test tests/e2e', 'playwright'],
    ['node /repo/node_modules/.bin/playwright test', 'playwright'],
    ['jest --runInBand', 'jest'],
    ['node /repo/node_modules/jest/bin/jest.js', 'jest'],
    ['/opt/homebrew/bin/node --enable-source-maps --test dist-test/*.test.js', 'node:test'],
    ['pytest -q tests/', 'pytest'],
    ['py.test tests/unit', 'pytest'],
    ['python3 -m pytest -v', 'pytest'],
    ['python -m unittest discover', 'pytest'],
    ['/repo/.venv/bin/python /repo/.venv/bin/pytest tests', 'pytest'],
    ['go test ./...', 'go'],
    ['cargo test --workspace', 'cargo'],
    ['cargo nextest run', 'cargo'],
    ['mocha spec/*.spec.js', 'mocha'],
    ['bun test src/', 'bun'],
    ['npm test', 'npm'],
    ['npm --workspace @acme/api run test:unit', 'npm'],
    ['pnpm --filter web test:e2e', 'pnpm'],
    ['yarn test', 'yarn'],
    ['/usr/local/bin/studio-test-run --project demo', 'studio-test-run'],
  ];

  for (const [cmd, expectedFramework] of positives) {
    const detected = detectTestRunner(cmd);
    assert.ok(detected, `Expected detectTestRunner to match: ${cmd}`);
    assert.equal(detected.framework, expectedFramework, `Mismatch for: ${cmd}`);
  }

  const negatives = [
    'node /Users/dev/sample-vitest/src/server.js',
    'node -e "console.log(\'test\')"',
    'npm install',
    'npm run build',
    'pnpm dev',
    'yarn typecheck',
    'python3 server.py',
    'go build ./...',
    'cargo check',
    // Self-excluded Testdometer commands
    'node /Users/dev/testdometer/packages/daemon/dist/cli.js up',
    '/Applications/Testdometer.app/Contents/MacOS/testdometer-desktop',
    'node /Users/dev/testdometer/packages/adapters/dist/bin/testdometer-wrap.js -- npm test',
    'node /Users/dev/testdometer/packages/adapters/dist/bin/testdometer-mcp.js',
  ];

  for (const cmd of negatives) {
    assert.equal(detectTestRunner(cmd), null, `Expected null for: ${cmd}`);
  }
});

test('collapseProcessTrees collapses npm test -> vitest -> 4 workers into 1 tree and applies self-exclusion', () => {
  const procs = [
    // Daemon self + managed preset child tree (must all be excluded)
    { pid: 500, ppid: 1, cpuPct: 1.0, rssKiB: 30000, command: 'node /repo/packages/daemon/dist/cli.js' },
    { pid: 510, ppid: 500, cpuPct: 0.5, rssKiB: 20000, command: 'node /repo/packages/adapters/dist/bin/testdometer-wrap.js -- npm test' },
    { pid: 511, ppid: 510, cpuPct: 2.0, rssKiB: 25000, command: 'npm test' },
    { pid: 512, ppid: 511, cpuPct: 10.0, rssKiB: 50000, command: 'node /app/node_modules/.bin/vitest run' },
    // Managed PID exclusion without testdometer-wrap in command
    { pid: 600, ppid: 500, cpuPct: 1.0, rssKiB: 10000, command: 'npm test' },
    { pid: 601, ppid: 600, cpuPct: 8.0, rssKiB: 20000, command: 'pytest -q' },
    // External terminal run: npm test -> sh -c -> vitest -> 4 workers
    { pid: 1000, ppid: 200, cpuPct: 1.2, rssKiB: 10240, command: 'npm test' },
    { pid: 1001, ppid: 1000, cpuPct: 0.1, rssKiB: 2048, command: '/bin/sh -c vitest run' },
    { pid: 1002, ppid: 1001, cpuPct: 12.5, rssKiB: 61440, command: 'node /Users/dev/my-app/node_modules/vitest/vitest.mjs run' },
    { pid: 1003, ppid: 1002, cpuPct: 8.1, rssKiB: 40960, command: 'node /Users/dev/my-app/node_modules/tinypool/dist/worker.js' },
    { pid: 1004, ppid: 1002, cpuPct: 7.4, rssKiB: 40960, command: 'node /Users/dev/my-app/node_modules/tinypool/dist/worker.js' },
    { pid: 1005, ppid: 1002, cpuPct: 6.9, rssKiB: 40960, command: 'node /Users/dev/my-app/node_modules/tinypool/dist/worker.js' },
    { pid: 1006, ppid: 1002, cpuPct: 6.0, rssKiB: 40960, command: 'node /Users/dev/my-app/node_modules/tinypool/dist/worker.js' },
  ];

  const trees = collapseProcessTrees(procs, {
    selfPid: 500,
    excludedPids: new Set([600]),
  });

  assert.equal(trees.length, 1);
  const tree = trees[0]!;
  assert.equal(tree.root.pid, 1000);
  assert.equal(tree.framework, 'vitest');
  assert.equal(tree.workers.length, 4);
  assert.deepEqual(
    tree.workers.map((w) => w.pid),
    [1003, 1004, 1005, 1006],
  );
  assert.equal(tree.totalCpuPct, 42.1);
  assert.ok(tree.allPids.has(1000));
  assert.ok(tree.allPids.has(1001));
  assert.ok(tree.allPids.has(1002));
  assert.ok(tree.allPids.has(1006));
});

test('parseLsofCwdOutput and matchProjectForProcessTree apply longest-prefix matching', () => {
  const lsof = [
    'p1000',
    'fcwd',
    'n/Users/dev/mono/packages/api',
    'p2000',
    'fcwd',
    'n/Users/dev/other',
  ].join('\n');

  const cwdMap = parseLsofCwdOutput(lsof);
  assert.equal(cwdMap.get(1000), '/Users/dev/mono/packages/api');
  assert.equal(cwdMap.get(2000), '/Users/dev/other');

  const projects = [
    makeProject({ id: 'mono', name: 'mono', rootPath: '/Users/dev/mono' }),
    makeProject({ id: 'mono-api', name: 'api', rootPath: '/Users/dev/mono/packages/api' }),
  ];

  const [tree1] = collapseProcessTrees([
    { pid: 1000, ppid: 1, cpuPct: 5, rssKiB: 10000, command: 'vitest run' },
  ]);
  const matched1 = matchProjectForProcessTree(tree1!, cwdMap, projects);
  assert.equal(matched1?.id, 'mono-api');

  // Fallback to command-line path argument when lsof has no CWD
  const [tree2] = collapseProcessTrees([
    { pid: 3000, ppid: 1, cpuPct: 5, rssKiB: 10000, command: 'node --test /Users/dev/mono/test/basic.test.js' },
  ]);
  const matched2 = matchProjectForProcessTree(tree2!, new Map(), projects);
  assert.equal(matched2?.id, 'mono');
});

test('ProcessTelemetryWatcher deduplicates against active structured runs and retires mid-flight placeholders', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-pw-dedupe-'));
  const historyPath = path.join(tmpDir, 'history.jsonl');
  const projectDir = path.join(tmpDir, 'demo-app');
  await fsp.mkdir(projectDir, { recursive: true });

  const store = new TelemetryStore({ historyPath, enableBackgroundRefresh: false });
  await store.init();

  const project = makeProject({ id: 'demo-app-1', name: 'demo-app', rootPath: projectDir });
  let psLines = `4321 1 15.0 32768 vitest run`;
  let overviewBroadcasts = 0;

  const watcher = new ProcessTelemetryWatcher({
    store,
    selfPid: 99999,
    execPs: async () => psLines,
    execLsof: async () => `p4321\nfcwd\nn${projectDir}\n`,
    onOverviewChanged: () => {
      overviewBroadcasts += 1;
    },
  });
  watcher.setProjects([project]);

  try {
    // Poll 1: no structured run yet -> creates process-watcher run
    await watcher.pollOnce();
    let active = store.getActiveRuns();
    assert.equal(active.length, 1);
    assert.equal(active[0]!.source, PROCESS_WATCHER_SOURCE);
    assert.equal(active[0]!.framework, 'vitest');
    assert.equal(active[0]!.pid, 4321);

    // Rich structured run arrives mid-flight (e.g. FileTelemetryWatcher or Vitest reporter)
    store.ingestEvent({
      type: 'run_started',
      at: new Date().toISOString(),
      runId: 'structured-vitest-1',
      project: 'demo-app',
      source: 'file_watch:studio',
      framework: 'vitest',
      phase: 'running',
      candidatePath: projectDir,
    });

    // Verify findCoveringStructuredRun sees it
    assert.ok(
      findCoveringStructuredRun({ allPids: new Set([4321]) }, project, store.getActiveRuns()),
    );

    // Poll 2: process-watcher detects structured run and cleanly retires its placeholder
    await watcher.pollOnce();
    active = store.getActiveRuns();
    assert.equal(active.length, 1);
    assert.equal(active[0]!.runId, 'structured-vitest-1');
    assert.equal(watcher.getTrackedRunIds().length, 0);
    assert.ok(overviewBroadcasts >= 1);

    // Poll 3: still suppressed while structured run is active
    await watcher.pollOnce();
    assert.equal(store.getActiveRuns().length, 1);
    assert.equal(store.getActiveRuns()[0]!.runId, 'structured-vitest-1');

    // Clear ps output
    psLines = '';
    await watcher.pollOnce();
  } finally {
    watcher.stop();
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ProcessTelemetryWatcher enriches exit summary from fresh JUnit XML report when present', async () => {
  const xmlSample = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites tests="4" failures="1" errors="0" skipped="1">',
    '  <testsuite name="math.test.ts" tests="4" failures="1" skipped="1">',
    '    <testcase classname="math.test.ts" name="adds numbers" time="0.01" />',
    '    <testcase classname="math.test.ts" name="subtracts numbers" time="0.01" />',
    '    <testcase classname="math.test.ts" name="skips slow" time="0"><skipped /></testcase>',
    '    <testcase classname="math.test.ts" name="divides by zero" time="0.02">',
    '      <failure message="Expected Infinity to equal 0">AssertionError: Expected Infinity to equal 0\n    at math.test.ts:42</failure>',
    '    </testcase>',
    '  </testsuite>',
    '</testsuites>',
  ].join('\n');

  const parsed = parseJunitXml(xmlSample, 'junit.xml');
  assert.ok(parsed);
  assert.equal(parsed.total, 4);
  assert.equal(parsed.passed, 2);
  assert.equal(parsed.failed, 1);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.failures.length, 1);
  assert.equal(parsed.failures[0]!.testName, 'divides by zero');

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-pw-junit-'));
  const historyPath = path.join(tmpDir, 'history.jsonl');
  const projectDir = path.join(tmpDir, 'junit-app');
  await fsp.mkdir(path.join(projectDir, 'test-results'), { recursive: true });

  const store = new TelemetryStore({ historyPath, enableBackgroundRefresh: false });
  await store.init();
  const project = makeProject({ id: 'junit-app-1', name: 'junit-app', rootPath: projectDir });

  let running = true;
  let clockMs = Date.now();

  const watcher = new ProcessTelemetryWatcher({
    store,
    selfPid: 99999,
    now: () => clockMs,
    execPs: async () => (running ? `7777 1 25.0 40960 pytest -q` : ''),
    execLsof: async () => `p7777\nfcwd\nn${projectDir}\n`,
  });
  watcher.setProjects([project]);

  try {
    await watcher.pollOnce();
    assert.equal(store.getActiveRuns().length, 1);

    // Simulate external runner writing JUnit XML right before exiting
    await fsp.writeFile(path.join(projectDir, 'test-results', 'results.xml'), xmlSample, 'utf8');
    clockMs += 1200;
    running = false;
    await watcher.pollOnce();

    assert.equal(store.getActiveRuns().length, 0);
    const { recentRuns } = store.getRuns();
    assert.equal(recentRuns.length, 1);
    const finished = recentRuns[0]!;
    assert.equal(finished.source, PROCESS_WATCHER_SOURCE);
    assert.equal(finished.phase, 'failed');
    assert.equal(finished.exitStatus, 1);
    assert.equal(finished.counts.total, 4);
    assert.equal(finished.counts.passed, 2);
    assert.equal(finished.counts.failed, 1);
    assert.equal(finished.counts.skipped, 1);
    assert.equal(finished.recentFailures.length, 1);
    assert.equal(finished.recentFailures[0]!.testName, 'divides by zero');
  } finally {
    watcher.stop();
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REAL external subprocess integration: ProcessTelemetryWatcher auto-detects raw node --test subprocess and completes on exit', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-real-ext-'));
  const dataDir = path.join(tmpDir, 'data');
  const fakeHome = path.join(tmpDir, 'home');
  const projectDir = path.join(tmpDir, 'external-probe-repo');

  await fsp.mkdir(fakeHome, { recursive: true });
  await fsp.mkdir(path.join(projectDir, '.git', 'refs', 'heads', 'feat'), { recursive: true });
  await fsp.writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/feat/auto-detect\n');
  await fsp.writeFile(
    path.join(projectDir, '.git', 'refs', 'heads', 'feat', 'auto-detect'),
    'cafebabe1234567890abcdef1234567890abcdef\n',
  );
  await fsp.writeFile(
    path.join(projectDir, 'package.json'),
    JSON.stringify({ name: 'external-probe-repo', type: 'module' }),
  );
  // Real node:test file that stays alive ~900ms so process polling observes it live
  const testFile = path.join(projectDir, 'sample.test.mjs');
  await fsp.writeFile(
    testFile,
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('external slow assertion', async () => {",
      '  await new Promise((resolve) => setTimeout(resolve, 900));',
      '  assert.equal(2 + 2, 4);',
      '});',
      '',
    ].join('\n'),
  );

  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    includeStandardRoots: false,
    pollIntervalMs: 300,
    processPollIntervalMs: 150,
    shellHookHomeDir: fakeHome,
    envStatusCmd: null,
    uiDistDir: null,
    enableBackgroundRefresh: false,
  });

  const { url } = await daemon.start();

  try {
    // Onboard the temp project via HTTP API
    const onboardRes = await fetch(`${url}${API_ROUTES.projectOnboard}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: projectDir }),
    });
    assert.equal(onboardRes.status, 200);
    const onboardBody = (await onboardRes.json()) as ProjectOnboardResponse;
    assert.equal(onboardBody.project.status, 'watching');
    assert.ok(onboardBody.project.appliedSteps.some((s) => s.kind === 'auto_process_watch' && s.status === 'applied'));

    // Spawn a REAL external `node --test` subprocess directly inside projectDir (NOT via testdometer-wrap or /run!).
    // Strip NODE_TEST_CONTEXT inherited from the outer node:test runner so Node does not skip the nested test file.
    const externalEnv = { ...process.env };
    delete externalEnv['NODE_TEST_CONTEXT'];
    const child = spawn(process.execPath, ['--test', testFile], {
      cwd: projectDir,
      env: externalEnv,
      stdio: 'ignore',
    });
    const childPid = child.pid!;
    assert.ok(childPid > 0);

    const childExitPromise = new Promise<number | null>((resolve) => {
      child.once('close', (code) => resolve(code));
    });

    // Wait for ProcessTelemetryWatcher to detect the live external process
    const detectDeadline = Date.now() + 5000;
    let detectedActiveRunId: string | null = null;
    while (Date.now() < detectDeadline) {
      const runsRes = await fetch(`${url}${API_ROUTES.runs}`);
      const runsBody = (await runsRes.json()) as RunListResponse;
      const found = runsBody.activeRuns.find(
        (r) =>
          r.source === PROCESS_WATCHER_SOURCE &&
          r.project === 'external-probe-repo' &&
          r.framework === 'node:test',
      );
      if (found) {
        detectedActiveRunId = found.runId;
        assert.equal(found.branch, 'feat/auto-detect');
        assert.equal(found.gitSha, 'cafebabe1234567890abcdef1234567890abcdef');
        assert.equal(found.pid, childPid);
        assert.ok(found.activeSuites.length >= 1);
        assert.match(found.phaseDetail, /Monitoring external node:test process/);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(
      detectedActiveRunId,
      'Expected ProcessTelemetryWatcher to automatically detect live external node --test subprocess',
    );

    const exitCode = await childExitPromise;
    assert.equal(exitCode, 0);

    // Wait for ProcessTelemetryWatcher to cleanly complete the run once process exits
    const finishDeadline = Date.now() + 5000;
    let completed = false;
    while (Date.now() < finishDeadline) {
      const runsRes = await fetch(`${url}${API_ROUTES.runs}`);
      const runsBody = (await runsRes.json()) as RunListResponse;
      const finished = runsBody.recentRuns.find((r) => r.runId === detectedActiveRunId);
      if (finished && finished.phase === 'passed') {
        assert.equal(finished.pidAlive, false);
        assert.equal(finished.phaseDetail, 'External test process finished (process monitor)');
        assert.equal(runsBody.activeRuns.some((r) => r.runId === detectedActiveRunId), false);
        completed = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(
      completed,
      true,
      'Expected external process-watcher run to transition cleanly to passed after subprocess exit',
    );
  } finally {
    await daemon.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('parseLsofCwdOutput decodes \\xHH CJK UTF-8 sequences and preserves trailing spaces', () => {
  const lsof = [
    'p1101',
    'fcwd',
    'n/private/tmp/td-probe-\\xe6\\xb5\\x8b\\xe8\\xaf\\x95 \\xe9\\xa1\\xb9\\xe7\\x9b\\xae',
    'p1102',
    'fcwd',
    'n/Users/alice/trailing space ',
    'p1103',
    'fcwd',
    'n/Users/alice/dir\\\\with\\\\backslash',
  ].join('\n');

  const cwdMap = parseLsofCwdOutput(lsof);
  assert.equal(cwdMap.get(1101), '/private/tmp/td-probe-测试 项目');
  assert.equal(cwdMap.get(1102), '/Users/alice/trailing space ');
  assert.equal(cwdMap.get(1103), '/Users/alice/dir\\with\\backslash');
});

test('detectTestRunner and matchProjectForProcessTree handle paths with spaces and bare apostrophes', () => {
  // Spaces in executable path
  const spacedVitest = detectTestRunner('/Users/alice/My Tools/bin/vitest run');
  assert.deepEqual(spacedVitest, { framework: 'vitest', label: 'vitest' });

  const spacedNodeVitest = detectTestRunner(
    '/Users/alice/My Tools/bin/node /Users/alice/My Projects/app/node_modules/.bin/vitest run',
  );
  assert.deepEqual(spacedNodeVitest, { framework: 'vitest', label: 'vitest' });

  // Bare apostrophe in path
  const apostropheVitest = detectTestRunner(
    "node /Users/bob/O'Brien/app/node_modules/.bin/vitest run",
  );
  assert.deepEqual(apostropheVitest, { framework: 'vitest', label: 'vitest' });

  // Project tree matching without lsof for spaces and bare apostrophes
  const projects = [
    makeProject({ id: 'obrien', name: 'obrien-app', rootPath: "/Users/bob/O'Brien/app" }),
    makeProject({ id: 'spaced', name: 'spaced-app', rootPath: '/Users/alice/My Projects/app' }),
  ];

  const [apostropheTree] = collapseProcessTrees([
    {
      pid: 8100,
      ppid: 1,
      cpuPct: 5,
      rssKiB: 10000,
      command: "node /Users/bob/O'Brien/app/node_modules/.bin/vitest run",
    },
  ]);
  assert.ok(apostropheTree);
  assert.equal(matchProjectForProcessTree(apostropheTree, new Map(), projects)?.id, 'obrien');

  const [spacedTree] = collapseProcessTrees([
    {
      pid: 8200,
      ppid: 1,
      cpuPct: 5,
      rssKiB: 10000,
      command: '/Users/alice/My Tools/bin/node /Users/alice/My Projects/app/node_modules/.bin/vitest run',
    },
  ]);
  assert.ok(spacedTree);
  assert.equal(matchProjectForProcessTree(spacedTree, new Map(), projects)?.id, 'spaced');
});
