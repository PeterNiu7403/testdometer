import {
  computeStallRatio,
  isTerminalPhase,
  type HostHealth,
  type RunSnapshot,
} from '@testdometer/protocol';
import { Activity, Gauge } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber';
import { useI18n } from '../i18n/useLocale';

interface TestPressureMeterProps {
  run: RunSnapshot | null;
  runs: RunSnapshot[];
  hostHealth?: HostHealth;
  nowMs?: number;
}

const SEGMENTS = 32;
const PEAK_HOLD_MS = 2500;
const PEAK_DECAY_MS = 160;
const DEFAULT_STALL_TIMEOUT_SEC = 120;

interface SegmentColor {
  lit: string;
  glow: string;
  ghost: string;
  peak: string;
}

/**
 * Maps a 0..31 VU segment index to a smooth pro-audio / F1 shift-light palette:
 * Emerald Green -> Lime -> Yellow -> Amber -> Orange -> Crimson Red
 */
function getSegmentColor(idx: number): SegmentColor {
  const ratio = idx / (SEGMENTS - 1);
  if (ratio < 0.34) {
    // 0..10: Emerald Green
    return {
      lit: '#10b981',
      glow: '0 0 8px rgba(16, 185, 129, 0.52)',
      ghost: 'rgba(16, 185, 129, 0.16)',
      peak: '#34d399',
    };
  }
  if (ratio < 0.52) {
    // 11..16: Lime / Chartreuse
    return {
      lit: '#84cc16',
      glow: '0 0 8px rgba(132, 204, 22, 0.5)',
      ghost: 'rgba(132, 204, 22, 0.16)',
      peak: '#a3e635',
    };
  }
  if (ratio < 0.68) {
    // 17..21: Yellow
    return {
      lit: '#eab308',
      glow: '0 0 8px rgba(234, 179, 8, 0.5)',
      ghost: 'rgba(234, 179, 8, 0.16)',
      peak: '#facc15',
    };
  }
  if (ratio < 0.8) {
    // 22..24: Amber
    return {
      lit: '#f59e0b',
      glow: '0 0 9px rgba(245, 158, 11, 0.55)',
      ghost: 'rgba(245, 158, 11, 0.17)',
      peak: '#fbbf24',
    };
  }
  if (ratio < 0.88) {
    // 25..27: Orange
    return {
      lit: '#f97316',
      glow: '0 0 9px rgba(249, 115, 22, 0.58)',
      ghost: 'rgba(249, 115, 22, 0.18)',
      peak: '#fb923c',
    };
  }
  // 28..31: Crimson Red
  return {
    lit: '#f43f5e',
    glow: '0 0 10px rgba(244, 63, 94, 0.65)',
    ghost: 'rgba(244, 63, 94, 0.2)',
    peak: '#fb7185',
  };
}

const SEGMENT_COLORS: SegmentColor[] = Array.from({ length: SEGMENTS }, (_, idx) =>
  getSegmentColor(idx),
);

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Client-side fallback matching daemon `computeTestPressurePct`:
 * ALWAYS divides active concurrency by `hostHealth.cpuCores` (never `parallelLanes = 1`).
 */
function synthesizeFallbackPressure(
  runs: RunSnapshot[],
  selectedRun: RunSnapshot | null,
  hostHealth?: HostHealth,
): number {
  const activeRuns = runs.filter((r) => !isTerminalPhase(r.phase) && r.phase !== 'idle_grace');
  const activeRunList =
    activeRuns.length > 0
      ? activeRuns
      : selectedRun && !isTerminalPhase(selectedRun.phase) && selectedRun.phase !== 'idle_grace'
        ? [selectedRun]
        : [];

  let activeWorkers = 0;
  for (const r of activeRunList) {
    const laneSet = new Set(r.activeSuites.map((s) => s.lane || 'default'));
    const runActive = Math.max(laneSet.size, r.activeSuites.length, r.counts.running ?? 0);
    activeWorkers += runActive;
  }

  const cores = Math.max(
    1,
    typeof hostHealth?.cpuCores === 'number' &&
      Number.isFinite(hostHealth.cpuCores) &&
      hostHealth.cpuCores > 0
      ? hostHealth.cpuCores
      : 8,
  );
  const hostCpu = clamp(
    hostHealth?.cpuUsagePct ??
      selectedRun?.hostMetrics?.cpuUsagePct ??
      (hostHealth?.loadAvg1m !== undefined && cores > 0 ? (hostHealth.loadAvg1m / cores) * 100 : 0),
    0,
    100,
  );
  const memTotal = hostHealth?.memoryTotalMiB ?? selectedRun?.hostMetrics?.memoryTotalMiB ?? 0;
  const memUsed = hostHealth?.memoryUsedMiB ?? selectedRun?.hostMetrics?.memoryUsedMiB ?? 0;
  const memPct = memTotal > 0 ? clamp((memUsed / memTotal) * 100, 0, 100) : 0;
  const hasTestCpu =
    typeof hostHealth?.testCpuPct === 'number' &&
    Number.isFinite(hostHealth.testCpuPct) &&
    hostHealth.testCpuPct > 0;
  const testCpu = hasTestCpu ? Math.max(0, hostHealth!.testCpuPct!) : 0;

  if (activeRunList.length === 0 && activeWorkers === 0 && testCpu === 0) {
    const idleScore = hostCpu * 0.1 + Math.max(0, memPct - 30) * 0.12;
    return Math.round(clamp(idleScore, 0, 15));
  }

  const concurrencyRatio = clamp(activeWorkers / cores, 0, 1);
  const concurrencyPct = concurrencyRatio * 100;
  const testCpuNormPct = hasTestCpu ? clamp(testCpu / cores, 0, 100) : 0;
  const cpuSignal = hasTestCpu ? testCpuNormPct : Math.max(hostCpu, concurrencyPct * 0.85);
  const memSignal = clamp((memPct - 25) / 75, 0, 1) * 100;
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

export function TestPressureMeter({ run, runs, hostHealth, nowMs }: TestPressureMeterProps) {
  const { t } = useI18n();
  const effectiveNowMs = nowMs ?? Date.now();

  // Channel 1: Host-core-scaled Test Pressure
  const pressurePct = useMemo(() => {
    const fallback = synthesizeFallbackPressure(runs, run, hostHealth);
    if (
      typeof hostHealth?.testPressurePct === 'number' &&
      Number.isFinite(hostHealth.testPressurePct)
    ) {
      const daemonVal = Math.max(0, Math.min(100, Math.round(hostHealth.testPressurePct)));
      const hasActiveRun = runs.some((r) => !isTerminalPhase(r.phase) && r.phase !== 'idle_grace');
      return hasActiveRun && daemonVal === 0 ? fallback : daemonVal;
    }
    return fallback;
  }, [hostHealth, run, runs]);

  const animatedPct = Math.round(useAnimatedNumber(pressurePct, 360));
  const litCount =
    pressurePct <= 0 ? 0 : Math.max(1, Math.min(SEGMENTS, Math.round((pressurePct / 100) * SEGMENTS)));
  const currentTopIdx = litCount - 1;

  // Real-time peak-hold LED segment for Channel 1 (holds peak for 2.5s, then smoothly decays)
  const [peakIdx, setPeakIdx] = useState<number>(currentTopIdx);
  const peakHoldUntilRef = useRef<number>(0);

  useEffect(() => {
    if (currentTopIdx >= peakIdx) {
      setPeakIdx(currentTopIdx);
      peakHoldUntilRef.current = Date.now() + PEAK_HOLD_MS;
    }
  }, [currentTopIdx, peakIdx]);

  useEffect(() => {
    if (peakIdx <= currentTopIdx) return;
    const timer = window.setInterval(() => {
      if (Date.now() < peakHoldUntilRef.current) return;
      setPeakIdx((prev) => {
        if (prev <= currentTopIdx) return currentTopIdx;
        return prev - 1;
      });
    }, PEAK_DECAY_MS);
    return () => window.clearInterval(timer);
  }, [peakIdx, currentTopIdx]);

  const pressureTier =
    pressurePct >= 85
      ? {
          label: t('pressure.level.critical'),
          badgeCls:
            'border-rose-500/45 bg-rose-500/14 text-rose-700 shadow-[0_0_10px_rgba(244,63,94,0.22)] dark:border-rose-400/45 dark:bg-rose-500/18 dark:text-rose-300',
          dotCls: 'bg-rose-500 animate-pulse',
          numCls: 'text-rose-600 dark:text-rose-400',
          iconCls: 'text-rose-500 dark:text-rose-400',
        }
      : pressurePct >= 65
        ? {
            label: t('pressure.level.heavy'),
            badgeCls:
              'border-orange-500/45 bg-orange-500/14 text-orange-800 shadow-[0_0_10px_rgba(249,115,22,0.18)] dark:border-orange-400/40 dark:bg-orange-500/16 dark:text-orange-300',
            dotCls: 'bg-orange-500 animate-pulse',
            numCls: 'text-orange-600 dark:text-orange-400',
            iconCls: 'text-orange-500 dark:text-orange-400',
          }
        : pressurePct >= 35
          ? {
              label: t('pressure.level.moderate'),
              badgeCls:
                'border-amber-500/40 bg-amber-500/12 text-amber-800 dark:border-amber-400/35 dark:bg-amber-500/14 dark:text-amber-300',
              dotCls: 'bg-amber-500 dark:bg-amber-400',
              numCls: 'text-amber-700 dark:text-amber-300',
              iconCls: 'text-amber-500 dark:text-amber-400',
            }
          : {
              label: t('pressure.level.low'),
              badgeCls:
                'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-500/14 dark:text-emerald-300',
              dotCls: 'bg-emerald-500 dark:bg-emerald-400',
              numCls: 'text-emerald-700 dark:text-emerald-400',
              iconCls: 'text-emerald-500 dark:text-emerald-400',
            };

  const testCpuPct =
    typeof hostHealth?.testCpuPct === 'number' && hostHealth.testCpuPct >= 0.5
      ? Math.round(hostHealth.testCpuPct)
      : null;
  const testMemGiB =
    typeof hostHealth?.testMemoryMiB === 'number' && hostHealth.testMemoryMiB >= 16
      ? hostHealth.testMemoryMiB >= 1024
        ? `${(hostHealth.testMemoryMiB / 1024).toFixed(1)} GiB`
        : `${Math.round(hostHealth.testMemoryMiB)} MiB`
      : null;

  // Channel 2: Stall Risk (Output Silence) across active suites
  const stallMetrics = useMemo(() => {
    const focusedActive =
      run && !isTerminalPhase(run.phase) && run.phase !== 'idle_grace' ? run : null;
    const activeRuns = runs.filter((r) => !isTerminalPhase(r.phase) && r.phase !== 'idle_grace');
    const candidateSuites = focusedActive
      ? focusedActive.activeSuites
      : activeRuns.flatMap((r) => r.activeSuites);
    const stalledCount = focusedActive
      ? focusedActive.counts.stalled
      : activeRuns.reduce((sum, r) => sum + r.counts.stalled, 0);

    if (candidateSuites.length === 0 && stalledCount === 0) {
      return {
        state: 'idle' as const,
        ratio: 0,
        idleSec: 0,
        timeoutSec: DEFAULT_STALL_TIMEOUT_SEC,
        hasActive: false,
      };
    }

    let maxRatio = 0;
    let hottestIdleSec = 0;
    let hottestTimeoutSec = DEFAULT_STALL_TIMEOUT_SEC;
    let state: 'flowing' | 'warn' | 'risk' = 'flowing';

    for (const suite of candidateSuites) {
      const assess = computeStallRatio(suite, effectiveNowMs);
      const timeoutSec =
        assess.timeoutSec ?? (assess.warnSec ? assess.warnSec * 2 : DEFAULT_STALL_TIMEOUT_SEC);
      const rawRatio = clamp(assess.idleSec / Math.max(1, timeoutSec), 0, 1);
      const effectiveRatio =
        assess.level === 'stalled'
          ? 1
          : assess.level === 'warning'
            ? Math.max(0.55, rawRatio)
            : rawRatio;

      if (
        effectiveRatio > maxRatio ||
        (effectiveRatio === maxRatio && assess.idleSec >= hottestIdleSec)
      ) {
        maxRatio = effectiveRatio;
        hottestIdleSec = assess.idleSec;
        hottestTimeoutSec = timeoutSec;
      }

      if (assess.level === 'stalled' || effectiveRatio >= 0.8) {
        state = 'risk';
      } else if (state !== 'risk' && (assess.level === 'warning' || effectiveRatio >= 0.48)) {
        state = 'warn';
      }
    }

    if (stalledCount > 0) {
      maxRatio = Math.max(maxRatio, 0.94);
      state = 'risk';
    }

    return {
      state,
      ratio: maxRatio,
      idleSec: hottestIdleSec,
      timeoutSec: hottestTimeoutSec,
      hasActive: true,
    };
  }, [run, runs, effectiveNowMs]);

  const stallPct = Math.round(stallMetrics.ratio * 100);
  const stallLitCount = !stallMetrics.hasActive
    ? 0
    : Math.max(1, Math.min(SEGMENTS, Math.round(stallMetrics.ratio * SEGMENTS)));
  const stallTopIdx = stallLitCount - 1;

  const stallTier =
    stallMetrics.state === 'risk'
      ? {
          statusLabel: t('pressure.stall.risk'),
          readout: t('pressure.stall.readout', {
            status: t('pressure.stall.risk'),
            idle: Math.round(stallMetrics.idleSec),
            timeout: Math.round(stallMetrics.timeoutSec),
          }),
          badgeCls:
            'border-rose-500/45 bg-rose-500/14 text-rose-700 shadow-[0_0_10px_rgba(244,63,94,0.22)] dark:border-rose-400/45 dark:bg-rose-500/18 dark:text-rose-300',
          dotCls: 'bg-rose-500 animate-pulse',
          iconCls: 'text-rose-500 dark:text-rose-400',
        }
      : stallMetrics.state === 'warn'
        ? {
            statusLabel: t('pressure.stall.warn'),
            readout: t('pressure.stall.readout', {
              status: t('pressure.stall.warn'),
              idle: Math.round(stallMetrics.idleSec),
              timeout: Math.round(stallMetrics.timeoutSec),
            }),
            badgeCls:
              'border-amber-500/40 bg-amber-500/12 text-amber-800 dark:border-amber-400/35 dark:bg-amber-500/14 dark:text-amber-300',
            dotCls: 'bg-amber-500 animate-pulse dark:bg-amber-400',
            iconCls: 'text-amber-500 dark:text-amber-400',
          }
        : stallMetrics.state === 'flowing'
          ? {
              statusLabel: t('pressure.stall.flowing'),
              readout: t('pressure.stall.readout', {
                status: t('pressure.stall.flowing'),
                idle: Math.round(stallMetrics.idleSec),
                timeout: Math.round(stallMetrics.timeoutSec),
              }),
              badgeCls:
                'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-500/14 dark:text-emerald-300',
              dotCls: 'bg-emerald-500 dark:bg-emerald-400',
              iconCls: 'text-emerald-500 dark:text-emerald-400',
            }
          : {
              statusLabel: t('pressure.stall.idle'),
              readout: t('pressure.stall.idle'),
              badgeCls:
                'border-[var(--td-border)] bg-slate-500/[0.06] td-text-muted dark:bg-white/[0.04]',
              dotCls: 'bg-slate-400 dark:bg-slate-500',
              iconCls: 'td-text-muted',
            };

  return (
    <section
      className="td-pod relative overflow-hidden rounded-2xl px-4 py-2"
      aria-label={t('pressure.aria')}
    >
      {/* CHANNEL 1: Test Pressure (CPU-core scaled) */}
      <div>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex items-center gap-1.5">
              <Gauge className={`h-3.5 w-3.5 shrink-0 ${pressureTier.iconCls}`} />
              <h2 className="text-[11px] font-semibold tracking-tight">{t('pressure.title')}</h2>
            </div>

            {(testCpuPct !== null || testMemGiB !== null) && (
              <span className="td-recessed td-text-secondary hidden items-center gap-1.5 rounded-full px-2 py-0.2 font-mono text-[10px] tabular-nums sm:inline-flex">
                <span>{t('pressure.testFootprint')}</span>
                {testCpuPct !== null && <span>{testCpuPct}% CPU</span>}
                {testCpuPct !== null && testMemGiB !== null && (
                  <span className="opacity-45">·</span>
                )}
                {testMemGiB !== null && <span>{testMemGiB}</span>}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.2 font-mono text-[10px] font-semibold tracking-wider ${pressureTier.badgeCls}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${pressureTier.dotCls}`} />
              <span>{pressureTier.label}</span>
            </span>

            <div className="flex items-baseline font-mono tabular-nums">
              <span
                className={`text-xs leading-none font-bold tracking-tight ${pressureTier.numCls}`}
              >
                {animatedPct}
              </span>
              <span className="td-text-muted ml-0.5 text-[10px] font-semibold">%</span>
            </div>
          </div>
        </div>

        {/* 32-Segment Green -> Lime -> Yellow -> Amber -> Orange -> Crimson VU Bar + Peak-Hold */}
        <div
          className="relative flex h-[16px] items-center gap-[3px] rounded-md border border-[var(--td-border)] bg-slate-900/[0.06] px-1.5 py-0.5 shadow-[inset_0_1px_2px_rgba(0,0,0,0.14)] dark:bg-black/45 dark:shadow-[inset_0_1px_3px_rgba(0,0,0,0.65)]"
          role="meter"
          aria-label={t('pressure.meterAria', { pct: pressurePct, level: pressureTier.label })}
          aria-valuenow={pressurePct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          {SEGMENT_COLORS.map((seg, idx) => {
            const isLit = idx < litCount;
            const isFrontier = isLit && idx === currentTopIdx;
            const isPeakDot = peakIdx >= 0 && idx === peakIdx && peakIdx > currentTopIdx;

            return (
              <div
                key={idx}
                className="relative flex h-full flex-1 flex-col items-center justify-center"
              >
                {isPeakDot && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-[2px] transition-opacity duration-200"
                    style={{
                      backgroundColor: seg.peak,
                      boxShadow: seg.glow,
                      opacity: 0.92,
                    }}
                  >
                    <span className="absolute inset-x-0 top-0 h-[2px] rounded-t-[2px] bg-white/75" />
                  </span>
                )}

                <span
                  className={`block h-full w-full rounded-[2px] transition-all duration-200 ${
                    isFrontier ? 'animate-led-pulse' : ''
                  }`}
                  style={{
                    backgroundColor: isLit ? seg.lit : seg.ghost,
                    boxShadow: isLit ? seg.glow : undefined,
                    opacity: isLit ? 1 : isPeakDot ? 0 : 0.72,
                    transitionDelay: isLit ? `${Math.min(idx * 5, 110)}ms` : '0ms',
                  }}
                />
              </div>
            );
          })}
        </div>
      </div>

      {/* CHANNEL 2: Stall Risk (Output Silence) */}
      <div className="mt-1.5 border-t border-[var(--td-border)]/70 pt-1.5">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Activity className={`h-3.5 w-3.5 shrink-0 ${stallTier.iconCls}`} />
            <h2 className="text-[11px] font-semibold tracking-tight">
              {t('pressure.stall.title')}
            </h2>
            <span className="td-text-muted hidden font-mono text-[10px] sm:inline">
              ({t('pressure.stall.subtitle')})
            </span>
          </div>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.2 font-mono text-[10px] font-semibold tabular-nums ${stallTier.badgeCls}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${stallTier.dotCls}`} />
            <span>{stallTier.readout}</span>
          </span>
        </div>

        {/* 32-Segment Green -> Amber -> Crimson Output Silence VU Bar */}
        <div
          className="relative flex h-[16px] items-center gap-[3px] rounded-md border border-[var(--td-border)] bg-slate-900/[0.06] px-1.5 py-0.5 shadow-[inset_0_1px_2px_rgba(0,0,0,0.14)] dark:bg-black/45 dark:shadow-[inset_0_1px_3px_rgba(0,0,0,0.65)]"
          role="meter"
          aria-label={t('pressure.stall.aria', {
            pct: stallPct,
            status: stallTier.statusLabel,
          })}
          aria-valuenow={stallPct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          {SEGMENT_COLORS.map((seg, idx) => {
            const isLit = idx < stallLitCount;
            const isFrontier = isLit && idx === stallTopIdx && stallMetrics.hasActive;

            return (
              <div
                key={idx}
                className="relative flex h-full flex-1 flex-col items-center justify-center"
              >
                <span
                  className={`block h-full w-full rounded-[2px] transition-all duration-200 ${
                    isFrontier ? 'animate-led-pulse' : ''
                  }`}
                  style={{
                    backgroundColor: isLit ? seg.lit : seg.ghost,
                    boxShadow: isLit ? seg.glow : undefined,
                    opacity: isLit ? 1 : 0.72,
                    transitionDelay: isLit ? `${Math.min(idx * 5, 110)}ms` : '0ms',
                  }}
                />
              </div>
            );
          })}
        </div>
      </div>

      {/* Compact Shared Calibrated VU Scale Ruler (0% -> 50% -> 80%+ -> 100%) */}
      <div className="relative mt-1 h-3.5 select-none" aria-hidden="true">
        <div className="relative h-1 w-full">
          {[0, 25, 50, 80, 100].map((mark) => (
            <span
              key={mark}
              className={`absolute top-0 w-px ${
                mark === 80
                  ? 'h-1.5 bg-rose-500/75 dark:bg-rose-400/80'
                  : 'h-1 bg-[var(--td-tick-major)] opacity-50'
              }`}
              style={mark === 100 ? { right: 0 } : { left: `${mark}%` }}
            />
          ))}
        </div>
        <div className="td-text-muted relative mt-0.5 h-2 font-mono text-[8.5px] leading-none whitespace-nowrap tabular-nums">
          <span className="absolute left-0">{t('pressure.scale.low')}</span>
          <span className="absolute left-1/2 -translate-x-1/2">50%</span>
          <span className="absolute left-[80%] -translate-x-1/2 font-semibold text-orange-600/90 dark:text-orange-400/90">
            {t('pressure.scale.heavy')}
          </span>
          <span className="absolute right-0">100%</span>
        </div>
      </div>
    </section>
  );
}
