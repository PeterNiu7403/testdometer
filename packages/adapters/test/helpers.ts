import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_ROUTES,
  createEmptyRunSnapshot,
  parseRunSnapshot,
  parseTestEvent,
  reduceRunSnapshot,
  type DaemonOverview,
  type RunSnapshot,
  type TestEvent,
} from '@testdometer/protocol';

export interface MockDaemonHandle {
  url: string;
  events: TestEvent[];
  snapshots: Map<string, RunSnapshot>;
  requests: Array<{ method: string; path: string; body: unknown }>;
  close: () => Promise<void>;
}

export async function startMockDaemon(): Promise<MockDaemonHandle> {
  const events: TestEvent[] = [];
  const snapshots = new Map<string, RunSnapshot>();
  const requests: Array<{ method: string; path: string; body: unknown }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8').trim();
      let body: unknown = undefined;
      if (rawBody) {
        try {
          body = JSON.parse(rawBody);
        } catch {
          body = rawBody;
        }
      }

      const method = req.method ?? 'GET';
      const reqPath = (req.url ?? '/').split('?')[0] ?? '/';
      requests.push({ method, path: reqPath, body });

      const sendJson = (status: number, payload: unknown): void => {
        const text = JSON.stringify(payload);
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(text, 'utf8'),
        });
        res.end(text);
      };

      if (method === 'GET' && reqPath === API_ROUTES.health) {
        sendJson(200, { ok: true, version: '0.1.0', uptimeSec: 12, activeRuns: snapshots.size });
        return;
      }

      if (method === 'POST' && reqPath === API_ROUTES.events) {
        const rawEvents: unknown[] =
          typeof body === 'object' &&
          body !== null &&
          Array.isArray((body as { events?: unknown }).events)
            ? (body as { events: unknown[] }).events
            : [body];

        const acceptedRunIds = new Set<string>();
        for (const item of rawEvents) {
          const parsed = parseTestEvent(item);
          if (!parsed.ok) {
            sendJson(400, { ok: false, error: parsed.error, path: parsed.path });
            return;
          }
          const ev = parsed.value;
          events.push(ev);
          acceptedRunIds.add(ev.runId);
          const current =
            snapshots.get(ev.runId) ??
            createEmptyRunSnapshot({
              runId: ev.runId,
              project: ev.project,
              source: ev.source,
              framework: ev.framework,
              startedAt: ev.at,
            });
          snapshots.set(ev.runId, reduceRunSnapshot(current, ev));
        }
        sendJson(200, { ok: true, accepted: rawEvents.length, runIds: [...acceptedRunIds] });
        return;
      }

      if (method === 'POST' && reqPath === API_ROUTES.snapshots) {
        const parsed = parseRunSnapshot(body);
        if (!parsed.ok) {
          sendJson(400, { ok: false, error: parsed.error, path: parsed.path });
          return;
        }
        snapshots.set(parsed.value.runId, parsed.value);
        sendJson(200, { ok: true, runId: parsed.value.runId });
        return;
      }

      if (method === 'GET' && reqPath === API_ROUTES.overview) {
        const all = [...snapshots.values()];
        const activeRuns = all.filter(
          (r) => r.phase !== 'passed' && r.phase !== 'failed' && r.phase !== 'aborted',
        );
        const recentRuns = all.filter(
          (r) => r.phase === 'passed' || r.phase === 'failed' || r.phase === 'aborted',
        );
        const overview: DaemonOverview = {
          version: '0.1.0',
          daemonUrl: url,
          connectedSources: [],
          activeRuns,
          recentRuns,
          discoveredTargets: [],
          hostHealth: {
            hostname: 'test-host',
            platform: process.platform,
            arch: process.arch,
            cpuCores: 8,
            memoryTotalMiB: 16384,
            memoryUsedMiB: 4096,
            sampledAt: new Date().toISOString(),
          },
        };
        sendJson(200, overview);
        return;
      }

      if (method === 'GET' && reqPath.startsWith(`${API_ROUTES.runs}/`)) {
        const runId = decodeURIComponent(reqPath.slice(`${API_ROUTES.runs}/`.length));
        const run = snapshots.get(runId);
        if (!run) {
          sendJson(404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        sendJson(200, {
          run,
          events: events.filter((e) => e.runId === runId),
        });
        return;
      }

      if (method === 'POST' && reqPath === API_ROUTES.discover) {
        const reqBody = (body as { roots?: string[] } | undefined) ?? {};
        sendJson(200, {
          targets: [
            {
              id: 'target-1',
              projectName: 'sample-app',
              rootPath: reqBody.roots?.[0] ?? '/tmp/sample-app',
              framework: 'vitest',
              detectedBy: 'vitest.config.ts',
              commandHint: 'npx vitest run',
              integrationStatus: 'available',
              quickSetupSnippet: 'reporters: ["@testdometer/adapters/vitest"]',
              cliWrapCommand: 'npx testdometer-wrap --project sample-app -- npx vitest run',
              mcpSnippet: 'testdometer-mcp',
            },
          ],
          scannedRoots: reqBody.roots ?? ['/tmp/sample-app'],
          scannedAt: new Date().toISOString(),
        });
        return;
      }

      if (method === 'POST' && reqPath === API_ROUTES.demoStart) {
        const reqBody = (body as { scenario?: string } | undefined) ?? {};
        sendJson(200, {
          ok: true,
          runId: 'demo-run-001',
          scenario: reqBody.scenario ?? 'mixed',
        });
        return;
      }

      if (method === 'POST' && reqPath === API_ROUTES.demoStop) {
        sendJson(200, { ok: true, stoppedRunIds: ['demo-run-001'] });
        return;
      }

      if (method === 'POST' && reqPath === API_ROUTES.actionAbortRun) {
        const reqBody = (body as { runId?: string } | undefined) ?? {};
        sendJson(200, {
          ok: true,
          runId: reqBody.runId ?? '',
          aborted: true,
          message: `Aborted ${reqBody.runId ?? ''}`,
        });
        return;
      }

      if (method === 'POST' && reqPath === API_ROUTES.actionStopIdle) {
        sendJson(200, { ok: true, stopped: 1, message: 'Idle stack released' });
        return;
      }

      if (method === 'POST' && reqPath === API_ROUTES.actionClearRuns) {
        sendJson(200, { ok: true, cleared: snapshots.size });
        return;
      }

      sendJson(404, { ok: false, error: `Unhandled route ${method} ${reqPath}` });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    url,
    events,
    snapshots,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
