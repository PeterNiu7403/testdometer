import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  API_ROUTES,
  buildRunDetailPath,
  createEmptyRunSnapshot,
  type AbortRunResponse,
  type ClearRunsResponse,
  type ConnectTargetResponse,
  type DaemonOverview,
  type DemoStartResponse,
  type DemoStopResponse,
  type DiscoverResponse,
  type HealthResponse,
  type HostHealth,
  type IngestEventResponse,
  type IngestSnapshotResponse,
  type RunDetailResponse,
  type RunListResponse,
  type StopIdleResponse,
} from '@testdometer/protocol';
import { parseCliArgs, runCli } from '../src/cli.js';
import { createDaemonServer, resolveDefaultUiDistDir } from '../src/server.js';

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

test('DaemonServer implements every API route, SSE stream, CORS, and static UI serving', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-server-'));
  const dataDir = path.join(tmpDir, 'data');
  const scanDir = path.join(tmpDir, 'projects');
  const uiDir = path.join(tmpDir, 'ui-dist');

  await fsp.mkdir(path.join(scanDir, 'sample-vitest'), { recursive: true });
  await fsp.writeFile(path.join(scanDir, 'sample-vitest', 'vitest.config.ts'), 'export default {};');
  await fsp.mkdir(path.join(uiDir, 'assets'), { recursive: true });
  await fsp.writeFile(path.join(uiDir, 'index.html'), '<!doctype html><html><body>Testdometer UI</body></html>');
  await fsp.writeFile(path.join(uiDir, 'assets', 'app.js'), 'console.log("ok");');

  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    includeStandardRoots: false,
    envStatusCmd: null,
    sseHeartbeatMs: 120,
    uiDistDir: uiDir,
    enableBackgroundRefresh: false,
  });

  const { url } = await daemon.start();

  try {
    // 1. Health + CORS check
    const healthRes = await fetch(`${url}${API_ROUTES.health}`, {
      headers: { Origin: 'tauri://localhost' },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('access-control-allow-origin'), 'tauri://localhost');
    const health = (await healthRes.json()) as HealthResponse;
    assert.equal(health.ok, true);
    assert.equal(health.activeRuns, 0);

    // Non-local origin must NOT receive Access-Control-Allow-Origin
    const externalRes = await fetch(`${url}${API_ROUTES.health}`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(externalRes.headers.get('access-control-allow-origin'), null);

    // OPTIONS preflight
    const preflightRes = await fetch(`${url}${API_ROUTES.events}`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get('access-control-allow-origin'), 'http://localhost:5173');

    // 2. Open live SSE stream -> verify immediate overview + live event pushes + ping
    const sseController = new AbortController();
    const sseRes = await fetch(`${url}${API_ROUTES.stream}`, { signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const sseEvents: SseEvent[] = [];

    const readUntil = async (predicate: () => boolean, timeoutMs = 2500): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) {
          assert.fail(`SSE timeout; received events: ${sseEvents.map((e) => e.event).join(', ')}`);
        }
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        sseBuffer += decoder.decode(chunk.value, { stream: true });
        const parsed = parseSseBuffer(sseBuffer);
        sseBuffer = parsed.rest;
        sseEvents.push(...parsed.events);
      }
    };

    await readUntil(() => sseEvents.some((e) => e.event === 'overview'));
    const initialOverview = sseEvents.find((e) => e.event === 'overview')?.data as DaemonOverview;
    assert.equal(initialOverview.daemonUrl, url);

    // 3. POST /api/v1/events (single event, batch { events }, and application/x-ndjson)
    const now = new Date().toISOString();
    const singleRes = await fetch(`${url}${API_ROUTES.events}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'run_started',
        at: now,
        runId: 'http-run-1',
        project: 'demo-app',
        framework: 'vitest',
      }),
    });
    assert.equal(singleRes.status, 200);
    const singleBody = (await singleRes.json()) as IngestEventResponse;
    assert.equal(singleBody.accepted, 1);
    assert.deepEqual(singleBody.runIds, ['http-run-1']);

    const batchRes = await fetch(`${url}${API_ROUTES.events}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          { type: 'plan_ready', at: now, runId: 'http-run-1', project: 'demo-app', total: 2 },
          { type: 'suite_started', at: now, runId: 'http-run-1', project: 'demo-app', suiteId: 's1', lane: 'L1' },
        ],
      }),
    });
    assert.equal(batchRes.status, 200);
    assert.equal(((await batchRes.json()) as IngestEventResponse).accepted, 2);

    const ndjsonBody = [
      JSON.stringify({
        type: 'suite_finished',
        at: now,
        runId: 'http-run-1',
        project: 'demo-app',
        suiteId: 's1',
        status: 'passed',
        durationMs: 120,
      }),
      JSON.stringify({
        type: 'idle_grace_tick',
        at: now,
        runId: 'http-run-1',
        project: 'demo-app',
        active: true,
        remainingSec: 90,
        totalSec: 180,
      }),
    ].join('\n');

    const ndjsonRes = await fetch(`${url}${API_ROUTES.events}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-ndjson' },
      body: ndjsonBody,
    });
    assert.equal(ndjsonRes.status, 200);
    assert.equal(((await ndjsonRes.json()) as IngestEventResponse).accepted, 2);

    // Invalid event returns 400
    const badEventRes = await fetch(`${url}${API_ROUTES.events}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'unknown_event', at: now, runId: 'x', project: 'y' }),
    });
    assert.equal(badEventRes.status, 400);

    // Confirm SSE received live run_updated, event, and ping keepalive
    await readUntil(
      () =>
        sseEvents.some((e) => e.event === 'run_updated') &&
        sseEvents.some((e) => e.event === 'event') &&
        sseEvents.some((e) => e.event === 'ping'),
    );
    sseController.abort();
    await reader.cancel().catch(() => undefined);

    // 4. POST /api/v1/snapshots + GET /api/v1/runs + GET /api/v1/runs/:runId
    const snap = createEmptyRunSnapshot({
      runId: 'snap-run-2',
      project: 'snap-proj',
      framework: 'playwright',
      phase: 'running',
    });
    const snapRes = await fetch(`${url}${API_ROUTES.snapshots}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snap),
    });
    assert.equal(snapRes.status, 200);
    assert.equal(((await snapRes.json()) as IngestSnapshotResponse).runId, 'snap-run-2');

    const runsList = (await (await fetch(`${url}${API_ROUTES.runs}`)).json()) as RunListResponse;
    assert.equal(runsList.activeRuns.length, 2);

    const detail = (await (
      await fetch(`${url}${buildRunDetailPath('http-run-1')}`)
    ).json()) as RunDetailResponse;
    assert.equal(detail.run.runId, 'http-run-1');
    assert.equal(detail.events.length, 5);

    const missingDetailRes = await fetch(`${url}${buildRunDetailPath('does-not-exist')}`);
    assert.equal(missingDetailRes.status, 404);

    // 5. Actions: stop-idle, abort-run, clear-runs
    const stopIdle = (await (
      await fetch(`${url}${API_ROUTES.actionStopIdle}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: 'http-run-1' }),
      })
    ).json()) as StopIdleResponse;
    assert.equal(stopIdle.stopped, 1);

    const abortRun = (await (
      await fetch(`${url}${API_ROUTES.actionAbortRun}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: 'snap-run-2', reason: 'operator stop' }),
      })
    ).json()) as AbortRunResponse;
    assert.equal(abortRun.aborted, true);

    const cleared = (await (
      await fetch(`${url}${API_ROUTES.actionClearRuns}`, { method: 'POST' })
    ).json()) as ClearRunsResponse;
    assert.equal(cleared.ok, true);
    assert.ok(cleared.cleared >= 2);

    // 6. Discover (GET + POST) & Connect
    const discovered = (await (
      await fetch(`${url}${API_ROUTES.discover}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roots: [scanDir] }),
      })
    ).json()) as DiscoverResponse;
    assert.equal(discovered.targets.length, 1);
    const targetId = discovered.targets[0]!.id;

    const getDiscovered = (await (await fetch(`${url}${API_ROUTES.discover}`)).json()) as DiscoverResponse;
    assert.equal(getDiscovered.targets.length, 1);

    const connected = (await (
      await fetch(`${url}${API_ROUTES.discoverConnect}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId }),
      })
    ).json()) as ConnectTargetResponse;
    assert.equal(connected.ok, true);
    assert.equal(connected.target.integrationStatus, 'connected');

    // 7. Demo start & stop
    const demoStart = (await (
      await fetch(`${url}${API_ROUTES.demoStart}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario: 'parallel-showcase' }),
      })
    ).json()) as DemoStartResponse;
    assert.equal(demoStart.ok, true);
    assert.equal(demoStart.scenario, 'mixed');

    const demoStop = (await (
      await fetch(`${url}${API_ROUTES.demoStop}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: demoStart.runId }),
      })
    ).json()) as DemoStopResponse;
    assert.deepEqual(demoStop.stoppedRunIds, [demoStart.runId]);

    // 8. Overview reflects updated state
    const overview = (await (await fetch(`${url}${API_ROUTES.overview}`)).json()) as DaemonOverview;
    assert.equal(overview.daemonUrl, url);
    assert.ok(overview.discoveredTargets.length === 1);

    // 9. Static UI serving + SPA fallback + path traversal defense
    const indexRes = await fetch(`${url}/`);
    assert.equal(indexRes.status, 200);
    assert.match(await indexRes.text(), /Testdometer UI/);

    const spaRes = await fetch(`${url}/runs/demo-123`);
    assert.equal(spaRes.status, 200);
    assert.match(await spaRes.text(), /Testdometer UI/);

    const assetRes = await fetch(`${url}/assets/app.js`);
    assert.equal(assetRes.status, 200);
    assert.match(assetRes.headers.get('content-type') ?? '', /javascript/);

    const traversalStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: daemon.port,
          path: '/%2e%2e/%2e%2e/etc/passwd',
          method: 'GET',
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(traversalStatus, 403);

    const encodedSlashTraversal = await fetch(`${url}/..%2f..%2fetc/passwd`);
    assert.equal(encodedSlashTraversal.status, 403);

    // 10. CLI argument parser & status/discover execution against live daemon
    const parsedArgs = parseCliArgs(['up', '--port', '47891', '--watch', '/tmp/a', '--open']);
    assert.equal(parsedArgs.command, 'up');
    assert.deepEqual(parsedArgs.flags['port'], ['47891']);
    assert.deepEqual(parsedArgs.flags['watch'], ['/tmp/a']);
    assert.equal(parsedArgs.flags['open'], true);

    const statusExit = await runCli(['status', '--url', url, '--json']);
    assert.equal(statusExit, 0);

    const discoverExit = await runCli(['discover', '--url', url, '--root', scanDir, '--json']);
    assert.equal(discoverExit, 0);
  } finally {
    await daemon.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('DaemonServer runs host_health SSE ticker only while clients are connected and broadcasts bounded CPU/RAM', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-sse-health-'));
  const dataDir = path.join(tmpDir, 'data');

  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    includeStandardRoots: false,
    envStatusCmd: null,
    sseHeartbeatMs: 60000,
    hostHealthIntervalMs: 70,
    uiDistDir: null,
    enableBackgroundRefresh: false,
  });

  const { url } = await daemon.start();

  try {
    // Ticker must remain idle when no SSE clients are connected
    assert.equal(daemon.getActiveSseClientCount(), 0);
    assert.equal(daemon.isHostHealthTickerActive(), false);

    const sseController = new AbortController();
    const sseRes = await fetch(`${url}${API_ROUTES.stream}`, { signal: sseController.signal });
    assert.equal(sseRes.status, 200);

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const sseEvents: SseEvent[] = [];

    const deadline = Date.now() + 2500;
    while (sseEvents.filter((e) => e.event === 'host_health').length < 2) {
      if (Date.now() > deadline) {
        assert.fail(`Timed out waiting for host_health SSE events; got: ${sseEvents.map((e) => e.event).join(', ')}`);
      }
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      sseBuffer += decoder.decode(chunk.value, { stream: true });
      const parsed = parseSseBuffer(sseBuffer);
      sseBuffer = parsed.rest;
      sseEvents.push(...parsed.events);
    }

    assert.equal(daemon.getActiveSseClientCount(), 1);
    assert.equal(daemon.isHostHealthTickerActive(), true);

    const healthFrames = sseEvents
      .filter((e) => e.event === 'host_health')
      .map((e) => e.data as HostHealth);
    assert.ok(healthFrames.length >= 2);
    for (const frame of healthFrames) {
      assert.equal(typeof frame.cpuUsagePct, 'number');
      assert.ok(frame.cpuUsagePct! >= 0 && frame.cpuUsagePct! <= 100);
      assert.ok(frame.memoryTotalMiB > 0);
      assert.ok(typeof frame.memoryUsedMiB === 'number' && frame.memoryUsedMiB >= 0);
      assert.ok(frame.memoryUsedMiB <= frame.memoryTotalMiB);
    }

    // Disconnect client and confirm ticker stops cleanly
    sseController.abort();
    await reader.cancel().catch(() => undefined);

    const stopDeadline = Date.now() + 1500;
    while (daemon.isHostHealthTickerActive() && Date.now() < stopDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(daemon.getActiveSseClientCount(), 0);
    assert.equal(daemon.isHostHealthTickerActive(), false);
  } finally {
    await daemon.close();
    assert.equal(daemon.isHostHealthTickerActive(), false);
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('DaemonServer blocks DNS rebinding (Host), cross-origin CSRF (Origin/Sec-Fetch-Site), text/plain POSTs (415), and malformed URLs (400)', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-security-'));
  const dataDir = path.join(tmpDir, 'data');
  const fakeHome = path.join(tmpDir, 'home');
  await fsp.mkdir(fakeHome, { recursive: true });

  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    shellHookHomeDir: fakeHome,
    shellHookShell: '/bin/zsh',
    includeStandardRoots: false,
    enableProcessWatcher: false,
    envStatusCmd: null,
    uiDistDir: null,
    enableBackgroundRefresh: false,
  });

  const { url } = await daemon.start();

  const rawHttpRequest = (rawPayload: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: daemon.port }, () => {
        socket.write(rawPayload);
      });
      let received = '';
      socket.on('data', (chunk) => {
        received += chunk.toString('utf8');
      });
      socket.on('end', () => resolve(received));
      socket.on('error', reject);
      socket.setTimeout(3000, () => {
        socket.destroy();
        resolve(received);
      });
    });

  try {
    // 1. DNS Rebinding: foreign Host header rejected with 403 FORBIDDEN_HOST
    const badHostResp = await rawHttpRequest(
      `GET ${API_ROUTES.overview} HTTP/1.1\r\nHost: evil.rebind.example:${daemon.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(badHostResp, /^HTTP\/1\.1 403 /);
    assert.match(badHostResp, /FORBIDDEN_HOST/);

    // 2. Foreign Origin header rejected with 403 FORBIDDEN_ORIGIN (even on POST /hooks/shell/install)
    const badOriginRes = await fetch(`${url}${API_ROUTES.shellHookInstall}`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(badOriginRes.status, 403);
    const badOriginBody = (await badOriginRes.json()) as { code?: string };
    assert.equal(badOriginBody.code, 'FORBIDDEN_ORIGIN');

    // Verify ~/.zshrc was NOT created or modified
    await assert.rejects(() => fsp.stat(path.join(fakeHome, '.zshrc')));

    // 3. Sec-Fetch-Site: cross-site rejected with 403 FORBIDDEN_ORIGIN
    const crossSiteRes = await fetch(`${url}${API_ROUTES.overview}`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSiteRes.status, 403);
    assert.equal(((await crossSiteRes.json()) as { code?: string }).code, 'FORBIDDEN_ORIGIN');

    // 4. Preflight-free text/plain POST rejected with 415 UNSUPPORTED_MEDIA_TYPE
    const textPlainOnboard = await fetch(`${url}${API_ROUTES.projectOnboard}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ path: tmpDir }),
    });
    assert.equal(textPlainOnboard.status, 415);
    assert.equal(((await textPlainOnboard.json()) as { code?: string }).code, 'UNSUPPORTED_MEDIA_TYPE');

    const textPlainHook = await fetch(`${url}${API_ROUTES.shellHookInstall}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: '',
    });
    assert.equal(textPlainHook.status, 415);

    const textPlainEvents = await fetch(`${url}${API_ROUTES.events}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ type: 'run_started', at: new Date().toISOString(), runId: 'r1', project: 'p1' }),
    });
    assert.equal(textPlainEvents.status, 415);

    // Non-empty JSON POST without Content-Type rejected with 415
    const missingCtStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: daemon.port,
          path: API_ROUTES.projectOnboard,
          method: 'POST',
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ path: tmpDir }));
    });
    assert.equal(missingCtStatus, 415);

    // 5. Permitted local IPv6 Origin is allowed
    const ipv6OriginRes = await fetch(`${url}${API_ROUTES.health}`, {
      headers: { Origin: 'http://[::1]:5173' },
    });
    assert.equal(ipv6OriginRes.status, 200);
    assert.equal(ipv6OriginRes.headers.get('access-control-allow-origin'), 'http://[::1]:5173');

    // 6. Malformed HTTP request URL returns 400 without crashing daemon
    const malformedResp = await rawHttpRequest(
      `GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(malformedResp, /^HTTP\/1\.1 400 /);
    assert.match(malformedResp, /INVALID_URL/);

    // Confirm daemon remains completely healthy after malformed request
    const stillAlive = await fetch(`${url}${API_ROUTES.health}`);
    assert.equal(stillAlive.status, 200);
  } finally {
    await daemon.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('DaemonServer blocks static UI symlink escapes, scopes immutable Cache-Control to /assets/, and resolves standalone ui/dist', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-static-sec-'));
  const dataDir = path.join(tmpDir, 'data');
  const uiDir = path.join(tmpDir, 'ui-dist');
  const outsideSecret = path.join(tmpDir, 'outside-secret.txt');

  await fsp.mkdir(path.join(uiDir, 'assets'), { recursive: true });
  await fsp.writeFile(path.join(uiDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');
  await fsp.writeFile(path.join(uiDir, 'favicon.svg'), '<svg></svg>');
  await fsp.writeFile(path.join(uiDir, 'assets', 'main-abc123.js'), 'console.log(1);');
  await fsp.writeFile(outsideSecret, 'TOP-SECRET-OUTSIDE-CONTENT');

  // Symlink inside uiDistDir pointing outside uiDistDir
  await fsp.symlink(outsideSecret, path.join(uiDir, 'escape.txt'));
  await fsp.symlink(outsideSecret, path.join(uiDir, 'escape-no-ext'));

  // Standalone bundle directory resolution test
  const bundledRuntimeDir = path.join(tmpDir, 'bundle', 'resources', 'runtime');
  const bundledDaemonDir = path.join(bundledRuntimeDir, 'daemon');
  const bundledUiDir = path.join(bundledRuntimeDir, 'ui', 'dist');
  await fsp.mkdir(bundledDaemonDir, { recursive: true });
  await fsp.mkdir(bundledUiDir, { recursive: true });
  assert.equal(
    resolveDefaultUiDistDir({ envUiDistDir: '', envResourcesDir: '', moduleDir: bundledDaemonDir }),
    bundledUiDir,
  );
  assert.equal(
    resolveDefaultUiDistDir({ envUiDistDir: uiDir, moduleDir: bundledDaemonDir }),
    path.resolve(uiDir),
  );

  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    includeStandardRoots: false,
    enableProcessWatcher: false,
    envStatusCmd: null,
    uiDistDir: uiDir,
    enableBackgroundRefresh: false,
  });

  const { url } = await daemon.start();

  try {
    // Symlink escape with extension must return 403 and NEVER leak contents
    const escapedRes = await fetch(`${url}/escape.txt`);
    assert.equal(escapedRes.status, 403);
    assert.ok(!(await escapedRes.text()).includes('TOP-SECRET-OUTSIDE-CONTENT'));

    // Symlink escape without extension must also return 403 (not SPA fallback or secret)
    const escapedNoExtRes = await fetch(`${url}/escape-no-ext`);
    assert.equal(escapedNoExtRes.status, 403);

    // /assets/* gets immutable Cache-Control
    const assetRes = await fetch(`${url}/assets/main-abc123.js`);
    assert.equal(assetRes.status, 200);
    assert.match(assetRes.headers.get('cache-control') ?? '', /immutable/);

    // Non-/assets/ unhashed static file must NOT get immutable Cache-Control
    const faviconRes = await fetch(`${url}/favicon.svg`);
    assert.equal(faviconRes.status, 200);
    assert.equal(faviconRes.headers.get('cache-control'), 'no-cache');
  } finally {
    await daemon.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
