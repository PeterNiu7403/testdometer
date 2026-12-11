import crypto from 'node:crypto';
import os from 'node:os';
import type {
  DemoScenario,
  DemoStartRequest,
  DemoStartResponse,
  DemoStopResponse,
  TestEvent,
} from '@testdometer/protocol';
import type { TelemetryStore } from './store.js';

export type DemoScenarioInput =
  | DemoScenario
  | 'parallel-showcase'
  | 'healthy-fast'
  | 'stall-abort';

export interface StartDemoOptions extends Omit<DemoStartRequest, 'scenario'> {
  scenario?: DemoScenarioInput;
  /** Multiplier for timer delays (default 1.0; tests can pass e.g. 0.005 for fast deterministic runs). */
  tickScale?: number;
}

type InternalScenarioMode = 'parallel-showcase' | 'healthy-fast' | 'stall-abort';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type DemoEventPayload = DistributiveOmit<TestEvent, 'at' | 'runId' | 'project' | 'source' | 'seq'>;
type DemoEmitFn = (eventBody: DemoEventPayload) => void;

interface ActiveDemoRun {
  runId: string;
  project: string;
  timers: Set<ReturnType<typeof setTimeout>>;
  seq: number;
  stopped: boolean;
}

export function normalizeDemoScenario(input?: string): {
  canonical: DemoScenario;
  mode: InternalScenarioMode;
} {
  switch (input) {
    case 'healthy-fast':
    case 'fast':
      return { canonical: 'fast', mode: 'healthy-fast' };
    case 'passing':
      return { canonical: 'passing', mode: 'healthy-fast' };
    case 'stall-abort':
    case 'stall_recovery':
      return { canonical: 'stall_recovery', mode: 'stall-abort' };
    case 'parallel-showcase':
    case 'mixed':
    default:
      return { canonical: 'mixed', mode: 'parallel-showcase' };
  }
}

export class DemoSimulator {
  private readonly store: TelemetryStore;
  private readonly activeDemos = new Map<string, ActiveDemoRun>();

  constructor(store: TelemetryStore) {
    this.store = store;
  }

  isDemoRun(runId: string): boolean {
    return this.activeDemos.has(runId);
  }

  getActiveDemoRunIds(): string[] {
    return [...this.activeDemos.keys()];
  }

  startDemo(options: StartDemoOptions = {}): DemoStartResponse {
    const { canonical, mode } = normalizeDemoScenario(options.scenario);
    const tickScale =
      typeof options.tickScale === 'number' && Number.isFinite(options.tickScale) && options.tickScale > 0
        ? options.tickScale
        : 1;

    const shortId = crypto.randomBytes(3).toString('hex');
    const runId = `demo-${mode}-${shortId}`;
    const project = 'acme-commerce-demo';

    const state: ActiveDemoRun = {
      runId,
      project,
      timers: new Set(),
      seq: 0,
      stopped: false,
    };
    this.activeDemos.set(runId, state);

    const emit: DemoEmitFn = (eventBody) => {
      if (state.stopped) {
        return;
      }
      state.seq += 1;
      const event = {
        ...eventBody,
        seq: state.seq,
        at: new Date().toISOString(),
        runId,
        project,
        source: 'demo',
      } as TestEvent;
      this.store.ingestEvent(event);
    };

    const schedule = (delayMs: number, fn: () => void) => {
      if (state.stopped) {
        return;
      }
      const scaledDelay = Math.max(0, Math.round(delayMs * tickScale));
      const timer = setTimeout(() => {
        state.timers.delete(timer);
        if (!state.stopped) {
          fn();
        }
      }, scaledDelay);
      timer.unref();
      state.timers.add(timer);
    };

    if (mode === 'healthy-fast') {
      this.runHealthyFastScenario(state, emit, schedule, options.laneCount);
    } else if (mode === 'stall-abort') {
      this.runStallAbortScenario(state, emit, schedule);
    } else {
      this.runParallelShowcaseScenario(state, emit, schedule, options.laneCount);
    }

    return {
      ok: true,
      runId,
      scenario: canonical,
    };
  }

  stopDemo(runId?: string): DemoStopResponse {
    const targets = runId ? [runId] : [...this.activeDemos.keys()];
    const stoppedRunIds: string[] = [];

    for (const id of targets) {
      const state = this.activeDemos.get(id);
      if (!state) {
        continue;
      }
      this.cancelTimers(state);
      this.activeDemos.delete(id);
      stoppedRunIds.push(id);

      const current = this.store.getRun(id);
      if (current && current.finishedAt === null) {
        this.store.abortRun(id, 'Demo run stopped by user');
      }
    }

    return {
      ok: true,
      stoppedRunIds,
    };
  }

  stopAll(): void {
    for (const state of this.activeDemos.values()) {
      this.cancelTimers(state);
    }
    this.activeDemos.clear();
  }

  private cancelTimers(state: ActiveDemoRun): void {
    state.stopped = true;
    for (const timer of state.timers) {
      clearTimeout(timer);
    }
    state.timers.clear();
  }

  private runParallelShowcaseScenario(
    state: ActiveDemoRun,
    emit: DemoEmitFn,
    schedule: (delayMs: number, fn: () => void) => void,
    requestedLanes?: number,
  ): void {
    const allLanes = ['L1-unit', 'L2-api', 'L2-worker', 'L3-e2e-a', 'L3-e2e-b', 'L4-perf'];
    const laneCount = Math.max(2, Math.min(allLanes.length, Math.round(requestedLanes ?? 6)));
    const lanes = allLanes.slice(0, laneCount);
    const pickLane = (idx: number) => lanes[idx % lanes.length] ?? 'L1-unit';

    const suites = [
      { id: 'unit/pricing-engine.test.ts', name: 'pricing-engine.test.ts', lane: pickLane(0), fw: 'vitest', dur: 2200 },
      { id: 'unit/tax-calculator.test.ts', name: 'tax-calculator.test.ts', lane: pickLane(0), fw: 'vitest', dur: 1900 },
      { id: 'api/orders-crud.spec.ts', name: 'orders-crud.spec.ts', lane: pickLane(1), fw: 'vitest', dur: 3200 },
      { id: 'api/billing-webhook.spec.ts', name: 'billing-webhook.spec.ts', lane: pickLane(1), fw: 'vitest', dur: 3800, fails: true },
      { id: 'worker/invoice-queue.spec.ts', name: 'invoice-queue.spec.ts', lane: pickLane(2), fw: 'jest', dur: 3600 },
      { id: 'worker/inventory-sync.spec.ts', name: 'inventory-sync.spec.ts', lane: pickLane(2), fw: 'jest', dur: 2800 },
      { id: 'e2e/cart-checkout.spec.ts', name: 'cart-checkout.spec.ts', lane: pickLane(3), fw: 'playwright', dur: 5200 },
      { id: 'e2e/checkout-retry.spec.ts', name: 'checkout-retry.spec.ts', lane: pickLane(4), fw: 'playwright', dur: 7400, stallRecover: true },
      { id: 'perf/search-latency.spec.ts', name: 'search-latency.spec.ts', lane: pickLane(5), fw: 'vitest', dur: 4600 },
      { id: 'perf/checkout-p95.spec.ts', name: 'checkout-p95.spec.ts', lane: pickLane(5), fw: 'vitest', dur: 3400 },
    ];

    emit({
      type: 'run_started',
      phase: 'starting',
      framework: 'vitest',
      detail: 'Acquiring local test lock and parallel worker budget',
      command: ['npx', 'testdometer', 'run', '--parallel', String(laneCount)],
      host: os.hostname(),
      branch: 'feat/parallel-checkout',
      gitSha: 'a84c91f2e013',
      resourceBudget: {
        cpuLimit: 8,
        memoryMiB: 16384,
        workers: laneCount,
        parallelLanes: laneCount,
        mode: 'shared',
      },
    });

    schedule(600, () => {
      emit({
        type: 'phase_changed',
        phase: 'preparing',
        detail: 'Warming Postgres + Redis fixtures and syncing test schema',
        phaseIndex: 2,
        phaseTotal: 5,
      });
      emit({
        type: 'log_chunk',
        stream: 'system',
        lines: [
          '[env] Warm container pool ready (postgres:16, redis:7)',
          '[env] Applied 0 pending migrations in 180ms',
        ],
      });
    });

    schedule(1400, () => {
      emit({
        type: 'plan_ready',
        total: suites.length,
        estimatedTotalMs: 11500,
        lanes,
        scope: 'L1+L2+L3+L4 parallel matrix',
      });
      emit({
        type: 'phase_changed',
        phase: 'running',
        detail: `Executing ${suites.length} suites across ${lanes.length} parallel lanes`,
        phaseIndex: 3,
        phaseTotal: 5,
      });

      // Kick off wave 1 (6 parallel suites)
      const wave1 = [suites[0]!, suites[2]!, suites[4]!, suites[6]!, suites[7]!, suites[8]!];
      for (const s of wave1) {
        emit({
          type: 'suite_started',
          suiteId: s.id,
          suiteName: s.name,
          lane: s.lane,
          worker: `worker-${lanes.indexOf(s.lane) + 1}`,
          framework: s.fw,
          expectedDurationMs: s.dur,
          stallWarnSec: 45,
          stallTimeoutSec: 90,
          detail: `Starting ${s.name}`,
        });
      }
    });

    schedule(2600, () => {
      emit({
        type: 'suite_progress',
        suiteId: suites[0]!.id,
        lane: suites[0]!.lane,
        progress: 65,
        durationMs: 1200,
        detail: '18/28 assertions verified',
        logLine: 'PASS pricing-engine: tiered volume discount (14ms)',
      });
      emit({
        type: 'host_metrics',
        metrics: {
          recordedAt: new Date().toISOString(),
          cpuUsagePct: 62.4,
          memoryUsedMiB: 9840,
          memoryTotalMiB: 32768,
          loadAvg1m: 4.12,
          dockerRunning: true,
          dockerContainers: 3,
        },
      });
    });

    // Suite 0 finishes, wave 2 starts on L1-unit
    schedule(3600, () => {
      emit({
        type: 'suite_finished',
        suiteId: suites[0]!.id,
        suiteName: suites[0]!.name,
        lane: suites[0]!.lane,
        status: 'passed',
        durationMs: 2210,
      });
      emit({
        type: 'suite_started',
        suiteId: suites[1]!.id,
        suiteName: suites[1]!.name,
        lane: suites[1]!.lane,
        worker: 'worker-1',
        framework: suites[1]!.fw,
        expectedDurationMs: suites[1]!.dur,
        stallWarnSec: 45,
        stallTimeoutSec: 90,
      });
    });

    // Suite 2 finishes, failing suite 3 starts on L2-api
    schedule(4400, () => {
      emit({
        type: 'suite_finished',
        suiteId: suites[2]!.id,
        suiteName: suites[2]!.name,
        lane: suites[2]!.lane,
        status: 'passed',
        durationMs: 3010,
      });
      emit({
        type: 'suite_started',
        suiteId: suites[3]!.id,
        suiteName: suites[3]!.name,
        lane: suites[3]!.lane,
        worker: 'worker-2',
        framework: suites[3]!.fw,
        expectedDurationMs: suites[3]!.dur,
        stallWarnSec: 45,
        stallTimeoutSec: 90,
      });
    });

    // Stall warning on L3-e2e-b checkout-retry.spec.ts!
    schedule(5200, () => {
      emit({
        type: 'suite_stall_warning',
        suiteId: suites[7]!.id,
        suiteName: suites[7]!.name,
        lane: suites[7]!.lane,
        idleSec: 48,
        durationMs: 3800,
        stallWarnSec: 45,
        stallTimeoutSec: 90,
        message: 'checkout-retry.spec.ts silent for 48s waiting on payment webhook callback',
        logTail: [
          '[playwright] Navigating to /checkout/confirm',
          '[playwright] POST /api/webhooks/stripe -> waiting for 200 OK',
          '[watchdog] No stdout/stderr activity for 48s (warn threshold 45s)',
        ],
        processSnapshot: 'PID 41822 chromium-headless (CPU 1.2%, MEM 218MB) -> waiting on socket',
      });
      emit({
        type: 'suite_finished',
        suiteId: suites[4]!.id,
        suiteName: suites[4]!.name,
        lane: suites[4]!.lane,
        status: 'passed',
        durationMs: 3780,
      });
      emit({
        type: 'suite_started',
        suiteId: suites[5]!.id,
        suiteName: suites[5]!.name,
        lane: suites[5]!.lane,
        worker: 'worker-3',
        framework: suites[5]!.fw,
        expectedDurationMs: suites[5]!.dur,
      });
    });

    // Mid-run realistic failure on billing-webhook.spec.ts -> First-Failure Triage Drawer lights up!
    schedule(6000, () => {
      emit({
        type: 'log_chunk',
        stream: 'stderr',
        suiteId: suites[3]!.id,
        lane: suites[3]!.lane,
        lines: [
          'FAIL api/billing-webhook.spec.ts > handles duplicate idempotency key',
          'AssertionError: expected 200 to deeply equal 409',
          '  at src/billing/webhook.handler.ts:142:18',
        ],
      });
      emit({
        type: 'suite_failed',
        suiteId: suites[3]!.id,
        suiteName: suites[3]!.name,
        testName: 'handles duplicate idempotency key without double-charging',
        lane: suites[3]!.lane,
        status: 'FAIL',
        isFirstFailure: true,
        filePath: 'tests/api/billing-webhook.spec.ts:89',
        rerunCommand: 'npx vitest run tests/api/billing-webhook.spec.ts -t "duplicate idempotency"',
        message: 'AssertionError: expected HTTP status 200 (idempotent replay), received 409 Conflict',
        stack: [
          'AssertionError: expected 409 to be 200',
          '    at tests/api/billing-webhook.spec.ts:89:24',
          '    at processTicksAndRejections (node:internal/process/task_queues:105:5)',
        ].join('\n'),
        logTail: [
          '[api] POST /webhooks/billing idempotency-key=evt_demo_991 -> 200 OK (12ms)',
          '[api] POST /webhooks/billing idempotency-key=evt_demo_991 -> 409 Conflict (4ms)',
          '[db] UNIQUE constraint violation on billing_events.external_id',
          'AssertionError: expected 409 to be 200',
        ],
      });
      emit({
        type: 'suite_finished',
        suiteId: suites[3]!.id,
        suiteName: suites[3]!.name,
        lane: suites[3]!.lane,
        status: 'failed',
        durationMs: 1620,
        reason: 'Idempotent webhook replay returned 409 Conflict instead of 200',
        filePath: 'tests/api/billing-webhook.spec.ts:89',
        rerunCommand: 'npx vitest run tests/api/billing-webhook.spec.ts -t "duplicate idempotency"',
      });
    });

    // Suite 1, 6, 8 complete; suite 9 starts; stalled suite 7 RECOVERS!
    schedule(7000, () => {
      emit({
        type: 'suite_finished',
        suiteId: suites[1]!.id,
        suiteName: suites[1]!.name,
        lane: suites[1]!.lane,
        status: 'passed',
        durationMs: 3350,
      });
      emit({
        type: 'suite_finished',
        suiteId: suites[6]!.id,
        suiteName: suites[6]!.name,
        lane: suites[6]!.lane,
        status: 'passed',
        durationMs: 5580,
      });
      emit({
        type: 'suite_finished',
        suiteId: suites[8]!.id,
        suiteName: suites[8]!.name,
        lane: suites[8]!.lane,
        status: 'passed',
        durationMs: 5490,
      });
      emit({
        type: 'suite_started',
        suiteId: suites[9]!.id,
        suiteName: suites[9]!.name,
        lane: suites[9]!.lane,
        worker: `worker-${lanes.length}`,
        framework: suites[9]!.fw,
        expectedDurationMs: suites[9]!.dur,
      });
      // Recovery of stalled suite 7
      emit({
        type: 'log_chunk',
        stream: 'stdout',
        suiteId: suites[7]!.id,
        lane: suites[7]!.lane,
        lines: ['[playwright] Retry attempt 2 succeeded: webhook callback settled in 49.1s'],
      });
      emit({
        type: 'suite_progress',
        suiteId: suites[7]!.id,
        lane: suites[7]!.lane,
        progress: 88,
        durationMs: 5600,
        detail: 'Recovered from stall warning; verifying receipt state',
      });
    });

    // Remaining suites finish -> cleaning
    schedule(8600, () => {
      emit({
        type: 'suite_finished',
        suiteId: suites[5]!.id,
        suiteName: suites[5]!.name,
        lane: suites[5]!.lane,
        status: 'passed',
        durationMs: 3390,
      });
      emit({
        type: 'suite_finished',
        suiteId: suites[7]!.id,
        suiteName: suites[7]!.name,
        lane: suites[7]!.lane,
        status: 'passed',
        durationMs: 7210,
      });
      emit({
        type: 'suite_finished',
        suiteId: suites[9]!.id,
        suiteName: suites[9]!.name,
        lane: suites[9]!.lane,
        status: 'passed',
        durationMs: 1620,
      });
      emit({
        type: 'phase_changed',
        phase: 'cleaning',
        detail: 'Flushing evidence bundle and resetting ephemeral database snapshots',
        phaseIndex: 4,
        phaseTotal: 5,
      });
    });

    // Enter warm idle_grace countdown (so operators see idle-grace bar & release button)
    const totalGraceSec = 300;
    schedule(9600, () => {
      emit({
        type: 'phase_changed',
        phase: 'idle_grace',
        detail: `Warm test stack held for reuse (${totalGraceSec}s remaining)`,
        phaseIndex: 5,
        phaseTotal: 5,
      });
      emit({
        type: 'idle_grace_tick',
        active: true,
        remainingSec: totalGraceSec,
        totalSec: totalGraceSec,
        expiresAt: new Date(Date.now() + totalGraceSec * 1000).toISOString(),
      });
    });

    // Countdown ticks (several realistic ticks, then settles cleanly if not released early)
    const ticks = [270, 240, 180, 120, 60, 0];
    ticks.forEach((remainingSec, idx) => {
      schedule(11600 + idx * 2000, () => {
        const current = this.store.getRun(state.runId);
        if (!current || current.phase !== 'idle_grace') {
          this.activeDemos.delete(state.runId);
          return;
        }
        emit({
          type: 'idle_grace_tick',
          active: remainingSec > 0,
          remainingSec,
          totalSec: totalGraceSec,
          expiresAt:
            remainingSec > 0
              ? new Date(Date.now() + remainingSec * 1000).toISOString()
              : undefined,
        });
        if (remainingSec === 0) {
          emit({
            type: 'run_finished',
            exitStatus: 1,
            phase: 'failed',
            detail: 'Completed with 1 failure (9 passed, 1 failed)',
          });
          this.activeDemos.delete(state.runId);
        }
      });
    });
  }

  private runHealthyFastScenario(
    state: ActiveDemoRun,
    emit: DemoEmitFn,
    schedule: (delayMs: number, fn: () => void) => void,
    requestedLanes?: number,
  ): void {
    const allLanes = ['L1-unit', 'L1-types', 'L2-integration', 'L3-smoke'];
    const laneCount = Math.max(2, Math.min(allLanes.length, Math.round(requestedLanes ?? 4)));
    const lanes = allLanes.slice(0, laneCount);
    const pickLane = (idx: number) => lanes[idx % lanes.length] ?? 'L1-unit';

    const suites = [
      { id: 'unit/auth-token.test.ts', name: 'auth-token.test.ts', lane: pickLane(0), fw: 'vitest', dur: 1100 },
      { id: 'types/schema-contract.test.ts', name: 'schema-contract.test.ts', lane: pickLane(1), fw: 'vitest', dur: 1300 },
      { id: 'integration/session-store.spec.ts', name: 'session-store.spec.ts', lane: pickLane(2), fw: 'vitest', dur: 1900 },
      { id: 'smoke/dashboard-load.spec.ts', name: 'dashboard-load.spec.ts', lane: pickLane(3), fw: 'playwright', dur: 2200 },
    ];

    emit({
      type: 'run_started',
      phase: 'starting',
      framework: 'vitest',
      detail: 'Starting fast green sprint',
      command: ['npx', 'vitest', 'run', '--reporter=testdometer'],
      host: os.hostname(),
      branch: 'main',
      gitSha: '7d14e2b88c01',
      resourceBudget: {
        cpuLimit: 4,
        memoryMiB: 8192,
        workers: laneCount,
        parallelLanes: laneCount,
        mode: 'shared',
      },
    });

    schedule(400, () => {
      emit({
        type: 'phase_changed',
        phase: 'preparing',
        detail: 'Preparing in-memory fixtures',
        phaseIndex: 2,
        phaseTotal: 4,
      });
    });

    schedule(900, () => {
      emit({
        type: 'plan_ready',
        total: suites.length,
        estimatedTotalMs: 3200,
        lanes,
      });
      emit({
        type: 'phase_changed',
        phase: 'running',
        detail: `Running ${suites.length} green sprint suites`,
        phaseIndex: 3,
        phaseTotal: 4,
      });
      for (const s of suites) {
        emit({
          type: 'suite_started',
          suiteId: s.id,
          suiteName: s.name,
          lane: s.lane,
          framework: s.fw,
          expectedDurationMs: s.dur,
          stallWarnSec: 30,
          stallTimeoutSec: 60,
        });
      }
    });

    suites.forEach((s, idx) => {
      schedule(1600 + idx * 450, () => {
        emit({
          type: 'suite_progress',
          suiteId: s.id,
          lane: s.lane,
          progress: 70,
          durationMs: Math.round(s.dur * 0.7),
          detail: 'All assertions passing',
        });
      });
      schedule(2200 + idx * 500, () => {
        emit({
          type: 'suite_finished',
          suiteId: s.id,
          suiteName: s.name,
          lane: s.lane,
          status: 'passed',
          durationMs: s.dur,
        });
      });
    });

    schedule(4300, () => {
      emit({
        type: 'phase_changed',
        phase: 'cleaning',
        detail: 'Collecting summary metrics',
        phaseIndex: 4,
        phaseTotal: 4,
      });
    });

    schedule(4800, () => {
      emit({
        type: 'run_finished',
        exitStatus: 0,
        phase: 'passed',
        detail: `All ${suites.length} suites passed`,
      });
      this.activeDemos.delete(state.runId);
    });
  }

  private runStallAbortScenario(
    state: ActiveDemoRun,
    emit: DemoEmitFn,
    schedule: (delayMs: number, fn: () => void) => void,
  ): void {
    const lanes = ['L1-unit', 'L3-e2e-a'];

    emit({
      type: 'run_started',
      phase: 'starting',
      framework: 'playwright',
      detail: 'Starting stall watchdog demonstration',
      command: ['npx', 'playwright', 'test', '--workers=2'],
      host: os.hostname(),
      branch: 'fix/deadlock-watchdog',
      gitSha: 'c42009ab4e77',
      resourceBudget: {
        cpuLimit: 4,
        memoryMiB: 8192,
        workers: 2,
        parallelLanes: 2,
        mode: 'exclusive',
      },
    });

    schedule(500, () => {
      emit({
        type: 'plan_ready',
        total: 2,
        estimatedTotalMs: 5000,
        lanes,
      });
      emit({
        type: 'suite_started',
        suiteId: 'unit/health.test.ts',
        suiteName: 'health.test.ts',
        lane: lanes[0]!,
        framework: 'vitest',
        expectedDurationMs: 1200,
        stallWarnSec: 30,
        stallTimeoutSec: 60,
      });
      emit({
        type: 'suite_started',
        suiteId: 'e2e/deadlocked-modal.spec.ts',
        suiteName: 'deadlocked-modal.spec.ts',
        lane: lanes[1]!,
        framework: 'playwright',
        expectedDurationMs: 2500,
        stallWarnSec: 30,
        stallTimeoutSec: 60,
      });
    });

    schedule(1600, () => {
      emit({
        type: 'suite_finished',
        suiteId: 'unit/health.test.ts',
        suiteName: 'health.test.ts',
        lane: lanes[0]!,
        status: 'passed',
        durationMs: 1120,
      });
    });

    schedule(2400, () => {
      emit({
        type: 'suite_stall_warning',
        suiteId: 'e2e/deadlocked-modal.spec.ts',
        suiteName: 'deadlocked-modal.spec.ts',
        lane: lanes[1]!,
        idleSec: 34,
        durationMs: 3600,
        stallWarnSec: 30,
        stallTimeoutSec: 60,
        message: 'deadlocked-modal.spec.ts produced no output for 34s',
        logTail: [
          '[playwright] Waiting for selector [data-testid="payment-modal"]',
          '[watchdog] Silent for 34s (warn threshold 30s)',
        ],
        processSnapshot: 'PID 55109 node playwright (CPU 0.1%, sleeping on futex)',
      });
    });

    schedule(4200, () => {
      emit({
        type: 'suite_stalled',
        suiteId: 'e2e/deadlocked-modal.spec.ts',
        suiteName: 'deadlocked-modal.spec.ts',
        lane: lanes[1]!,
        idleSec: 62,
        durationMs: 6400,
        consecutiveStalls: 2,
        abortingRun: true,
        message: 'deadlocked-modal.spec.ts exceeded 60s stall timeout and was terminated',
        logTail: [
          '[playwright] Waiting for selector [data-testid="payment-modal"]',
          '[watchdog] Terminating stuck worker process group (SIGTERM -> SIGKILL)',
        ],
        processSnapshot: 'PID 55109 node playwright terminated by stall watchdog',
      });
    });

    schedule(4800, () => {
      emit({
        type: 'run_aborted',
        reason: 'stall_timeout',
        message: 'Run aborted automatically after stall timeout on e2e/deadlocked-modal.spec.ts',
        consecutiveStalls: 2,
        exitStatus: 124,
      });
      this.activeDemos.delete(state.runId);
    });
  }
}
