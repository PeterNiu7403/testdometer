import {
  buildAgentFailureContext,
  computeStallRatio,
  isTerminalPhase,
  type ActiveSuite,
  type RunSnapshot,
} from '@testdometer/protocol';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  Cpu,
  Gauge,
  History,
  Layers,
  Moon,
  Play,
  Power,
  Radar,
  Square,
  Sun,
  Timer,
} from 'lucide-react';
import { useId, useState } from 'react';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber';
import type { UseTelemetryResult } from '../hooks/useTelemetry';
import type { ThemeMode } from '../hooks/useTheme';
import { useI18n } from '../i18n/useLocale';
import {
  computeRunProgress,
  copyToClipboard,
  formatClockMs,
  formatDuration,
  formatIdleSec,
  formatRelativeTime,
  formatSuiteLabel,
  getLiveElapsedMs,
  getLiveIdleGraceRemaining,
  getLiveSuiteDurationMs,
  getRunHealthTone,
  invokeTauri,
  isTauriRuntime,
  localizePhase,
  stripAnsi,
  type RunHealthTone,
} from '../lib/format';

interface PopoverViewProps {
  telemetry: UseTelemetryResult;
  nowMs: number;
  theme: ThemeMode;
  onToggleTheme: () => void;
}

const MINI_CX = 80;
const MINI_CY = 82;
const MINI_R = 58;
const MINI_START = -125;
const MINI_SWEEP = 250;
const MINI_END = MINI_START + MINI_SWEEP;
const MAX_VISIBLE_LANES = 3;

function polar(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function arcPath(cx: number, cy: number, r: number, startAngle: number, endAngle: number) {
  const s = polar(cx, cy, r, startAngle);
  const e = polar(cx, cy, r, endAngle);
  const large = endAngle - startAngle <= 180 ? '0' : '1';
  return `M ${s.x.toFixed(2)} ${s.y.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${e.x.toFixed(2)} ${e.y.toFixed(2)}`;
}

const MINI_TONE_ACCENT: Record<RunHealthTone, string> = {
  idle: 'var(--td-sky)',
  running: 'var(--td-sky)',
  warning: 'var(--td-amber)',
  idle_grace: 'var(--td-amber)',
  failed: 'var(--td-crimson)',
  aborted: 'var(--td-amber)',
  passed: 'var(--td-emerald)',
};

export function PopoverView({ telemetry, nowMs, theme, onToggleTheme }: PopoverViewProps) {
  const { locale, toggleLocale, t } = useI18n();
  const uid = useId().replace(/:/g, '');
  const { overview, allRuns, connectionState, startDemo, stopDemo, stopIdle } = telemetry;
  const [busy, setBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const activeRuns = overview?.activeRuns ?? [];
  const recentRuns = overview?.recentRuns ?? [];
  const primaryRun: RunSnapshot | null = activeRuns[0] ?? allRuns[0] ?? null;
  const hasActiveDemo = activeRuns.some((r) => r.source === 'demo');

  const progress = computeRunProgress(primaryRun);
  const animatedProgress = Math.round(useAnimatedNumber(progress, 400));
  const tone = getRunHealthTone(primaryRun, nowMs);
  const accent = MINI_TONE_ACCENT[tone];
  const isRunning = Boolean(
    primaryRun && !isTerminalPhase(primaryRun.phase) && primaryRun.phase !== 'idle_grace',
  );

  // Live host CPU %
  const hostHealth = overview?.hostHealth;
  const cpuCores = hostHealth?.cpuCores ?? 0;
  const cpuPct = Math.max(
    0,
    Math.min(
      100,
      Math.round(
        hostHealth?.cpuUsagePct ??
          primaryRun?.hostMetrics?.cpuUsagePct ??
          (hostHealth?.loadAvg1m !== undefined && cpuCores > 0
            ? (hostHealth.loadAvg1m / cpuCores) * 100
            : 0),
      ),
    ),
  );

  // Collect active lane rows across active runs (sorted hottest first)
  const activeLaneRows: Array<{ run: RunSnapshot; suite: ActiveSuite }> = [];
  for (const run of activeRuns) {
    for (const suite of run.activeSuites) {
      activeLaneRows.push({ run, suite });
    }
  }
  activeLaneRows.sort((a, b) => {
    const sa = computeStallRatio(a.suite, nowMs);
    const sb = computeStallRatio(b.suite, nowMs);
    return sb.ratio - sa.ratio;
  });

  // Compute output silence / stall risk level (aligned with Cockpit Dual-Channel VU Rack)
  const silenceStatus = (() => {
    const hasStalled = Boolean(primaryRun && primaryRun.counts.stalled > 0);
    if (activeLaneRows.length === 0 && !hasStalled) {
      return { level: 'idle' as const, maxIdle: 0 };
    }
    let level: 'flowing' | 'warn' | 'risk' = 'flowing';
    let maxIdle = 0;
    for (const { suite } of activeLaneRows) {
      const a = computeStallRatio(suite, nowMs);
      maxIdle = Math.max(maxIdle, a.idleSec);
      const timeoutSec = a.timeoutSec ?? (a.warnSec ? a.warnSec * 2 : 120);
      const ratio = Math.min(1, a.idleSec / Math.max(1, timeoutSec));
      if (a.level === 'stalled' || ratio >= 0.8) level = 'risk';
      else if (level !== 'risk' && (a.level === 'warning' || ratio >= 0.48)) level = 'warn';
    }
    if (hasStalled) level = 'risk';
    return { level, maxIdle };
  })();

  const silenceLabel =
    silenceStatus.level === 'risk'
      ? t('popover.silence.risk')
      : silenceStatus.level === 'warn'
        ? t('popover.silence.warn')
        : silenceStatus.level === 'flowing'
          ? t('popover.silence.flowing')
          : t('popover.silence.idle');

  // Scope inline failure banner strictly to the focused primary run so it always matches the FAIL counter above
  const failureSpotlight =
    primaryRun && primaryRun.recentFailures.length > 0
      ? { run: primaryRun, failure: primaryRun.recentFailures[0]! }
      : null;

  const idleGraceRun =
    activeRuns.find((r) => r.phase === 'idle_grace' || r.idleGrace?.active) ?? null;

  const openWindow = async (opts: { mode?: 'cockpit' | 'pro'; discover?: boolean } = {}) => {
    const mode = opts.mode ?? 'cockpit';
    try {
      window.localStorage.setItem('testdometer:pending-mode', `${mode}:${Date.now()}`);
    } catch {
      // ignore
    }
    if (isTauriRuntime()) {
      if (opts.discover) {
        void invokeTauri('trigger_discover');
      }
      await invokeTauri('open_main_window');
      await invokeTauri('hide_popover');
      return;
    }
    const params = new URLSearchParams();
    if (mode === 'pro') params.set('mode', 'pro');
    if (opts.discover) params.set('discover', '1');
    const qs = params.toString();
    const targetHash = qs ? `#/?${qs}` : '#/';
    window.open(`${window.location.pathname}${targetHash}`, '_blank');
  };

  const handleToggleDemo = async () => {
    setBusy(true);
    try {
      if (hasActiveDemo) {
        await stopDemo();
      } else {
        await startDemo();
      }
    } catch {
      // handled by daemon status
    } finally {
      setBusy(false);
    }
  };

  const handleReleaseIdle = async (run: RunSnapshot) => {
    setBusy(true);
    try {
      await stopIdle(run.runId, run.project);
    } catch {
      // ignore
    } finally {
      setBusy(false);
    }
  };

  const handleCopyFailure = async () => {
    if (!failureSpotlight) return;
    const { run, failure } = failureSpotlight;
    const text = failure.agentPromptContext?.trim() || buildAgentFailureContext(run, failure);
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedId(failure.suiteId);
      window.setTimeout(() => setCopiedId(null), 1600);
    }
  };

  const trackD = arcPath(MINI_CX, MINI_CY, MINI_R, MINI_START, MINI_END);
  const trackLen = (2 * Math.PI * MINI_R * MINI_SWEEP) / 360;
  const dashOffset = trackLen * (1 - progress / 100);
  const tipAngle = MINI_START + (progress / 100) * MINI_SWEEP;
  const tipPt = polar(MINI_CX, MINI_CY, MINI_R, tipAngle);

  const miniTicks = Array.from({ length: 21 }, (_, idx) => {
    const pct = (idx / 20) * 100;
    const a = MINI_START + (idx / 20) * MINI_SWEEP;
    const major = idx % 5 === 0;
    const isLit = pct <= progress && progress > 0;
    return {
      idx,
      major,
      isLit,
      p1: polar(MINI_CX, MINI_CY, MINI_R + (major ? 4.5 : 6.5), a),
      p2: polar(MINI_CX, MINI_CY, MINI_R + 10, a),
    };
  });

  const activeConcurrency = activeRuns
    .filter((r) => !isTerminalPhase(r.phase) && r.phase !== 'idle_grace')
    .reduce((sum, r) => {
      const laneSet = new Set(r.activeSuites.map((s) => s.lane || 'default'));
      return sum + Math.max(laneSet.size, r.activeSuites.length, r.counts.running ?? 0);
    }, 0);
  const maxConcurrency = Math.max(1, hostHealth?.cpuCores ?? 1);

  // Dynamically scale visible lane limit so lane cards + overflow pill fit unclipped inside 380x520
  const visibleLaneLimit =
    failureSpotlight && idleGraceRun
      ? 1
      : failureSpotlight || idleGraceRun
        ? 2
        : MAX_VISIBLE_LANES;
  const visibleLanes = activeLaneRows.slice(0, visibleLaneLimit);
  const overflowLaneCount = Math.max(0, activeLaneRows.length - visibleLaneLimit);

  // Show recent runs whenever idle or <= 1 active lane so 380x520 stays jewel-like with zero clipping
  const showRecentRuns = activeLaneRows.length <= 1 && allRuns.length > 0;
  const recentList = (recentRuns.length > 0 ? recentRuns : allRuns).slice(0, 3);

  const connectionLabel = {
    live: t('connection.ready'),
    connecting: t('connection.connecting'),
    reconnecting: t('connection.reconnecting'),
    offline: t('connection.offline'),
  }[connectionState];

  return (
    <div className="td-canvas flex h-screen w-full max-w-[380px] flex-col overflow-hidden">
      {/* Top: Crisp Mini Cockpit Gauge Hero */}
      <header className="td-panel relative shrink-0 overflow-hidden border-x-0 border-t-0 px-3.5 pt-2.5 pb-2.5">
        <div className="mb-1 flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                connectionState === 'live'
                  ? 'bg-emerald-500 dark:bg-emerald-400'
                  : connectionState === 'offline'
                    ? 'bg-rose-500'
                    : 'bg-amber-500 animate-pulse'
              }`}
            />
            <span className="truncate text-xs font-semibold tracking-tight">
              {primaryRun ? primaryRun.project : 'Testdometer'}
            </span>
            {primaryRun?.framework && (
              <span className="td-recessed td-text-muted shrink-0 rounded px-1.5 py-0.2 font-mono text-[9px]">
                {primaryRun.framework}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <span className="td-recessed td-text-muted rounded-full px-2 py-0.5 font-mono text-[10px] tabular-nums">
              {connectionState === 'offline'
                ? t('popover.status.offline')
                : activeRuns.length > 0
                  ? t('popover.status.live', { count: activeRuns.length })
                  : t('popover.status.standby')}
            </span>

            {/* Compact 中/EN live language toggle */}
            <button
              type="button"
              onClick={toggleLocale}
              className="td-recessed td-cta hover:border-sky-500/45 inline-flex items-center rounded-full px-1.5 py-0.5 font-mono text-[9px] font-semibold"
              title={locale === 'en' ? t('header.lang.toZh') : t('header.lang.toEn')}
              aria-label={t('header.lang.aria')}
            >
              <span className={locale === 'zh' ? 'text-sky-600 dark:text-sky-300' : 'td-text-muted'}>
                中
              </span>
              <span className="td-text-muted mx-0.5 opacity-40">/</span>
              <span className={locale === 'en' ? 'text-sky-600 dark:text-sky-300' : 'td-text-muted'}>
                EN
              </span>
            </button>

            {/* Compact Dark/Light theme toggle (live-syncs with main window via storage) */}
            <button
              type="button"
              onClick={onToggleTheme}
              className="td-recessed td-cta td-text-secondary hover:border-sky-500/45 hover:text-sky-500 inline-flex h-5 w-5 items-center justify-center rounded-full"
              title={theme === 'dark' ? t('header.theme.toLight') : t('header.theme.toDark')}
              aria-label={t('header.theme.aria')}
            >
              {theme === 'dark' ? (
                <Sun className="h-2.5 w-2.5" />
              ) : (
                <Moon className="h-2.5 w-2.5" />
              )}
            </button>
          </div>
        </div>

        {/* 132px Mini Speedometer + Pass/Fail/Elapsed Side Telemetry */}
        <div className="flex items-center gap-3">
          <div className="relative h-[118px] w-[134px] shrink-0">
            <svg viewBox="0 0 160 144" className="h-full w-full overflow-visible" aria-hidden="true">
              <defs>
                <filter id={`mini-glow-${uid}`} x="-30%" y="-30%" width="160%" height="160%">
                  <feGaussianBlur stdDeviation="2.6" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>

              {miniTicks.map((tick) => (
                <line
                  key={tick.idx}
                  x1={tick.p1.x}
                  y1={tick.p1.y}
                  x2={tick.p2.x}
                  y2={tick.p2.y}
                  stroke={
                    tick.isLit
                      ? accent
                      : tick.major
                        ? 'var(--td-tick-major)'
                        : 'var(--td-tick-minor)'
                  }
                  strokeOpacity={tick.isLit ? (tick.major ? 0.95 : 0.65) : 0.75}
                  strokeWidth={tick.major ? 1.5 : 0.9}
                  strokeLinecap="round"
                  style={{ transition: 'stroke 240ms ease, stroke-opacity 240ms ease' }}
                />
              ))}

              <path
                d={trackD}
                fill="none"
                stroke="var(--td-track-groove)"
                strokeWidth="8.5"
                strokeLinecap="round"
              />
              <path
                d={trackD}
                fill="none"
                stroke={accent}
                strokeWidth="8.5"
                strokeLinecap="round"
                strokeDasharray={trackLen}
                strokeDashoffset={dashOffset}
                filter={progress > 0 ? `url(#mini-glow-${uid})` : undefined}
                style={{
                  transition: 'stroke-dashoffset 440ms cubic-bezier(0.22, 1, 0.36, 1)',
                }}
              />
              {progress > 0 && (
                <circle
                  cx={tipPt.x}
                  cy={tipPt.y}
                  r="3.2"
                  fill={accent}
                  filter={`url(#mini-glow-${uid})`}
                />
              )}
            </svg>

            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center pt-2 text-center">
              <div className="flex items-baseline">
                <span className="font-mono text-[26px] leading-none font-bold tracking-tight tabular-nums">
                  {animatedProgress}
                </span>
                <span className="td-text-muted ml-0.5 font-mono text-[11px] font-semibold">%</span>
              </div>
              <span className="td-text-muted mt-1 font-mono text-[9px] tabular-nums">
                {primaryRun
                  ? `${primaryRun.counts.completed}/${primaryRun.counts.total || '—'}`
                  : t('speedo.badge.standby')}
              </span>
            </div>
          </div>

          {/* Right counters beside mini gauge */}
          <div className="grid min-w-0 flex-1 grid-cols-2 gap-1.5 font-mono tabular-nums">
            <div className="td-recessed rounded-lg px-2 py-1.5">
              <div className="td-text-muted text-[9px]">{t('popover.pass')}</div>
              <div
                className={`text-xs font-bold ${
                  (primaryRun?.counts.passed ?? 0) > 0
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'td-text-muted'
                }`}
              >
                {primaryRun?.counts.passed ?? 0}
              </div>
            </div>
            <div className="td-recessed rounded-lg px-2 py-1.5">
              <div className="td-text-muted text-[9px]">{t('popover.fail')}</div>
              <div
                className={`text-xs font-bold ${
                  (primaryRun?.counts.failed ?? 0) > 0
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'td-text-muted'
                }`}
              >
                {primaryRun?.counts.failed ?? 0}
              </div>
            </div>
            <div className="td-recessed col-span-2 flex items-center justify-between rounded-lg px-2 py-1.5">
              <span className="td-text-muted truncate text-[9px]">
                {isRunning
                  ? t('popover.elapsed')
                  : primaryRun
                    ? localizePhase(primaryRun.phase, locale)
                    : t('popover.daemon')}
              </span>
              <span className="shrink-0 text-xs font-semibold">
                {primaryRun
                  ? formatClockMs(getLiveElapsedMs(primaryRun, nowMs))
                  : connectionLabel}
              </span>
            </div>
          </div>
        </div>
      </header>

      {/* Scrollable Middle: Load & Thermal Mini-Strip + Up to 3 Unclipped Active Lanes + Recent Runs */}
      <div className="min-h-0 flex-1 space-y-2 overflow-x-hidden overflow-y-auto p-2.5">
        {/* Compact System Load & Thermal Mini-Strip */}
        <section className="grid grid-cols-3 gap-1.5 font-mono text-[10px] tabular-nums">
          <div className="td-panel flex items-center justify-between rounded-lg px-2 py-1.5">
            <span className="td-text-muted inline-flex items-center gap-1">
              <Cpu className="h-3 w-3 text-sky-500 dark:text-sky-400" />
              {t('popover.cpu')}
            </span>
            <span className="font-semibold">{cpuPct}%</span>
          </div>

          <div className="td-panel flex items-center justify-between rounded-lg px-2 py-1.5">
            <span className="td-text-muted inline-flex items-center gap-1">
              <Layers className="h-3 w-3 text-sky-500 dark:text-sky-400" />
              {t('popover.lanes')}
            </span>
            <span className="font-semibold">
              {activeConcurrency}/{maxConcurrency}
            </span>
          </div>

          <div className="td-panel flex items-center justify-between rounded-lg px-2 py-1.5">
            <span className="td-text-muted inline-flex items-center gap-1">
              <Activity
                className={`h-3 w-3 ${
                  silenceStatus.level === 'risk'
                    ? 'text-rose-500'
                    : silenceStatus.level === 'warn'
                      ? 'text-amber-500'
                      : silenceStatus.level === 'flowing'
                        ? 'text-emerald-500 dark:text-emerald-400'
                        : 'td-text-muted'
                }`}
              />
              {t('popover.silence')}
            </span>
            <span
              className={`font-bold ${
                silenceStatus.level === 'risk'
                  ? 'text-rose-600 dark:text-rose-400'
                  : silenceStatus.level === 'warn'
                    ? 'text-amber-700 dark:text-amber-400'
                    : silenceStatus.level === 'flowing'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'td-text-muted'
              }`}
            >
              {silenceLabel}
            </span>
          </div>
        </section>

        {/* First Failure Banner with 1-click Copy Fix Context */}
        {failureSpotlight && (
          <section className="rounded-xl border border-rose-500/35 bg-rose-500/[0.08] p-2">
            <div className="flex items-center justify-between gap-2 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
              <span
                className="inline-flex min-w-0 items-center gap-1"
                title={failureSpotlight.failure.suiteName}
              >
                <AlertTriangle className="h-3 w-3 shrink-0" />
                <span className="truncate">
                  {t('popover.failurePrefix', {
                    suite: formatSuiteLabel(failureSpotlight.failure.suiteName).label,
                  })}
                </span>
              </span>
            </div>
            <p className="td-text-secondary mt-1 line-clamp-2 font-mono text-[10px] leading-snug break-words">
              {stripAnsi(failureSpotlight.failure.message)}
            </p>
            <button
              type="button"
              onClick={() => void handleCopyFailure()}
              className="td-cta mt-1.5 flex w-full items-center justify-center gap-1.5 rounded-lg bg-rose-500/18 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-500/26 dark:text-rose-200"
            >
              {copiedId === failureSpotlight.failure.suiteId ? (
                <>
                  <Check className="h-3 w-3" />
                  <span>{t('triage.copiedAgentContext')}</span>
                </>
              ) : (
                <>
                  <Bot className="h-3 w-3" />
                  <span>{t('triage.copyAgentContext')}</span>
                </>
              )}
            </button>
          </section>
        )}

        {/* Idle-Grace Countdown + Quick Release */}
        {idleGraceRun && (
          <section className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-2.5 py-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1 font-mono text-[11px] font-semibold text-amber-800 tabular-nums dark:text-amber-300">
                <Timer className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {t('popover.idleSec', {
                    time: formatIdleSec(getLiveIdleGraceRemaining(idleGraceRun, nowMs)),
                  })}
                </span>
              </div>
              <div className="td-text-muted truncate font-mono text-[10px]">
                {idleGraceRun.project}
              </div>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleReleaseIdle(idleGraceRun)}
              className="td-cta inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500 px-2 py-1 text-[11px] font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
            >
              <Power className="h-3 w-3" />
              <span>{t('popover.release')}</span>
            </button>
          </section>
        )}

        {/* Active Lane Progress Bars (strictly up to 3 complete, unclipped cards + overflow pill) */}
        {visibleLanes.length > 0 && (
          <section className="space-y-1.5">
            <div className="td-text-muted flex items-center justify-between px-0.5 font-mono text-[10px]">
              <span>{t('popover.activeLanes')}</span>
              <span className="tabular-nums">
                {t('popover.runningCount', { count: activeLaneRows.length })}
              </span>
            </div>
            {visibleLanes.map(({ suite }) => {
              const liveMs = getLiveSuiteDurationMs(suite, nowMs);
              const stall = computeStallRatio(suite, nowMs);
              const pct =
                typeof suite.progress === 'number' && Number.isFinite(suite.progress)
                  ? Math.max(6, Math.min(100, Math.round(suite.progress > 1 ? suite.progress : suite.progress * 100)))
                  : suite.expectedDurationMs && suite.expectedDurationMs > 0
                    ? Math.max(8, Math.min(96, Math.round((liveMs / suite.expectedDurationMs) * 100)))
                    : null;

              const timeoutSec = stall.timeoutSec ?? (stall.warnSec ? stall.warnSec * 2 : 120);
              const effectiveRatio = Math.min(1, stall.idleSec / Math.max(1, timeoutSec));
              const isStallRisk = stall.level === 'stalled' || effectiveRatio >= 0.8;
              const isStallWarn = !isStallRisk && (stall.level === 'warning' || effectiveRatio >= 0.48);

              const barCls = isStallRisk
                ? 'bg-rose-500'
                : isStallWarn
                  ? 'bg-amber-500 dark:bg-amber-400'
                  : 'bg-gradient-to-r from-sky-600 to-cyan-400 dark:from-sky-500 dark:to-cyan-300';

              return (
                <div key={suite.id} className="td-panel rounded-lg px-2.5 py-1.5">
                  <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                    <span className="truncate font-semibold">{suite.lane}</span>
                    <span
                      className={`shrink-0 tabular-nums ${
                        isStallRisk
                          ? 'font-semibold text-rose-600 dark:text-rose-400'
                          : isStallWarn
                            ? 'font-semibold text-amber-700 dark:text-amber-400'
                            : 'td-text-muted'
                      }`}
                    >
                      {isStallRisk || isStallWarn || stall.level !== 'healthy'
                        ? t('cockpit.lanes.idleSec', { sec: Math.round(stall.idleSec) })
                        : formatDuration(liveMs)}
                    </span>
                  </div>
                  <div
                    className="td-text-secondary mt-0.5 truncate font-mono text-[10px]"
                    title={suite.name}
                  >
                    {formatSuiteLabel(suite.name).label}
                  </div>
                  <div className="relative mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-400/18 dark:bg-white/[0.08]">
                    {pct !== null ? (
                      <div
                        className={`relative h-full overflow-hidden rounded-full ${barCls}`}
                        style={{
                          width: `${pct}%`,
                          transition: 'width 400ms cubic-bezier(0.22, 1, 0.36, 1)',
                        }}
                      >
                        <span className="animate-cockpit-shimmer absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/55 to-transparent" />
                      </div>
                    ) : (
                      <div className="animate-lane-scan h-full w-1/3 rounded-full bg-sky-500/80 dark:bg-sky-400/80" />
                    )}
                  </div>
                </div>
              );
            })}

            {overflowLaneCount > 0 && (
              <button
                type="button"
                onClick={() => void openWindow({ mode: 'pro' })}
                className="td-recessed td-cta hover:border-sky-500/45 flex w-full items-center justify-center gap-1.5 rounded-full px-3 py-1.5 font-mono text-[10px] font-medium text-sky-700 dark:text-sky-300"
              >
                <span>
                  {t('popover.moreLanes', {
                    count: overflowLaneCount,
                    laneWord:
                      overflowLaneCount === 1
                        ? t('lanes.laneSingle')
                        : t('lanes.lanePlural'),
                  })}
                </span>
                <ArrowUpRight className="h-3 w-3 shrink-0" />
              </button>
            )}
          </section>
        )}

        {/* Recent Runs Compact List (fills space meaningfully when idle or <= 1 active lane) */}
        {showRecentRuns ? (
          <section className="space-y-1.5">
            <div className="td-text-muted flex items-center justify-between px-0.5 font-mono text-[10px]">
              <span className="inline-flex items-center gap-1">
                <History className="h-3 w-3" />
                <span>{t('popover.recentRuns')}</span>
              </span>
              <span className="tabular-nums">{allRuns.length}</span>
            </div>
            <div className="td-panel divide-y divide-[var(--td-border)] overflow-hidden rounded-xl">
              {recentList.map((run) => {
                const active = !isTerminalPhase(run.phase);
                const dotCls = active
                  ? run.phase === 'idle_grace'
                    ? 'bg-amber-500 dark:bg-amber-400'
                    : run.counts.failed > 0 || run.counts.stalled > 0
                      ? 'bg-rose-500 animate-pulse'
                      : 'bg-sky-500 animate-pulse dark:bg-sky-400'
                  : run.phase === 'passed'
                    ? 'bg-emerald-500 dark:bg-emerald-400'
                    : run.phase === 'aborted'
                      ? 'bg-amber-500 dark:bg-amber-400'
                      : 'bg-rose-500';

                return (
                  <button
                    key={run.runId}
                    type="button"
                    onClick={() => void openWindow({ mode: 'cockpit' })}
                    className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left transition-colors hover:bg-current/[0.03]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotCls}`} />
                      <div className="min-w-0">
                        <div className="truncate text-[11px] font-semibold">{run.project}</div>
                        <div className="td-text-muted truncate font-mono text-[9px]">
                          {run.framework} · {formatRelativeTime(run.updatedAt, nowMs, locale)}
                        </div>
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-mono text-[10px] tabular-nums">
                      <div>
                        <span>
                          {run.counts.completed}/{run.counts.total || run.counts.completed}
                        </span>
                        {run.counts.failed > 0 && (
                          <span className="ml-1 text-rose-600 dark:text-rose-400">
                            ({run.counts.failed}✕)
                          </span>
                        )}
                      </div>
                      <div className="td-text-muted text-[9px]">
                        {formatDuration(getLiveElapsedMs(run, nowMs))}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        ) : activeLaneRows.length === 0 ? (
          <div className="td-panel rounded-xl p-4 text-center">
            <p className="text-xs font-semibold">
              {connectionState === 'offline'
                ? t('popover.offlineTitle')
                : t('popover.readyTitle')}
            </p>
            <p className="td-text-muted mt-1 text-[11px] leading-relaxed">
              {connectionState === 'offline'
                ? t('popover.offlineDesc')
                : t('popover.readyDesc')}
            </p>
          </div>
        ) : null}
      </div>

      {/* Bottom Action Bar: Open Cockpit | Pro Mode | Demo/Stop | Discover */}
      <footer className="td-panel grid shrink-0 grid-cols-4 gap-1.5 border-x-0 border-b-0 px-2.5 py-2">
        <button
          type="button"
          onClick={() => void openWindow({ mode: 'cockpit' })}
          className="td-cta td-pill-active inline-flex items-center justify-center gap-1 rounded-lg bg-sky-500 px-2 py-1.5 text-[11px] font-semibold text-slate-950 hover:bg-sky-400"
          title={t('popover.btn.cockpitTitle')}
        >
          <Gauge className="h-3 w-3 shrink-0" />
          <span className="truncate">{t('popover.btn.cockpit')}</span>
        </button>

        <button
          type="button"
          onClick={() => void openWindow({ mode: 'pro' })}
          className="td-surface td-cta hover:border-sky-500/45 inline-flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium"
          title={t('popover.btn.proTitle')}
        >
          <Layers className="h-3 w-3 shrink-0 text-sky-500 dark:text-sky-400" />
          <span className="truncate">{t('popover.btn.pro')}</span>
        </button>

        <button
          type="button"
          disabled={busy || connectionState === 'offline'}
          onClick={() => void handleToggleDemo()}
          className="td-surface td-cta hover:border-sky-500/45 inline-flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium disabled:opacity-45"
        >
          {hasActiveDemo ? (
            <>
              <Square className="h-3 w-3 shrink-0 fill-current text-rose-500" />
              <span className="truncate">{t('popover.btn.stop')}</span>
            </>
          ) : (
            <>
              <Play className="h-3 w-3 shrink-0 text-sky-500 dark:text-sky-400" />
              <span className="truncate">{t('popover.btn.demo')}</span>
            </>
          )}
        </button>

        <button
          type="button"
          onClick={() => void openWindow({ mode: 'cockpit', discover: true })}
          className="td-surface td-cta hover:border-sky-500/45 inline-flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium"
          title={t('popover.btn.discoverTitle')}
        >
          <Radar className="h-3 w-3 shrink-0 text-sky-500 dark:text-sky-400" />
          <span className="truncate">{t('popover.btn.discover')}</span>
        </button>
      </footer>
    </div>
  );
}
