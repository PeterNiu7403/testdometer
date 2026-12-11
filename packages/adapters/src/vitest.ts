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

export interface VitestErrorLike {
  message?: string;
  stack?: string;
  stackStr?: string;
  name?: string;
  diff?: string;
}

export interface VitestTaskResultLike {
  state?: string;
  duration?: number;
  startTime?: number;
  errors?: VitestErrorLike[];
  error?: VitestErrorLike;
}

export interface VitestTaskLike {
  id: string;
  name: string;
  type?: string;
  mode?: string;
  filepath?: string;
  file?: VitestTaskLike;
  suite?: VitestTaskLike;
  tasks?: VitestTaskLike[];
  result?: VitestTaskResultLike;
  projectName?: string;
  pool?: string;
}

export interface VitestUserConsoleLogLike {
  content: string;
  type?: 'stdout' | 'stderr' | string;
  taskId?: string;
  time?: number;
}

export interface VitestContextLike {
  config?: {
    root?: string;
    name?: string;
    maxWorkers?: number | string;
    pool?: string;
  };
  state?: {
    idMap?: Map<string, VitestTaskLike>;
    getFiles?: () => VitestTaskLike[];
  };
}

export interface VitestTestModuleLike {
  id?: string;
  moduleId: string;
  task?: VitestTaskLike;
  state?: () => string;
  diagnostic?: () => { duration?: number };
  errors?: () => VitestErrorLike[];
}

export interface TestdometerVitestOptions extends TestdometerClientOptions {
  project?: string;
  runId?: string;
  cwd?: string;
  command?: string[];
  client?: TestdometerClient;
}

interface TrackedFile {
  suiteId: string;
  suiteName: string;
  filePath: string;
  lane: string;
  totalTests: number;
  completedTests: Set<string>;
  passedTests: number;
  failedTests: number;
  skippedTests: number;
  started: boolean;
  finished: boolean;
  failedEmitted: boolean;
  startedAtMs: number;
  logTail: string[];
}

function toPosixRelative(rootDir: string, filePath: string): string {
  const rel = path.isAbsolute(filePath) ? path.relative(rootDir, filePath) : filePath;
  const normalized = rel && !rel.startsWith('..') ? rel : filePath;
  return normalized.split(path.sep).join('/');
}

function collectLeafTests(task: VitestTaskLike, out: VitestTaskLike[] = []): VitestTaskLike[] {
  if (task.type === 'test' || task.type === 'custom' || (!task.tasks && task.type !== 'suite')) {
    out.push(task);
    return out;
  }
  if (Array.isArray(task.tasks)) {
    for (const child of task.tasks) {
      collectLeafTests(child, out);
    }
  }
  return out;
}

function fullTaskName(task: VitestTaskLike): string {
  const parts: string[] = [];
  let cursor: VitestTaskLike | undefined = task;
  const seen = new Set<VitestTaskLike>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    if (cursor.name) {
      parts.unshift(cursor.name);
    }
    cursor = cursor.suite;
  }
  return parts.join(' > ') || task.name;
}

function extractVitestError(
  result?: VitestTaskResultLike,
  fallbackMessage = 'Vitest test failed',
): { message: string; stack?: string } {
  const errors = result?.errors?.length
    ? result.errors
    : result?.error
      ? [result.error]
      : [];
  const first = errors[0];
  if (!first) {
    return { message: fallbackMessage };
  }
  const message = stripAnsi(first.message ?? first.name ?? fallbackMessage).trim() || fallbackMessage;
  const rawStack = first.stack ?? first.stackStr;
  const stack = rawStack ? stripAnsi(rawStack).trim() : undefined;
  return { message, stack };
}

function mapVitestState(state?: string): CompletedSuiteStatus | null {
  switch (state) {
    case 'pass':
    case 'passed':
      return 'passed';
    case 'fail':
    case 'failed':
      return 'failed';
    case 'skip':
    case 'skipped':
    case 'todo':
      return 'skipped';
    default:
      return null;
  }
}

export class TestdometerVitestReporter {
  private readonly client: TestdometerClient;
  private readonly options: TestdometerVitestOptions;
  private readonly runId: string;
  private project: string;
  private rootDir: string;
  private startedAtMs = Date.now();
  private started = false;
  private finished = false;
  private hasFailure = false;

  private ctx?: VitestContextLike;
  private readonly filesById = new Map<string, TrackedFile>();
  private readonly taskToFileId = new Map<string, string>();
  private readonly taskById = new Map<string, VitestTaskLike>();
  private readonly completedFileIds = new Set<string>();

  constructor(options: TestdometerVitestOptions = {}) {
    this.options = options;
    this.client = options.client ?? new TestdometerClient(options);
    this.rootDir = options.cwd ?? process.cwd();
    this.project = options.project ?? defaultProjectName(this.rootDir);
    this.runId = options.runId ?? generateRunId('vitest');
  }

  onInit(ctx?: VitestContextLike): void {
    this.ctx = ctx;
    if (ctx?.config?.root) {
      this.rootDir = ctx.config.root;
    }
    if (!this.options.project) {
      this.project = ctx?.config?.name?.trim() || defaultProjectName(this.rootDir);
    }
    this.ensureRunStarted();
  }

  onCollected(files: VitestTaskLike[] = []): void {
    this.ensureRunStarted();
    const lanes = new Set<string>();

    for (const file of files) {
      const tracked = this.registerFile(file);
      lanes.add(tracked.lane);
    }

    if (this.filesById.size > 0) {
      this.emit({
        type: 'plan_ready',
        total: this.filesById.size,
        lanes: [...lanes],
      });
    }
  }

  onTaskUpdate(packs: Array<[string, VitestTaskResultLike | undefined, unknown?]> = []): void {
    this.ensureRunStarted();
    for (const pack of packs) {
      const taskId = pack[0];
      const result = pack[1];
      if (!taskId) {
        continue;
      }

      const task = this.lookupTask(taskId);
      const fileId = this.resolveFileId(taskId, task);
      if (!fileId) {
        continue;
      }
      const tracked = this.filesById.get(fileId);
      if (!tracked) {
        continue;
      }

      const state = result?.state;
      if (taskId === fileId) {
        if (state === 'run' && !tracked.started) {
          this.markFileStarted(tracked);
        } else {
          const completedStatus = mapVitestState(state);
          if (completedStatus && !tracked.finished) {
            this.markFileFinished(tracked, completedStatus, result, task);
          }
        }
        continue;
      }

      // Nested task update inside a test file.
      if (!tracked.started) {
        this.markFileStarted(tracked);
      }

      const leafStatus = mapVitestState(state);
      if (leafStatus && !tracked.completedTests.has(taskId)) {
        tracked.completedTests.add(taskId);
        if (leafStatus === 'passed') {
          tracked.passedTests += 1;
        } else if (leafStatus === 'failed') {
          tracked.failedTests += 1;
        } else if (leafStatus === 'skipped') {
          tracked.skippedTests += 1;
        }

        const progress =
          tracked.totalTests > 0
            ? Math.min(1, tracked.completedTests.size / tracked.totalTests)
            : undefined;
        this.emit({
          type: 'suite_progress',
          suiteId: tracked.suiteId,
          suiteName: tracked.suiteName,
          lane: tracked.lane,
          progress,
          durationMs: result?.duration ?? Date.now() - tracked.startedAtMs,
          detail: task ? `${leafStatus}: ${task.name}` : undefined,
        });

        if (leafStatus === 'failed') {
          this.emitFailure(tracked, task, result);
        }
      }
    }
  }

  onUserConsoleLog(log: VitestUserConsoleLogLike): void {
    this.ensureRunStarted();
    const lines = splitLines(log.content);
    if (lines.length === 0) {
      return;
    }
    const fileId = log.taskId ? this.resolveFileId(log.taskId, this.lookupTask(log.taskId)) : undefined;
    const tracked = fileId ? this.filesById.get(fileId) : undefined;
    if (tracked) {
      tracked.logTail.push(...lines);
      if (tracked.logTail.length > 30) {
        tracked.logTail.splice(0, tracked.logTail.length - 30);
      }
    }
    this.emit({
      type: 'log_chunk',
      stream: log.type === 'stderr' ? 'stderr' : 'stdout',
      lines,
      suiteId: tracked?.suiteId,
      lane: tracked?.lane,
    });
  }

  // Vitest 3/4 module-level lifecycle hooks (idempotent with legacy onCollected/onTaskUpdate/onFinished).
  onTestModuleStart(testModule: VitestTestModuleLike): void {
    this.ensureRunStarted();
    const fileTask = this.moduleToFileTask(testModule);
    const tracked = this.registerFile(fileTask);
    if (!tracked.started) {
      this.markFileStarted(tracked);
    }
  }

  onTestModuleEnd(testModule: VitestTestModuleLike): void {
    this.ensureRunStarted();
    const fileTask = this.moduleToFileTask(testModule);
    const tracked = this.registerFile(fileTask);
    if (!tracked.finished) {
      const rawState = testModule.state?.() ?? fileTask.result?.state;
      const status = mapVitestState(rawState) ?? (tracked.failedTests > 0 ? 'failed' : 'passed');
      const moduleErrors = testModule.errors?.();
      const result: VitestTaskResultLike = {
        ...fileTask.result,
        duration: testModule.diagnostic?.().duration ?? fileTask.result?.duration,
        errors: moduleErrors && moduleErrors.length > 0 ? moduleErrors : fileTask.result?.errors,
      };
      this.markFileFinished(tracked, status, result, fileTask);
    }
  }

  async onTestRunEnd(
    testModules: readonly VitestTestModuleLike[] = [],
    unhandledErrors: readonly VitestErrorLike[] = [],
  ): Promise<void> {
    const files = testModules.map((mod) => this.moduleToFileTask(mod));
    await this.onFinished(files, [...unhandledErrors]);
  }

  private moduleToFileTask(mod: VitestTestModuleLike): VitestTaskLike {
    if (mod.task) {
      return mod.task;
    }
    return {
      id: mod.id ?? mod.moduleId,
      name: mod.moduleId,
      filepath: mod.moduleId,
      type: 'suite',
      result: {
        state: mod.state?.(),
        duration: mod.diagnostic?.().duration,
        errors: mod.errors?.(),
      },
    };
  }

  async onFinished(files: VitestTaskLike[] = [], errors: VitestErrorLike[] = []): Promise<void> {
    if (this.finished) {
      await this.client.flush();
      return;
    }
    this.ensureRunStarted();

    for (const file of files) {
      const tracked = this.registerFile(file);
      if (!tracked.finished) {
        const leaves = collectLeafTests(file);
        for (const leaf of leaves) {
          if (leaf.result?.state === 'fail' && !tracked.completedTests.has(leaf.id)) {
            tracked.completedTests.add(leaf.id);
            tracked.failedTests += 1;
            this.emitFailure(tracked, leaf, leaf.result);
          }
        }
        const status =
          mapVitestState(file.result?.state) ??
          (tracked.failedTests > 0 ? 'failed' : 'passed');
        this.markFileFinished(tracked, status, file.result, file);
      }
    }

    for (const err of errors) {
      const extracted = extractVitestError({ error: err }, 'Unhandled Vitest error');
      const isFirstFailure = !this.hasFailure;
      this.hasFailure = true;
      this.emit({
        type: 'suite_failed',
        suiteId: 'vitest:unhandled',
        suiteName: 'Unhandled Errors',
        status: 'FAIL',
        isFirstFailure,
        message: extracted.message,
        stack: extracted.stack,
      });
    }

    let passed = 0;
    let failed = 0;
    let skipped = 0;
    for (const file of this.filesById.values()) {
      if (file.failedTests > 0 || file.failedEmitted) {
        failed += 1;
      } else if (file.passedTests === 0 && file.skippedTests > 0) {
        skipped += 1;
      } else if (file.finished) {
        passed += 1;
      }
    }
    if (errors.length > 0 && failed === 0) {
      failed = errors.length;
    }

    const total = Math.max(this.filesById.size, passed + failed + skipped);
    const exitStatus = failed > 0 || errors.length > 0 ? 1 : 0;
    const counts: Partial<RunCounts> = {
      total,
      completed: passed + failed + skipped,
      passed,
      failed,
      skipped,
      stalled: 0,
      running: 0,
    };

    this.finished = true;
    this.emit({
      type: 'run_finished',
      exitStatus,
      phase: exitStatus === 0 ? 'passed' : 'failed',
      detail: exitStatus === 0 ? `Vitest passed (${passed}/${total} suites)` : `Vitest failed (${failed} failed)`,
      elapsedMs: Math.max(0, Date.now() - this.startedAtMs),
      counts,
    });

    await this.client.flush();
  }

  private ensureRunStarted(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.startedAtMs = Date.now();
    const git = detectGitContext(this.rootDir);
    const rawWorkers = this.ctx?.config?.maxWorkers;
    const parsedWorkers = typeof rawWorkers === 'number' ? rawWorkers : undefined;

    this.emit({
      type: 'run_started',
      phase: 'running',
      detail: 'Running Vitest suites',
      command: this.options.command ?? ['vitest', 'run'],
      pid: process.pid,
      host: getHostName(),
      branch: git.branch,
      gitSha: git.gitSha,
      candidatePath: this.rootDir,
      resourceBudget: parsedWorkers
        ? { workers: parsedWorkers, parallelLanes: parsedWorkers, mode: 'shared' }
        : undefined,
    });
  }

  private registerFile(file: VitestTaskLike): TrackedFile {
    const existing = this.filesById.get(file.id);
    if (existing) {
      this.indexTasks(file, file.id);
      return existing;
    }
    const rawPath = file.filepath ?? file.name;
    const relPath = toPosixRelative(this.rootDir, rawPath);
    const lane = file.projectName?.trim() || file.pool?.trim() || 'vitest';
    const leaves = collectLeafTests(file);
    const tracked: TrackedFile = {
      suiteId: relPath,
      suiteName: relPath,
      filePath: relPath,
      lane,
      totalTests: leaves.length,
      completedTests: new Set<string>(),
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      started: false,
      finished: false,
      failedEmitted: false,
      startedAtMs: Date.now(),
      logTail: [],
    };
    this.filesById.set(file.id, tracked);
    this.indexTasks(file, file.id);
    return tracked;
  }

  private indexTasks(task: VitestTaskLike, fileId: string): void {
    this.taskById.set(task.id, task);
    this.taskToFileId.set(task.id, fileId);
    if (Array.isArray(task.tasks)) {
      for (const child of task.tasks) {
        this.indexTasks(child, fileId);
      }
    }
  }

  private lookupTask(taskId: string): VitestTaskLike | undefined {
    const cached = this.taskById.get(taskId);
    if (cached) {
      return cached;
    }
    const fromState = this.ctx?.state?.idMap?.get(taskId);
    if (fromState) {
      this.taskById.set(taskId, fromState);
      return fromState;
    }
    return undefined;
  }

  private resolveFileId(taskId: string, task?: VitestTaskLike): string | undefined {
    const direct = this.taskToFileId.get(taskId);
    if (direct) {
      return direct;
    }
    if (task?.file) {
      this.registerFile(task.file);
      return task.file.id;
    }
    if (task?.filepath) {
      this.registerFile(task);
      return task.id;
    }
    return undefined;
  }

  private markFileStarted(tracked: TrackedFile): void {
    tracked.started = true;
    tracked.startedAtMs = Date.now();
    this.emit({
      type: 'suite_started',
      suiteId: tracked.suiteId,
      suiteName: tracked.suiteName,
      lane: tracked.lane,
      detail: `Running ${tracked.suiteName}`,
    });
  }

  private markFileFinished(
    tracked: TrackedFile,
    status: CompletedSuiteStatus,
    result?: VitestTaskResultLike,
    fileTask?: VitestTaskLike,
  ): void {
    if (tracked.finished) {
      return;
    }
    if (!tracked.started) {
      this.markFileStarted(tracked);
    }
    tracked.finished = true;
    this.completedFileIds.add(tracked.suiteId);

    if (status === 'failed' && !tracked.failedEmitted) {
      this.emitFailure(tracked, fileTask, result);
    }

    const durationMs =
      result?.duration !== undefined
        ? Math.max(0, Math.round(result.duration))
        : Math.max(0, Date.now() - tracked.startedAtMs);

    const rerunCommand = `npx vitest run ${tracked.filePath}`;
    const effectiveStatus: CompletedSuiteStatus =
      tracked.failedTests > 0 || tracked.failedEmitted ? 'failed' : status;
    const reason =
      effectiveStatus === 'failed'
        ? extractVitestError(result, `${tracked.suiteName} failed`).message
        : undefined;

    this.emit({
      type: 'suite_finished',
      suiteId: tracked.suiteId,
      suiteName: tracked.suiteName,
      lane: tracked.lane,
      status: effectiveStatus,
      durationMs,
      reason,
      counts: {
        total: tracked.totalTests || undefined,
        completed: tracked.completedTests.size || undefined,
        passed: tracked.passedTests,
        failed: tracked.failedTests,
        skipped: tracked.skippedTests,
      },
      logTail: tracked.logTail.length > 0 ? [...tracked.logTail] : undefined,
      filePath: tracked.filePath,
      rerunCommand,
    });
  }

  private emitFailure(
    tracked: TrackedFile,
    task?: VitestTaskLike,
    result?: VitestTaskResultLike,
  ): void {
    const extracted = extractVitestError(result, `${tracked.suiteName} failed`);
    const isFirstFailure = !this.hasFailure;
    this.hasFailure = true;
    tracked.failedEmitted = true;
    const testName = task && task.id !== tracked.suiteId && task.type !== 'suite'
      ? fullTaskName(task)
      : undefined;

    this.emit({
      type: 'suite_failed',
      suiteId: tracked.suiteId,
      suiteName: tracked.suiteName,
      testName,
      lane: tracked.lane,
      status: 'FAIL',
      isFirstFailure,
      message: extracted.message,
      stack: extracted.stack,
      logTail: tracked.logTail.length > 0 ? [...tracked.logTail] : undefined,
      filePath: tracked.filePath,
      rerunCommand: `npx vitest run ${tracked.filePath}`,
    });
  }

  private emit(payload: ReporterEventPayload): void {
    const event = {
      ...payload,
      at: new Date().toISOString(),
      runId: this.runId,
      project: this.project,
      source: 'reporter:vitest',
      framework: 'vitest',
    } as TestEvent;
    this.client.emit(event);
  }
}

export default TestdometerVitestReporter;
