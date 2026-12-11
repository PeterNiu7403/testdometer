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

export interface PlaywrightLocationLike {
  file: string;
  line?: number;
  column?: number;
}

export interface PlaywrightErrorLike {
  message?: string;
  stack?: string;
  value?: string;
}

export interface PlaywrightTestCaseLike {
  id?: string;
  title: string;
  titlePath?: () => string[];
  location?: PlaywrightLocationLike;
  retries?: number;
}

export interface PlaywrightSuiteLike {
  title?: string;
  suites?: PlaywrightSuiteLike[];
  tests?: PlaywrightTestCaseLike[];
  allTests?: () => PlaywrightTestCaseLike[];
}

export interface PlaywrightConfigLike {
  rootDir?: string;
  workers?: number;
}

export interface PlaywrightTestResultLike {
  workerIndex?: number;
  parallelIndex?: number;
  retry?: number;
  status?: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted' | string;
  duration?: number;
  error?: PlaywrightErrorLike;
  errors?: PlaywrightErrorLike[];
}

export interface PlaywrightFullResultLike {
  status?: 'passed' | 'failed' | 'timedout' | 'interrupted' | string;
  duration?: number;
}

export interface TestdometerPlaywrightOptions extends TestdometerClientOptions {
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

function countSuiteTests(suite?: PlaywrightSuiteLike): number {
  if (!suite) {
    return 0;
  }
  if (typeof suite.allTests === 'function') {
    return suite.allTests().length;
  }
  let count = Array.isArray(suite.tests) ? suite.tests.length : 0;
  if (Array.isArray(suite.suites)) {
    for (const child of suite.suites) {
      count += countSuiteTests(child);
    }
  }
  return count;
}

function extractPlaywrightError(result: PlaywrightTestResultLike): { message: string; stack?: string } {
  const errors =
    Array.isArray(result.errors) && result.errors.length > 0
      ? result.errors
      : result.error
        ? [result.error]
        : [];
  const first = errors[0];
  if (!first) {
    return {
      message: result.status === 'timedOut' ? 'Playwright test timed out' : 'Playwright test failed',
    };
  }
  const message = stripAnsi(first.message ?? first.value ?? 'Playwright test failed').trim();
  const stack = first.stack ? stripAnsi(first.stack).trim() : undefined;
  return { message: message || 'Playwright test failed', stack };
}

function mapPlaywrightStatus(status?: string): CompletedSuiteStatus {
  switch (status) {
    case 'passed':
      return 'passed';
    case 'skipped':
      return 'skipped';
    default:
      return 'failed';
  }
}

export class TestdometerPlaywrightReporter {
  private readonly client: TestdometerClient;
  private readonly options: TestdometerPlaywrightOptions;
  private readonly runId: string;
  private project: string;
  private rootDir: string;
  private startedAtMs = Date.now();
  private started = false;
  private hasFailure = false;

  private totalPlanned = 0;
  private passedCount = 0;
  private failedCount = 0;
  private skippedCount = 0;
  private readonly logTails = new Map<string, string[]>();

  constructor(options: TestdometerPlaywrightOptions = {}) {
    this.options = options;
    this.client = options.client ?? new TestdometerClient(options);
    this.rootDir = options.cwd ?? process.cwd();
    this.project = options.project ?? defaultProjectName(this.rootDir);
    this.runId = options.runId ?? generateRunId('playwright');
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config?: PlaywrightConfigLike, suite?: PlaywrightSuiteLike): void {
    if (config?.rootDir) {
      this.rootDir = config.rootDir;
      if (!this.options.project) {
        this.project = defaultProjectName(this.rootDir);
      }
    }
    this.startedAtMs = Date.now();
    this.started = true;

    const workers = typeof config?.workers === 'number' && config.workers > 0 ? config.workers : undefined;
    const lanes = workers
      ? Array.from({ length: workers }, (_, idx) => `worker-${idx}`)
      : undefined;
    const git = detectGitContext(this.rootDir);

    this.emit({
      type: 'run_started',
      phase: 'running',
      detail: 'Running Playwright test suite',
      command: this.options.command ?? ['npx', 'playwright', 'test'],
      pid: process.pid,
      host: getHostName(),
      branch: git.branch,
      gitSha: git.gitSha,
      candidatePath: this.rootDir,
      resourceBudget: workers
        ? { workers, parallelLanes: workers, mode: 'shared' }
        : undefined,
    });

    this.totalPlanned = countSuiteTests(suite);
    if (this.totalPlanned > 0 || lanes) {
      this.emit({
        type: 'plan_ready',
        total: this.totalPlanned,
        lanes,
      });
    }
  }

  onTestBegin(test: PlaywrightTestCaseLike, result: PlaywrightTestResultLike): void {
    this.ensureStarted();
    const { suiteId, suiteName, lane, worker } = this.describeTest(test, result);
    const retry = result.retry ?? 0;
    this.logTails.set(suiteId, []);

    this.emit({
      type: 'suite_started',
      suiteId,
      suiteName,
      lane,
      worker,
      detail: retry > 0 ? `Retry #${retry}` : undefined,
    });
  }

  onStdOut(
    chunk: string | Buffer,
    test?: PlaywrightTestCaseLike,
    result?: PlaywrightTestResultLike,
  ): void {
    this.handleOutput('stdout', chunk, test, result);
  }

  onStdErr(
    chunk: string | Buffer,
    test?: PlaywrightTestCaseLike,
    result?: PlaywrightTestResultLike,
  ): void {
    this.handleOutput('stderr', chunk, test, result);
  }

  onTestEnd(test: PlaywrightTestCaseLike, result: PlaywrightTestResultLike): void {
    this.ensureStarted();
    const { suiteId, suiteName, testName, lane, filePath, rerunCommand } = this.describeTest(
      test,
      result,
    );
    const status = mapPlaywrightStatus(result.status);
    const retry = result.retry ?? 0;
    const maxRetries = test.retries ?? 0;
    const willRetry = status === 'failed' && retry < maxRetries;
    const logTail = this.logTails.get(suiteId) ?? [];

    if (status === 'failed') {
      const extracted = extractPlaywrightError(result);
      const isFirstFailure = !this.hasFailure;
      this.hasFailure = true;
      const retrySuffix = retry > 0 ? ` (retry ${retry})` : '';
      const statusTag =
        result.status === 'timedOut'
          ? 'TIMED_OUT'
          : result.status === 'interrupted'
            ? 'INTERRUPTED'
            : willRetry
              ? `RETRY_${retry + 1}`
              : 'FAIL';

      this.emit({
        type: 'suite_failed',
        suiteId,
        suiteName,
        testName,
        lane,
        status: statusTag,
        isFirstFailure,
        message: `${extracted.message}${retrySuffix}`,
        stack: extracted.stack,
        logTail: logTail.length > 0 ? [...logTail] : undefined,
        filePath,
        rerunCommand,
      });

      if (!willRetry) {
        this.failedCount += 1;
      }

      this.emit({
        type: 'suite_finished',
        suiteId,
        suiteName,
        lane,
        status: 'failed',
        durationMs: Math.max(0, Math.round(result.duration ?? 0)),
        reason: `${extracted.message}${retrySuffix}`,
        logTail: logTail.length > 0 ? [...logTail] : undefined,
        filePath,
        rerunCommand,
      });
    } else {
      if (status === 'passed') {
        this.passedCount += 1;
      } else {
        this.skippedCount += 1;
      }
      this.emit({
        type: 'suite_finished',
        suiteId,
        suiteName,
        lane,
        status,
        durationMs: Math.max(0, Math.round(result.duration ?? 0)),
        reason: retry > 0 && status === 'passed' ? `Passed on retry #${retry}` : undefined,
        logTail: logTail.length > 0 ? [...logTail] : undefined,
        filePath,
        rerunCommand,
      });
    }

    this.logTails.delete(suiteId);
  }

  async onEnd(result?: PlaywrightFullResultLike): Promise<void> {
    this.ensureStarted();
    const completed = this.passedCount + this.failedCount + this.skippedCount;
    const total = Math.max(this.totalPlanned, completed);
    const passed = result?.status === 'passed' && this.failedCount === 0;
    const exitStatus = passed ? 0 : 1;
    const phase =
      result?.status === 'interrupted' ? 'aborted' : exitStatus === 0 ? 'passed' : 'failed';
    const counts: Partial<RunCounts> = {
      total,
      completed,
      passed: this.passedCount,
      failed: this.failedCount,
      skipped: this.skippedCount,
      stalled: 0,
      running: 0,
    };

    this.emit({
      type: 'run_finished',
      exitStatus,
      phase,
      detail: `Playwright ${result?.status ?? phase} (${this.passedCount}/${total} passed)`,
      elapsedMs:
        result?.duration !== undefined
          ? Math.max(0, Math.round(result.duration))
          : Math.max(0, Date.now() - this.startedAtMs),
      counts,
    });

    await this.client.flush();
  }

  private ensureStarted(): void {
    if (!this.started) {
      this.onBegin();
    }
  }

  private handleOutput(
    stream: 'stdout' | 'stderr',
    chunk: string | Buffer,
    test?: PlaywrightTestCaseLike,
    result?: PlaywrightTestResultLike,
  ): void {
    this.ensureStarted();
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const lines = splitLines(text);
    if (lines.length === 0) {
      return;
    }
    const desc = test ? this.describeTest(test, result) : undefined;
    if (desc) {
      const existing = this.logTails.get(desc.suiteId) ?? [];
      existing.push(...lines);
      if (existing.length > 30) {
        existing.splice(0, existing.length - 30);
      }
      this.logTails.set(desc.suiteId, existing);
    }
    this.emit({
      type: 'log_chunk',
      stream,
      lines,
      suiteId: desc?.suiteId,
      lane: desc?.lane,
    });
  }

  private describeTest(
    test: PlaywrightTestCaseLike,
    result?: PlaywrightTestResultLike,
  ): {
    suiteId: string;
    suiteName: string;
    testName: string;
    lane: string;
    worker: string;
    filePath?: string;
    rerunCommand?: string;
  } {
    const workerIdx = result?.workerIndex ?? result?.parallelIndex ?? 0;
    const lane = `worker-${workerIdx}`;
    const rawFile = test.location?.file;
    const filePath = rawFile ? toPosixRelative(this.rootDir, rawFile) : undefined;
    const titleParts = typeof test.titlePath === 'function'
      ? test.titlePath().filter((part) => part.trim().length > 0)
      : [test.title];
    const testName = titleParts.join(' > ') || test.title;
    const retry = result?.retry ?? 0;
    const baseId = test.id ?? (filePath ? `${filePath}::${testName}` : testName);
    const suiteId = retry > 0 ? `${baseId}#retry-${retry}` : baseId;
    const suiteName = filePath ? `${filePath} :: ${test.title}` : testName;
    const rerunCommand = filePath ? `npx playwright test ${filePath}` : undefined;

    return {
      suiteId,
      suiteName,
      testName,
      lane,
      worker: lane,
      filePath,
      rerunCommand,
    };
  }

  private emit(payload: ReporterEventPayload): void {
    const event = {
      ...payload,
      at: new Date().toISOString(),
      runId: this.runId,
      project: this.project,
      source: 'reporter:playwright',
      framework: 'playwright',
    } as TestEvent;
    this.client.emit(event);
  }
}

export default TestdometerPlaywrightReporter;
