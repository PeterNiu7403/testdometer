import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createEmptyRunSnapshot,
  isTerminalPhase,
  parseRunSnapshot,
  reduceRunSnapshot,
  type AbortRunResponse,
  type ClearRunsResponse,
  type ConnectedSource,
  type ConnectedSourceKind,
  type DaemonOverview,
  type DiscoveredTarget,
  type HostHealth,
  type OnboardedProject,
  type RunDetailResponse,
  type RunListResponse,
  type RunSnapshot,
  type ShellHookStatus,
  type StopIdleResponse,
  type StreamEnvelope,
  type TestEvent,
} from '@testdometer/protocol';
import { atomicWriteFile, DAEMON_VERSION } from './config.js';
import {
  computeTestPressurePct,
  sampleLinuxMemInfoSync,
  sampleMacOsMemory,
  type ParsedVmStatMemory,
} from './host-metrics.js';

const MAX_CONNECTED_SOURCES = 64;

export type StoreListener = (envelope: StreamEnvelope) => void;

export interface TrackedTestResources {
  testCpuPct: number;
  testMemoryMiB: number;
  trackedWorkerCount?: number;
}

export interface TelemetryStoreOptions {
  historyPath: string;
  maxHistoryRuns?: number;
  maxActiveRuns?: number;
  maxEventsPerRun?: number;
  healthRefreshMs?: number;
  enableBackgroundRefresh?: boolean;
  cpuSampler?: () => CpuSample;
  memorySampler?: (totalMemMiB: number) => Promise<ParsedVmStatMemory | null>;
}

export interface CpuSample {
  idle: number;
  total: number;
}

export function checkPidAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists but belongs to another user.
    return code === 'EPERM';
  }
}

export function sampleCpuTimes(cpus: readonly os.CpuInfo[] = os.cpus()): CpuSample {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
  }
  return { idle, total };
}

export function computeCpuUsagePct(prev: CpuSample, curr: CpuSample): number | null {
  const totalDelta = curr.total - prev.total;
  const idleDelta = curr.idle - prev.idle;
  if (!Number.isFinite(totalDelta) || !Number.isFinite(idleDelta) || totalDelta <= 0) {
    return null;
  }
  const busyRatio = Math.max(0, Math.min(1, (totalDelta - idleDelta) / totalDelta));
  return Math.round(busyRatio * 1000) / 10;
}

function inferSourceKind(source: string): ConnectedSourceKind {
  if (source === 'process-watcher' || source.startsWith('process-watcher:')) {
    return 'process-watcher';
  }
  if (source.startsWith('file_watch') || source === 'file-watcher') {
    return 'file_watch';
  }
  if (source === 'demo' || source.startsWith('demo:')) {
    return 'demo';
  }
  if (source === 'cli_wrap' || source.startsWith('cli_wrap:') || source === 'cli-wrap') {
    return 'cli_wrap';
  }
  if (source === 'mcp' || source.startsWith('mcp:')) {
    return 'mcp';
  }
  return 'http';
}

function compareNewestFirst(a: RunSnapshot, b: RunSnapshot): number {
  const aMs = Date.parse(a.updatedAt);
  const bMs = Date.parse(b.updatedAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  return b.updatedAt.localeCompare(a.updatedAt);
}

export class TelemetryStore {
  private readonly historyPath: string;
  private readonly maxHistoryRuns: number;
  private readonly maxActiveRuns: number;
  private readonly maxEventsPerRun: number;
  private readonly healthRefreshMs: number;
  private readonly enableBackgroundRefresh: boolean;
  private readonly cpuSampler: () => CpuSample;
  private readonly memorySampler: (totalMemMiB: number) => Promise<ParsedVmStatMemory | null>;

  private readonly runs = new Map<string, RunSnapshot>();
  private readonly runEvents = new Map<string, TestEvent[]>();
  private readonly sources = new Map<string, ConnectedSource>();
  private readonly listeners = new Set<StoreListener>();

  private discoveredTargets: DiscoveredTarget[] = [];
  private projects: OnboardedProject[] = [];
  private shellHook: ShellHookStatus | undefined;
  private hostHealth: HostHealth;
  private prevCpuSample: CpuSample;
  private cachedVmStat: ParsedVmStatMemory | null = null;
  private vmStatInFlight = false;
  private trackedTestResources: TrackedTestResources = {
    testCpuPct: 0,
    testMemoryMiB: 0,
    trackedWorkerCount: 0,
  };
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private persistedLinesCount = 0;
  private persistQueue: Promise<void> = Promise.resolve();
  private startedAtMs = Date.now();

  constructor(options: TelemetryStoreOptions) {
    this.historyPath = options.historyPath;
    this.maxHistoryRuns = options.maxHistoryRuns ?? 50;
    this.maxActiveRuns = options.maxActiveRuns ?? Math.max(this.maxHistoryRuns, 64);
    this.maxEventsPerRun = options.maxEventsPerRun ?? 500;
    this.healthRefreshMs = options.healthRefreshMs ?? 5000;
    this.enableBackgroundRefresh = options.enableBackgroundRefresh ?? true;
    this.cpuSampler = options.cpuSampler ?? sampleCpuTimes;
    this.memorySampler = options.memorySampler ?? sampleMacOsMemory;
    this.prevCpuSample = this.cpuSampler();
    this.hostHealth = this.collectHostHealth();
  }

  async init(): Promise<void> {
    await this.loadHistory();
    const vmStat = await this.refreshMacOsMemory();
    if (vmStat) {
      this.applyVmStatToHostHealth(vmStat);
    }
    if (this.enableBackgroundRefresh && !this.refreshTimer) {
      this.refreshTimer = setInterval(() => {
        this.refreshRuntimeState();
      }, this.healthRefreshMs);
      this.refreshTimer.unref();
    }
  }

  async close(): Promise<void> {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    await this.persistQueue;
  }

  getUptimeSec(): number {
    return Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000));
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(envelope: StreamEnvelope): void {
    for (const listener of this.listeners) {
      try {
        listener(envelope);
      } catch {
        // Never allow a slow or faulty subscriber to break state updates.
      }
    }
  }

  registerSource(input: {
    id: string;
    kind: ConnectedSourceKind;
    label: string;
    path?: string;
    active?: boolean;
  }): ConnectedSource {
    const now = new Date().toISOString();
    const existing = this.sources.get(input.id);
    const source: ConnectedSource = {
      id: input.id,
      kind: input.kind,
      label: input.label,
      path: input.path ?? existing?.path,
      connectedAt: existing?.connectedAt ?? now,
      lastSeenAt: now,
      active: input.active ?? true,
    };
    this.sources.set(input.id, source);
    this.pruneSourcesInMemory();
    return source;
  }

  private pruneSourcesInMemory(): void {
    if (this.sources.size <= MAX_CONNECTED_SOURCES) {
      return;
    }
    const ordered = [...this.sources.values()].sort((a, b) => {
      if (a.active !== b.active) {
        return a.active ? 1 : -1;
      }
      return a.lastSeenAt.localeCompare(b.lastSeenAt);
    });
    const toEvict = ordered.slice(0, this.sources.size - MAX_CONNECTED_SOURCES);
    for (const src of toEvict) {
      this.sources.delete(src.id);
    }
  }

  setSourceActive(id: string, active: boolean): void {
    const existing = this.sources.get(id);
    if (!existing) {
      return;
    }
    this.sources.set(id, {
      ...existing,
      active,
      lastSeenAt: new Date().toISOString(),
    });
  }

  getConnectedSources(): ConnectedSource[] {
    return [...this.sources.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  ingestEvent(event: TestEvent): RunSnapshot {
    const previous = this.runs.get(event.runId);
    const baseSnapshot =
      previous ??
      createEmptyRunSnapshot({
        runId: event.runId,
        project: event.project,
        source: event.source ?? 'http',
        service: event.service,
        framework: event.framework ?? 'generic',
        host: event.type === 'run_started' && event.host ? event.host : os.hostname(),
        startedAt: event.at,
      });

    let next = reduceRunSnapshot(baseSnapshot, event);

    // Check live PID if present on a real local non-demo process
    if (
      !isTerminalPhase(next.phase) &&
      typeof next.pid === 'number' &&
      next.pid > 0 &&
      next.source !== 'demo'
    ) {
      next = {
        ...next,
        pidAlive: checkPidAlive(next.pid),
      };
    }

    this.runs.set(event.runId, next);
    this.appendRunEvent(event.runId, event);
    this.touchSourceFromRun(next);
    this.pruneHistoryInMemory();
    this.syncPressureOnHostHealth();

    const transitionedToTerminal =
      isTerminalPhase(next.phase) && (!previous || !isTerminalPhase(previous.phase));
    if (transitionedToTerminal) {
      this.enqueuePersistSnapshot(next);
    }

    this.emit({ type: 'event', data: event });
    this.emit({ type: 'run_updated', data: next });
    return next;
  }

  upsertSnapshot(
    incoming: RunSnapshot,
    options?: { events?: readonly TestEvent[]; replaceRecentLogs?: boolean },
  ): RunSnapshot {
    const previous = this.runs.get(incoming.runId);
    let merged: RunSnapshot = incoming;

    if (previous) {
      // Preserve event-derived details when file-backed snapshots omit them
      const completedSuites =
        incoming.completedSuites.length > 0 ? incoming.completedSuites : previous.completedSuites;
      const recentLogs = options?.replaceRecentLogs
        ? incoming.recentLogs
        : incoming.recentLogs.length > 0
          ? incoming.recentLogs
          : previous.recentLogs;
      const recentFailures =
        incoming.recentFailures.length > 0 ? incoming.recentFailures : previous.recentFailures;
      const alerts = incoming.alerts.length > 0 ? incoming.alerts : previous.alerts;
      const idleGrace = incoming.idleGrace ?? previous.idleGrace;
      const hostMetrics = incoming.hostMetrics ?? previous.hostMetrics;
      const laneNames =
        incoming.laneNames && incoming.laneNames.length > 0
          ? incoming.laneNames
          : previous.laneNames;
      merged = {
        ...incoming,
        branch: incoming.branch ?? previous.branch,
        gitSha: incoming.gitSha ?? previous.gitSha,
        candidatePath: incoming.candidatePath ?? previous.candidatePath,
        completedSuites,
        recentLogs,
        recentFailures,
        alerts,
        idleGrace,
        hostMetrics,
        laneNames,
        lastEventSeq:
          incoming.lastEventSeq !== undefined && previous.lastEventSeq !== undefined
            ? Math.max(incoming.lastEventSeq, previous.lastEventSeq)
            : (incoming.lastEventSeq ?? previous.lastEventSeq),
      };
    }

    if (
      !isTerminalPhase(merged.phase) &&
      typeof merged.pid === 'number' &&
      merged.pid > 0 &&
      merged.source !== 'demo'
    ) {
      merged = {
        ...merged,
        pidAlive: checkPidAlive(merged.pid),
      };
    }

    this.runs.set(merged.runId, merged);
    if (options?.events && options.events.length > 0) {
      for (const ev of options.events) {
        this.appendRunEvent(merged.runId, ev);
      }
    }
    this.touchSourceFromRun(merged);
    this.pruneHistoryInMemory();
    this.syncPressureOnHostHealth();

    const transitionedToTerminal =
      isTerminalPhase(merged.phase) &&
      (!previous || !isTerminalPhase(previous.phase) || previous.updatedAt !== merged.updatedAt);
    if (transitionedToTerminal) {
      this.enqueuePersistSnapshot(merged);
    }

    if (options?.events && options.events.length > 0) {
      for (const ev of options.events) {
        this.emit({ type: 'event', data: ev });
      }
    }
    this.emit({ type: 'run_updated', data: merged });
    return merged;
  }

  setDiscoveredTargets(targets: DiscoveredTarget[]): void {
    this.discoveredTargets = targets.map((target) => ({ ...target }));
    this.emit({ type: 'targets_updated', data: this.getDiscoveredTargets() });
  }

  getDiscoveredTargets(): DiscoveredTarget[] {
    return this.discoveredTargets.map((target) => ({ ...target }));
  }

  setProjects(projects: OnboardedProject[]): void {
    this.projects = projects.map((project) => ({
      ...project,
      frameworks: [...project.frameworks],
      presets: project.presets.map((preset) => ({ ...preset })),
      evidenceDirs: [...project.evidenceDirs],
      appliedSteps: project.appliedSteps.map((step) => ({ ...step })),
    }));
  }

  getProjects(): OnboardedProject[] {
    return this.projects.map((project) => ({
      ...project,
      frameworks: [...project.frameworks],
      presets: project.presets.map((preset) => ({ ...preset })),
      evidenceDirs: [...project.evidenceDirs],
      appliedSteps: project.appliedSteps.map((step) => ({ ...step })),
    }));
  }

  setShellHookStatus(status: ShellHookStatus | undefined): void {
    this.shellHook = status
      ? {
          ...status,
          supportedCommands: [...status.supportedCommands],
        }
      : undefined;
  }

  getShellHookStatus(): ShellHookStatus | undefined {
    return this.shellHook
      ? {
          ...this.shellHook,
          supportedCommands: [...this.shellHook.supportedCommands],
        }
      : undefined;
  }

  getHostHealth(): HostHealth {
    return { ...this.hostHealth };
  }

  setTrackedTestResources(resources: Partial<TrackedTestResources>): void {
    const testCpuPct =
      typeof resources.testCpuPct === 'number' && Number.isFinite(resources.testCpuPct)
        ? Math.max(0, Math.round(resources.testCpuPct * 10) / 10)
        : 0;
    const testMemoryMiB =
      typeof resources.testMemoryMiB === 'number' && Number.isFinite(resources.testMemoryMiB)
        ? Math.max(0, Math.round(resources.testMemoryMiB))
        : 0;
    const trackedWorkerCount =
      typeof resources.trackedWorkerCount === 'number' &&
      Number.isFinite(resources.trackedWorkerCount)
        ? Math.max(0, Math.round(resources.trackedWorkerCount))
        : 0;
    this.trackedTestResources = { testCpuPct, testMemoryMiB, trackedWorkerCount };
    this.syncPressureOnHostHealth();
  }

  async refreshMacOsMemory(): Promise<ParsedVmStatMemory | null> {
    if (this.vmStatInFlight) {
      return this.cachedVmStat;
    }
    this.vmStatInFlight = true;
    try {
      const totalMemMiB = Math.round(os.totalmem() / (1024 * 1024));
      const sampled = await this.memorySampler(totalMemMiB);
      if (sampled) {
        this.cachedVmStat = sampled;
      }
      return sampled;
    } catch {
      return null;
    } finally {
      this.vmStatInFlight = false;
    }
  }

  sampleHostHealth(patch?: Partial<HostHealth>): HostHealth {
    const fresh = this.collectHostHealth();
    this.hostHealth = {
      ...fresh,
      dockerRunning:
        patch?.dockerRunning !== undefined ? patch.dockerRunning : this.hostHealth.dockerRunning,
      ...patch,
      sampledAt: new Date().toISOString(),
    };
    return this.getHostHealth();
  }

  updateHostHealth(patch?: Partial<HostHealth>): HostHealth {
    const updated = this.sampleHostHealth(patch);
    this.emit({ type: 'host_health', data: updated });
    return updated;
  }

  async refreshHostHealthAsync(patch?: Partial<HostHealth>): Promise<HostHealth> {
    await this.refreshMacOsMemory();
    return this.updateHostHealth(patch);
  }

  getRun(runId: string): RunSnapshot | undefined {
    return this.runs.get(runId);
  }

  getActiveRuns(): RunSnapshot[] {
    return this.getRuns().activeRuns;
  }

  removeRun(runId: string): boolean {
    const existed = this.runs.delete(runId);
    this.runEvents.delete(runId);
    return existed;
  }

  getRuns(): RunListResponse {
    const activeRuns: RunSnapshot[] = [];
    const recentRuns: RunSnapshot[] = [];
    for (const run of this.runs.values()) {
      if (isTerminalPhase(run.phase)) {
        recentRuns.push(run);
      } else {
        activeRuns.push(run);
      }
    }
    activeRuns.sort(compareNewestFirst);
    recentRuns.sort(compareNewestFirst);
    return {
      activeRuns,
      recentRuns: recentRuns.slice(0, this.maxHistoryRuns),
    };
  }

  getRunDetail(runId: string): RunDetailResponse | null {
    const run = this.runs.get(runId);
    if (!run) {
      return null;
    }
    const events = this.runEvents.get(runId) ?? [];
    return {
      run,
      events: [...events],
    };
  }

  getOverview(daemonUrl: string, version: string = DAEMON_VERSION): DaemonOverview {
    const { activeRuns, recentRuns } = this.getRuns();
    const shellHook = this.getShellHookStatus();
    return {
      version,
      daemonUrl,
      connectedSources: this.getConnectedSources(),
      activeRuns,
      recentRuns,
      discoveredTargets: this.getDiscoveredTargets(),
      projects: this.getProjects(),
      ...(shellHook ? { shellHook } : {}),
      hostHealth: this.getHostHealth(),
    };
  }

  abortRun(runId: string, reason: string = 'Aborted by operator'): AbortRunResponse {
    const existing = this.runs.get(runId);
    if (!existing) {
      return {
        ok: true,
        runId,
        aborted: false,
        message: `Run ${runId} not found`,
      };
    }
    if (isTerminalPhase(existing.phase)) {
      return {
        ok: true,
        runId,
        aborted: false,
        message: `Run ${runId} is already in terminal phase (${existing.phase})`,
      };
    }

    this.ingestEvent({
      type: 'run_aborted',
      at: new Date().toISOString(),
      runId: existing.runId,
      project: existing.project,
      source: existing.source,
      framework: existing.framework,
      reason,
      message: reason,
    });

    return {
      ok: true,
      runId,
      aborted: true,
      message: `Aborted run ${runId}: ${reason}`,
    };
  }

  stopIdleGrace(filter?: { runId?: string; project?: string }): StopIdleResponse {
    const now = new Date().toISOString();
    let stopped = 0;
    for (const run of this.runs.values()) {
      const matchesRunId = !filter?.runId || run.runId === filter.runId;
      const matchesProject = !filter?.project || run.project === filter.project;
      if (!matchesRunId || !matchesProject) {
        continue;
      }
      if (run.phase === 'idle_grace' || run.idleGrace?.active) {
        this.ingestEvent({
          type: 'idle_grace_tick',
          at: now,
          runId: run.runId,
          project: run.project,
          source: run.source,
          framework: run.framework,
          active: false,
          remainingSec: 0,
          totalSec: run.idleGrace?.totalSec ?? 0,
        });
        stopped += 1;
      }
    }
    return {
      ok: true,
      stopped,
      message:
        stopped > 0
          ? `Released idle grace on ${stopped} run${stopped === 1 ? '' : 's'}`
          : 'No active idle-grace stacks to release',
    };
  }

  async clearCompletedRuns(): Promise<ClearRunsResponse> {
    let cleared = 0;
    for (const [runId, run] of this.runs.entries()) {
      if (isTerminalPhase(run.phase)) {
        this.runs.delete(runId);
        this.runEvents.delete(runId);
        cleared += 1;
      }
    }
    this.persistedLinesCount = 0;
    this.persistQueue = this.persistQueue
      .then(async () => {
        await atomicWriteFile(this.historyPath, '');
      })
      .catch(() => undefined);
    await this.persistQueue;
    return { ok: true, cleared };
  }

  refreshRuntimeState(): void {
    // 1. Refresh host health (kick off async vm_stat refresh for macOS accuracy)
    void this.refreshMacOsMemory();
    this.updateHostHealth();

    // 2. Refresh PID liveness on active non-demo runs
    for (const [runId, run] of this.runs.entries()) {
      if (isTerminalPhase(run.phase) || run.source === 'demo') {
        continue;
      }
      if (typeof run.pid === 'number' && run.pid > 0) {
        const alive = checkPidAlive(run.pid);
        if (alive !== run.pidAlive) {
          const updated: RunSnapshot = {
            ...run,
            pidAlive: alive,
            updatedAt: new Date().toISOString(),
          };
          this.runs.set(runId, updated);
          this.emit({ type: 'run_updated', data: updated });
        }
      }
    }
  }

  private computeCurrentTestPressure(hostCpuPct: number, memoryUsedMiB: number, memoryTotalMiB: number): {
    testPressurePct: number;
    testCpuPct: number;
    testMemoryMiB: number;
  } {
    let activeRuns = 0;
    let activeLanes = 0;
    for (const run of this.runs.values()) {
      if (isTerminalPhase(run.phase) || run.phase === 'idle_grace') {
        continue;
      }
      activeRuns += 1;
      const laneSet = new Set(run.activeSuites.map((s) => s.lane || 'default'));
      const runActive = Math.max(laneSet.size, run.activeSuites.length, run.counts.running ?? 0);
      activeLanes += runActive;
    }

    const memoryUsedPct = memoryTotalMiB > 0 ? (memoryUsedMiB / memoryTotalMiB) * 100 : 0;
    const testCpuPct = this.trackedTestResources.testCpuPct;
    const testMemoryMiB = this.trackedTestResources.testMemoryMiB;
    const trackedWorkerCount = this.trackedTestResources.trackedWorkerCount ?? 0;
    const testPressurePct = computeTestPressurePct({
      activeRuns,
      activeLanes,
      trackedWorkerCount,
      testCpuPct: testCpuPct > 0 ? testCpuPct : undefined,
      hostCpuPct,
      memoryUsedPct,
      cpuCores: os.cpus().length,
    });
    return { testPressurePct, testCpuPct, testMemoryMiB };
  }

  private applyVmStatToHostHealth(vmStat: ParsedVmStatMemory): void {
    const memoryTotalMiB = this.hostHealth.memoryTotalMiB;
    const memoryUsedMiB = Math.max(0, Math.min(memoryTotalMiB, vmStat.memoryUsedMiB));
    const memoryAvailableMiB = Math.max(0, memoryTotalMiB - memoryUsedMiB);
    const pressure = this.computeCurrentTestPressure(
      this.hostHealth.cpuUsagePct ?? 0,
      memoryUsedMiB,
      memoryTotalMiB,
    );
    this.hostHealth = {
      ...this.hostHealth,
      memoryUsedMiB,
      memoryAvailableMiB,
      memoryAppMiB: vmStat.memoryAppMiB,
      memoryWiredMiB: vmStat.memoryWiredMiB,
      memoryCompressedMiB: vmStat.memoryCompressedMiB,
      memoryCachedMiB: vmStat.memoryCachedMiB,
      testPressurePct: pressure.testPressurePct,
      testCpuPct: pressure.testCpuPct,
      testMemoryMiB: pressure.testMemoryMiB,
    };
  }

  private syncPressureOnHostHealth(): void {
    const hostCpuPct = this.hostHealth.cpuUsagePct ?? 0;
    const memoryUsedMiB = this.hostHealth.memoryUsedMiB ?? 0;
    const memoryTotalMiB = this.hostHealth.memoryTotalMiB;
    const pressure = this.computeCurrentTestPressure(hostCpuPct, memoryUsedMiB, memoryTotalMiB);
    this.hostHealth = {
      ...this.hostHealth,
      testPressurePct: pressure.testPressurePct,
      testCpuPct: pressure.testCpuPct,
      testMemoryMiB: pressure.testMemoryMiB,
    };
  }

  private collectHostHealth(): HostHealth {
    const totalMemBytes = os.totalmem();
    const freeMemBytes = os.freemem();
    const memoryTotalMiB = Math.round(totalMemBytes / (1024 * 1024));

    const vmStat = this.cachedVmStat;
    const linuxMem = !vmStat ? sampleLinuxMemInfoSync(memoryTotalMiB) : null;
    const memoryUsedMiB = vmStat
      ? Math.max(0, Math.min(memoryTotalMiB, vmStat.memoryUsedMiB))
      : linuxMem
        ? Math.max(0, Math.min(memoryTotalMiB, linuxMem.memoryUsedMiB))
        : Math.max(
            0,
            Math.min(memoryTotalMiB, Math.round((totalMemBytes - freeMemBytes) / (1024 * 1024))),
          );
    const memoryAvailableMiB = vmStat
      ? vmStat.memoryAvailableMiB
      : linuxMem
        ? linuxMem.memoryAvailableMiB
        : Math.max(0, memoryTotalMiB - memoryUsedMiB);

    const currentSample = this.cpuSampler();
    const computedCpuPct = computeCpuUsagePct(this.prevCpuSample, currentSample);
    let cpuUsagePct: number;
    if (computedCpuPct !== null) {
      cpuUsagePct = computedCpuPct;
      this.prevCpuSample = currentSample;
    } else {
      if (currentSample.total < this.prevCpuSample.total) {
        this.prevCpuSample = currentSample;
      }
      cpuUsagePct =
        typeof this.hostHealth?.cpuUsagePct === 'number' &&
        Number.isFinite(this.hostHealth.cpuUsagePct)
          ? this.hostHealth.cpuUsagePct
          : 0;
    }

    const load = os.loadavg();
    const loadAvg1m =
      typeof load[0] === 'number' && Number.isFinite(load[0])
        ? Math.round(load[0] * 100) / 100
        : undefined;

    const pressure = this.computeCurrentTestPressure(cpuUsagePct, memoryUsedMiB, memoryTotalMiB);

    return {
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      cpuCores: os.cpus().length,
      memoryTotalMiB,
      memoryUsedMiB,
      memoryAvailableMiB,
      ...(vmStat
        ? {
            memoryAppMiB: vmStat.memoryAppMiB,
            memoryWiredMiB: vmStat.memoryWiredMiB,
            memoryCompressedMiB: vmStat.memoryCompressedMiB,
            memoryCachedMiB: vmStat.memoryCachedMiB,
          }
        : {}),
      cpuUsagePct,
      testPressurePct: pressure.testPressurePct,
      testCpuPct: pressure.testCpuPct,
      testMemoryMiB: pressure.testMemoryMiB,
      loadAvg1m,
      uptimeSec: Math.round(os.uptime()),
      sampledAt: new Date().toISOString(),
    };
  }

  private appendRunEvent(runId: string, event: TestEvent): void {
    const existing = this.runEvents.get(runId);
    if (!existing) {
      this.runEvents.set(runId, [event]);
      return;
    }
    existing.push(event);
    if (existing.length > this.maxEventsPerRun) {
      existing.splice(0, existing.length - this.maxEventsPerRun);
    }
  }

  private touchSourceFromRun(run: RunSnapshot): void {
    const kind = inferSourceKind(run.source);
    const id = run.sourcePath ? `${kind}:${run.sourcePath}` : `${kind}:${run.source}`;
    const label =
      kind === 'demo'
        ? 'Built-in Demo Simulator'
        : kind === 'process-watcher'
          ? `Process Monitor (${run.project})`
          : kind === 'file_watch'
            ? `File Watch (${run.project})`
            : kind === 'cli_wrap'
              ? `CLI Wrapper (${run.project})`
              : kind === 'mcp'
                ? `MCP Agent (${run.project})`
                : `HTTP Ingest (${run.source})`;
    this.registerSource({
      id,
      kind,
      label,
      path: run.sourcePath,
      active: !isTerminalPhase(run.phase),
    });
  }

  private pruneHistoryInMemory(): void {
    const completed: RunSnapshot[] = [];
    const active: RunSnapshot[] = [];
    for (const run of this.runs.values()) {
      if (isTerminalPhase(run.phase)) {
        completed.push(run);
      } else {
        active.push(run);
      }
    }

    if (completed.length > this.maxHistoryRuns) {
      completed.sort(compareNewestFirst);
      const toRemove = completed.slice(this.maxHistoryRuns);
      for (const run of toRemove) {
        this.runs.delete(run.runId);
        this.runEvents.delete(run.runId);
      }
    }

    if (active.length > this.maxActiveRuns) {
      // Prefer evicting abandoned non-terminal runs (dead PID first, then stalest updatedAt)
      active.sort((a, b) => {
        const aDead = a.pidAlive === false ? 0 : 1;
        const bDead = b.pidAlive === false ? 0 : 1;
        if (aDead !== bDead) {
          return aDead - bDead;
        }
        return -compareNewestFirst(a, b);
      });
      const toEvict = active.slice(0, active.length - this.maxActiveRuns);
      for (const run of toEvict) {
        this.runs.delete(run.runId);
        this.runEvents.delete(run.runId);
      }
    }
  }

  private async loadHistory(): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(this.historyPath, 'utf8');
    } catch {
      return;
    }

    const lines = raw.split(/\r?\n/);
    const loaded = new Map<string, RunSnapshot>();
    let nonEmptyLines = 0;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      nonEmptyLines += 1;
      try {
        const parsedJson: unknown = JSON.parse(trimmed);
        const result = parseRunSnapshot(parsedJson);
        if (result.ok) {
          loaded.set(result.value.runId, result.value);
        }
      } catch {
        // Ignore truncated/corrupted trailing JSONL lines safely (still counted toward compaction).
      }
    }

    const sorted = [...loaded.values()].sort(compareNewestFirst).slice(0, this.maxHistoryRuns);
    for (const snapshot of sorted) {
      this.runs.set(snapshot.runId, snapshot);
    }
    this.persistedLinesCount = nonEmptyLines;
  }

  private enqueuePersistSnapshot(snapshot: RunSnapshot): void {
    this.persistQueue = this.persistQueue
      .then(async () => {
        const dir = path.dirname(this.historyPath);
        await fs.mkdir(dir, { recursive: true });
        await fs.appendFile(this.historyPath, `${JSON.stringify(snapshot)}\n`, 'utf8');
        this.persistedLinesCount += 1;
        if (this.persistedLinesCount > this.maxHistoryRuns * 2) {
          await this.compactHistoryFile();
        }
      })
      .catch(() => undefined);
  }

  private async compactHistoryFile(): Promise<void> {
    const { recentRuns } = this.getRuns();
    const lines = recentRuns.map((run) => JSON.stringify(run)).join('\n');
    const content = lines.length > 0 ? `${lines}\n` : '';
    await atomicWriteFile(this.historyPath, content);
    this.persistedLinesCount = recentRuns.length;
  }
}
