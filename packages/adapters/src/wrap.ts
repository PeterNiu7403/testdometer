import { spawn } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  parsePrefixedEventLine,
  type CompletedSuiteStatus,
  type LogStream,
  type TestEvent,
} from '@testdometer/protocol';
import {
  TestdometerClient,
  defaultProjectName,
  detectGitContext,
  generateRunId,
  getHostName,
  stripAnsi,
  type TestdometerClientOptions,
} from './client.js';
import {
  TapStreamParser,
  createNodeSpecParserState,
  flushNodeSpecParser,
  parseGoTestJsonLine,
  parseNodeSpecLine,
  parsePytestLine,
} from './parsers.js';

export type WrapFramework = 'auto' | 'pytest' | 'go' | 'cargo' | 'node' | 'node:test' | 'generic';

export interface WrapOptions extends TestdometerClientOptions {
  command: string[];
  project?: string;
  framework?: WrapFramework;
  runId?: string;
  lane?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stallWarnSec?: number;
  stallTimeoutSec?: number;
  killOnStall?: boolean;
  stdout?: Pick<NodeJS.WriteStream, 'write'>;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  client?: TestdometerClient;
}

export interface WrapResult {
  exitCode: number;
  signal: NodeJS.Signals | null;
  runId: string;
  project: string;
  framework: string;
  durationMs: number;
  stallWarnings: number;
  stalled: boolean;
}

const CARGO_RUNNING_RE = /^running\s+(\d+)\s+tests?$/i;
const CARGO_TEST_LINE_RE = /^test\s+(.+?)\s+\.\.\.\s+(ok|FAILED|ignored)(?:\s+.*)?$/;
const MAX_LINE_BUFFER_BYTES = 64 * 1024;

function inferFramework(command: readonly string[], requested: WrapFramework = 'auto'): string {
  if (requested !== 'auto') {
    return requested;
  }
  const joined = command.join(' ').toLowerCase();
  const bin = path.basename(command[0] ?? '').toLowerCase();
  if (bin.includes('pytest') || /\bpytest\b/.test(joined)) return 'pytest';
  if (bin === 'go' || /\bgo\s+test\b/.test(joined)) return 'go';
  if (bin === 'cargo' || /\bcargo\s+test\b/.test(joined)) return 'cargo';
  if (/\bvitest\b/.test(joined)) return 'vitest';
  if (/\bplaywright\b/.test(joined)) return 'playwright';
  if (/\bjest\b/.test(joined)) return 'jest';
  if (/\bnode\s+--test\b/.test(joined) || ((bin === 'node' || bin === 'node.exe') && command.includes('--test'))) {
    return 'node:test';
  }
  if (bin === 'node' || bin === 'node.exe') return 'node';
  return 'generic';
}

function parseCargoLine(
  line: string,
  base: { at: string; runId: string; project: string; source: string; framework: string },
): TestEvent[] {
  const clean = stripAnsi(line).trim();
  if (!clean) {
    return [];
  }
  const runningMatch = CARGO_RUNNING_RE.exec(clean);
  if (runningMatch && runningMatch[1]) {
    return [
      {
        ...base,
        type: 'plan_ready',
        total: Number.parseInt(runningMatch[1], 10),
        lanes: ['cargo'],
      },
    ];
  }
  const testMatch = CARGO_TEST_LINE_RE.exec(clean);
  if (!testMatch || !testMatch[1] || !testMatch[2]) {
    return [];
  }
  const testName = testMatch[1].trim();
  const rawStatus = testMatch[2];
  const status: CompletedSuiteStatus =
    rawStatus === 'ok' ? 'passed' : rawStatus === 'ignored' ? 'skipped' : 'failed';
  const rerunCommand = `cargo test ${testName}`;
  const events: TestEvent[] = [];

  if (status === 'failed') {
    events.push({
      ...base,
      type: 'suite_failed',
      suiteId: testName,
      suiteName: testName,
      testName,
      lane: 'cargo',
      status: 'FAIL',
      message: `Cargo test ${testName} FAILED`,
      rerunCommand,
    });
  }
  events.push({
    ...base,
    type: 'suite_finished',
    suiteId: testName,
    suiteName: testName,
    lane: 'cargo',
    status,
    rerunCommand,
  });
  return events;
}

function signalToExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) {
    return 1;
  }
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGTERM') return 143;
  if (signal === 'SIGKILL') return 137;
  return 128;
}

/**
 * Spawns any command with transparent stdout/stderr passthrough, real-time structured
 * event extraction, and a silent-output stall watchdog.
 */
export async function runWrappedCommand(options: WrapOptions): Promise<WrapResult> {
  if (!options.command || options.command.length === 0 || !options.command[0]) {
    throw new Error('runWrappedCommand requires a non-empty command array');
  }

  const cwd = options.cwd ?? process.cwd();
  const project = options.project?.trim() || defaultProjectName(cwd);
  const requestedFramework = options.framework ?? 'auto';
  const framework = inferFramework(options.command, requestedFramework);
  const runId = options.runId ?? generateRunId('wrap');
  const defaultLane = options.lane ?? framework;
  const defaultSuiteId = `${project}:${options.command[0]}`;
  const defaultSuiteName = options.command.join(' ');
  const stallWarnSec = options.stallWarnSec ?? 60;
  const stallTimeoutSec = options.stallTimeoutSec ?? 120;
  const outStream = options.stdout ?? process.stdout;
  const errStream = options.stderr ?? process.stderr;
  const client = options.client ?? new TestdometerClient(options);

  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  let lastOutputAtMs = startedAtMs;
  let stallWarnings = 0;
  let warnedCurrentSilence = false;
  let stalledCurrentSilence = false;
  let anyStall = false;
  let abortedByStall = false;
  let abortedBySignal: NodeJS.Signals | null = null;
  let sawStructuredSuites = false;
  let sawStructuredRunFinished = false;
  let emittedDefaultSuiteStart = false;
  let recordedFailure = false;
  let activeSuiteId = defaultSuiteId;
  let activeSuiteName = defaultSuiteName;
  let activeLane = defaultLane;
  let lastStructuredLane: string | undefined;

  let passedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  const tapParser = new TapStreamParser();
  const nodeSpecState = createNodeSpecParserState();
  const isNodeFramework = requestedFramework === 'node' || requestedFramework === 'node:test';
  const logTail: string[] = [];

  const git = detectGitContext(cwd);

  client.emit({
    type: 'run_started',
    at: startedAtIso,
    runId,
    project,
    source: 'cli_wrap',
    framework,
    phase: 'running',
    detail: `Running ${defaultSuiteName}`,
    command: [...options.command],
    pid: process.pid,
    host: getHostName(),
    branch: git.branch,
    gitSha: git.gitSha,
    candidatePath: cwd,
  });

  const ensureDefaultSuiteStarted = (): void => {
    if (sawStructuredSuites || emittedDefaultSuiteStart) {
      return;
    }
    emittedDefaultSuiteStart = true;
    client.emit({
      type: 'suite_started',
      at: startedAtIso,
      runId,
      project,
      source: 'cli_wrap',
      framework,
      suiteId: defaultSuiteId,
      suiteName: defaultSuiteName,
      lane: defaultLane,
      stallWarnSec: stallWarnSec > 0 ? stallWarnSec : undefined,
      stallTimeoutSec: stallTimeoutSec > 0 ? stallTimeoutSec : undefined,
      detail: 'Process started',
    });
  };

  const pendingLogs: Record<LogStream, string[]> = {
    stdout: [],
    stderr: [],
    system: [],
  };
  let logFlushTimer: ReturnType<typeof setTimeout> | null = null;

  const flushLogs = (): void => {
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }
    const at = new Date().toISOString();
    for (const stream of ['stdout', 'stderr'] as const) {
      const lines = pendingLogs[stream];
      if (lines.length === 0) {
        continue;
      }
      const batch = lines.splice(0, lines.length);
      client.emit({
        type: 'log_chunk',
        at,
        runId,
        project,
        source: 'cli_wrap',
        framework,
        stream,
        lines: batch,
        suiteId: activeSuiteId,
        lane: activeLane,
      });
    }
  };

  const queueLogLine = (stream: 'stdout' | 'stderr', rawLine: string): void => {
    const clean = stripAnsi(rawLine).trimEnd();
    if (!clean) {
      return;
    }
    logTail.push(clean);
    if (logTail.length > 25) {
      logTail.splice(0, logTail.length - 25);
    }
    pendingLogs[stream].push(clean);
    if (pendingLogs[stream].length >= 10) {
      flushLogs();
    } else if (!logFlushTimer) {
      logFlushTimer = setTimeout(flushLogs, 80);
      logFlushTimer.unref();
    }
  };

  const trackEmittedEvent = (ev: TestEvent): void => {
    if (ev.type === 'plan_ready') {
      if (ev.lanes && ev.lanes.length > 0 && ev.lanes[0]) {
        lastStructuredLane = ev.lanes[0];
        activeLane = ev.lanes[0];
      }
    } else if (ev.type === 'suite_started') {
      sawStructuredSuites = true;
      activeSuiteId = ev.suiteId;
      activeSuiteName = ev.suiteName ?? ev.suiteId;
      activeLane = ev.lane ?? lastStructuredLane ?? defaultLane;
      if (ev.lane) {
        lastStructuredLane = ev.lane;
      }
    } else if (ev.type === 'suite_failed') {
      sawStructuredSuites = true;
      recordedFailure = true;
      if (ev.lane) {
        lastStructuredLane = ev.lane;
        activeLane = ev.lane;
      }
    } else if (ev.type === 'suite_finished') {
      sawStructuredSuites = true;
      if (ev.lane) {
        lastStructuredLane = ev.lane;
        activeLane = ev.lane;
      }
      if (ev.status === 'passed') passedCount += 1;
      else if (ev.status === 'skipped') skippedCount += 1;
      else {
        failedCount += 1;
        recordedFailure = true;
      }
      if (ev.suiteId === activeSuiteId) {
        activeSuiteId = defaultSuiteId;
        activeSuiteName = defaultSuiteName;
        activeLane = lastStructuredLane ?? defaultLane;
      }
    } else if (ev.type === 'run_finished' || ev.type === 'run_aborted') {
      sawStructuredRunFinished = true;
    }
  };

  const emitTrackedEvents = (events: TestEvent[]): void => {
    for (const ev of events) {
      trackEmittedEvent(ev);
      client.emit(ev);
    }
  };

  const processLine = (stream: 'stdout' | 'stderr', line: string): void => {
    const trimmed = line.trim();

    const base = {
      at: new Date().toISOString(),
      runId,
      project,
      source: 'cli_wrap',
      framework,
    };

    // Preserve empty lines inside active multiline YAML or Node spec failure blocks on stdout.
    if (stream === 'stdout' && (isNodeFramework || requestedFramework === 'auto')) {
      if (tapParser.isInYamlBlock()) {
        const tapRes = tapParser.pushLine(line, { ...base, lane: options.lane });
        if (tapRes.events.length > 0) {
          emitTrackedEvents(tapRes.events);
        }
        queueLogLine(stream, line);
        return;
      }
      if (nodeSpecState.inFailureDetails) {
        const specEvents = parseNodeSpecLine(line, { ...base, lane: options.lane }, nodeSpecState);
        if (specEvents.length > 0) {
          emitTrackedEvents(specEvents);
        }
        queueLogLine(stream, line);
        return;
      }
    }

    if (!trimmed) {
      return;
    }

    // 1. Check prefixed Testdometer / Studio protocol events first.
    const prefixed = parsePrefixedEventLine(trimmed, {
      runId,
      project,
      source: 'cli_wrap',
      framework,
    });
    if (prefixed?.ok) {
      const ev = prefixed.value;
      trackEmittedEvent(ev);
      client.emit(ev);
      return;
    }

    // 2. Framework-specific or auto-detected structured line parsing.
    let parsedEvents: TestEvent[] = [];
    let matchedStructuredLine = false;

    if ((requestedFramework === 'go' || requestedFramework === 'auto') && trimmed.startsWith('{')) {
      parsedEvents = parseGoTestJsonLine(trimmed, base);
      matchedStructuredLine = parsedEvents.length > 0;
    }
    if (!matchedStructuredLine && (requestedFramework === 'pytest' || requestedFramework === 'auto')) {
      parsedEvents = parsePytestLine(trimmed, base);
      matchedStructuredLine = parsedEvents.length > 0;
    }
    if (!matchedStructuredLine && (requestedFramework === 'cargo' || requestedFramework === 'auto')) {
      parsedEvents = parseCargoLine(trimmed, base);
      matchedStructuredLine = parsedEvents.length > 0;
    }
    if (!matchedStructuredLine && stream === 'stdout' && (isNodeFramework || requestedFramework === 'auto')) {
      const tapRes = tapParser.pushLine(line, { ...base, lane: options.lane });
      if (tapRes.events.length > 0) {
        parsedEvents.push(...tapRes.events);
      }
      if (tapRes.matched) {
        matchedStructuredLine = true;
      }
    }
    if (
      !matchedStructuredLine &&
      stream === 'stdout' &&
      !tapParser.hasSeenTap() &&
      (isNodeFramework || requestedFramework === 'auto')
    ) {
      const specEvents = parseNodeSpecLine(line, { ...base, lane: options.lane }, nodeSpecState);
      if (specEvents.length > 0) {
        parsedEvents.push(...specEvents);
        matchedStructuredLine = true;
      }
    }

    if (parsedEvents.length > 0) {
      emitTrackedEvents(parsedEvents);
      // Go output lines already emit log_chunk; for other lines keep live logs & logTail fresh.
      if (!parsedEvents.some((ev) => ev.type === 'log_chunk')) {
        queueLogLine(stream, line);
      }
      return;
    }

    // 3. Regular log output.
    queueLogLine(stream, line);
  };

  const detached = process.platform !== 'win32';
  const child = spawn(options.command[0], options.command.slice(1), {
    cwd,
    env: options.env ?? process.env,
    detached,
    stdio: ['inherit', 'pipe', 'pipe'],
  });

  const killChildTree = (signal: NodeJS.Signals): void => {
    if (typeof child.pid === 'number' && child.pid > 0 && detached) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ESRCH') {
          return;
        }
        // Fall back to direct child kill when group signaling is unavailable.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Child already exited.
    }
  };

  // Update run_started pid with actual child pid if available.
  if (typeof child.pid === 'number') {
    client.emit({
      type: 'heartbeat',
      at: new Date().toISOString(),
      runId,
      project,
      source: 'cli_wrap',
      framework,
      phase: 'running',
    });
  }

  const buffers: Record<'stdout' | 'stderr', string> = {
    stdout: '',
    stderr: '',
  };
  const decoders: Record<'stdout' | 'stderr', StringDecoder> = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  };

  const emitBoundedLine = (stream: 'stdout' | 'stderr', line: string): void => {
    const bounded =
      line.length > MAX_LINE_BUFFER_BYTES ? line.slice(0, MAX_LINE_BUFFER_BYTES) : line;
    processLine(stream, bounded);
  };

  const handleChunk = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
    lastOutputAtMs = Date.now();
    warnedCurrentSilence = false;
    stalledCurrentSilence = false;

    if (stream === 'stdout') {
      outStream.write(chunk);
    } else {
      errStream.write(chunk);
    }

    buffers[stream] += decoders[stream].write(chunk);
    const parts = buffers[stream].split(/\r?\n/);
    buffers[stream] = parts.pop() ?? '';
    for (const line of parts) {
      emitBoundedLine(stream, line);
    }
    if (buffers[stream].length > MAX_LINE_BUFFER_BYTES) {
      emitBoundedLine(stream, buffers[stream]);
      buffers[stream] = '';
    }
  };

  child.stdout?.on('data', (chunk: Buffer) => handleChunk('stdout', chunk));
  child.stderr?.on('data', (chunk: Buffer) => handleChunk('stderr', chunk));

  // Silent-output stall watchdog & parent signal forwarder.
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleForceKill = (): void => {
    if (forceKillTimer) {
      return;
    }
    forceKillTimer = setTimeout(() => {
      killChildTree('SIGKILL');
    }, 2000);
    forceKillTimer.unref();
  };

  const forwardTerminationSignal = (signal: 'SIGTERM' | 'SIGINT'): void => {
    if (!abortedBySignal) {
      abortedBySignal = signal;
    }
    killChildTree(signal);
    scheduleForceKill();
  };

  const onSigTerm = (): void => forwardTerminationSignal('SIGTERM');
  const onSigInt = (): void => forwardTerminationSignal('SIGINT');
  process.on('SIGTERM', onSigTerm);
  process.on('SIGINT', onSigInt);

  const activeThresholds = [stallWarnSec, stallTimeoutSec].filter((v) => v > 0);
  if (activeThresholds.length > 0) {
    const minMs = Math.min(...activeThresholds) * 1000;
    const pollMs = Math.min(1000, Math.max(25, Math.floor(minMs / 4)));
    watchdogTimer = setInterval(() => {
      const now = Date.now();
      const idleSec = Math.round(((now - lastOutputAtMs) / 1000) * 100) / 100;
      const durationMs = Math.max(0, now - startedAtMs);

      if (stallWarnSec > 0 && idleSec >= stallWarnSec && !warnedCurrentSilence && !stalledCurrentSilence) {
        warnedCurrentSilence = true;
        stallWarnings += 1;
        ensureDefaultSuiteStarted();
        flushLogs();
        client.emit({
          type: 'suite_stall_warning',
          at: new Date(now).toISOString(),
          runId,
          project,
          source: 'cli_wrap',
          framework,
          suiteId: activeSuiteId,
          suiteName: activeSuiteName,
          lane: activeLane,
          idleSec,
          durationMs,
          stallWarnSec,
          stallTimeoutSec: stallTimeoutSec > 0 ? stallTimeoutSec : undefined,
          message: `${activeSuiteName} produced no output for ${idleSec}s`,
          logTail: [...logTail],
        });
      }

      if (stallTimeoutSec > 0 && idleSec >= stallTimeoutSec && !stalledCurrentSilence) {
        stalledCurrentSilence = true;
        anyStall = true;
        ensureDefaultSuiteStarted();
        flushLogs();
        client.emit({
          type: 'suite_stalled',
          at: new Date(now).toISOString(),
          runId,
          project,
          source: 'cli_wrap',
          framework,
          suiteId: activeSuiteId,
          suiteName: activeSuiteName,
          lane: activeLane,
          idleSec,
          durationMs,
          consecutiveStalls: 1,
          abortingRun: Boolean(options.killOnStall),
          message: `${activeSuiteName} stalled with no output for ${idleSec}s`,
          logTail: [...logTail],
        });

        if (options.killOnStall) {
          abortedByStall = true;
          killChildTree('SIGTERM');
          scheduleForceKill();
        }
      }
    }, pollMs);
    watchdogTimer.unref();
  }

  let outcome: { exitCode: number; signal: NodeJS.Signals | null; spawnError?: Error };
  try {
    outcome = await new Promise<{ exitCode: number; signal: NodeJS.Signals | null; spawnError?: Error }>(
      (resolve) => {
        child.on('error', (err) => {
          resolve({ exitCode: 127, signal: null, spawnError: err });
        });
        child.on('close', (code, signal) => {
          resolve({
            exitCode: code !== null ? code : signalToExitCode(signal),
            signal,
          });
        });
      },
    );
  } finally {
    process.removeListener('SIGTERM', onSigTerm);
    process.removeListener('SIGINT', onSigInt);
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
    }
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
    }
  }

  // Flush any trailing decoded bytes and partial lines from stdout/stderr buffers.
  for (const stream of ['stdout', 'stderr'] as const) {
    const remaining = buffers[stream] + decoders[stream].end();
    buffers[stream] = '';
    if (remaining.length > 0) {
      for (const line of remaining.split(/\r?\n/)) {
        if (line.length > 0) {
          emitBoundedLine(stream, line);
        }
      }
    }
  }

  // Flush any pending buffered structured test points / failure detail blocks before finishing.
  const flushedTap = tapParser.flush();
  if (flushedTap.length > 0) {
    emitTrackedEvents(flushedTap);
  }
  const flushedSpec = flushNodeSpecParser(nodeSpecState);
  if (flushedSpec.length > 0) {
    emitTrackedEvents(flushedSpec);
  }
  flushLogs();

  const durationMs = Math.max(0, Date.now() - startedAtMs);
  const finishedAt = new Date().toISOString();

  if (!sawStructuredSuites && !sawStructuredRunFinished) {
    ensureDefaultSuiteStarted();

    if (outcome.spawnError) {
      const errMsg = `Failed to spawn "${options.command[0]}": ${outcome.spawnError.message}`;
      errStream.write(`${errMsg}\n`);
      client.emit({
        type: 'suite_failed',
        at: finishedAt,
        runId,
        project,
        source: 'cli_wrap',
        framework,
        suiteId: defaultSuiteId,
        suiteName: defaultSuiteName,
        lane: defaultLane,
        status: 'SPAWN_ERROR',
        isFirstFailure: !recordedFailure,
        message: errMsg,
        rerunCommand: defaultSuiteName,
      });
      recordedFailure = true;
    }

    // Finalize the synthetic wrapper suite when no structured child suites were observed.
    const wrapperStatus: CompletedSuiteStatus = anyStall
      ? 'stalled'
      : outcome.exitCode === 0
        ? 'passed'
        : 'failed';

    if (outcome.exitCode !== 0 && !recordedFailure && !abortedByStall) {
      const lastLine = logTail[logTail.length - 1];
      client.emit({
        type: 'suite_failed',
        at: finishedAt,
        runId,
        project,
        source: 'cli_wrap',
        framework,
        suiteId: defaultSuiteId,
        suiteName: defaultSuiteName,
        lane: defaultLane,
        status: 'FAIL',
        isFirstFailure: true,
        message: lastLine || `Command exited with code ${outcome.exitCode}`,
        logTail: [...logTail],
        rerunCommand: defaultSuiteName,
      });
    }

    if (!(anyStall && activeSuiteId === defaultSuiteId)) {
      client.emit({
        type: 'suite_finished',
        at: finishedAt,
        runId,
        project,
        source: 'cli_wrap',
        framework,
        suiteId: defaultSuiteId,
        suiteName: defaultSuiteName,
        lane: defaultLane,
        status: wrapperStatus,
        stalled: wrapperStatus === 'stalled' ? true : undefined,
        durationMs,
        reason:
          wrapperStatus === 'failed'
            ? `Exited with code ${outcome.exitCode}`
            : wrapperStatus === 'stalled'
              ? 'Stalled without output'
              : undefined,
        logTail: logTail.length > 0 ? [...logTail] : undefined,
        rerunCommand: defaultSuiteName,
      });
    }
  } else if (outcome.exitCode !== 0 && !recordedFailure && !abortedByStall && !sawStructuredRunFinished) {
    // Structured suites all passed, yet the process exited non-zero (e.g. teardown crash).
    const lastLine = logTail[logTail.length - 1];
    client.emit({
      type: 'suite_failed',
      at: finishedAt,
      runId,
      project,
      source: 'cli_wrap',
      framework,
      suiteId: defaultSuiteId,
      suiteName: defaultSuiteName,
      lane: lastStructuredLane ?? defaultLane,
      status: 'FAIL',
      isFirstFailure: true,
      message: lastLine || `Command exited with code ${outcome.exitCode}`,
      logTail: [...logTail],
      rerunCommand: defaultSuiteName,
    });
  }

  const terminationSignal = abortedBySignal as NodeJS.Signals | null;

  if (!sawStructuredRunFinished) {
    if (abortedByStall) {
      client.emit({
        type: 'run_aborted',
        at: finishedAt,
        runId,
        project,
        source: 'cli_wrap',
        framework,
        reason: 'stall_timeout',
        message: `Command killed after exceeding ${stallTimeoutSec}s silent stall timeout`,
        consecutiveStalls: 1,
        exitStatus: outcome.exitCode,
      });
    } else if (terminationSignal) {
      const effectiveExit = outcome.exitCode || signalToExitCode(terminationSignal);
      client.emit({
        type: 'run_aborted',
        at: finishedAt,
        runId,
        project,
        source: 'cli_wrap',
        framework,
        reason: `signal_${terminationSignal.toLowerCase()}`,
        message: `Command terminated by ${terminationSignal}`,
        exitStatus: effectiveExit,
      });
    } else {
      const completed = sawStructuredSuites
        ? passedCount + failedCount + skippedCount
        : 1;
      const counts = sawStructuredSuites
        ? {
            total: completed,
            completed,
            passed: passedCount,
            failed: failedCount,
            skipped: skippedCount,
            stalled: anyStall ? 1 : 0,
            running: 0,
          }
        : {
            total: 1,
            completed: 1,
            passed: outcome.exitCode === 0 ? 1 : 0,
            failed: outcome.exitCode === 0 ? 0 : 1,
            skipped: 0,
            stalled: anyStall ? 1 : 0,
            running: 0,
          };

      client.emit({
        type: 'run_finished',
        at: finishedAt,
        runId,
        project,
        source: 'cli_wrap',
        framework,
        exitStatus: outcome.exitCode,
        phase: outcome.exitCode === 0 ? 'passed' : 'failed',
        detail:
          outcome.exitCode === 0
            ? `Command succeeded (${durationMs}ms)`
            : `Command exited with status ${outcome.exitCode}`,
        elapsedMs: durationMs,
        counts,
      });
    }
  }

  await client.flush();

  const finalSignal = outcome.signal ?? terminationSignal;
  const finalExitCode =
    terminationSignal && outcome.exitCode === 0
      ? signalToExitCode(terminationSignal)
      : outcome.exitCode;

  return {
    exitCode: finalExitCode,
    signal: finalSignal,
    runId,
    project,
    framework,
    durationMs,
    stallWarnings,
    stalled: anyStall,
  };
}

export interface ParsedWrapCliArgs {
  help?: boolean;
  options: WrapOptions;
}

export function parseWrapArgs(argv: readonly string[]): ParsedWrapCliArgs {
  let project: string | undefined;
  let framework: WrapFramework = 'auto';
  let stallWarnSec: number | undefined;
  let stallTimeoutSec: number | undefined;
  let killOnStall = false;
  let daemonUrl: string | undefined;
  let runId: string | undefined;
  let lane: string | undefined;
  let command: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      command = argv.slice(i + 1);
      break;
    }
    if (arg === '--help' || arg === '-h') {
      return { help: true, options: { command: [] } };
    }
    if (arg === '--project' || arg === '-p') {
      project = argv[++i];
      continue;
    }
    if (arg === '--framework' || arg === '-f') {
      const val = argv[++i];
      if (val && ['auto', 'pytest', 'go', 'cargo', 'node', 'node:test', 'generic'].includes(val)) {
        framework = val as WrapFramework;
      }
      continue;
    }
    if (arg === '--stall-warn') {
      const num = Number.parseFloat(argv[++i] ?? '');
      if (Number.isFinite(num) && num >= 0) {
        stallWarnSec = num;
      }
      continue;
    }
    if (arg === '--stall-timeout') {
      const num = Number.parseFloat(argv[++i] ?? '');
      if (Number.isFinite(num) && num >= 0) {
        stallTimeoutSec = num;
      }
      continue;
    }
    if (arg === '--kill-on-stall') {
      killOnStall = true;
      continue;
    }
    if (arg === '--url') {
      daemonUrl = argv[++i];
      continue;
    }
    if (arg === '--run-id') {
      runId = argv[++i];
      continue;
    }
    if (arg === '--lane') {
      lane = argv[++i];
      continue;
    }
    // First unrecognized token starts the wrapped command.
    command = argv.slice(i);
    break;
  }

  return {
    options: {
      command,
      project,
      framework,
      stallWarnSec,
      stallTimeoutSec,
      killOnStall,
      daemonUrl,
      runId,
      lane,
    },
  };
}

export async function runWrapCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parseWrapArgs(argv);
  if (parsed.help) {
    process.stdout.write(
      [
        'Usage: testdometer-wrap --project <name> [options] -- <command...>',
        '',
        'Options:',
        '  --project, -p <name>        Project name shown in Testdometer',
        '  --framework, -f <kind>      auto | pytest | go | cargo | node | node:test | generic (default: auto)',
        '  --stall-warn <sec>          Silent-output stall warning threshold in seconds (default: 60)',
        '  --stall-timeout <sec>       Silent-output stall timeout threshold in seconds (default: 120)',
        '  --kill-on-stall             Terminate child process when stall-timeout is reached',
        '  --lane <name>               Default lane label',
        '  --run-id <id>               Explicit run ID',
        '  --url <daemonUrl>           Testdometer daemon URL (default: $TESTDOMETER_URL or http://127.0.0.1:47890)',
      ].join('\n') + '\n',
    );
    return 0;
  }

  if (parsed.options.command.length === 0) {
    process.stderr.write('testdometer-wrap: missing command after "--". Run with --help for usage.\n');
    return 2;
  }

  const result = await runWrappedCommand(parsed.options);
  return result.exitCode;
}
