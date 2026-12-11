import { isTerminalPhase, type RunSnapshot } from '@testdometer/protocol';
import { Clock, Flame, Gauge, ShieldAlert, ShieldCheck, Timer, Zap } from 'lucide-react';
import { useId } from 'react';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber';
import type { ConnectionState } from '../hooks/useTelemetry';
import { useI18n } from '../i18n/useLocale';
import {
  formatClockMs,
  formatDuration,
  formatIdleSec,
  getLiveElapsedMs,
  getLiveIdleGraceRemaining,
  type RunHealthTone,
} from '../lib/format';

interface MasterSpeedometerProps {
  run: RunSnapshot | null;
  progress: number; // 0..100
  tone: RunHealthTone;
  nowMs: number;
  connectionState: ConnectionState;
}

const CX = 160;
const CY = 162;
const TRACK_R = 116;
const START_ANGLE = -130;
const SWEEP_DEG = 260;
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

const TONE_PALETTE: Record<
  RunHealthTone,
  {
    start: string;
    mid: string;
    end: string;
    tip: string;
    badgeCls: string;
    glow: string;
  }
> = {
  idle: {
    start: 'var(--td-text-muted)',
    mid: 'var(--td-sky)',
    end: 'var(--td-sky-bright)',
    tip: 'var(--td-sky)',
    badgeCls:
      'border-slate-500/30 bg-slate-500/10 text-slate-600 dark:border-slate-400/25 dark:bg-slate-400/10 dark:text-slate-300',
    glow: 'rgba(56, 189, 248, 0.14)',
  },
  running: {
    start: '#0284c7',
    mid: '#0ea5e9',
    end: '#22d3ee',
    tip: '#67e8f9',
    badgeCls:
      'border-sky-500/35 bg-sky-500/12 text-sky-700 dark:border-sky-400/35 dark:bg-sky-400/12 dark:text-sky-300',
    glow: 'rgba(14, 165, 233, 0.24)',
  },
  warning: {
    start: '#d97706',
    mid: '#f59e0b',
    end: '#fbbf24',
    tip: '#fde68a',
    badgeCls:
      'border-amber-500/40 bg-amber-500/14 text-amber-800 dark:border-amber-400/40 dark:bg-amber-400/14 dark:text-amber-300',
    glow: 'rgba(245, 158, 11, 0.26)',
  },
  idle_grace: {
    start: '#d97706',
    mid: '#f59e0b',
    end: '#fbbf24',
    tip: '#fde68a',
    badgeCls:
      'border-amber-500/40 bg-amber-500/14 text-amber-800 dark:border-amber-400/40 dark:bg-amber-400/14 dark:text-amber-300',
    glow: 'rgba(245, 158, 11, 0.22)',
  },
  failed: {
    start: '#be123c',
    mid: '#e11d48',
    end: '#f43f5e',
    tip: '#fda4af',
    badgeCls:
      'border-rose-500/45 bg-rose-500/14 text-rose-700 dark:border-rose-400/45 dark:bg-rose-500/16 dark:text-rose-300',
    glow: 'rgba(244, 63, 94, 0.28)',
  },
  aborted: {
    start: '#d97706',
    mid: '#f59e0b',
    end: '#fbbf24',
    tip: '#fde68a',
    badgeCls:
      'border-amber-500/40 bg-amber-500/14 text-amber-800 dark:border-amber-400/40 dark:bg-amber-400/14 dark:text-amber-300',
    glow: 'rgba(245, 158, 11, 0.22)',
  },
  passed: {
    start: '#047857',
    mid: '#059669',
    end: '#10b981',
    tip: '#6ee7b7',
    badgeCls:
      'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-500/14 dark:text-emerald-300',
    glow: 'rgba(16, 185, 129, 0.24)',
  },
};

export function MasterSpeedometer({
  run,
  progress,
  tone,
  nowMs,
  connectionState,
}: MasterSpeedometerProps) {
  const { t } = useI18n();
  const uid = useId().replace(/:/g, '');
  const gradId = `td-master-grad-${uid}`;
  const glowId = `td-master-glow-${uid}`;
  const tickGlowId = `td-tick-glow-${uid}`;
  const hubGradId = `td-hub-grad-${uid}`;

  const clamped = Math.max(0, Math.min(100, Number.isFinite(progress) ? progress : 0));
  const animatedPct = Math.round(useAnimatedNumber(clamped, 460));
  const palette = TONE_PALETTE[tone];
  const isRunning = Boolean(
    run && !isTerminalPhase(run.phase) && run.phase !== 'idle_grace',
  );
  const elapsedMs = run ? getLiveElapsedMs(run, nowMs) : 0;
  const idleSec = run ? getLiveIdleGraceRemaining(run, nowMs) : 0;
  const showIdleGrace = Boolean(run && (run.phase === 'idle_grace' || run.idleGrace?.active));

  // Velocity: suites/min computed from completed & elapsed
  const velocityLabel = (() => {
    if (!run || run.counts.completed <= 0 || elapsedMs < 1500) {
      return run && isRunning
        ? t('speedo.warmingUp')
        : t('speedo.velocity', { rate: '0.0' });
    }
    const perMin = run.counts.completed / (elapsedMs / 60000);
    if (!Number.isFinite(perMin)) return '—';
    const rate = perMin >= 100 ? String(Math.round(perMin)) : perMin.toFixed(1);
    return t('speedo.velocity', { rate });
  })();

  const trackPath = describeArc(CX, CY, TRACK_R, START_ANGLE, END_ANGLE);
  const innerCalibrationPath = describeArc(CX, CY, 94, START_ANGLE, END_ANGLE);
  const arcLength = (2 * Math.PI * TRACK_R * SWEEP_DEG) / 360;
  const dashOffset = arcLength * (1 - clamped / 100);
  const tipAngle = START_ANGLE + (clamped / 100) * SWEEP_DEG;
  const tipPos = polarToCartesian(CX, CY, TRACK_R, tipAngle);

  // 50 minor ticks + 11 major ticks (0..100 step 2 -> 51 positions)
  const ticks = Array.from({ length: 51 }, (_, idx) => {
    const pct = idx * 2;
    const angle = START_ANGLE + (pct / 100) * SWEEP_DEG;
    const isMajor = idx % 5 === 0;
    const isLabel = idx % 10 === 0; // 0, 20, 40, 60, 80, 100
    const outer = polarToCartesian(CX, CY, TRACK_R + 18, angle);
    const inner = polarToCartesian(CX, CY, TRACK_R + (isMajor ? 8.5 : 13), angle);
    const labelPos = isLabel ? polarToCartesian(CX, CY, TRACK_R + 30, angle) : null;
    const isLit = pct <= clamped && clamped > 0;
    const isLeadingEdge = isLit && Math.abs(pct - clamped) <= 4;
    return { idx, pct, outer, inner, isMajor, isLabel, labelPos, isLit, isLeadingEdge };
  });

  // Subtle machined cardinal calibration marks inside the dial well
  const innerCrosshairs = [-130, -65, 0, 65, 130].map((deg) => ({
    deg,
    p1: polarToCartesian(CX, CY, 82, deg),
    p2: polarToCartesian(CX, CY, 89, deg),
  }));

  const phaseBadge = (() => {
    if (connectionState === 'offline') return t('speedo.badge.offline');
    if (!run) return t('speedo.badge.standby');
    if (run.phase === 'idle_grace' || run.idleGrace?.active) {
      return t('speedo.badge.idleGrace', { time: formatIdleSec(idleSec) });
    }
    if (run.phase === 'passed') return t('speedo.badge.passed');
    if (run.phase === 'aborted') return t('speedo.badge.aborted');
    if (run.phase === 'failed' || tone === 'failed') return t('speedo.badge.failed');
    if (tone === 'warning') return t('speedo.badge.warning');
    if (run.phase === 'queued' || run.phase === 'starting') return t('speedo.badge.lock');
    if (run.phase === 'preparing') return t('speedo.badge.preparing');
    if (run.phase === 'cleaning') return t('speedo.badge.cleaning');
    return t('speedo.badge.running');
  })();

  const completedStr = run ? String(run.counts.completed) : '0';
  const totalStr = run ? (run.counts.total > 0 ? String(run.counts.total) : '—') : '0';

  const PhaseIcon =
    tone === 'failed' || tone === 'aborted'
      ? ShieldAlert
      : tone === 'warning'
        ? Flame
        : tone === 'passed'
          ? ShieldCheck
          : showIdleGrace
            ? Timer
            : run
              ? Zap
              : Gauge;

  return (
    <section
      className="td-hero-pod relative flex flex-col items-center justify-between overflow-hidden rounded-2xl px-4 py-3.5 sm:px-6 sm:py-4"
      aria-label={t('speedo.aria')}
    >
      {/* Subtle internal radial glow behind the dial */}
      <div
        className={`pointer-events-none absolute inset-0 transition-opacity duration-500 ${
          isRunning ? 'animate-tacho-breathe' : 'opacity-65'
        }`}
        style={{
          background: `radial-gradient(circle at 50% 44%, ${palette.glow} 0%, transparent 64%)`,
        }}
        aria-hidden="true"
      />

      {/* Top instrument identification strip */}
      <div className="relative z-10 flex w-full items-center justify-between gap-2 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="td-text-muted truncate font-mono tracking-[0.12em] uppercase">
            {run ? run.project : 'Testdometer'}
          </span>
          {run?.framework && (
            <span className="td-surface td-text-secondary shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]">
              {run.framework}
            </span>
          )}
        </div>

        <span
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold tracking-wider ${palette.badgeCls}`}
        >
          <PhaseIcon className="h-3 w-3 shrink-0" />
          <span className="tabular-nums">{phaseBadge}</span>
        </span>
      </div>

      {/* Flagship 260-degree Calibrated Dial */}
      <div className="relative z-10 my-1 flex items-center justify-center">
        <div className="relative h-[222px] w-[222px] md:h-[238px] md:w-[238px] lg:h-[260px] lg:w-[260px] xl:h-[282px] xl:w-[282px]">
          <svg
            viewBox="0 0 320 320"
            className="h-full w-full overflow-visible"
            role="img"
            aria-label={t('speedo.dialAria', { pct: clamped })}
          >
            <defs>
              <linearGradient id={gradId} x1="0%" y1="100%" x2="100%" y2="0%">
                <stop offset="0%" stopColor={palette.start} />
                <stop offset="55%" stopColor={palette.mid} />
                <stop offset="100%" stopColor={palette.end} />
              </linearGradient>
              <radialGradient id={hubGradId} cx="50%" cy="32%" r="70%">
                <stop offset="0%" stopColor="var(--td-bevel)" stopOpacity="0.65" />
                <stop offset="100%" stopColor="var(--td-dial-well)" stopOpacity="0" />
              </radialGradient>
              <filter id={glowId} x="-35%" y="-35%" width="170%" height="170%">
                <feGaussianBlur stdDeviation="4.5" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              <filter id={tickGlowId} x="-40%" y="-40%" width="180%" height="180%">
                <feGaussianBlur stdDeviation="1.8" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            {/* Outer milled bezel ring */}
            <circle
              cx={CX}
              cy={CY}
              r={138}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="1"
            />
            <circle
              cx={CX}
              cy={CY}
              r={136.5}
              fill="none"
              stroke="var(--td-bevel)"
              strokeWidth="0.75"
              opacity="0.65"
            />

            {/* Recessed dial well + machined center hub accent */}
            <circle
              cx={CX}
              cy={CY}
              r={102}
              fill="var(--td-dial-well)"
              stroke="var(--td-border-strong)"
              strokeWidth="1"
            />
            <circle cx={CX} cy={CY} r={101} fill={`url(#${hubGradId})`} />

            {/* Concentric inner calibration ring + fine micro-graduations */}
            <path
              d={innerCalibrationPath}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="1"
              strokeDasharray="1.5 3.5"
              opacity="0.85"
            />
            <circle
              cx={CX}
              cy={CY}
              r={82}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="0.9"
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
                strokeWidth="1"
                strokeLinecap="round"
                opacity="0.4"
              />
            ))}

            {/* Tick-illuminated calibrated scale (lit behind needle, muted ahead) */}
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
                        ? palette.tip
                        : palette.end
                      : tick.isMajor
                        ? 'var(--td-tick-major)'
                        : 'var(--td-tick-minor)'
                  }
                  strokeOpacity={
                    tick.isLit
                      ? tick.isMajor
                        ? 1
                        : 0.72
                      : tick.isMajor
                        ? 0.52
                        : 0.42
                  }
                  strokeWidth={tick.isMajor ? (tick.isLit ? 2.2 : 1.9) : 1.1}
                  strokeLinecap="round"
                  filter={tick.isLit && tick.isMajor ? `url(#${tickGlowId})` : undefined}
                  style={{
                    transition: 'stroke 240ms ease, stroke-opacity 240ms ease',
                  }}
                />
                {tick.labelPos && (
                  <text
                    x={tick.labelPos.x}
                    y={tick.labelPos.y + 3.5}
                    textAnchor="middle"
                    fill={tick.isLit ? 'var(--td-text)' : 'var(--td-text-muted)'}
                    fontSize="10"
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

            {/* Recessed track groove */}
            <path
              d={trackPath}
              fill="none"
              stroke="var(--td-track-groove)"
              strokeWidth="14"
              strokeLinecap="round"
            />

            {/* Subtle specular hairline inside groove */}
            <path
              d={trackPath}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="1"
              strokeLinecap="round"
            />

            {/* Luminous gradient progress arc */}
            <path
              d={trackPath}
              fill="none"
              stroke={`url(#${gradId})`}
              strokeWidth="12"
              strokeLinecap="round"
              strokeDasharray={arcLength}
              strokeDashoffset={dashOffset}
              filter={clamped > 0 ? `url(#${glowId})` : undefined}
              style={{
                transition:
                  'stroke-dashoffset 520ms cubic-bezier(0.22, 1, 0.36, 1), stroke 300ms ease',
              }}
            />

            {/* Precision rim-riding pointer needle (never obstructs center digits) */}
            <g
              transform={`rotate(${tipAngle.toFixed(2)} ${CX} ${CY})`}
              style={{
                transition: 'transform 520ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              {/* Tapered luminous needle pointing from inner calibration bevel directly to active scale tick */}
              <polygon
                points={`${CX - 3.8},${CY - 90} ${CX + 3.8},${CY - 90} ${CX + 1.0},${CY - 131} ${CX - 1.0},${CY - 131}`}
                fill={clamped > 0 ? palette.tip : 'var(--td-text-muted)'}
                opacity={clamped > 0 ? 0.98 : 0.45}
                filter={clamped > 0 ? `url(#${glowId})` : undefined}
              />
              {/* Machined pivot jewel */}
              <circle
                cx={CX}
                cy={CY - 93}
                r="3.2"
                fill="var(--td-panel)"
                stroke={clamped > 0 ? palette.end : 'var(--td-border-strong)'}
                strokeWidth="1.4"
              />
              <circle
                cx={CX}
                cy={CY - 93}
                r="1.3"
                fill="var(--td-text)"
                opacity={clamped > 0 ? 0.95 : 0.45}
              />
            </g>

            {/* Glowing comet tip at arc leading edge */}
            {clamped > 0 && (
              <g filter={`url(#${glowId})`}>
                <circle cx={tipPos.x} cy={tipPos.y} r="6.4" fill={palette.end} opacity="0.42" />
                <circle cx={tipPos.x} cy={tipPos.y} r="3.2" fill={palette.tip} />
              </g>
            )}
          </svg>

          {/* Center Digital Instrument Cluster (strict tabular-nums + animated readout) */}
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center pt-1 text-center">
            <div className="flex items-baseline justify-center">
              <span className="font-mono text-[48px] leading-none font-bold tracking-[-0.04em] tabular-nums sm:text-[54px] xl:text-[58px]">
                {animatedPct}
              </span>
              <span className="td-text-muted ml-0.5 font-mono text-lg font-semibold sm:text-xl">
                %
              </span>
            </div>

            {/* Mechanical odometer counter */}
            <div className="td-recessed mt-2 inline-flex items-center gap-1.5 rounded-md px-2.5 py-0.5 font-mono text-[11px] font-semibold tracking-wide tabular-nums">
              <span>{completedStr}</span>
              <span className="td-text-muted">/</span>
              <span className="td-text-secondary">{totalStr}</span>
              <span className="td-text-muted text-[9px] tracking-[0.1em]">
                {t('speedo.suites')}
              </span>
            </div>

            {/* Velocity readout */}
            <div className="td-text-secondary mt-1.5 font-mono text-[11px] tabular-nums">
              {velocityLabel}
            </div>
          </div>
        </div>
      </div>

      {/* Bottom chronometer & ETA pill bar */}
      <div className="relative z-10 flex w-full flex-wrap items-center justify-center gap-2">
        <div className="td-recessed inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-mono text-xs tabular-nums">
          <Clock className="td-text-muted h-3.5 w-3.5" />
          <span className="font-semibold">{formatClockMs(elapsedMs)}</span>
          <span className="td-text-muted text-[10px]">{t('speedo.elapsed')}</span>
        </div>

        {run && !isTerminalPhase(run.phase) && !showIdleGrace && run.etaMs != null && (
          <div className="td-recessed inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-mono text-xs tabular-nums">
            <Timer className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
            <span className="font-semibold">{formatDuration(run.etaMs)}</span>
            <span className="td-text-muted text-[10px]">{t('speedo.eta')}</span>
          </div>
        )}

        {showIdleGrace && (
          <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/12 px-3 py-1 font-mono text-xs font-semibold text-amber-800 tabular-nums dark:text-amber-300">
            <Timer className="h-3.5 w-3.5" />
            <span>{formatIdleSec(idleSec)}</span>
            <span className="text-[10px] opacity-80">{t('speedo.warm')}</span>
          </div>
        )}

        {!run && (
          <div className="td-recessed td-text-muted inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-mono text-[11px]">
            <span>
              {connectionState === 'offline'
                ? t('speedo.daemonDisconnected')
                : t('speedo.readyForTelemetry')}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
