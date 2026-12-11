import path from 'node:path';
import type { CompletedSuiteStatus, RunCounts, TestEvent } from '@testdometer/protocol';
import {
  TestdometerClient,
  defaultProjectName,
  detectGitContext,
  generateRunId,
  getHostName,
  splitLines,
  stripAnsi,
  type ReporterEventPayload,
  type TestdometerClientOptions,
} from './client.js';

export interface JestGlobalConfigLike {
  rootDir?: string;
  maxWorkers?: number;
}

export interface JestTestLike {
  path: string;
  context?: {
    config?: {
      displayName?: string | { name: string };
      rootDir?: string;
    };
  };
}

export interface JestAssertionResultLike {
  fullName?: string;
  title?: string;
  status?: string;
  failureMessages?: string[];
}

export interface JestTestResultLike {
  testFilePath?: string;
  numFailingTests?: number;
  numPassingTests?: number;
  numPendingTests?: number;
  numTodoTests?: number;
  failureMessage?: string | null;
  testExecError?: { message?: string; stack?: string };
  perfStats?: { start?: number; end?: number; runtime?: number };
  testResults?: JestAssertionResultLike[];
}

export interface JestAggregatedResultLike {
  numTotalTestSuites?: number;
  numPassedTestSuites?: number;
  numFailedTestSuites?: number;
  numPendingTestSuites?: number;
  numRuntimeErrorTestSuites?: number;
  startTime?: number;
  success?: boolean;
}

export interface TestdometerJestOptions extends TestdometerClientOptions {
  project?: string;
  runId?: string;
  cwd?: string;
  command?: string[];
  client?: TestdometerClient;
}

function toPosixRelative(rootDir: string, filePath: string): string {
  const rel = path.isAbsolute(filePath) ? path.relative(rootDir, filePath) : filePath;
  const normalized = rel && !rel.startsWith('..') ? rel : filePath;
  return normalized.split(path.sep).join('/');
}

function resolveJestLane(test: JestTestLike): string {
  const displayName = test.context?.config?.displayName;
  if (typeof displayName === 'string' && displayName.trim()) {
    return displayName.trim();
  }
  if (displayName && typeof displayName === 'object' && typeof displayName.name === 'string' && displayName.name.trim()) {
    return displayName.name.trim();
  }
  return 'jest';
}

function splitMessageAndStack(raw: string): { message: string; stack?: string } {
  const clean = stripAnsi(raw).trim();
  if (!clean) {
    return { message: 'Jest test failed' };
  }
  const lines = clean.split(/\r?\n/);
  const stackStart = lines.findIndex((line) => /^\s+at\s+/.test(line));
  if (stackStart > 0) {
    return {
      message: lines.slice(0, stackStart).join('\n').trim() || clean,
      stack: lines.slice(stackStart).join('\n').trim(),
    };
  }
  return { message: lines[0] ?? clean, stack: lines.length > 1 ? clean : undefined };
}

function isGlobalConfigArg(arg: unknown): arg is JestGlobalConfigLike {
  return (
    typeof arg === 'object' &&
    arg !== null &&
    ('rootDir' in arg || 'maxWorkers' in arg) &&
    !('daemonUrl' in arg) &&
    !('client' in arg)
  );
}

export class TestdometerJestReporter {
  private readonly client: TestdometerClient;
  private readonly options: TestdometerJestOptions;
  private readonly runId: string;
  private readonly globalConfig?: JestGlobalConfigLike;
  private project: string;
  private rootDir: string;
  private startedAtMs = Date.now();
  private started = false;
  private hasFailure = false;
  private readonly startedFiles = new Set<string>();
  private readonly finishedFiles = new Set<string>();

  constructor(
    globalConfigOrOptions: JestGlobalConfigLike | TestdometerJestOptions = {},
    reporterOptions?: TestdometerJestOptions,
  ) {
    if (reporterOptions !== undefined || isGlobalConfigArg(globalConfigOrOptions)) {
      this.globalConfig = globalConfigOrOptions as JestGlobalConfigLike;
      this.options = reporterOptions ?? {};
    } else {
      this.options = globalConfigOrOptions as TestdometerJestOptions;
    }

    this.client = this.options.client ?? new TestdometerClient(this.options);
    this.rootDir = this.options.cwd ?? this.globalConfig?.rootDir ?? process.cwd();
    this.project = this.options.project ?? defaultProjectName(this.rootDir);
    this.runId = this.options.runId ?? generateRunId('jest');
  }

  getLastError(): void {
    // Never fail Jest runs due to telemetry delivery issues.
  }

  onRunStart(results?: JestAggregatedResultLike): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.startedAtMs = results?.startTime ?? Date.now();
    const git = detectGitContext(this.rootDir);
    const workers = this.globalConfig?.maxWorkers;

    this.emit({
      type: 'run_started',
      phase: 'running',
      detail: 'Running Jest test suites',
      command: this.options.command ?? ['npx', 'jest'],
      pid: process.pid,
      host: getHostName(),
      branch: git.branch,
      gitSha: git.gitSha,
      candidatePath: this.rootDir,
      resourceBudget:
        typeof workers === 'number' && workers > 0
          ? { workers, parallelLanes: workers, mode: 'shared' }
          : undefined,
    });

    if (typeof results?.numTotalTestSuites === 'number' && results.numTotalTestSuites > 0) {
      this.emit({
        type: 'plan_ready',
        total: results.numTotalTestSuites,
      });
    }
  }

  onTestFileStart(test: JestTestLike): void {
    this.ensureRunStarted();
    const relPath = toPosixRelative(this.rootDir, test.path);
    if (this.startedFiles.has(relPath)) {
      return;
    }
    this.startedFiles.add(relPath);

    this.emit({
      type: 'suite_started',
      suiteId: relPath,
      suiteName: relPath,
      lane: resolveJestLane(test),
      detail: `Running ${relPath}`,
    });
  }

  onTestStart(test: JestTestLike): void {
    this.onTestFileStart(test);
  }

  onTestFileResult(test: JestTestLike, testResult: JestTestResultLike): void {
    this.ensureRunStarted();
    const filePath = toPosixRelative(this.rootDir, testResult.testFilePath ?? test.path);
    if (this.finishedFiles.has(filePath)) {
      return;
    }
    if (!this.startedFiles.has(filePath)) {
      this.onTestFileStart(test);
    }
    this.finishedFiles.add(filePath);

    const lane = resolveJestLane(test);
    const rerunCommand = `npx jest ${filePath}`;
    const failing = testResult.numFailingTests ?? 0;
    const passing = testResult.numPassingTests ?? 0;
    const pending = (testResult.numPendingTests ?? 0) + (testResult.numTodoTests ?? 0);
    const hasExecError = Boolean(testResult.testExecError);

    const durationMs =
      testResult.perfStats?.runtime !== undefined
        ? Math.max(0, Math.round(testResult.perfStats.runtime))
        : testResult.perfStats?.start !== undefined && testResult.perfStats?.end !== undefined
          ? Math.max(0, Math.round(testResult.perfStats.end - testResult.perfStats.start))
          : 0;

    const failedAssertions = (testResult.testResults ?? []).filter(
      (item) => item.status === 'failed',
    );
    let emittedSuiteFailure = false;
    let firstReason: string | undefined;

    for (const assertion of failedAssertions) {
      const rawFailure = assertion.failureMessages?.[0] ?? testResult.failureMessage ?? 'Assertion failed';
      const { message, stack } = splitMessageAndStack(rawFailure);
      const isFirstFailure = !this.hasFailure;
      this.hasFailure = true;
      emittedSuiteFailure = true;
      firstReason ??= message;

      this.emit({
        type: 'suite_failed',
        suiteId: filePath,
        suiteName: filePath,
        testName: assertion.fullName ?? assertion.title,
        lane,
        status: 'FAIL',
        isFirstFailure,
        message,
        stack,
        logTail: splitLines(rawFailure).slice(-15),
        filePath,
        rerunCommand,
      });
    }

    if ((failing > 0 || hasExecError || testResult.failureMessage) && !emittedSuiteFailure) {
      const raw =
        testResult.testExecError?.stack ??
        testResult.testExecError?.message ??
        testResult.failureMessage ??
        'Jest suite failed';
      const { message, stack } = splitMessageAndStack(raw);
      const isFirstFailure = !this.hasFailure;
      this.hasFailure = true;
      firstReason ??= message;

      this.emit({
        type: 'suite_failed',
        suiteId: filePath,
        suiteName: filePath,
        lane,
        status: hasExecError ? 'EXEC_ERROR' : 'FAIL',
        isFirstFailure,
        message,
        stack,
        logTail: splitLines(raw).slice(-15),
        filePath,
        rerunCommand,
      });
    }

    const status: CompletedSuiteStatus =
      failing > 0 || hasExecError || Boolean(testResult.failureMessage)
        ? 'failed'
        : passing === 0 && pending > 0
          ? 'skipped'
          : 'passed';

    this.emit({
      type: 'suite_finished',
      suiteId: filePath,
      suiteName: filePath,
      lane,
      status,
      durationMs,
      reason: status === 'failed' ? firstReason : undefined,
      counts: {
        total: passing + failing + pending,
        completed: passing + failing + pending,
        passed: passing,
        failed: failing,
        skipped: pending,
      },
      filePath,
      rerunCommand,
    });
  }

  onTestResult(test: JestTestLike, testResult: JestTestResultLike): void {
    this.onTestFileResult(test, testResult);
  }

  async onRunComplete(_testContexts?: unknown, results?: JestAggregatedResultLike): Promise<void> {
    this.ensureRunStarted();
    const passed = results?.numPassedTestSuites ?? 0;
    const failed =
      (results?.numFailedTestSuites ?? 0) + (results?.numRuntimeErrorTestSuites ?? 0);
    const skipped = results?.numPendingTestSuites ?? 0;
    const total = Math.max(results?.numTotalTestSuites ?? 0, passed + failed + skipped);
    const success = results?.success ?? failed === 0;
    const exitStatus = success ? 0 : 1;

    const counts: Partial<RunCounts> = {
      total,
      completed: passed + failed + skipped,
      passed,
      failed,
      skipped,
      stalled: 0,
      running: 0,
    };

    this.emit({
      type: 'run_finished',
      exitStatus,
      phase: exitStatus === 0 ? 'passed' : 'failed',
      detail: exitStatus === 0 ? `Jest passed (${passed}/${total} suites)` : `Jest failed (${failed} failed)`,
      elapsedMs: Math.max(0, Date.now() - this.startedAtMs),
      counts,
    });

    await this.client.flush();
  }

  private ensureRunStarted(): void {
    if (!this.started) {
      this.onRunStart();
    }
  }

  private emit(payload: ReporterEventPayload): void {
    const event = {
      ...payload,
      at: new Date().toISOString(),
      runId: this.runId,
      project: this.project,
      source: 'reporter:jest',
      framework: 'jest',
    } as TestEvent;
    this.client.emit(event);
  }
}

export default TestdometerJestReporter;
