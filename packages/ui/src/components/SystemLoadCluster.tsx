import { isTerminalPhase, type HostHealth, type RunSnapshot } from '@testdometer/protocol';
import { Activity, Cpu, HardDrive, Layers } from 'lucide-react';
import { useId } from 'react';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber';
import { useI18n } from '../i18n/useLocale';

interface SystemLoadClusterProps {
  run: RunSnapshot | null;
  runs?: RunSnapshot[];
  hostHealth?: HostHealth;
  cpuHistory: number[];
}

const CX = 110;
const CY = 112;
const TRACK_R = 72;
const START_ANGLE = -120;
const SWEEP_DEG = 240;
const END_ANGLE = START_ANGLE + SWEEP_DEG;

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeArc(cx: number, cy: number, r: number, startAngle: number, endAngle: number) {
  const start = polarToCartesian(cx, cy, r, startAngle);
  const end = polarToCartesian(cx, cy, r, endAngle);
  const largeArcFlag = endAngle - startAngle <= 180 ? '0' : '1';
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArcFlag} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

/**
 * Builds a C1-smooth monotone cubic Bezier SVG path that never overshoots y bounds.
 */
function buildSmoothBezierPath(
  points: Array<{ x: number; y: number }>,
  minY: number,
  maxY: number,
): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`;
  if (points.length === 2) {
    const [p0, p1] = points;
    const dx = (p1!.x - p0!.x) / 3;
    return `M ${p0!.x.toFixed(2)} ${p0!.y.toFixed(2)} C ${(p0!.x + dx).toFixed(2)} ${p0!.y.toFixed(2)}, ${(p1!.x - dx).toFixed(2)} ${p1!.y.toFixed(2)}, ${p1!.x.toFixed(2)} ${p1!.y.toFixed(2)}`;
  }

  const n = points.length;
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1]!.x - points[i]!.x;
    const dy = points[i + 1]!.y - points[i]!.y;
    slopes.push(dx !== 0 ? dy / dx : 0);
  }

  const tangents: number[] = new Array(n).fill(0);
  tangents[0] = slopes[0]!;
  tangents[n - 1] = slopes[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    const prev = slopes[i - 1]!;
    const next = slopes[i]!;
    if (prev * next <= 0) {
      tangents[i] = 0;
    } else {
      const avg = (prev + next) * 0.5;
      const limit = 3 * Math.min(Math.abs(prev), Math.abs(next));
      tangents[i] = Math.sign(avg) * Math.min(Math.abs(avg), limit);
    }
  }

  const clampY = (y: number) => Math.max(minY, Math.min(maxY, y));
  let path = `M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const dx = (p1.x - p0.x) / 3;
    const c1x = p0.x + dx;
    const c1y = clampY(p0.y + tangents[i]! * dx);
    const c2x = p1.x - dx;
    const c2y = clampY(p1.y - tangents[i + 1]! * dx);
    path += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
  }
  return path;
}

interface CpuPalette {
  start: string;
  mid: string;
  end: string;
  tip: string;
  glow: string;
  wave: string;
}

function getCpuPalette(pct: number): CpuPalette {
  if (pct >= 88) {
    return {
      start: '#be123c',
      mid: '#e11d48',
      end: '#f43f5e',
      tip: '#fda4af',
      glow: 'rgba(244, 63, 94, 0.22)',
      wave: 'var(--td-crimson)',
    };
  }
  if (pct >= 70) {
    return {
      start: '#d97706',
      mid: '#f59e0b',
      end: '#fbbf24',
      tip: '#fde68a',
      glow: 'rgba(245, 158, 11, 0.22)',
      wave: 'var(--td-amber)',
    };
  }
  return {
    start: '#0284c7',
    mid: '#0ea5e9',
    end: '#22d3ee',
    tip: '#67e8f9',
    glow: 'rgba(14, 165, 233, 0.18)',
    wave: 'var(--td-sky)',
  };
}

export function SystemLoadCluster({ run, runs, hostHealth, cpuHistory }: SystemLoadClusterProps) {
  const { t } = useI18n();
  const uid = useId().replace(/:/g, '');
  const cpuGradId = `td-cpu-grad-${uid}`;
  const cpuGlowId = `td-cpu-glow-${uid}`;
  const tickGlowId = `td-cpu-tick-glow-${uid}`;
  const hubGradId = `td-cpu-hub-${uid}`;
  const sparkAreaId = `td-spark-area-${uid}`;

  // Derive live CPU % from hostHealth or run.hostMetrics
  const cpuCores = hostHealth?.cpuCores ?? 0;
  const rawCpuPct =
    hostHealth?.cpuUsagePct ??
    run?.hostMetrics?.cpuUsagePct ??
    (hostHealth?.loadAvg1m !== undefined && cpuCores > 0
      ? Math.min(100, (hostHealth.loadAvg1m / cpuCores) * 100)
      : run?.hostMetrics?.loadAvg1m !== undefined && cpuCores > 0
        ? Math.min(100, (run.hostMetrics.loadAvg1m / cpuCores) * 100)
        : 0);
  const cpuPct = Math.max(0, Math.min(100, Math.round(rawCpuPct)));
  const animatedCpuPct = Math.round(useAnimatedNumber(cpuPct, 420));
  const cpuPalette = getCpuPalette(cpuPct);

  // Derive live Memory utilization
  const memTotalMiB = hostHealth?.memoryTotalMiB ?? run?.hostMetrics?.memoryTotalMiB ?? 0;
  const memUsedMiB = hostHealth?.memoryUsedMiB ?? run?.hostMetrics?.memoryUsedMiB ?? 0;
  const memPct =
    memTotalMiB > 0 ? Math.max(0, Math.min(100, Math.round((memUsedMiB / memTotalMiB) * 100))) : 0;
  const memUsedGiB = memTotalMiB > 0 ? (memUsedMiB / 1024).toFixed(1) : null;
  const memTotalGiB = memTotalMiB > 0 ? (memTotalMiB / 1024).toFixed(0) : null;
  const hasMemBreakdown =
    hostHealth?.memoryAppMiB !== undefined ||
    hostHealth?.memoryWiredMiB !== undefined ||
    hostHealth?.memoryCompressedMiB !== undefined;
  const memAppGiB = ((hostHealth?.memoryAppMiB ?? 0) / 1024).toFixed(1);
  const memWiredGiB = ((hostHealth?.memoryWiredMiB ?? 0) / 1024).toFixed(1);
  const memCompressedGiB = ((hostHealth?.memoryCompressedMiB ?? 0) / 1024).toFixed(1);
  const memCachedGiB = ((hostHealth?.memoryCachedMiB ?? 0) / 1024).toFixed(1);

  const memTone =
    memPct > 88
      ? {
          bar: 'from-rose-600 via-rose-500 to-rose-400',
          badge: 'border-rose-500/35 bg-rose-500/12 text-rose-700 dark:text-rose-300',
          icon: 'text-rose-500 dark:text-rose-400',
        }
      : memPct >= 75
        ? {
            bar: 'from-amber-600 via-amber-500 to-amber-400',
            badge: 'border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-300',
            icon: 'text-amber-500 dark:text-amber-400',
          }
        : {
            bar: 'from-emerald-600 via-emerald-500 to-teal-400',
            badge: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
            icon: 'text-emerald-500 dark:text-emerald-400',
          };

  const loadAvg1m = hostHealth?.loadAvg1m ?? run?.hostMetrics?.loadAvg1m;

  // Concurrency throttle strictly scaled against host CPU core count
  const activeRunsList = (runs && runs.length > 0 ? runs : run ? [run] : []).filter(
    (r) => !isTerminalPhase(r.phase) && r.phase !== 'idle_grace',
  );
  const isRunning = activeRunsList.length > 0;
  const activeConcurrency = activeRunsList.reduce((sum, r) => {
    const laneSet = new Set(r.activeSuites.map((s) => s.lane || 'default'));
    const runActive = Math.max(laneSet.size, r.activeSuites.length, r.counts.running ?? 0);
    return sum + runActive;
  }, 0);
  const maxConcurrency = Math.max(1, hostHealth?.cpuCores ?? 1);
  const throttleRatio = Math.max(0, Math.min(1, activeConcurrency / maxConcurrency));

  const SEGMENTS = 24;
  const litSegments =
    activeConcurrency <= 0
      ? 0
      : Math.max(1, Math.min(SEGMENTS, Math.round(throttleRatio * SEGMENTS)));

  // 240-degree precision dial geometry
  const cpuTrack = describeArc(CX, CY, TRACK_R, START_ANGLE, END_ANGLE);
  const innerCalibrationPath = describeArc(CX, CY, 56, START_ANGLE, END_ANGLE);
  const cpuArcLen = (2 * Math.PI * TRACK_R * SWEEP_DEG) / 360;
  const dashOffset = cpuArcLen * (1 - cpuPct / 100);
  const tipAngle = START_ANGLE + (cpuPct / 100) * SWEEP_DEG;
  const tipPos = polarToCartesian(CX, CY, TRACK_R, tipAngle);

  // 40-interval (41-tick) calibrated scale with labels at 0, 25, 50, 75, 100
  const ticks = Array.from({ length: 41 }, (_, idx) => {
    const pct = idx * 2.5;
    const angle = START_ANGLE + (pct / 100) * SWEEP_DEG;
    const isLabel = idx % 10 === 0;
    const isMajor = idx % 5 === 0;
    const outer = polarToCartesian(CX, CY, TRACK_R + 12, angle);
    const inner = polarToCartesian(
      CX,
      CY,
      TRACK_R + (isLabel ? 5.2 : isMajor ? 7.2 : 9),
      angle,
    );
    const labelPos = isLabel ? polarToCartesian(CX, CY, TRACK_R + 24.5, angle) : null;
    const isLit = pct <= cpuPct && cpuPct > 0;
    const isLeadingEdge = isLit && Math.abs(pct - cpuPct) <= 5;
    return { idx, pct, outer, inner, isMajor, isLabel, labelPos, isLit, isLeadingEdge };
  });

  const innerCrosshairs = [-120, -60, 0, 60, 120].map((deg) => ({
    deg,
    p1: polarToCartesian(CX, CY, 49, deg),
    p2: polarToCartesian(CX, CY, 53.5, deg),
  }));

  // Auto-scaled smooth cubic Bezier CPU oscilloscope (last 24 samples)
  const sparkSamples =
    cpuHistory.length >= 2
      ? cpuHistory
      : cpuHistory.length === 1
        ? [cpuHistory[0]!, cpuHistory[0]!]
        : [cpuPct, cpuPct];
  const peakCpu = Math.max(...sparkSamples, cpuPct);
  const yMax = Math.min(100, Math.max(25, Math.ceil((peakCpu * 1.45) / 5) * 5));

  const OSC_W = 240;
  const OSC_H = 38;
  const PAD_LEFT = 2;
  const PAD_RIGHT = 10;
  const PAD_TOP = 4;
  const PAD_BOTTOM = 4;
  const plotW = OSC_W - PAD_LEFT - PAD_RIGHT;
  const plotH = OSC_H - PAD_TOP - PAD_BOTTOM;

  const oscPoints = sparkSamples.map((val, i) => {
    const x =
      sparkSamples.length > 1
        ? PAD_LEFT + (i / (sparkSamples.length - 1)) * plotW
        : PAD_LEFT + plotW;
    const clampedVal = Math.max(0, Math.min(yMax, val));
    const y = OSC_H - PAD_BOTTOM - (clampedVal / yMax) * plotH;
    return { x, y };
  });
  const oscLinePath = buildSmoothBezierPath(oscPoints, PAD_TOP, OSC_H - PAD_BOTTOM);
  const firstOscPt = oscPoints[0] ?? { x: PAD_LEFT, y: OSC_H - PAD_BOTTOM };
  const lastOscPt = oscPoints[oscPoints.length - 1] ?? {
    x: PAD_LEFT + plotW,
    y: OSC_H - PAD_BOTTOM,
  };
  const oscAreaPath = `${oscLinePath} L ${lastOscPt.x.toFixed(2)} ${(OSC_H - PAD_BOTTOM).toFixed(2)} L ${firstOscPt.x.toFixed(2)} ${(OSC_H - PAD_BOTTOM).toFixed(2)} Z`;
  const dotLeftPct = (lastOscPt.x / OSC_W) * 100;
  const dotTopPct = (lastOscPt.y / OSC_H) * 100;

  const budgetCpu = run?.resourceBudget?.cpuLimit;
  const budgetMemGiB =
    run?.resourceBudget?.memoryMiB !== undefined
      ? (run.resourceBudget.memoryMiB / 1024).toFixed(run.resourceBudget.memoryMiB >= 10240 ? 0 : 1)
      : undefined;
  const hasResourceBudgetHint = budgetCpu !== undefined || budgetMemGiB !== undefined;

  return (
    <section
      className="td-pod relative flex flex-col justify-between gap-2 overflow-hidden rounded-2xl p-4"
      aria-label={t('sysload.aria')}
    >
      {/* Subtle top instrument radial ambient behind CPU dial */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-44 opacity-60 transition-opacity duration-500"
        style={{
          background: `radial-gradient(circle at 50% 48%, ${cpuPalette.glow} 0%, transparent 66%)`,
        }}
        aria-hidden="true"
      />

      {/* Header */}
      <div className="relative z-10 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Cpu className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
          <h2 className="text-xs font-semibold tracking-tight">{t('sysload.title')}</h2>
        </div>
        <span className="td-text-muted font-mono text-[10px] tabular-nums">
          {cpuCores > 0 ? `${cpuCores}C` : t('sysload.host')}
          {loadAvg1m !== undefined ? ` · ${loadAvg1m.toFixed(2)}` : ''}
        </span>
      </div>

      {/* Precision 240° Concentric Machined CPU Dial (clean, single-purpose, zero colliding arcs) */}
      <div className="relative z-10 flex items-center justify-center">
        <div className="relative h-[136px] w-[162px] lg:h-[144px] lg:w-[172px] xl:h-[148px] xl:w-[178px]">
          <svg viewBox="0 0 220 184" className="h-full w-full overflow-visible" aria-hidden="true">
            <defs>
              <linearGradient id={cpuGradId} x1="0%" y1="100%" x2="100%" y2="0%">
                <stop offset="0%" stopColor={cpuPalette.start} />
                <stop offset="55%" stopColor={cpuPalette.mid} />
                <stop offset="100%" stopColor={cpuPalette.end} />
              </linearGradient>
              <radialGradient id={hubGradId} cx="50%" cy="32%" r="70%">
                <stop offset="0%" stopColor="var(--td-bevel)" stopOpacity="0.65" />
                <stop offset="100%" stopColor="var(--td-dial-well)" stopOpacity="0" />
              </radialGradient>
              <filter id={cpuGlowId} x="-35%" y="-35%" width="170%" height="170%">
                <feGaussianBlur stdDeviation="3.4" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              <filter id={tickGlowId} x="-40%" y="-40%" width="180%" height="180%">
                <feGaussianBlur stdDeviation="1.4" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            {/* Recessed outer milled bezel ring */}
            <circle
              cx={CX}
              cy={CY}
              r={87.5}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="1"
            />
            <circle
              cx={CX}
              cy={CY}
              r={86.2}
              fill="none"
              stroke="var(--td-bevel)"
              strokeWidth="0.7"
              opacity="0.65"
            />

            {/* Recessed dial well + hub sheen */}
            <circle
              cx={CX}
              cy={CY}
              r={62}
              fill="var(--td-dial-well)"
              stroke="var(--td-border-strong)"
              strokeWidth="0.95"
            />
            <circle cx={CX} cy={CY} r={61} fill={`url(#${hubGradId})`} />

            {/* Inner concentric calibration rings & cardinal marks */}
            <path
              d={innerCalibrationPath}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="0.9"
              strokeDasharray="1.5 3"
              opacity="0.85"
            />
            <circle
              cx={CX}
              cy={CY}
              r={49}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="0.8"
              opacity="0.65"
            />
            {innerCrosshairs.map((mark) => (
              <line
                key={mark.deg}
                x1={mark.p1.x}
                y1={mark.p1.y}
                x2={mark.p2.x}
                y2={mark.p2.y}
                stroke="var(--td-tick-major)"
                strokeWidth="0.9"
                strokeLinecap="round"
                opacity="0.4"
              />
            ))}

            {/* 40-interval calibrated scale with active tick illumination */}
            {ticks.map((tick) => (
              <g key={tick.idx}>
                <line
                  x1={tick.inner.x}
                  y1={tick.inner.y}
                  x2={tick.outer.x}
                  y2={tick.outer.y}
                  stroke={
                    tick.isLit
                      ? tick.isLeadingEdge
                        ? cpuPalette.tip
                        : cpuPalette.end
                      : tick.isMajor
                        ? 'var(--td-tick-major)'
                        : 'var(--td-tick-minor)'
                  }
                  strokeOpacity={
                    tick.isLit
                      ? tick.isLabel
                        ? 1
                        : tick.isMajor
                          ? 0.88
                          : 0.68
                      : tick.isLabel
                        ? 0.62
                        : tick.isMajor
                          ? 0.48
                          : 0.38
                  }
                  strokeWidth={tick.isLabel ? (tick.isLit ? 1.9 : 1.6) : tick.isMajor ? 1.3 : 0.9}
                  strokeLinecap="round"
                  filter={tick.isLit && tick.isLabel ? `url(#${tickGlowId})` : undefined}
                  style={{ transition: 'stroke 240ms ease, stroke-opacity 240ms ease' }}
                />
                {tick.labelPos && (
                  <text
                    x={tick.labelPos.x}
                    y={tick.labelPos.y + 3}
                    textAnchor="middle"
                    fill={tick.isLit ? 'var(--td-text)' : 'var(--td-text-muted)'}
                    fontSize="8.5"
                    fontWeight={tick.isLit ? '600' : '500'}
                    fontFamily="var(--td-font-mono)"
                    className="tabular-nums select-none"
                    style={{ transition: 'fill 240ms ease' }}
                  >
                    {tick.pct}
                  </text>
                )}
              </g>
            ))}

            {/* Recessed track groove + specular hairline */}
            <path
              d={cpuTrack}
              fill="none"
              stroke="var(--td-track-groove)"
              strokeWidth="9.5"
              strokeLinecap="round"
            />
            <path
              d={cpuTrack}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="0.85"
              strokeLinecap="round"
            />

            {/* Luminous gradient CPU sweep arc */}
            <path
              d={cpuTrack}
              fill="none"
              stroke={`url(#${cpuGradId})`}
              strokeWidth="8"
              strokeLinecap="round"
              strokeDasharray={cpuArcLen}
              strokeDashoffset={dashOffset}
              filter={cpuPct > 0 ? `url(#${cpuGlowId})` : undefined}
              style={{
                transition:
                  'stroke-dashoffset 520ms cubic-bezier(0.22, 1, 0.36, 1), stroke 300ms ease',
              }}
            />

            {/* Rim-riding tapered beveled needle + machined pivot jewel (never covers center digits) */}
            <g
              transform={`rotate(${tipAngle.toFixed(2)} ${CX} ${CY})`}
              style={{
                transition: 'transform 520ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <polygon
                points={`${CX - 2.6},${CY - 55} ${CX + 2.6},${CY - 55} ${CX + 0.75},${CY - 82.5} ${CX - 0.75},${CY - 82.5}`}
                fill={cpuPct > 0 ? cpuPalette.tip : 'var(--td-text-muted)'}
                opacity={cpuPct > 0 ? 0.96 : 0.45}
                filter={cpuPct > 0 ? `url(#${cpuGlowId})` : undefined}
              />
              <circle
                cx={CX}
                cy={CY - 57}
                r="2.4"
                fill="var(--td-panel)"
                stroke={cpuPct > 0 ? cpuPalette.end : 'var(--td-border-strong)'}
                strokeWidth="1.2"
              />
              <circle
                cx={CX}
                cy={CY - 57}
                r="1"
                fill="var(--td-text)"
                opacity={cpuPct > 0 ? 0.92 : 0.45}
              />
            </g>

            {/* Glowing comet tip at arc leading edge */}
            {cpuPct > 0 && (
              <g filter={`url(#${cpuGlowId})`}>
                <circle cx={tipPos.x} cy={tipPos.y} r="4.8" fill={cpuPalette.end} opacity="0.42" />
                <circle cx={tipPos.x} cy={tipPos.y} r="2.3" fill={cpuPalette.tip} />
              </g>
            )}
          </svg>

          {/* Ultra-crisp Center Digital CPU Readout */}
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center pt-3 text-center">
            <div className="flex items-baseline justify-center">
              <span className="font-mono text-[30px] leading-none font-bold tracking-[-0.04em] tabular-nums xl:text-[32px]">
                {animatedCpuPct}
              </span>
              <span className="td-text-muted ml-0.5 font-mono text-xs font-semibold">%</span>
            </div>
            <span className="td-text-muted mt-1 font-mono text-[9px] tracking-[0.12em]">
              {t('sysload.cpuLoad')}
            </span>
          </div>
        </div>
      </div>

      {/* Dedicated Machined Memory Telemetry Bar (completely separate from CPU dial) */}
      <div className="relative z-10 space-y-1.5">
        <div
          className="td-recessed rounded-xl px-2.5 py-2"
          title={
            hasMemBreakdown
              ? t('sysload.memBreakdownTitle', {
                  app: memAppGiB,
                  wired: memWiredGiB,
                  compressed: memCompressedGiB,
                  cached: memCachedGiB,
                })
              : undefined
          }
        >
          <div className="mb-1.5 flex items-center justify-between gap-2 font-mono text-[10px] tabular-nums">
            <span className="td-text-secondary inline-flex items-center gap-1.5 font-medium">
              <HardDrive className={`h-3 w-3 shrink-0 ${memTone.icon}`} />
              <span className="tracking-wider">{t('sysload.memory')}</span>
            </span>
            <div className="flex items-center gap-1.5">
              <span className="td-text-secondary text-[10px]">
                {memUsedGiB && memTotalGiB
                  ? `${memUsedGiB} / ${memTotalGiB} GiB`
                  : t('sysload.ramEmpty')}
              </span>
              <span
                className={`rounded border px-1.5 py-0.2 text-[9px] font-semibold ${memTone.badge}`}
              >
                {memTotalMiB > 0 ? `${memPct}%` : '—'}
              </span>
            </div>
          </div>

          {/* Calibrated recessed gradient micro-bar with quartile scale ticks */}
          <div className="relative h-2 w-full overflow-hidden rounded-full bg-slate-400/18 dark:bg-white/[0.07]">
            <div
              className={`h-full rounded-full bg-gradient-to-r ${memTone.bar}`}
              style={{
                width: `${memTotalMiB > 0 ? Math.max(2, memPct) : 0}%`,
                transition: 'width 520ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            />
            {[25, 50, 75].map((mark) => (
              <span
                key={mark}
                aria-hidden="true"
                className="pointer-events-none absolute top-0 bottom-0 w-px bg-[var(--td-panel)] opacity-60"
                style={{ left: `${mark}%` }}
              />
            ))}
          </div>

          {/* Activity Monitor breakdown (App / Wired / Compressed) */}
          {hasMemBreakdown && (
            <div className="td-text-muted mt-1 truncate font-mono text-[8.5px] leading-tight tracking-[-0.02em] tabular-nums xl:text-[9px] xl:tracking-normal">
              {t('sysload.memBreakdown', {
                app: memAppGiB,
                wired: memWiredGiB,
                compressed: memCompressedGiB,
              })}
            </div>
          )}
        </div>

        {/* Auto-Scaled Smooth Cubic Bezier CPU Oscilloscope */}
        <div className="td-recessed w-full rounded-xl px-2.5 py-2">
          <div className="mb-1 flex items-center justify-between gap-2 font-mono text-[9px] tabular-nums">
            <span className="td-text-muted inline-flex items-center gap-1 tracking-wider">
              <Activity className="h-2.5 w-2.5 text-sky-500 dark:text-sky-400" />
              <span>{t('sysload.cpuWave')}</span>
            </span>
            <span className="td-text-secondary">{t('sysload.cpuPeak', { pct: peakCpu })}</span>
          </div>

          <div className="flex items-stretch gap-1.5">
            {/* Crisp undistorted Y-axis micro-labels */}
            <div className="td-text-muted flex w-6 shrink-0 flex-col justify-between py-0.5 text-right font-mono text-[8px] leading-none tabular-nums select-none">
              <span>{yMax}%</span>
              <span>0%</span>
            </div>

            {/* Plot viewport with HTML pulsing dot for distortion-free circular glow & zero edge clip */}
            <div className="relative h-[38px] min-w-0 flex-1">
              <svg
                viewBox={`0 0 ${OSC_W} ${OSC_H}`}
                className="h-full w-full"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <defs>
                  <linearGradient id={sparkAreaId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={cpuPalette.wave} stopOpacity="0.34" />
                    <stop offset="100%" stopColor={cpuPalette.wave} stopOpacity="0.02" />
                  </linearGradient>
                </defs>

                {/* Dashed oscilloscope calibration guides */}
                <line
                  x1={PAD_LEFT}
                  y1={PAD_TOP}
                  x2={OSC_W - PAD_RIGHT}
                  y2={PAD_TOP}
                  stroke="var(--td-border)"
                  strokeDasharray="2 3"
                  strokeWidth="0.7"
                  vectorEffect="non-scaling-stroke"
                />
                <line
                  x1={PAD_LEFT}
                  y1={OSC_H * 0.5}
                  x2={OSC_W - PAD_RIGHT}
                  y2={OSC_H * 0.5}
                  stroke="var(--td-border)"
                  strokeDasharray="2 3"
                  strokeWidth="0.7"
                  vectorEffect="non-scaling-stroke"
                />
                <line
                  x1={PAD_LEFT}
                  y1={OSC_H - PAD_BOTTOM}
                  x2={OSC_W - PAD_RIGHT}
                  y2={OSC_H - PAD_BOTTOM}
                  stroke="var(--td-border)"
                  strokeWidth="0.75"
                  opacity="0.75"
                  vectorEffect="non-scaling-stroke"
                />

                {/* Luminous area gradient under smooth Bezier curve */}
                <path d={oscAreaPath} fill={`url(#${sparkAreaId})`} />

                {/* Smooth cubic Bezier oscilloscope trace */}
                <path
                  d={oscLinePath}
                  fill="none"
                  stroke={cpuPalette.wave}
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>

              {/* Pulsing live endpoint dot (guaranteed circular & padded away from right edge) */}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
                style={{ left: `${dotLeftPct}%`, top: `${dotTopPct}%` }}
              >
                <span
                  className="absolute inset-0 -m-1 rounded-full opacity-40 animate-ping"
                  style={{ backgroundColor: cpuPalette.wave }}
                />
                <span
                  className="relative block h-2 w-2 rounded-full ring-2 ring-[var(--td-panel-recessed)]"
                  style={{ backgroundColor: cpuPalette.wave }}
                />
              </span>
            </div>
          </div>
        </div>

        {/* Precision High-Density 24-Bar Machined Throttle Meter */}
        <div className="td-recessed rounded-xl p-2.5">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="td-text-secondary inline-flex items-center gap-1 text-[11px] font-medium">
              <Layers className="h-3 w-3 text-sky-500 dark:text-sky-400" />
              <span>{t('sysload.throttle')}</span>
            </span>
            <span className="font-mono text-[11px] font-semibold tabular-nums">
              {activeConcurrency}
              <span className="td-text-muted"> / {maxConcurrency}</span>
            </span>
          </div>

          {/* 24 slim precision-milled vertical tachometer LED bars (emerald -> lime -> amber -> crimson) */}
          <div
            className="flex h-[18px] items-end gap-[2px] rounded-md bg-slate-900/[0.04] px-1 py-0.5 dark:bg-black/25"
            role="meter"
            aria-label={t('sysload.throttleAria')}
            aria-valuenow={activeConcurrency}
            aria-valuemin={0}
            aria-valuemax={maxConcurrency}
          >
            {Array.from({ length: SEGMENTS }, (_, idx) => {
              const isLit = idx < litSegments;
              const isFrontier = isRunning && isLit && idx === litSegments - 1;
              const heightPct = 58 + Math.round((idx / (SEGMENTS - 1)) * 42);
              const colorClass = !isLit
                ? 'bg-slate-400/22 dark:bg-white/[0.08]'
                : idx >= 19
                  ? 'bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.55)] dark:bg-rose-400'
                  : idx >= 14
                    ? 'bg-amber-500 shadow-[0_0_7px_rgba(245,158,11,0.5)] dark:bg-amber-400'
                    : idx >= 8
                      ? 'bg-lime-500 shadow-[0_0_7px_rgba(132,204,22,0.45)] dark:bg-lime-400'
                      : 'bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.48)] dark:bg-emerald-400';

              return (
                <span
                  key={idx}
                  className={`flex-1 rounded-[1.5px] transition-all duration-300 ${colorClass} ${
                    isFrontier ? 'animate-led-pulse' : ''
                  }`}
                  style={{
                    height: `${heightPct}%`,
                    transitionDelay: `${idx * 10}ms`,
                  }}
                />
              );
            })}
          </div>

          {/* Subtle calibrated throttle tick ruler */}
          <div className="mt-1 flex items-center justify-between px-0.5" aria-hidden="true">
            {[0, 1, 2, 3, 4].map((tick) => (
              <span
                key={tick}
                className="h-1 w-px bg-[var(--td-tick-major)] opacity-45"
              />
            ))}
          </div>

          {/* Host CPU core capacity + optional Docker/run resource budget hint */}
          <div className="td-text-muted mt-1 flex items-center justify-between gap-1 font-mono text-[10px] tabular-nums">
            <span className="truncate">
              {t('sysload.workers', { active: activeConcurrency, max: maxConcurrency })}
            </span>
            {hasResourceBudgetHint && (
              <span className="hidden shrink-0 xl:inline">
                {t('sysload.budgetPrefix')}{' '}
                {budgetCpu !== undefined ? t('sysload.budgetCpu', { n: budgetCpu }) : ''}
                {budgetCpu !== undefined && budgetMemGiB !== undefined ? ' · ' : ''}
                {budgetMemGiB !== undefined ? `${budgetMemGiB} GiB` : ''}
              </span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
