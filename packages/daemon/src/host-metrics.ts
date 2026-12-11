import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const BYTES_PER_MIB = 1024 * 1024;
const VM_STAT_TIMEOUT_MS = 1500;

export interface ParsedVmStatMemory {
  pageSizeBytes: number;
  memoryAppMiB: number;
  memoryWiredMiB: number;
  memoryCompressedMiB: number;
  memoryCachedMiB: number;
  memoryUsedMiB: number;
  memoryAvailableMiB: number;
}

export interface ParsedLinuxMemory {
  memoryTotalMiB: number;
  memoryUsedMiB: number;
  memoryAvailableMiB: number;
}

export interface TestPressureInput {
  activeRuns: number;
  activeLanes: number;
  trackedWorkerCount?: number;
  /** @deprecated Concurrency saturation always scales strictly against host cpuCores. */
  totalBudgetLanes?: number;
  testCpuPct?: number;
  hostCpuPct?: number;
  memoryUsedPct?: number;
  cpuCores?: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function parseVmStatOutput(
  stdout: string,
  totalMemMiB?: number,
): ParsedVmStatMemory | null {
  if (!stdout || !stdout.trim()) {
    return null;
  }

  let pageSizeBytes = 4096;
  const headerMatch = stdout.match(/page size of\s+(\d+)\s+bytes/i);
  if (headerMatch && headerMatch[1]) {
    const parsedSize = Number.parseInt(headerMatch[1], 10);
    if (Number.isInteger(parsedSize) && parsedSize > 0) {
      pageSizeBytes = parsedSize;
    }
  }

  const counters = new Map<string, number>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = rawLine.match(/^\s*"?([^":]+)"?\s*:\s*(\d+)\.?\s*$/);
    if (!match) {
      continue;
    }
    const key = match[1]!.trim().toLowerCase();
    const val = Number.parseInt(match[2]!, 10);
    if (Number.isFinite(val) && val >= 0) {
      counters.set(key, val);
    }
  }

  const anonymousPages = counters.get('anonymous pages');
  const wiredPages = counters.get('pages wired down');
  if (anonymousPages === undefined || wiredPages === undefined) {
    return null;
  }

  const purgeablePages = counters.get('pages purgeable') ?? 0;
  const compressorPages = counters.get('pages occupied by compressor') ?? 0;
  const fileBackedPages = counters.get('file-backed pages') ?? 0;

  // Activity Monitor exact formula:
  // App Memory = (Anonymous - Purgeable) * pageSize
  // Wired Memory = Wired * pageSize
  // Compressed = Pages occupied by compressor * pageSize
  // Cached Files = (File-backed + Purgeable) * pageSize
  // Memory Used = App + Wired + Compressed
  const appMiB = Math.max(0, ((anonymousPages - purgeablePages) * pageSizeBytes) / BYTES_PER_MIB);
  const wiredMiB = Math.max(0, (wiredPages * pageSizeBytes) / BYTES_PER_MIB);
  const compressedMiB = Math.max(0, (compressorPages * pageSizeBytes) / BYTES_PER_MIB);
  const cachedMiB = Math.max(0, ((fileBackedPages + purgeablePages) * pageSizeBytes) / BYTES_PER_MIB);

  const rawUsedMiB = Math.round(appMiB + wiredMiB + compressedMiB);
  const hasTotal = typeof totalMemMiB === 'number' && Number.isFinite(totalMemMiB) && totalMemMiB > 0;
  const normalizedTotal = hasTotal ? Math.round(totalMemMiB) : 0;
  const memoryUsedMiB = hasTotal ? clamp(rawUsedMiB, 0, normalizedTotal) : Math.max(0, rawUsedMiB);
  const memoryAvailableMiB = hasTotal ? Math.max(0, normalizedTotal - memoryUsedMiB) : 0;

  return {
    pageSizeBytes,
    memoryAppMiB: Math.round(appMiB),
    memoryWiredMiB: Math.round(wiredMiB),
    memoryCompressedMiB: Math.round(compressedMiB),
    memoryCachedMiB: Math.round(cachedMiB),
    memoryUsedMiB,
    memoryAvailableMiB,
  };
}

export async function sampleMacOsMemory(
  totalMemMiB: number,
  execVmStat?: () => Promise<string>,
): Promise<ParsedVmStatMemory | null> {
  if (!execVmStat && process.platform !== 'darwin') {
    return null;
  }
  try {
    const stdout = execVmStat
      ? await execVmStat()
      : (
          await execFileAsync('vm_stat', [], {
            timeout: VM_STAT_TIMEOUT_MS,
            killSignal: 'SIGKILL',
            maxBuffer: 256 * 1024,
          })
        ).stdout;
    return parseVmStatOutput(stdout, totalMemMiB);
  } catch {
    return null;
  }
}

export function parseLinuxMemInfo(
  raw: string,
  fallbackTotalMemMiB?: number,
): ParsedLinuxMemory | null {
  if (!raw || !raw.trim()) {
    return null;
  }
  const valuesKiB = new Map<string, number>();
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9_()]+):\s*(\d+)\s*(?:kB)?\s*$/i);
    if (!match) {
      continue;
    }
    const val = Number.parseInt(match[2]!, 10);
    if (Number.isFinite(val) && val >= 0) {
      valuesKiB.set(match[1]!.toLowerCase(), val);
    }
  }
  const memAvailableKiB = valuesKiB.get('memavailable');
  if (memAvailableKiB === undefined) {
    return null;
  }
  const memTotalKiB = valuesKiB.get('memtotal');
  const memoryTotalMiB =
    memTotalKiB !== undefined && memTotalKiB > 0
      ? Math.round(memTotalKiB / 1024)
      : typeof fallbackTotalMemMiB === 'number' &&
          Number.isFinite(fallbackTotalMemMiB) &&
          fallbackTotalMemMiB > 0
        ? Math.round(fallbackTotalMemMiB)
        : 0;
  if (memoryTotalMiB <= 0) {
    return null;
  }
  const memoryAvailableMiB = clamp(Math.round(memAvailableKiB / 1024), 0, memoryTotalMiB);
  const memoryUsedMiB = Math.max(0, memoryTotalMiB - memoryAvailableMiB);
  return {
    memoryTotalMiB,
    memoryUsedMiB,
    memoryAvailableMiB,
  };
}

export function sampleLinuxMemInfoSync(fallbackTotalMemMiB?: number): ParsedLinuxMemory | null {
  if (process.platform !== 'linux') {
    return null;
  }
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    return parseLinuxMemInfo(raw, fallbackTotalMemMiB);
  } catch {
    return null;
  }
}

export function computeTestPressurePct(input: TestPressureInput): number {
  const activeRuns = Math.max(0, Number.isFinite(input.activeRuns) ? input.activeRuns : 0);
  const activeLanes = Math.max(0, Number.isFinite(input.activeLanes) ? input.activeLanes : 0);
  const trackedWorkers =
    typeof input.trackedWorkerCount === 'number' && Number.isFinite(input.trackedWorkerCount)
      ? Math.max(0, input.trackedWorkerCount)
      : 0;
  const activeWorkers = Math.max(activeLanes, trackedWorkers);
  const cores = Math.max(
    1,
    typeof input.cpuCores === 'number' && Number.isFinite(input.cpuCores) && input.cpuCores > 0
      ? input.cpuCores
      : 8,
  );
  const hostCpu = clamp(
    typeof input.hostCpuPct === 'number' && Number.isFinite(input.hostCpuPct) ? input.hostCpuPct : 0,
    0,
    100,
  );
  const memPct = clamp(
    typeof input.memoryUsedPct === 'number' && Number.isFinite(input.memoryUsedPct)
      ? input.memoryUsedPct
      : 0,
    0,
    100,
  );
  const hasTestCpu =
    typeof input.testCpuPct === 'number' && Number.isFinite(input.testCpuPct) && input.testCpuPct > 0;
  const testCpu = hasTestCpu ? Math.max(0, input.testCpuPct!) : 0;

  // Idle state: keep pressure low (0..15) so the VU meter rests calmly in green
  if (activeRuns === 0 && activeWorkers === 0 && testCpu === 0) {
    const idleScore = hostCpu * 0.1 + Math.max(0, memPct - 30) * 0.12;
    return Math.round(clamp(idleScore, 0, 15));
  }

  // 1. Concurrency saturation strictly scaled against host CPU core count (0..100)
  const concurrencyRatio = clamp(activeWorkers / cores, 0, 1);
  const concurrencyPct = concurrencyRatio * 100;

  // 2. Test CPU intensity normalized against total host CPU capacity (cores * 100%)
  const testCpuNormPct = hasTestCpu ? clamp(testCpu / cores, 0, 100) : 0;
  const cpuSignal = hasTestCpu ? testCpuNormPct : Math.max(hostCpu, concurrencyPct * 0.85);

  // 3. Excess memory pressure above resting baseline (25%)
  const memSignal = clamp((memPct - 25) / 75, 0, 1) * 100;

  // 4. High-load saturation boost so full-core saturation reliably enters critical red (92..100)
  const saturationBoost =
    (concurrencyRatio >= 0.85 ? (concurrencyRatio - 0.85) * 40 : 0) +
    (hostCpu > 80 ? (hostCpu - 80) * 0.45 : 0) +
    (memPct > 80 ? (memPct - 80) * 0.4 : 0);

  const raw =
    0.45 * concurrencyPct +
    0.3 * cpuSignal +
    0.15 * hostCpu +
    0.1 * memSignal +
    saturationBoost;

  return Math.round(clamp(raw, 0, 100));
}
