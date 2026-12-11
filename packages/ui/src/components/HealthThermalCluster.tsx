import { type RunSnapshot } from '@testdometer/protocol';
import { Layers, Power, ShieldCheck, Timer } from 'lucide-react';
import { useId } from 'react';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber';
import { useI18n } from '../i18n/useLocale';
import { formatIdleSec, getLiveIdleGraceRemaining } from '../lib/format';

interface HealthThermalClusterProps {
  run: RunSnapshot | null;
  nowMs: number;
  actionBusy: boolean;
  onStopIdle: (runId: string, project: string) => void;
}

interface RingSlice {
  key: string;
  value: number;
  color: string;
  startFrac: number;
  endFrac: number;
}

const CX = 78;
const CY = 78;
const R = 52;
const C = 2 * Math.PI * R;

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

export function HealthThermalCluster({
  run,
  nowMs,
  actionBusy,
  onStopIdle,
}: HealthThermalClusterProps) {
  const { t } = useI18n();
  const uid = useId().replace(/:/g, '');
  const ringGlowId = `td-health-glow-${uid}`;
  const hubGradId = `td-health-hub-${uid}`;

  const passed = run?.counts.passed ?? 0;
  const failed = run?.counts.failed ?? 0;
  const stalled = run?.counts.stalled ?? 0;
  const active = run?.activeSuites.length ?? run?.counts.running ?? 0;
  const completed = run?.counts.completed ?? 0;
  const total = run ? Math.max(run.counts.total, completed + active) : 0;
  const queued = Math.max(0, total - completed - active);

  const judged = passed + failed + stalled;
  const passRate = judged > 0 ? Math.round((passed / judged) * 100) : null;
  const animatedPassRate = Math.round(useAnimatedNumber(passRate ?? 0, 420));

  // Multi-segment ring math with fractional spans for 36 outer tick illumination
  const ringTotal = Math.max(total, passed + active + failed + stalled, 1);
  const rawSlices = run
    ? [
        { key: 'passed', value: passed, color: 'var(--td-emerald)' },
        { key: 'active', value: active, color: 'var(--td-sky)' },
        { key: 'stalled', value: stalled, color: 'var(--td-amber)' },
        { key: 'failed', value: failed, color: 'var(--td-crimson)' },
      ].filter((s) => s.value > 0)
    : [];

  let cumulativeFrac = 0;
  const slices: RingSlice[] = rawSlices.map((s) => {
    const frac = s.value / ringTotal;
    const startFrac = cumulativeFrac;
    const endFrac = startFrac + frac;
    cumulativeFrac = endFrac;
    return { ...s, startFrac, endFrac };
  });

  // 36 concentric outer calibration ticks (every 10 degrees) colored by active segment
  const outerTicks = Array.from({ length: 36 }, (_, idx) => {
    const frac = idx / 36;
    const angle = idx * 10;
    const isCardinal = idx % 9 === 0;
    const isMajor = idx % 3 === 0;
    const outer = polarToCartesian(CX, CY, 69, angle);
    const inner = polarToCartesian(CX, CY, isCardinal ? 62.5 : isMajor ? 64 : 65.5, angle);
    const matchingSlice = slices.find((s) => frac >= s.startFrac && frac < s.endFrac);
    return { idx, outer, inner, isCardinal, isMajor, color: matchingSlice?.color ?? null };
  });

  // Proportional stacked bar percentages (mirrors Left Pod's Memory bar)
  const barTotal = Math.max(total, passed + active + failed + stalled, 1);
  const passedPct = total > 0 ? (passed / barTotal) * 100 : 0;
  const activePct = total > 0 ? (active / barTotal) * 100 : 0;
  const stalledPct = total > 0 ? (stalled / barTotal) * 100 : 0;
  const failedPct = total > 0 ? (failed / barTotal) * 100 : 0;

  const showIdleGrace = Boolean(run && (run.phase === 'idle_grace' || run.idleGrace?.active));
  const idleRemainingSec = run ? getLiveIdleGraceRemaining(run, nowMs) : 0;
  const idleTotalSec = run?.idleGrace?.totalSec ?? 1200;
  const idleRatio =
    idleTotalSec > 0 ? Math.max(0, Math.min(1, idleRemainingSec / idleTotalSec)) : 0;

  const ambientGlow =
    failed > 0 || stalled > 0
      ? 'rgba(244, 63, 94, 0.16)'
      : passed > 0
        ? 'rgba(16, 185, 129, 0.16)'
        : 'rgba(14, 165, 233, 0.12)';

  const breakdownBadgeCls =
    failed > 0
      ? 'border-rose-500/35 bg-rose-500/12 text-rose-700 dark:text-rose-300'
      : stalled > 0
        ? 'border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-300'
        : completed > 0 && completed >= total
          ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
          : 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300';

  return (
    <section
      className="td-pod relative flex flex-col justify-between gap-2 overflow-hidden rounded-2xl p-4"
      aria-label={t('health.aria')}
    >
      {/* Subtle radial glow behind Pass Integrity ring (matched symmetry with Left Pod) */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-44 opacity-60 transition-opacity duration-500"
        style={{
          background: `radial-gradient(circle at 50% 48%, ${ambientGlow} 0%, transparent 66%)`,
        }}
        aria-hidden="true"
      />

      {/* Header */}
      <div className="relative z-10 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-500 dark:text-emerald-400" />
          <h2 className="text-xs font-semibold tracking-tight">{t('health.title')}</h2>
        </div>
        <div className="flex items-center gap-1.5 font-mono text-[10px] tabular-nums">
          {stalled > 0 && (
            <span className="rounded-full border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.2 text-[9px] font-semibold text-amber-800 dark:text-amber-300">
              {t('health.stalledBadge', { count: stalled })}
            </span>
          )}
          <span className="td-text-muted">
            {judged > 0 ? `${passed}/${judged}` : run ? t('health.inFlight') : t('health.ready')}
          </span>
        </div>
      </div>

      {/* Top: Centered Precision 36-Tick Pass Integrity Ring (matched symmetry with Left CPU Dial) */}
      <div className="relative z-10 flex items-center justify-center">
        <div className="relative h-[136px] w-[136px] shrink-0 lg:h-[144px] lg:w-[144px] xl:h-[148px] xl:w-[148px]">
          <svg viewBox="0 0 156 156" className="h-full w-full overflow-visible" aria-hidden="true">
            <defs>
              <radialGradient id={hubGradId} cx="50%" cy="30%" r="70%">
                <stop offset="0%" stopColor="var(--td-bevel)" stopOpacity="0.65" />
                <stop offset="100%" stopColor="var(--td-dial-well)" stopOpacity="0" />
              </radialGradient>
              <filter id={ringGlowId} x="-35%" y="-35%" width="170%" height="170%">
                <feGaussianBlur stdDeviation="2.4" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            {/* Outer milled bezel hairline rings */}
            <circle
              cx={CX}
              cy={CY}
              r={73.5}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="0.95"
            />
            <circle
              cx={CX}
              cy={CY}
              r={72.2}
              fill="none"
              stroke="var(--td-bevel)"
              strokeWidth="0.7"
              opacity="0.65"
            />

            {/* 36 fine concentric outer calibration ticks (illuminated by active slice) */}
            {outerTicks.map((tick) => (
              <line
                key={tick.idx}
                x1={tick.inner.x}
                y1={tick.inner.y}
                x2={tick.outer.x}
                y2={tick.outer.y}
                stroke={
                  tick.color ??
                  (tick.isCardinal || tick.isMajor
                    ? 'var(--td-tick-major)'
                    : 'var(--td-tick-minor)')
                }
                strokeOpacity={
                  tick.color
                    ? tick.isCardinal
                      ? 1
                      : 0.78
                    : tick.isCardinal
                      ? 0.56
                      : tick.isMajor
                        ? 0.44
                        : 0.34
                }
                strokeWidth={tick.isCardinal ? 1.5 : tick.isMajor ? 1.1 : 0.85}
                strokeLinecap="round"
                style={{ transition: 'stroke 240ms ease, stroke-opacity 240ms ease' }}
              />
            ))}

            {/* Recessed dial well + inner metallic calibration rings */}
            <circle
              cx={CX}
              cy={CY}
              r={44}
              fill="var(--td-dial-well)"
              stroke="var(--td-border-strong)"
              strokeWidth="0.95"
            />
            <circle cx={CX} cy={CY} r={43} fill={`url(#${hubGradId})`} />
            <circle
              cx={CX}
              cy={CY}
              r={39.5}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="0.85"
              strokeDasharray="1.5 3"
              opacity="0.8"
            />
            <circle
              cx={CX}
              cy={CY}
              r={35.5}
              fill="none"
              stroke="var(--td-border)"
              strokeWidth="0.75"
              opacity="0.55"
            />

            {/* Rotated multi-segment track & glowing arcs starting at 12 o'clock */}
            <g transform={`rotate(-90 ${CX} ${CY})`}>
              {/* Recessed track groove + specular hairline */}
              <circle
                cx={CX}
                cy={CY}
                r={R}
                fill="none"
                stroke="var(--td-track-groove)"
                strokeWidth="9.5"
              />
              <circle
                cx={CX}
                cy={CY}
                r={R}
                fill="none"
                stroke="var(--td-border)"
                strokeWidth="0.8"
              />

              {/* Multi-segment luminous arcs */}
              {slices.map((slice) => {
                const frac = slice.endFrac - slice.startFrac;
                const segLen = Math.max(2, frac * C - (slices.length > 1 ? 3 : 0));
                const offset = -slice.startFrac * C;
                return (
                  <circle
                    key={slice.key}
                    cx={CX}
                    cy={CY}
                    r={R}
                    fill="none"
                    stroke={slice.color}
                    strokeWidth="8.5"
                    strokeLinecap="butt"
                    strokeDasharray={`${segLen.toFixed(2)} ${(C - segLen).toFixed(2)}`}
                    strokeDashoffset={offset.toFixed(2)}
                    filter={`url(#${ringGlowId})`}
                    style={{
                      transition:
                        'stroke-dasharray 460ms cubic-bezier(0.22, 1, 0.36, 1), stroke-dashoffset 460ms cubic-bezier(0.22, 1, 0.36, 1)',
                    }}
                  />
                );
              })}
            </g>
          </svg>

          {/* Crisp centered digital readout */}
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
            {passRate !== null ? (
              <>
                <div className="flex items-baseline">
                  <span className="font-mono text-[28px] leading-none font-bold tracking-[-0.04em] tabular-nums xl:text-[30px]">
                    {animatedPassRate}
                  </span>
                  <span className="td-text-muted ml-0.5 font-mono text-xs font-semibold">%</span>
                </div>
                <span className="td-text-muted mt-1 font-mono text-[9px] tracking-[0.11em]">
                  {t('health.passRate')}
                </span>
              </>
            ) : run ? (
              <>
                <span className="font-mono text-xs font-bold tracking-wider text-sky-600 dark:text-sky-400">
                  {t('health.running')}
                </span>
                <span className="td-text-muted mt-1 font-mono text-[9px] tabular-nums">
                  {t('health.doneSummary', { completed, total })}
                </span>
              </>
            ) : (
              <>
                <span className="font-mono text-xs font-semibold tracking-wider text-sky-600 dark:text-sky-400">
                  {t('health.ready')}
                </span>
                <span className="td-text-muted mt-1 font-mono text-[8.5px] tracking-[0.11em]">
                  {t('health.passRate')}
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Middle + Bottom Stack (matching Left Pod's Memory + Oscilloscope + Throttle rhythm) */}
      <div className="relative z-10 space-y-2">
        {/* Middle: Sleek Proportional Stacked Suite Breakdown Bar */}
        <div className="td-recessed rounded-xl px-2.5 py-2">
          <div className="mb-1.5 flex items-center justify-between gap-2 font-mono text-[10px] tabular-nums">
            <span className="td-text-secondary inline-flex min-w-0 items-center gap-1.5 font-medium whitespace-nowrap">
              <Layers className="h-3 w-3 shrink-0 text-emerald-500 dark:text-emerald-400" />
              <span className="truncate tracking-wider whitespace-nowrap">
                {t('health.breakdown')}
              </span>
            </span>
            <span
              className={`shrink-0 rounded border px-1.5 py-0.2 text-[9px] font-semibold whitespace-nowrap ${breakdownBadgeCls}`}
            >
              {run ? t('health.breakdownDone', { completed, total }) : '—'}
            </span>
          </div>

          {/* Razor-sharp horizontal proportional stacked bar with quartile scale ticks */}
          <div className="relative flex h-2 w-full overflow-hidden rounded-full bg-slate-400/18 dark:bg-white/[0.07]">
            {passedPct > 0 && (
              <div
                className="h-full bg-emerald-500 transition-all duration-500 dark:bg-emerald-400"
                style={{ width: `${passedPct}%` }}
              />
            )}
            {activePct > 0 && (
              <div
                className="h-full bg-sky-500 transition-all duration-500 dark:bg-sky-400"
                style={{ width: `${activePct}%` }}
              />
            )}
            {stalledPct > 0 && (
              <div
                className="h-full bg-amber-500 transition-all duration-500 dark:bg-amber-400"
                style={{ width: `${stalledPct}%` }}
              />
            )}
            {failedPct > 0 && (
              <div
                className="h-full bg-rose-500 transition-all duration-500 dark:bg-rose-400"
                style={{ width: `${failedPct}%` }}
              />
            )}
            {[25, 50, 75].map((mark) => (
              <span
                key={mark}
                aria-hidden="true"
                className="pointer-events-none absolute top-0 bottom-0 w-px bg-[var(--td-panel)] opacity-60"
                style={{ left: `${mark}%` }}
              />
            ))}
          </div>
        </div>

        {/* Optional compact Idle Grace Cooldown + Release strip */}
        {showIdleGrace && run && (
          <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-2.5 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1 font-mono text-[11px] font-semibold whitespace-nowrap text-amber-800 tabular-nums dark:text-amber-300">
                  <Timer className="h-3.5 w-3.5 shrink-0" />
                  <span className="whitespace-nowrap">
                    {t('health.idleCountdown', { time: formatIdleSec(idleRemainingSec) })}
                  </span>
                </div>
                <div className="mt-1 h-1 w-full max-w-[96px] overflow-hidden rounded-full bg-amber-500/20">
                  <div
                    className="h-full rounded-full bg-amber-500 transition-all duration-500 dark:bg-amber-400"
                    style={{ width: `${Math.max(4, Math.round(idleRatio * 100))}%` }}
                  />
                </div>
              </div>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => onStopIdle(run.runId, run.project)}
                className="td-cta inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap text-slate-950 hover:bg-amber-400 disabled:opacity-50"
              >
                <Power className="h-3 w-3 shrink-0" />
                <span>{t('health.releaseStack')}</span>
              </button>
            </div>
          </div>
        )}

        {/* Bottom: Clean 2x2 High-Craft Telemetry Tiles (zero duplication with ring) */}
        <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
          <div className="td-recessed flex items-center justify-between rounded-xl px-3 py-2.5">
            <span className="td-text-secondary inline-flex items-center gap-1.5 text-[10px] font-medium">
              <span className="h-2 w-2 rounded-full bg-emerald-500 dark:bg-emerald-400" />
              <span>{t('health.tile.pass')}</span>
            </span>
            <span
              className={`text-base leading-none font-bold ${
                passed > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'td-text-muted'
              }`}
            >
              {passed}
            </span>
          </div>

          <div className="td-recessed flex items-center justify-between rounded-xl px-3 py-2.5">
            <span className="td-text-secondary inline-flex items-center gap-1.5 text-[10px] font-medium">
              <span className="h-2 w-2 rounded-full bg-rose-500 dark:bg-rose-400" />
              <span>{t('health.tile.fail')}</span>
            </span>
            <span
              className={`text-base leading-none font-bold ${
                failed > 0 ? 'text-rose-600 dark:text-rose-400' : 'td-text-muted'
              }`}
            >
              {failed}
            </span>
          </div>

          <div className="td-recessed flex items-center justify-between rounded-xl px-3 py-2.5">
            <span className="td-text-secondary inline-flex items-center gap-1.5 text-[10px] font-medium">
              <span
                className={`h-2 w-2 rounded-full bg-sky-500 dark:bg-sky-400 ${
                  active > 0 ? 'animate-pulse' : ''
                }`}
              />
              <span>{t('health.tile.active')}</span>
            </span>
            <span
              className={`text-base leading-none font-bold ${
                active > 0 ? 'text-sky-600 dark:text-sky-400' : 'td-text-muted'
              }`}
            >
              {active}
            </span>
          </div>

          <div className="td-recessed flex items-center justify-between rounded-xl px-3 py-2.5">
            <span className="td-text-secondary inline-flex items-center gap-1.5 text-[10px] font-medium">
              <span className="h-2 w-2 rounded-full bg-slate-400 dark:bg-slate-500" />
              <span>{t('health.tile.queue')}</span>
            </span>
            <span className="td-text-secondary text-base leading-none font-bold">{queued}</span>
          </div>
        </div>
      </div>
    </section>
  );
}
