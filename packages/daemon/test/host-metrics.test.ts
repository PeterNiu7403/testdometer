import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeTestPressurePct,
  parseLinuxMemInfo,
  parseVmStatOutput,
  sampleMacOsMemory,
} from '../src/host-metrics.js';
import { TelemetryStore } from '../src/store.js';

const APPLE_SILICON_VM_STAT = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                                  6491234.',
  'Pages active:                                4669129.',
  'Pages inactive:                              4695649.',
  'Pages speculative:                             61326.',
  'Pages throttled:                                   0.',
  'Pages wired down:                             577726.',
  'Pages purgeable:                               49929.',
  '"Translation faults":                    23258999795.',
  'File-backed pages:                           4064565.',
  'Anonymous pages:                             5361539.',
  'Pages stored in compressor:                   398452.',
  'Pages occupied by compressor:                 206221.',
].join('\n');

test('parseVmStatOutput matches Activity Monitor memory breakdown for Apple Silicon and Intel page sizes', () => {
  const totalMemMiB = 262144; // 256 GiB
  const parsed = parseVmStatOutput(APPLE_SILICON_VM_STAT, totalMemMiB);
  assert.ok(parsed);
  assert.equal(parsed.pageSizeBytes, 16384);

  // Exact Activity Monitor math:
  // app = (5361539 - 49929) * 16384 / 1048576 = 82993.90625 -> 82994 MiB
  // wired = 577726 * 16384 / 1048576 = 9026.96875 -> 9027 MiB
  // compressed = 206221 * 16384 / 1048576 = 3222.203125 -> 3222 MiB
  // cached = (4064565 + 49929) * 16384 / 1048576 = 64288.96875 -> 64289 MiB
  // used = round(82993.90625 + 9026.96875 + 3222.203125) = 95243 MiB
  assert.equal(parsed.memoryAppMiB, 82994);
  assert.equal(parsed.memoryWiredMiB, 9027);
  assert.equal(parsed.memoryCompressedMiB, 3222);
  assert.equal(parsed.memoryCachedMiB, 64289);
  assert.equal(parsed.memoryUsedMiB, 95243);
  assert.equal(parsed.memoryAvailableMiB, totalMemMiB - 95243);

  // Intel 4096-byte page size
  const intelVmStat = [
    'Mach Virtual Memory Statistics: (page size of 4096 bytes)',
    'Pages wired down: 524288.',
    'Pages purgeable: 262144.',
    'File-backed pages: 1048576.',
    'Anonymous pages: 1572864.',
    'Pages occupied by compressor: 262144.',
  ].join('\n');
  const intel = parseVmStatOutput(intelVmStat, 16384);
  assert.ok(intel);
  assert.equal(intel.pageSizeBytes, 4096);
  assert.equal(intel.memoryAppMiB, 5120); // (1572864 - 262144) / 256
  assert.equal(intel.memoryWiredMiB, 2048); // 524288 / 256
  assert.equal(intel.memoryCompressedMiB, 1024); // 262144 / 256
  assert.equal(intel.memoryCachedMiB, 5120); // (1048576 + 262144) / 256
  assert.equal(intel.memoryUsedMiB, 8192);
  assert.equal(intel.memoryAvailableMiB, 8192);

  // Malformed / empty inputs return null cleanly
  assert.equal(parseVmStatOutput(''), null);
  assert.equal(parseVmStatOutput('not vm_stat output'), null);
});

test('parseLinuxMemInfo reads MemAvailable accurately so reclaimable page cache is not counted as used RAM', () => {
  const sampleMemInfo = [
    'MemTotal:       16777216 kB',
    'MemFree:         1048576 kB',
    'MemAvailable:   10485760 kB',
    'Buffers:          524288 kB',
    'Cached:          8388608 kB',
  ].join('\n');

  const parsed = parseLinuxMemInfo(sampleMemInfo);
  assert.ok(parsed);
  assert.equal(parsed.memoryTotalMiB, 16384);
  assert.equal(parsed.memoryAvailableMiB, 10240);
  assert.equal(parsed.memoryUsedMiB, 6144);
  assert.equal(parseLinuxMemInfo('MemTotal: 16384 kB\nMemFree: 4096 kB\n'), null);
});

test('sampleMacOsMemory runs real vm_stat on darwin and handles command failures gracefully', async () => {
  const failed = await sampleMacOsMemory(16384, async () => {
    throw new Error('vm_stat unavailable');
  });
  assert.equal(failed, null);

  if (process.platform === 'darwin') {
    const totalMemMiB = Math.round(os.totalmem() / (1024 * 1024));
    const live = await sampleMacOsMemory(totalMemMiB);
    assert.ok(live, 'Expected live vm_stat to parse on darwin');
    assert.ok(live.memoryUsedMiB > 0 && live.memoryUsedMiB <= totalMemMiB);
    assert.ok(live.memoryAppMiB > 0);
    assert.ok(live.memoryWiredMiB > 0);
    assert.equal(live.memoryAvailableMiB, Math.max(0, totalMemMiB - live.memoryUsedMiB));
  }
});

test('computeTestPressurePct scales concurrency against host cpuCores across 36-core and 12-core hosts', () => {
  const idleCalm = computeTestPressurePct({
    activeRuns: 0,
    activeLanes: 0,
    hostCpuPct: 12,
    memoryUsedPct: 40,
    cpuCores: 36,
  });
  assert.ok(idleCalm >= 2 && idleCalm <= 6, `Expected calm idle pressure 2..6%, got ${idleCalm}`);

  const idleBusyHost = computeTestPressurePct({
    activeRuns: 0,
    activeLanes: 0,
    hostCpuPct: 95,
    memoryUsedPct: 90,
    cpuCores: 36,
  });
  assert.ok(idleBusyHost <= 15, `Expected idle test pressure capped at 15, got ${idleBusyHost}`);

  // 36-core Mac Studio: 1 single light test (even when totalBudgetLanes=1!) must stay calm green (<= 12%)
  const singleLight36 = computeTestPressurePct({
    activeRuns: 1,
    activeLanes: 1,
    totalBudgetLanes: 1,
    testCpuPct: 1,
    hostCpuPct: 12,
    memoryUsedPct: 40,
    cpuCores: 36,
  });
  assert.ok(
    singleLight36 >= 5 && singleLight36 <= 12,
    `Expected 1/36 light test pressure in 5..12%, got ${singleLight36}`,
  );

  // 36-core: 1 single light test stays calm even when unrelated host CPU is busy (60%)
  const singleLightBusyHost36 = computeTestPressurePct({
    activeRuns: 1,
    activeLanes: 1,
    totalBudgetLanes: 1,
    testCpuPct: 1,
    hostCpuPct: 60,
    memoryUsedPct: 40,
    cpuCores: 36,
  });
  assert.ok(
    singleLightBusyHost36 <= 15,
    `Expected 1/36 light test on busy host to stay <= 15%, got ${singleLightBusyHost36}`,
  );

  // 36-core: 6-lane demo stays well below half scale
  const demo6of36 = computeTestPressurePct({
    activeRuns: 1,
    activeLanes: 6,
    totalBudgetLanes: 6,
    hostCpuPct: 35,
    memoryUsedPct: 40,
    cpuCores: 36,
  });
  assert.ok(demo6of36 > singleLight36 && demo6of36 <= 35, `Expected 6/36 demo pressure <= 35%, got ${demo6of36}`);

  // 36-core: 18/36 workers + moderate CPU -> MODERATE (45..60%)
  const halfLoad36 = computeTestPressurePct({
    activeRuns: 1,
    activeLanes: 18,
    testCpuPct: 1600,
    hostCpuPct: 52,
    memoryUsedPct: 55,
    cpuCores: 36,
  });
  assert.ok(
    halfLoad36 >= 45 && halfLoad36 <= 60,
    `Expected 18/36 moderate load in 45..60%, got ${halfLoad36}`,
  );

  // 36-core: 36/36 workers + 90%+ CPU -> CRITICAL (92..100%)
  const fullLoad36 = computeTestPressurePct({
    activeRuns: 2,
    activeLanes: 36,
    testCpuPct: 3200,
    hostCpuPct: 92,
    memoryUsedPct: 85,
    cpuCores: 36,
  });
  assert.ok(
    fullLoad36 >= 92 && fullLoad36 <= 100,
    `Expected 36/36 critical saturation in 92..100%, got ${fullLoad36}`,
  );

  // Proportional scaling on a 12-core machine: 1/12, 6/12, 12/12
  const light12 = computeTestPressurePct({
    activeRuns: 1,
    activeLanes: 1,
    totalBudgetLanes: 1,
    testCpuPct: 10,
    hostCpuPct: 15,
    memoryUsedPct: 40,
    cpuCores: 12,
  });
  const half12 = computeTestPressurePct({
    activeRuns: 1,
    activeLanes: 6,
    testCpuPct: 540,
    hostCpuPct: 52,
    memoryUsedPct: 55,
    cpuCores: 12,
  });
  const full12 = computeTestPressurePct({
    activeRuns: 2,
    activeLanes: 12,
    testCpuPct: 1080,
    hostCpuPct: 92,
    memoryUsedPct: 85,
    cpuCores: 12,
  });

  assert.ok(light12 > singleLight36, `Expected 1/12 (${light12}) > 1/36 (${singleLight36})`);
  assert.ok(light12 <= 15, `Expected 1/12 light load <= 15%, got ${light12}`);
  assert.ok(half12 >= 45 && half12 <= 60, `Expected 6/12 moderate load in 45..60%, got ${half12}`);
  assert.ok(full12 >= 92 && full12 <= 100, `Expected 12/12 full saturation in 92..100%, got ${full12}`);
  assert.ok(
    Math.abs(half12 - halfLoad36) <= 3,
    `Expected 50% core ratio to scale proportionally: 6/12=${half12}, 18/36=${halfLoad36}`,
  );

  // trackedWorkerCount contributes when activeLanes lags behind observed OS worker count
  const trackedWorkersPressure = computeTestPressurePct({
    activeRuns: 1,
    activeLanes: 1,
    trackedWorkerCount: 18,
    testCpuPct: 1600,
    hostCpuPct: 52,
    memoryUsedPct: 55,
    cpuCores: 36,
  });
  assert.equal(trackedWorkersPressure, halfLoad36);
});

test('TelemetryStore integrates Activity-Monitor memory breakdown and live cpuCores-scaled testPressurePct', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-host-metrics-'));
  const historyPath = path.join(tmpDir, 'history.jsonl');

  let cpuTick = 0;
  const store = new TelemetryStore({
    historyPath,
    enableBackgroundRefresh: false,
    cpuSampler: () => {
      cpuTick += 1;
      // Steady deterministic 12% host CPU (12 busy / 88 idle per tick)
      return { idle: cpuTick * 880, total: cpuTick * 1000 };
    },
    memorySampler: async (totalMemMiB) => parseVmStatOutput(APPLE_SILICON_VM_STAT, totalMemMiB),
  });

  try {
    await store.init();
    const initial = store.getHostHealth();
    assert.equal(initial.memoryAppMiB, 82994);
    assert.equal(initial.memoryWiredMiB, 9027);
    assert.equal(initial.memoryCompressedMiB, 3222);
    assert.equal(initial.memoryCachedMiB, 64289);
    assert.equal(initial.memoryUsedMiB, Math.min(initial.memoryTotalMiB, 95243));
    assert.equal(initial.memoryAvailableMiB, Math.max(0, initial.memoryTotalMiB - initial.memoryUsedMiB!));
    assert.ok((initial.testPressurePct ?? 100) <= 15);

    const cores = Math.max(1, initial.cpuCores);
    const now = new Date().toISOString();

    // 1 single light test with budget=1 stays calm on multi-core hosts
    store.ingestEvent({
      type: 'run_started',
      at: now,
      runId: 'pressure-run-light',
      project: 'load-app',
      source: 'process-watcher',
      framework: 'vitest',
      phase: 'running',
      resourceBudget: { workers: 1, parallelLanes: 1, mode: 'shared' },
    });
    store.ingestEvent({
      type: 'suite_started',
      at: now,
      runId: 'pressure-run-light',
      project: 'load-app',
      source: 'process-watcher',
      framework: 'vitest',
      suiteId: 'vitest:worker-1',
      lane: 'worker-1',
    });
    store.setTrackedTestResources({ testCpuPct: 1, testMemoryMiB: 64, trackedWorkerCount: 1 });
    const lightState = store.getHostHealth();
    if (cores >= 8) {
      assert.ok(
        (lightState.testPressurePct ?? 100) <= 15,
        `Expected 1/${cores} light run to stay calm (<= 15%), got ${lightState.testPressurePct}`,
      );
    }

    // Scale up to 50% host cores with matching CPU footprint -> pressure climbs sharply
    const halfWorkers = Math.max(2, Math.round(cores / 2));
    for (let i = 2; i <= halfWorkers; i += 1) {
      store.ingestEvent({
        type: 'suite_started',
        at: now,
        runId: 'pressure-run-light',
        project: 'load-app',
        source: 'process-watcher',
        framework: 'vitest',
        suiteId: `vitest:worker-${i}`,
        lane: `worker-${i}`,
      });
    }
    const heavyCpu = Math.round(cores * 55 * 10) / 10;
    store.setTrackedTestResources({
      testCpuPct: heavyCpu,
      testMemoryMiB: 512,
      trackedWorkerCount: halfWorkers,
    });

    const underLoad = store.getHostHealth();
    assert.equal(underLoad.testCpuPct, heavyCpu);
    assert.equal(underLoad.testMemoryMiB, 512);
    assert.ok(
      (underLoad.testPressurePct ?? 0) > (initial.testPressurePct ?? 0) + 25,
      `Expected testPressurePct to climb sharply under ${halfWorkers}/${cores}-worker load: initial=${initial.testPressurePct}, underLoad=${underLoad.testPressurePct}`,
    );

    // Finish run + reset tracked resources -> pressure drops back to calm idle
    store.ingestEvent({
      type: 'run_finished',
      at: new Date().toISOString(),
      runId: 'pressure-run-light',
      project: 'load-app',
      source: 'process-watcher',
      framework: 'vitest',
      exitStatus: 0,
      phase: 'passed',
    });
    store.setTrackedTestResources({ testCpuPct: 0, testMemoryMiB: 0, trackedWorkerCount: 0 });
    const afterFinish = store.getHostHealth();
    assert.ok((afterFinish.testPressurePct ?? 100) <= 15);
  } finally {
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
