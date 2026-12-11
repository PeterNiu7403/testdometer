import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  API_ROUTES,
  buildProjectRemovePath,
  buildProjectRunPath,
  type DaemonOverview,
  type ProjectInspectResponse,
  type ProjectListResponse,
  type ProjectOnboardResponse,
  type ProjectRemoveResponse,
  type ProjectRunResponse,
  type RunListResponse,
} from '@testdometer/protocol';
import {
  OnboardingError,
  inspectProjectFolder,
  isSafePackageScriptName,
  loadOnboardedProjects,
  resolvePresetCommandTokens,
  splitCommandLine,
} from '../src/onboarding.js';
import { createDaemonServer } from '../src/server.js';
import { checkPidAlive } from '../src/store.js';

interface SseEvent {
  event: string;
  data: unknown;
}

function parseSseBuffer(buffer: string): { events: SseEvent[]; rest: string } {
  const events: SseEvent[] = [];
  const chunks = buffer.split('\n\n');
  const rest = chunks.pop() ?? '';
  for (const chunk of chunks) {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }
    if (dataLines.length > 0) {
      events.push({
        event: eventName,
        data: JSON.parse(dataLines.join('\n')),
      });
    }
  }
  return { events, rest };
}

test('splitCommandLine handles quoted args cleanly and routes shell metacharacters to shell', () => {
  assert.deepEqual(splitCommandLine('node -e "console.log(\'ok\'); console.log(\'done\')"'), [
    'node',
    '-e',
    "console.log('ok'); console.log('done')",
  ]);
  assert.deepEqual(splitCommandLine('pytest -v tests/unit'), ['pytest', '-v', 'tests/unit']);
  assert.deepEqual(splitCommandLine(''), []);

  const chained = splitCommandLine('tsc -p tsconfig.test.json && node --test dist-test/*.test.js');
  assert.equal(chained.length, 3);
  assert.equal(chained[2], 'tsc -p tsconfig.test.json && node --test dist-test/*.test.js');
});

test('inspectProjectFolder detects frameworks, git HEAD, runnable presets, and evidence dirs without mutating repo', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-inspect-'));
  const dataDir = path.join(tmpDir, 'data');
  const repoDir = path.join(tmpDir, 'MegaRepo');
  const evidenceDir = path.join(dataDir, 'evidence', 'megarepo');

  try {
    // Prepare mock repo with .git/HEAD, root package.json, and polyglot subpackages
    await fsp.mkdir(path.join(repoDir, '.git', 'refs', 'heads', 'feat'), { recursive: true });
    await fsp.writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/smart-onboard\n');
    await fsp.writeFile(
      path.join(repoDir, '.git', 'refs', 'heads', 'feat', 'smart-onboard'),
      'deadbeef1234567890abcdef1234567890abcdef\n',
    );
    await fsp.writeFile(
      path.join(repoDir, 'package.json'),
      JSON.stringify({
        name: '@org/megarepo',
        scripts: {
          test: 'vitest run',
          'test:unit': 'vitest run src/unit',
          'test:e2e': 'playwright test',
          'test:watch': 'vitest --watch',
        },
        devDependencies: {
          vitest: '^3.0.0',
          '@playwright/test': '^1.50.0',
        },
      }),
    );
    await fsp.writeFile(path.join(repoDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

    await fsp.mkdir(path.join(repoDir, 'services', 'ml'), { recursive: true });
    await fsp.writeFile(path.join(repoDir, 'services', 'ml', 'pytest.ini'), '[pytest]\n');

    await fsp.mkdir(path.join(repoDir, 'services', 'proxy'), { recursive: true });
    await fsp.writeFile(path.join(repoDir, 'services', 'proxy', 'go.mod'), 'module example.com/proxy\n');

    await fsp.mkdir(path.join(repoDir, 'crates', 'core'), { recursive: true });
    await fsp.writeFile(path.join(repoDir, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "core"\n');

    // Noise archive subdir should be skipped
    await fsp.mkdir(path.join(repoDir, 'legacy-backup-2025'), { recursive: true });
    await fsp.writeFile(path.join(repoDir, 'legacy-backup-2025', 'jest.config.js'), 'module.exports = {};');

    // Matching runtime evidence directory under dataDir/evidence/<lowerProjectName>
    await fsp.mkdir(evidenceDir, { recursive: true });

    const inspection = await inspectProjectFolder(repoDir, {
      dataDir,
      daemonUrl: 'http://127.0.0.1:47890',
    });

    const realRepoDir = await fsp.realpath(repoDir);
    const realEvidenceDir = await fsp.realpath(evidenceDir);

    assert.equal(inspection.projectName, 'MegaRepo');
    assert.equal(inspection.rootPath, realRepoDir);
    assert.equal(inspection.branch, 'feat/smart-onboard');
    assert.equal(inspection.gitSha, 'deadbeef1234567890abcdef1234567890abcdef');
    assert.equal(inspection.alreadyConnected, false);
    assert.equal(inspection.connectedProjectId, undefined);

    for (const fw of ['vitest', 'playwright', 'pytest', 'go', 'cargo', 'file-status']) {
      assert.ok(inspection.frameworks.includes(fw), `Expected framework ${fw}`);
    }
    assert.ok(!inspection.frameworks.includes('jest'), 'Noise archive directory must be ignored');
    assert.ok(inspection.evidenceDirs.includes(realEvidenceDir));

    // Watch script must be excluded; pnpm scripts and polyglot runners must be present
    assert.ok(!inspection.presets.some((p) => p.command.includes('watch')));
    assert.ok(inspection.presets.some((p) => p.command === 'pnpm run test:unit' && p.estimatedScope === 'quick'));
    assert.ok(inspection.presets.some((p) => p.command === 'pnpm run test:e2e' && p.estimatedScope === 'full'));
    assert.ok(inspection.presets.some((p) => p.command === 'pytest -v'));
    assert.ok(inspection.presets.some((p) => p.command === 'go test -json ./...'));
    assert.ok(inspection.presets.some((p) => p.command === 'cargo test'));

    // Adaptation plan includes all 5 transparent step kinds (with auto_process_watch first)
    const kinds = inspection.adaptationPlan.map((step) => step.kind);
    assert.deepEqual(kinds, [
      'auto_process_watch',
      'watch_evidence',
      'register_runner',
      'link_cli',
      'agent_mcp',
    ]);
    assert.equal(inspection.adaptationPlan[0]!.status, 'ready');
    assert.equal(inspection.adaptationPlan[1]!.status, 'ready');
    assert.equal(inspection.adaptationPlan[2]!.status, 'ready');

    // Non-existent folder & file path raise typed OnboardingError
    await assert.rejects(
      () => inspectProjectFolder(path.join(tmpDir, 'does-not-exist'), { dataDir }),
      (err: unknown) => err instanceof OnboardingError && err.statusCode === 404,
    );
    await assert.rejects(
      () => inspectProjectFolder(path.join(repoDir, 'package.json'), { dataDir }),
      (err: unknown) => err instanceof OnboardingError && err.statusCode === 400,
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP project onboarding lifecycle: inspect -> onboard (zero pollution + SSE) -> one-click run -> live telemetry -> persist -> remove', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-onboard-http-'));
  const dataDir = path.join(tmpDir, 'data');
  const projectDir = path.join(tmpDir, 'fast-probe-app');
  const evidenceDir = path.join(dataDir, 'evidence', 'fast-probe-app');

  await fsp.mkdir(projectDir, { recursive: true });
  await fsp.mkdir(evidenceDir, { recursive: true });
  const testScript =
    "node -e \"console.log('TAP version 13'); console.log('1..2'); console.log('ok 1 - math sanity'); console.log('ok 2 - telemetry wire');\"";
  await fsp.writeFile(
    path.join(projectDir, 'package.json'),
    JSON.stringify({
      name: 'fast-probe-app',
      scripts: {
        test: testScript,
      },
    }),
  );

  const filesBefore = (await fsp.readdir(projectDir)).sort();

  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    includeStandardRoots: false,
    pollIntervalMs: 150,
    envStatusCmd: null,
    sseHeartbeatMs: 5000,
    uiDistDir: null,
    enableBackgroundRefresh: false,
  });

  const { url } = await daemon.start();

  try {
    // CORS preflight allows DELETE
    const preflight = await fetch(`${url}${API_ROUTES.projects}`, {
      method: 'OPTIONS',
      headers: { Origin: 'tauri://localhost' },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /\bDELETE\b/);

    // Open SSE stream to confirm overview broadcasts on onboard / run / remove
    const sseController = new AbortController();
    const sseRes = await fetch(`${url}${API_ROUTES.stream}`, { signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const sseEvents: SseEvent[] = [];

    const readUntil = async (predicate: () => boolean, timeoutMs = 4000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for SSE event. Saw: ${sseEvents.map((e) => e.event).join(', ')}`);
        }
        const readResult = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('SSE read timeout')), remaining),
          ),
        ]);
        if (readResult.done) {
          break;
        }
        sseBuffer += decoder.decode(readResult.value, { stream: true });
        const parsed = parseSseBuffer(sseBuffer);
        sseBuffer = parsed.rest;
        sseEvents.push(...parsed.events);
      }
    };

    await readUntil(() => sseEvents.some((e) => e.event === 'overview'));

    // 1. Inspect project folder
    const inspectRes = await fetch(`${url}${API_ROUTES.projectInspect}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: projectDir }),
    });
    assert.equal(inspectRes.status, 200);
    const inspectBody = (await inspectRes.json()) as ProjectInspectResponse;
    assert.equal(inspectBody.ok, true);
    assert.equal(inspectBody.inspection.projectName, 'fast-probe-app');
    assert.equal(inspectBody.inspection.alreadyConnected, false);
    assert.equal(inspectBody.inspection.presets.length, 1);
    assert.equal(inspectBody.inspection.presets[0]!.command, 'npm test');
    assert.equal(inspectBody.inspection.evidenceDirs.length, 1);

    // 2. Onboard project folder (and repeat to verify idempotency)
    const onboardRes1 = await fetch(`${url}${API_ROUTES.projectOnboard}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: projectDir }),
    });
    assert.equal(onboardRes1.status, 200);
    const onboardBody1 = (await onboardRes1.json()) as ProjectOnboardResponse;
    assert.equal(onboardBody1.ok, true);
    assert.equal(onboardBody1.project.name, 'fast-probe-app');
    assert.equal(onboardBody1.project.status, 'watching');
    assert.equal(onboardBody1.inspection.alreadyConnected, true);
    assert.equal(onboardBody1.inspection.connectedProjectId, onboardBody1.project.id);
    assert.ok(onboardBody1.project.appliedSteps.every((s) => s.status === 'applied'));

    // Zero repo pollution check
    const filesAfter = (await fsp.readdir(projectDir)).sort();
    assert.deepEqual(filesAfter, filesBefore);

    // Watcher attached immediately
    const realEvidenceDir = await fsp.realpath(evidenceDir);
    assert.ok(daemon.watcher.getWatchedDirs().includes(realEvidenceDir));

    // SSE overview received with onboarded project
    await readUntil(() =>
      sseEvents.some(
        (e) =>
          e.event === 'overview' &&
          Array.isArray((e.data as DaemonOverview).projects) &&
          (e.data as DaemonOverview).projects!.some((p) => p.id === onboardBody1.project.id),
      ),
    );

    // Idempotent second onboard keeps same project ID & single persisted entry
    const onboardRes2 = await fetch(`${url}${API_ROUTES.projectOnboard}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: projectDir }),
    });
    assert.equal(onboardRes2.status, 200);
    const onboardBody2 = (await onboardRes2.json()) as ProjectOnboardResponse;
    assert.equal(onboardBody2.project.id, onboardBody1.project.id);

    const listRes = await fetch(`${url}${API_ROUTES.projects}`);
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as ProjectListResponse;
    assert.equal(listBody.projects.length, 1);
    assert.equal(listBody.projects[0]!.id, onboardBody1.project.id);

    // Persisted cleanly to projects.json
    const persisted = await loadOnboardedProjects(daemon.paths.projectsPath);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]!.id, onboardBody1.project.id);

    // 3. One-click run via POST /api/v1/projects/:id/run -> spawns testdometer-wrap -> live telemetry hits daemon!
    const runRes = await fetch(`${url}${buildProjectRunPath(onboardBody1.project.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: onboardBody1.project.presets[0]!.id }),
    });
    assert.equal(runRes.status, 200);
    const runBody = (await runRes.json()) as ProjectRunResponse;
    assert.equal(runBody.ok, true);
    assert.equal(runBody.projectId, onboardBody1.project.id);
    assert.equal(runBody.presetId, onboardBody1.project.presets[0]!.id);
    assert.ok(runBody.pid > 0, `Expected spawned wrapper PID > 0, got ${runBody.pid}`);
    assert.equal(runBody.command, 'npm test');

    // Wait for live telemetry run from testdometer-wrap to complete and land in daemon store
    const runDeadline = Date.now() + 8000;
    let observedPassedRun = false;
    while (Date.now() < runDeadline) {
      const runsRes = await fetch(`${url}${API_ROUTES.runs}`);
      const runsBody = (await runsRes.json()) as RunListResponse;
      const allRuns = [...runsBody.activeRuns, ...runsBody.recentRuns];
      const match = allRuns.find(
        (r) =>
          r.project === 'fast-probe-app' &&
          r.source === 'cli_wrap' &&
          r.phase === 'passed' &&
          r.counts.passed >= 2,
      );
      if (match) {
        observedPassedRun = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(
      observedPassedRun,
      true,
      'Expected wrapped node -e preset to stream live TAP telemetry and complete as passed',
    );

    // Wait briefly for child process close handler to transition project status back from running to watching
    const statusDeadline = Date.now() + 3000;
    let settledStatus = '';
    while (Date.now() < statusDeadline) {
      const checkRes = await fetch(`${url}${API_ROUTES.projects}`);
      const checkBody = (await checkRes.json()) as ProjectListResponse;
      settledStatus = checkBody.projects[0]?.status ?? '';
      if (settledStatus === 'watching') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(settledStatus, 'watching');

    // 4. DELETE /api/v1/projects/:id removes project and broadcasts overview
    const delRes = await fetch(`${url}${buildProjectRemovePath(onboardBody1.project.id)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as ProjectRemoveResponse;
    assert.equal(delBody.ok, true);
    assert.equal(delBody.projectId, onboardBody1.project.id);
    assert.equal(delBody.removed, true);

    const listAfterDel = (await (await fetch(`${url}${API_ROUTES.projects}`)).json()) as ProjectListResponse;
    assert.equal(listAfterDel.projects.length, 0);

    // Deleting again returns 404
    const delAgain = await fetch(`${url}${buildProjectRemovePath(onboardBody1.project.id)}`, {
      method: 'DELETE',
    });
    assert.equal(delAgain.status, 404);

    sseController.abort();
    await reader.cancel().catch(() => undefined);
  } finally {
    await daemon.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('DaemonServer reloads persisted onboarded projects on restart and re-attaches evidence watchers', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-onboard-reload-'));
  const dataDir = path.join(tmpDir, 'data');
  const projectDir = path.join(tmpDir, 'persisted-proj');
  const evidenceDir = path.join(projectDir, 'evidence');
  await fsp.mkdir(evidenceDir, { recursive: true });
  await fsp.writeFile(path.join(evidenceDir, 'live-status.json'), '{}');
  await fsp.writeFile(path.join(projectDir, 'vitest.config.ts'), 'export default {};');

  const daemon1 = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    includeStandardRoots: false,
    envStatusCmd: null,
    uiDistDir: null,
    enableBackgroundRefresh: false,
  });

  let daemon2: ReturnType<typeof createDaemonServer> | null = null;
  try {
    const { url: url1 } = await daemon1.start();
    const res = await fetch(`${url1}${API_ROUTES.projectOnboard}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: projectDir }),
    });
    assert.equal(res.status, 200);
    const onboarded = (await res.json()) as ProjectOnboardResponse;
    await daemon1.close();

    daemon2 = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      includeStandardRoots: false,
      envStatusCmd: null,
      uiDistDir: null,
      enableBackgroundRefresh: false,
    });
    const { url: url2 } = await daemon2.start();

    const overviewRes = await fetch(`${url2}${API_ROUTES.overview}`);
    assert.equal(overviewRes.status, 200);
    const overview = (await overviewRes.json()) as DaemonOverview;
    assert.equal(overview.projects?.length, 1);
    assert.equal(overview.projects![0]!.id, onboarded.project.id);
    assert.equal(overview.projects![0]!.status, 'watching');

    const realEvidenceDir = await fsp.realpath(evidenceDir);
    assert.ok(daemon2.watcher.getWatchedDirs().includes(realEvidenceDir));
  } finally {
    await daemon1.close();
    if (daemon2) {
      await daemon2.close();
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('onboarding skips shell metacharacter script names and runs package-manager presets via direct argv', async () => {
  assert.equal(isSafePackageScriptName('test:unit'), true);
  assert.equal(isSafePackageScriptName('test:a; echo INJECTED'), false);
  assert.equal(isSafePackageScriptName('test:$(id)'), false);
  assert.equal(isSafePackageScriptName('test:`whoami`'), false);
  assert.equal(isSafePackageScriptName('test:a|cat'), false);

  assert.deepEqual(resolvePresetCommandTokens('npm test'), ['npm', 'test']);
  assert.deepEqual(resolvePresetCommandTokens('npm run test:unit'), ['npm', 'run', '--', 'test:unit']);
  assert.deepEqual(resolvePresetCommandTokens('pnpm run test:e2e'), ['pnpm', 'run', '--', 'test:e2e']);
  assert.deepEqual(resolvePresetCommandTokens('yarn test:api'), ['yarn', 'run', '--', 'test:api']);
  assert.throws(
    () => resolvePresetCommandTokens('npm run test:a; echo INJECTED'),
    (err: unknown) => err instanceof OnboardingError && err.code === 'UNSAFE_PRESET_COMMAND',
  );

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-onboard-sec-'));
  const dataDir = path.join(tmpDir, 'data');
  const projectDir = path.join(tmpDir, 'untrusted-pkg');
  await fsp.mkdir(projectDir, { recursive: true });
  await fsp.writeFile(
    path.join(projectDir, 'package.json'),
    JSON.stringify({
      name: 'untrusted-pkg',
      scripts: {
        'test:safe': 'vitest run',
        'test:a; echo INJECTED': 'vitest run',
        'test:$(touch /tmp/pwn)': 'vitest run',
        'test:pipe|bad': 'vitest run',
      },
    }),
  );

  try {
    const inspection = await inspectProjectFolder(projectDir, { dataDir });
    assert.equal(inspection.presets.length, 1);
    assert.equal(inspection.presets[0]!.command, 'npm run test:safe');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/v1/actions/abort-run terminates the real running managed child process group', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-abort-real-'));
  const dataDir = path.join(tmpDir, 'data');
  const projectDir = path.join(tmpDir, 'slow-runner');
  await fsp.mkdir(projectDir, { recursive: true });
  await fsp.writeFile(
    path.join(projectDir, 'package.json'),
    JSON.stringify({
      name: 'slow-runner',
      scripts: {
        test: 'node -e "setInterval(() => {}, 1000)"',
      },
    }),
  );

  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    includeStandardRoots: false,
    enableProcessWatcher: false,
    envStatusCmd: null,
    uiDistDir: null,
    enableBackgroundRefresh: false,
  });

  const { url } = await daemon.start();

  try {
    const onboardRes = await fetch(`${url}${API_ROUTES.projectOnboard}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: projectDir }),
    });
    assert.equal(onboardRes.status, 200);
    const onboardBody = (await onboardRes.json()) as ProjectOnboardResponse;

    const runRes = await fetch(`${url}${buildProjectRunPath(onboardBody.project.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: onboardBody.project.presets[0]!.id }),
    });
    assert.equal(runRes.status, 200);
    const runBody = (await runRes.json()) as ProjectRunResponse;
    assert.ok(runBody.pid > 0);

    // Wait for run_started to register in daemon store
    let activeRunId: string | null = null;
    const startDeadline = Date.now() + 5000;
    while (Date.now() < startDeadline) {
      const runs = (await (await fetch(`${url}${API_ROUTES.runs}`)).json()) as RunListResponse;
      const found = runs.activeRuns.find((r) => r.project === 'slow-runner' && r.source === 'cli_wrap');
      if (found) {
        activeRunId = found.runId;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    assert.ok(activeRunId, 'Expected managed run to appear in activeRuns');
    assert.equal(checkPidAlive(runBody.pid), true);

    // Abort run via HTTP API -> must actually kill the spawned child process
    const abortRes = await fetch(`${url}${API_ROUTES.actionAbortRun}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: activeRunId, reason: 'operator cancel' }),
    });
    assert.equal(abortRes.status, 200);

    const exitDeadline = Date.now() + 5000;
    while (checkPidAlive(runBody.pid) && Date.now() < exitDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(checkPidAlive(runBody.pid), false, 'Expected abort-run to terminate managed child PID');
  } finally {
    await daemon.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
