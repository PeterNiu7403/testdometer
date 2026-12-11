#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  API_ROUTES,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_URL,
  ENV_DAEMON_PORT,
  ENV_DAEMON_URL,
  type DaemonOverview,
  type DemoStartResponse,
  type DiscoverResponse,
  type HealthResponse,
} from '@testdometer/protocol';
import { atomicWriteFile, DAEMON_VERSION, resolveDaemonPaths } from './config.js';
import { discoverTargets } from './discovery.js';
import { DaemonServer } from './server.js';
import { checkPidAlive } from './store.js';

export interface ParsedCliArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string[] | boolean>;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string[] | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIndex = token.indexOf('=');
      if (eqIndex > 2) {
        const key = token.slice(2, eqIndex);
        const val = token.slice(eqIndex + 1);
        const prev = flags[key];
        flags[key] = Array.isArray(prev) ? [...prev, val] : [val];
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (
          next !== undefined &&
          !next.startsWith('-') &&
          ['port', 'host', 'watch', 'root', 'url', 'data-dir', 'max-depth', 'lanes'].includes(key)
        ) {
          const prev = flags[key];
          flags[key] = Array.isArray(prev) ? [...prev, next] : [next];
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === '-h') {
      flags['help'] = true;
    } else if (token === '-v') {
      flags['version'] = true;
    } else {
      positionals.push(token);
    }
  }

  const command = positionals[0] ?? 'help';
  return {
    command,
    positionals: positionals.slice(1),
    flags,
  };
}

function getFlagString(flags: ParsedCliArgs['flags'], key: string): string | undefined {
  const value = flags[key];
  if (Array.isArray(value) && value.length > 0) {
    return value[value.length - 1];
  }
  return undefined;
}

function getFlagStrings(flags: ParsedCliArgs['flags'], key: string): string[] {
  const value = flags[key];
  return Array.isArray(value) ? value : [];
}

function getFlagBool(flags: ParsedCliArgs['flags'], key: string): boolean {
  return flags[key] === true;
}

function resolveTargetDaemonUrl(flags: ParsedCliArgs['flags']): string {
  const flagUrl = getFlagString(flags, 'url');
  if (flagUrl) {
    return flagUrl.replace(/\/+$/, '');
  }
  const envUrl = process.env[ENV_DAEMON_URL];
  if (envUrl && envUrl.trim()) {
    return envUrl.trim().replace(/\/+$/, '');
  }
  const portFlag = getFlagString(flags, 'port') ?? process.env[ENV_DAEMON_PORT];
  const hostFlag = getFlagString(flags, 'host') ?? process.env['TESTDOMETER_HOST'] ?? DEFAULT_DAEMON_HOST;
  if (portFlag && /^\d+$/.test(portFlag)) {
    return `http://${hostFlag}:${portFlag}`;
  }
  return DEFAULT_DAEMON_URL;
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'cmd'
        : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    // Best-effort browser open
  }
}

function printHelp(): void {
  console.log(`Testdometer Daemon CLI v${DAEMON_VERSION}

Usage:
  testdometer up [--port N] [--host H] [--watch <dir>] [--open] [--data-dir <dir>]
  testdometer status [--url <url>] [--json]
  testdometer discover [--root <dir>] [--max-depth N] [--json]
  testdometer demo [scenario] [--lanes N] [--url <url>]
  testdometer stop [--data-dir <dir>]

Scenarios for demo:
  parallel-showcase (default / mixed) | healthy-fast (fast / passing) | stall-abort (stall_recovery)
`);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function runUp(parsed: ParsedCliArgs, autoDemoScenario?: string): Promise<number> {
  const portStr = getFlagString(parsed.flags, 'port');
  const port = portStr !== undefined ? Number(portStr) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    console.error(`Invalid port: ${portStr}`);
    return 1;
  }

  const host = getFlagString(parsed.flags, 'host');
  const watchDirs = getFlagStrings(parsed.flags, 'watch');
  const dataDir = getFlagString(parsed.flags, 'data-dir');

  const daemon = new DaemonServer({
    host,
    port,
    watchDirs,
    dataDir,
  });

  const info = await daemon.start();
  await atomicWriteFile(
    daemon.paths.pidPath,
    `${JSON.stringify({ pid: process.pid, url: info.url, startedAt: new Date().toISOString() })}\n`,
  );

  console.log(`Testdometer daemon listening on ${info.url}`);
  if (watchDirs.length > 0) {
    console.log(`Watching: ${watchDirs.map((d) => path.resolve(d)).join(', ')}`);
  }

  if (autoDemoScenario) {
    const lanesStr = getFlagString(parsed.flags, 'lanes');
    const laneCount = lanesStr ? Number(lanesStr) : undefined;
    const demo = daemon.simulator.startDemo({
      scenario: autoDemoScenario as Parameters<typeof daemon.simulator.startDemo>[0] extends infer O
        ? O extends { scenario?: infer S }
          ? S
          : never
        : never,
      laneCount: laneCount && Number.isFinite(laneCount) ? laneCount : undefined,
    });
    console.log(`Started live demo run ${demo.runId} (scenario: ${demo.scenario})`);
  }

  if (getFlagBool(parsed.flags, 'open')) {
    openBrowser(info.url);
  }

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      await daemon.close();
      await fsp.rm(daemon.paths.pidPath, { force: true }).catch(() => undefined);
      resolve();
    };
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
  });

  return 0;
}

async function runStatus(parsed: ParsedCliArgs): Promise<number> {
  const baseUrl = resolveTargetDaemonUrl(parsed.flags);
  const asJson = getFlagBool(parsed.flags, 'json');
  try {
    const [health, overview] = await Promise.all([
      fetchJson<HealthResponse>(`${baseUrl}${API_ROUTES.health}`),
      fetchJson<DaemonOverview>(`${baseUrl}${API_ROUTES.overview}`),
    ]);
    if (asJson) {
      console.log(JSON.stringify({ health, overview }, null, 2));
      return 0;
    }
    console.log(`Testdometer v${health.version} @ ${overview.daemonUrl}`);
    console.log(
      `Status: online | Uptime: ${health.uptimeSec}s | Active runs: ${overview.activeRuns.length} | Recent runs: ${overview.recentRuns.length}`,
    );
    for (const run of overview.activeRuns) {
      console.log(
        `  ● ${run.project} [${run.phase}] ${run.counts.completed}/${run.counts.total} passed=${run.counts.passed} failed=${run.counts.failed} (${run.runId})`,
      );
    }
    if (overview.activeRuns.length === 0) {
      console.log('  (no active runs)');
    }
    return 0;
  } catch (err) {
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            online: false,
            daemonUrl: baseUrl,
            error: err instanceof Error ? err.message : 'unreachable',
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`Testdometer daemon not reachable at ${baseUrl}`);
    }
    return 1;
  }
}

async function runDiscover(parsed: ParsedCliArgs): Promise<number> {
  const roots = getFlagStrings(parsed.flags, 'root');
  const maxDepthRaw = getFlagString(parsed.flags, 'max-depth');
  const maxDepth = maxDepthRaw ? Number(maxDepthRaw) : undefined;
  const asJson = getFlagBool(parsed.flags, 'json');
  const baseUrl = resolveTargetDaemonUrl(parsed.flags);

  let result: DiscoverResponse;
  try {
    result = await fetchJson<DiscoverResponse>(`${baseUrl}${API_ROUTES.discover}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roots: roots.length > 0 ? roots : undefined,
        maxDepth: maxDepth && Number.isFinite(maxDepth) ? maxDepth : undefined,
      }),
    });
  } catch {
    result = await discoverTargets({
      roots: roots.length > 0 ? roots : undefined,
      maxDepth: maxDepth && Number.isFinite(maxDepth) ? maxDepth : undefined,
      daemonUrl: baseUrl,
    });
  }

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }

  console.log(
    `Discovered ${result.targets.length} target(s) across ${result.scannedRoots.length} root(s):`,
  );
  for (const target of result.targets) {
    console.log(
      `  [${target.integrationStatus}] ${target.projectName} (${target.framework}) — ${target.rootPath}`,
    );
    console.log(`      CLI wrap: ${target.cliWrapCommand}`);
  }
  return 0;
}

async function runDemo(parsed: ParsedCliArgs): Promise<number> {
  const scenario = parsed.positionals[0] ?? 'parallel-showcase';
  const baseUrl = resolveTargetDaemonUrl(parsed.flags);
  const lanesStr = getFlagString(parsed.flags, 'lanes');
  const laneCount = lanesStr ? Number(lanesStr) : undefined;

  try {
    await fetchJson<HealthResponse>(`${baseUrl}${API_ROUTES.health}`);
    const started = await fetchJson<DemoStartResponse>(`${baseUrl}${API_ROUTES.demoStart}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scenario,
        laneCount: laneCount && Number.isFinite(laneCount) ? laneCount : undefined,
      }),
    });
    console.log(`Started demo run ${started.runId} (scenario: ${started.scenario}) on ${baseUrl}`);
    return 0;
  } catch {
    // Daemon not running yet: start an ephemeral local daemon and launch demo immediately
    console.log(`No running daemon at ${baseUrl}; starting local daemon with demo "${scenario}"...`);
    return runUp(parsed, scenario);
  }
}

async function runStop(parsed: ParsedCliArgs): Promise<number> {
  const dataDir = getFlagString(parsed.flags, 'data-dir');
  const paths = resolveDaemonPaths(dataDir);
  let raw: string;
  try {
    raw = await fsp.readFile(paths.pidPath, 'utf8');
  } catch {
    console.log('No running Testdometer daemon PID file found.');
    return 0;
  }

  let pid: number | null = null;
  try {
    const parsedPid = JSON.parse(raw) as { pid?: unknown };
    if (typeof parsedPid.pid === 'number' && Number.isInteger(parsedPid.pid)) {
      pid = parsedPid.pid;
    }
  } catch {
    const num = Number(raw.trim());
    if (Number.isInteger(num) && num > 0) {
      pid = num;
    }
  }

  if (!pid || !checkPidAlive(pid)) {
    await fsp.rm(paths.pidPath, { force: true }).catch(() => undefined);
    console.log('Cleaned up stale daemon PID file (process was not running).');
    return 0;
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    console.error(`Failed to stop daemon PID ${pid}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  // Wait up to 2s for graceful shutdown
  for (let i = 0; i < 20; i++) {
    if (!checkPidAlive(pid)) {
      await fsp.rm(paths.pidPath, { force: true }).catch(() => undefined);
      console.log(`Stopped Testdometer daemon (PID ${pid}).`);
      return 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  console.log(`Sent SIGTERM to Testdometer daemon (PID ${pid}).`);
  return 0;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getFlagBool(parsed.flags, 'version')) {
    console.log(DAEMON_VERSION);
    return 0;
  }
  if (getFlagBool(parsed.flags, 'help') || parsed.command === 'help') {
    printHelp();
    return 0;
  }

  switch (parsed.command) {
    case 'up':
    case 'start':
      return runUp(parsed);
    case 'status':
      return runStatus(parsed);
    case 'discover':
      return runDiscover(parsed);
    case 'demo':
      return runDemo(parsed);
    case 'stop':
      return runStop(parsed);
    default:
      console.error(`Unknown command: ${parsed.command}`);
      printHelp();
      return 1;
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
