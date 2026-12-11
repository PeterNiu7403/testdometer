import {
  computeStallRatio,
  isTerminalPhase,
  type ActiveSuite,
  type CompletedSuite,
  type HostHealth,
  type RunPhase,
  type RunSnapshot,
} from '@testdometer/protocol';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Flame,
  FolderPlus,
  Layers,
  OctagonX,
  Play,
  Radar,
  Terminal,
  Timer,
  XCircle,
} from 'lucide-react';
import { useMemo } from 'react';
import type { ConnectionState } from '../hooks/useTelemetry';
import { useI18n } from '../i18n/useLocale';
import {
  computeRunProgress,
  formatDuration,
  formatIdleSec,
  formatSuiteLabel,
  getLiveElapsedMs,
  getLiveIdleGraceRemaining,
  getLiveSuiteDurationMs,
  getRunHealthTone,
  type RunHealthTone,
} from '../lib/format';
import { HealthThermalCluster } from './HealthThermalCluster';
import { MasterSpeedometer } from './MasterSpeedometer';
import { SystemLoadCluster } from './SystemLoadCluster';
import { TestPressureMeter } from './TestPressureMeter';

interface CockpitViewProps {
  runs: RunSnapshot[];
  selectedRun: RunSnapshot | null;
  hostHealth?: HostHealth;
  cpuHistory: number[];
  connectionState: ConnectionState;
  daemonUrl: string;
  error: string | null;
  nowMs: number;
  demoBusy: boolean;
  actionBusy: boolean;
  onSelectRun: (runId: string) => void;
  onStartDemo: () => void;
  onOpenDiscover: () => void;
  onAbortRun: (runId: string) => void;
  onStopIdle: (runId: string, project: string) => void;
  onInspectIssueInPro: (suiteId?: string) => void;
  onInspectLaneInPro: (lane: string, suiteId?: string) => void;
  onOpenProMode: () => void;
}

function getDriveStageIndex(phase: RunPhase): number {
  if (phase === 'queued' || phase === 'starting') return 0;
  if (phase === 'preparing') return 1;
  if (phase === 'running') return 2;
  if (phase === 'cleaning') return 3;
  if (phase === 'idle_grace') return 4;
  return 5;
}

const AMBIENT_STAGE_GLOW: Record<RunHealthTone, string> = {
  idle: 'rgba(14, 165, 233, 0.08)',
  running: 'rgba(14, 165, 233, 0.14)',
  passed: 'rgba(16, 185, 129, 0.14)',
  warning: 'rgba(245, 158, 11, 0.16)',
  idle_grace: 'rgba(245, 158, 11, 0.13)',
  failed: 'rgba(244, 63, 94, 0.17)',
  aborted: 'rgba(245, 158, 11, 0.14)',
};

interface LaneTrackItem {
  lane: string;
  activeSuite: ActiveSuite | null;
  completed: CompletedSuite[];
  passedCount: number;
  failedCount: number;
  totalDurationMs: number;
}

export function CockpitView({
  runs,
  selectedRun,
  hostHealth,
  cpuHistory,
  connectionState,
  daemonUrl,
  error,
  nowMs,
  demoBusy,
  actionBusy,
  onSelectRun,
  onStartDemo,
  onOpenDiscover,
  onAbortRun,
  onStopIdle,
  onInspectIssueInPro,
  onInspectLaneInPro,
  onOpenProMode,
}: CockpitViewProps) {
  const { t } = useI18n();
  const progress = computeRunProgress(selectedRun);
  const tone = getRunHealthTone(selectedRun, nowMs);
  const isOffline = connectionState === 'offline';

  const driveStages = useMemo(
    () => [
      { id: 'lock', label: t('cockpit.stage.lock') },
      { id: 'prepare', label: t('cockpit.stage.prepare') },
      { id: 'run', label: t('cockpit.stage.run') },
      { id: 'cleanup', label: t('cockpit.stage.cleanup') },
      { id: 'idle', label: t('cockpit.stage.idle') },
    ],
    [t],
  );

  // Detect conditional actionable alert (ONLY when failed > 0, stalled > 0, or stall warning active)
  const alertSpotlight = useMemo(() => {
    if (!selectedRun) return null;

    const failCount = Math.max(selectedRun.counts.failed, selectedRun.recentFailures.length);
    if (failCount > 0) {
      const firstFail = selectedRun.recentFailures[0];
      const formatted = firstFail ? formatSuiteLabel(firstFail.suiteName) : null;
      return {
        severity: 'critical' as const,
        headline:
          failCount === 1
            ? t('cockpit.alert.failureSingle')
            : t('cockpit.alert.failurePlural', { count: failCount }),
        subject: formatted ? formatted.label : t('cockpit.alert.suiteFault'),
        fullSubject: formatted?.full,
        suiteId: firstFail?.suiteId,
      };
    }

    const stalledActive = selectedRun.activeSuites.find((s) => {
      const a = computeStallRatio(s, nowMs);
      return s.status === 'stalled' || a.level === 'stalled';
    });
    if (stalledActive || selectedRun.counts.stalled > 0) {
      const formatted = stalledActive ? formatSuiteLabel(stalledActive.name) : null;
      return {
        severity: 'critical' as const,
        headline: t('cockpit.alert.suiteStalled'),
        subject: formatted
          ? formatted.label
          : t('cockpit.alert.stalledCount', { count: selectedRun.counts.stalled }),
        fullSubject: formatted?.full,
        suiteId: stalledActive?.id,
      };
    }

    const warningActive = selectedRun.activeSuites.find((s) => {
      const a = computeStallRatio(s, nowMs);
      return s.status === 'stall_warning' || a.level === 'warning';
    });
    if (warningActive) {
      const assess = computeStallRatio(warningActive, nowMs);
      const formatted = formatSuiteLabel(warningActive.name);
      return {
        severity: 'warning' as const,
        headline: t('cockpit.alert.stallWarning'),
        subject: t('cockpit.alert.silentSubject', {
          suite: formatted.label,
          sec: Math.round(assess.idleSec),
        }),
        fullSubject: formatted.full,
        suiteId: warningActive.id,
      };
    }

    return null;
  }, [selectedRun, nowMs, t]);

  // Build live lane progress bars (prioritize active lanes, then lanes with completed suites)
  const laneTracks = useMemo<LaneTrackItem[]>(() => {
    if (!selectedRun) return [];
    const map = new Map<string, LaneTrackItem>();
    const ensure = (lane: string): LaneTrackItem => {
      const key = lane || 'default';
      let item = map.get(key);
      if (!item) {
        item = {
          lane: key,
          activeSuite: null,
          completed: [],
          passedCount: 0,
          failedCount: 0,
          totalDurationMs: 0,
        };
        map.set(key, item);
      }
      return item;
    };

    if (selectedRun.laneNames) {
      for (const name of selectedRun.laneNames) {
        ensure(name);
      }
    }
    for (const suite of selectedRun.activeSuites) {
      const entry = ensure(suite.lane);
      if (!entry.activeSuite) {
        entry.activeSuite = suite;
      }
    }
    for (const suite of selectedRun.completedSuites) {
      const entry = ensure(suite.lane);
      entry.completed.push(suite);
      entry.totalDurationMs += suite.durationMs;
      if (suite.status === 'passed') entry.passedCount += 1;
      if (suite.status === 'failed' || suite.status === 'stalled') entry.failedCount += 1;
    }

    return Array.from(map.values()).sort((a, b) => {
      if (a.activeSuite && !b.activeSuite) return -1;
      if (!a.activeSuite && b.activeSuite) return 1;
      if (a.activeSuite && b.activeSuite) {
        const ratioDiff =
          computeStallRatio(b.activeSuite, nowMs).ratio -
          computeStallRatio(a.activeSuite, nowMs).ratio;
        if (Math.abs(ratioDiff) > 1e-6) return ratioDiff;
      }
      return b.completed.length - a.completed.length;
    });
  }, [selectedRun, nowMs]);

  const terminal = selectedRun ? isTerminalPhase(selectedRun.phase) : false;
  const activeStageIdx = selectedRun ? getDriveStageIndex(selectedRun.phase) : -1;
  const isActivelyRunning = Boolean(
    selectedRun && !terminal && selectedRun.phase !== 'idle_grace',
  );
  const primaryActiveSuite = selectedRun?.activeSuites[0] ?? null;
  const liveElapsedMs = selectedRun ? getLiveElapsedMs(selectedRun, nowMs) : 0;
  const idleRemainingSec = selectedRun ? getLiveIdleGraceRemaining(selectedRun, nowMs) : 0;
  const isExternalAutoCaptured = selectedRun?.source === 'process-watcher';
  const hasMiddleBanner = Boolean(
    selectedRun &&
      (alertSpotlight ||
        selectedRun.phase === 'passed' ||
        isActivelyRunning ||
        selectedRun.phase === 'idle_grace' ||
        selectedRun.phase === 'aborted'),
  );
  const externalCaptureBadge = isExternalAutoCaptured ? (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-500/14 dark:text-emerald-300"
      title={t('external.autoCapturedTitle')}
    >
      <Radar className="h-3 w-3 shrink-0" />
      <span>{t('external.autoCaptured')}</span>
    </span>
  ) : null;

  return (
    <main className="td-cockpit-grid relative min-h-0 flex-1 overflow-y-auto">
      {/* Semantic ambient radial stage glow + subtle vignette */}
      <div
        className="pointer-events-none fixed inset-x-0 top-14 bottom-0 transition-all duration-700"
        style={{
          background: `radial-gradient(64% 52% at 50% 24%, ${AMBIENT_STAGE_GLOW[tone]} 0%, transparent 72%)`,
        }}
        aria-hidden="true"
      />

      <div className="relative z-10 mx-auto flex min-h-full w-full max-w-[1440px] flex-col justify-between gap-3 px-4 py-3 sm:px-6 xl:gap-4 xl:py-4">
        {/* TOP SECTION: Asymmetric Hero Tri-Dial Instrument Cluster (28% | 44% | 28%) */}
        <div className="grid grid-cols-1 items-stretch gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.52fr)_minmax(0,1fr)] xl:gap-4">
          <SystemLoadCluster
            run={selectedRun}
            runs={runs}
            hostHealth={hostHealth}
            cpuHistory={cpuHistory}
          />

          <MasterSpeedometer
            run={selectedRun}
            progress={progress}
            tone={tone}
            nowMs={nowMs}
            connectionState={connectionState}
          />

          <HealthThermalCluster
            run={selectedRun}
            nowMs={nowMs}
            actionBusy={actionBusy}
            onStopIdle={onStopIdle}
          />
        </div>

        {/* FULL-WIDTH DUAL-CHANNEL PRO-AUDIO VU RACK (Test Pressure + Stall Risk / Output Silence) */}
        <TestPressureMeter
          run={selectedRun}
          runs={runs}
          hostHealth={hostHealth}
          nowMs={nowMs}
        />

        {/* BALANCED MIDDLE TELEMETRY BANNER (Alert / Clean Pass / Active Cyan Strip / Warm Idle / Aborted) */}
        {selectedRun && alertSpotlight ? (
          <div
            role="status"
            className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-2.5 shadow-sm transition-colors ${
              alertSpotlight.severity === 'critical'
                ? 'border-rose-500/45 bg-rose-500/[0.09] text-rose-800 dark:border-rose-400/40 dark:bg-rose-500/[0.12] dark:text-rose-200'
                : 'border-amber-500/45 bg-amber-500/[0.09] text-amber-900 dark:border-amber-400/40 dark:bg-amber-500/[0.12] dark:text-amber-200'
            }`}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                  alertSpotlight.severity === 'critical'
                    ? 'bg-rose-500/18 text-rose-600 dark:text-rose-300'
                    : 'bg-amber-500/18 text-amber-700 dark:text-amber-300'
                }`}
              >
                {alertSpotlight.severity === 'critical' ? (
                  <AlertTriangle className="h-4 w-4" />
                ) : (
                  <Flame className="h-4 w-4" />
                )}
              </span>
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
                <span className="font-semibold">{alertSpotlight.headline}</span>
                <span className="opacity-50">·</span>
                <span
                  className="truncate font-mono font-medium"
                  title={alertSpotlight.fullSubject ?? alertSpotlight.subject}
                >
                  {alertSpotlight.subject}
                </span>
                {externalCaptureBadge}
              </div>
            </div>

            <button
              type="button"
              onClick={() => onInspectIssueInPro(alertSpotlight.suiteId)}
              className={`td-cta inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold ${
                alertSpotlight.severity === 'critical'
                  ? 'bg-rose-600 text-white hover:bg-rose-500 dark:bg-rose-500 dark:text-slate-950 dark:hover:bg-rose-400'
                  : 'bg-amber-500 text-slate-950 hover:bg-amber-400'
              }`}
            >
              <span>{t('cockpit.alert.inspectInPro')}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : selectedRun && selectedRun.phase === 'passed' ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/35 bg-emerald-500/[0.08] px-4 py-2.5 text-emerald-800 shadow-sm dark:border-emerald-400/30 dark:bg-emerald-500/[0.1] dark:text-emerald-200"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/18 text-emerald-600 dark:text-emerald-300">
                <CheckCircle2 className="h-4 w-4" />
              </span>
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
                <span className="font-semibold tabular-nums">
                  {selectedRun.counts.passed === 1
                    ? t('cockpit.banner.passedSingle', {
                        duration: formatDuration(liveElapsedMs),
                      })
                    : selectedRun.counts.passed > 1
                      ? t('cockpit.banner.passedPlural', {
                          count: selectedRun.counts.passed,
                          duration: formatDuration(liveElapsedMs),
                        })
                      : t('cockpit.banner.passedClean', {
                          duration: formatDuration(liveElapsedMs),
                        })}
                </span>
                {selectedRun.branch && (
                  <>
                    <span className="opacity-45">·</span>
                    <span className="truncate font-mono text-[11px] opacity-80">
                      {selectedRun.branch}
                    </span>
                  </>
                )}
                {externalCaptureBadge}
              </div>
            </div>

            <button
              type="button"
              onClick={onOpenProMode}
              className="td-cta inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
            >
              <span>{t('cockpit.banner.viewBreakdown')}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : selectedRun && isActivelyRunning ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-500/30 bg-sky-500/[0.06] px-4 py-2 text-sky-900 shadow-sm dark:border-sky-400/25 dark:bg-sky-500/[0.08] dark:text-sky-100"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-sky-500/16 text-sky-600 dark:text-sky-300">
                <Activity className="h-3.5 w-3.5 animate-pulse" />
              </span>
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
                <span className="font-semibold">
                  {primaryActiveSuite
                    ? t('cockpit.banner.runningActive', { lane: primaryActiveSuite.lane })
                    : t('cockpit.banner.runningPhase')}
                </span>
                <span className="opacity-45">·</span>
                <span
                  className="truncate font-mono text-[11px] opacity-85"
                  title={primaryActiveSuite?.name ?? selectedRun.phaseDetail}
                >
                  {primaryActiveSuite
                    ? formatSuiteLabel(primaryActiveSuite.name).label
                    : selectedRun.phaseDetail}
                </span>
                {externalCaptureBadge}
              </div>
            </div>

            <button
              type="button"
              onClick={() =>
                primaryActiveSuite
                  ? onInspectLaneInPro(primaryActiveSuite.lane, primaryActiveSuite.id)
                  : onOpenProMode()
              }
              className="td-cta inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/14 px-3 py-1 text-xs font-semibold text-sky-700 hover:bg-sky-500/22 dark:text-sky-200"
            >
              <span>{t('cockpit.banner.openProPipeline')}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : selectedRun && selectedRun.phase === 'idle_grace' ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/[0.07] px-4 py-2 text-amber-900 dark:border-amber-400/30 dark:bg-amber-500/[0.1] dark:text-amber-200"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
              <Timer className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="font-semibold tabular-nums">
                {t('cockpit.banner.idleWarm', { time: formatIdleSec(idleRemainingSec) })}
              </span>
              {externalCaptureBadge}
            </div>
            <button
              type="button"
              onClick={onOpenProMode}
              className="td-cta inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/16 px-3 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-500/24 dark:text-amber-200"
            >
              <span>{t('cockpit.banner.viewBreakdown')}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : selectedRun && selectedRun.phase === 'aborted' ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/[0.08] px-4 py-2 text-amber-900 dark:border-amber-400/30 dark:bg-amber-500/[0.1] dark:text-amber-200"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
              <OctagonX className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="font-semibold tabular-nums">
                {t('cockpit.banner.aborted', {
                  completed: selectedRun.counts.completed,
                  total: selectedRun.counts.total || selectedRun.counts.completed,
                })}
              </span>
              {externalCaptureBadge}
            </div>
            <button
              type="button"
              onClick={onOpenProMode}
              className="td-cta inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/16 px-3 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-500/24 dark:text-amber-200"
            >
              <span>{t('cockpit.banner.viewBreakdown')}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}

        {/* LOWER COCKPIT DECK: Either Live Multi-Track Telemetry OR Standby Ignition Deck */}
        {selectedRun ? (
          <div className="td-pod flex flex-col gap-3 rounded-2xl p-3.5 sm:p-4">
            {/* 5-Stage Drive-Mode Progress Rail */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <ol
                className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2"
                aria-label={t('cockpit.stageRailAria')}
              >
                {driveStages.map((stage, idx) => {
                  const passedTerminal = selectedRun.phase === 'passed';
                  const enteredIdleGrace = Boolean(
                    selectedRun.idleGrace &&
                      (selectedRun.idleGrace.active || selectedRun.idleGrace.totalSec > 0),
                  );
                  const isComplete = terminal
                    ? passedTerminal
                      ? idx <= 3 || (idx === 4 && enteredIdleGrace)
                      : idx < 2
                    : idx < activeStageIdx;
                  const isActive = !terminal && idx === activeStageIdx;
                  const isFailed = selectedRun.phase === 'failed' && idx === 2;
                  const isAborted = selectedRun.phase === 'aborted' && idx === 2;
                  const isFault = isFailed || isAborted;

                  return (
                    <li key={stage.id} className="flex min-w-0 flex-1 items-center gap-1.5">
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex items-center justify-between gap-1 text-[11px]">
                          <span
                            className={`inline-flex items-center gap-1 truncate font-medium ${
                              isActive
                                ? stage.id === 'idle'
                                  ? 'text-amber-700 dark:text-amber-300'
                                  : 'text-sky-700 dark:text-sky-300'
                                : isFailed
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : isAborted
                                    ? 'text-amber-700 dark:text-amber-400'
                                    : isComplete
                                      ? 'text-emerald-700 dark:text-emerald-400'
                                      : 'td-text-muted'
                            }`}
                          >
                            {isComplete && !isFault && (
                              <Check className="h-3 w-3 shrink-0" />
                            )}
                            <span className="truncate">{stage.label}</span>
                          </span>
                        </div>

                        {/* Illuminated segment rail bar */}
                        <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-slate-400/18 dark:bg-white/[0.08]">
                          {isComplete && !isFault && (
                            <div className="h-full w-full rounded-full bg-emerald-500 dark:bg-emerald-400" />
                          )}
                          {isFailed && (
                            <div className="h-full w-full rounded-full bg-rose-500" />
                          )}
                          {isAborted && (
                            <div className="h-full w-full rounded-full bg-amber-500 dark:bg-amber-400" />
                          )}
                          {isActive && (
                            <div
                              className={`relative h-full w-full overflow-hidden rounded-full ${
                                stage.id === 'idle'
                                  ? 'bg-amber-500/75 dark:bg-amber-400/75'
                                  : 'bg-sky-500/85 dark:bg-sky-400/85'
                              }`}
                            >
                              <span className="animate-cockpit-shimmer absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/70 to-transparent" />
                            </div>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>

              {/* Timing detail + unobtrusive Abort button when actively running */}
              <div className="flex shrink-0 items-center gap-2">
                <span className="td-text-muted hidden max-w-[210px] truncate text-xs xl:inline">
                  {selectedRun.phaseDetail}
                </span>
                {isActivelyRunning && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => onAbortRun(selectedRun.runId)}
                    className="td-cta inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-500/18 disabled:opacity-45 dark:text-rose-300"
                    title={t('cockpit.abortTitle')}
                  >
                    <OctagonX className="h-3.5 w-3.5" />
                    <span>{t('cockpit.abort')}</span>
                  </button>
                )}
              </div>
            </div>

            {/* Live Lane / Suite Progress Bars (2 or 3 column grid) */}
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="td-text-secondary flex items-center gap-1.5 text-xs font-semibold">
                  <Layers className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
                  <span>{t('cockpit.lanes.title')}</span>
                  <span className="td-text-muted font-mono text-[11px] font-normal tabular-nums">
                    ({laneTracks.length})
                  </span>
                  {!hasMiddleBanner && externalCaptureBadge}
                </div>
                <span className="td-text-muted font-mono text-[10px]">
                  {t('cockpit.lanes.hint')}
                </span>
              </div>

              {laneTracks.length === 0 ? (
                <div className="td-recessed td-text-muted flex items-center justify-center rounded-xl py-5 text-xs">
                  {t('cockpit.lanes.waiting')}
                </div>
              ) : (
                <div
                  className={`grid gap-2 ${
                    laneTracks.length === 1
                      ? 'grid-cols-1'
                      : laneTracks.length === 2
                        ? 'grid-cols-1 sm:grid-cols-2'
                        : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'
                  }`}
                >
                  {laneTracks.slice(0, 6).map((track) => {
                    const suite = track.activeSuite;
                    const liveMs = suite ? getLiveSuiteDurationMs(suite, nowMs) : track.totalDurationMs;
                    const stall = suite ? computeStallRatio(suite, nowMs) : null;

                    const barPct = (() => {
                      if (!suite) return 100;
                      if (typeof suite.progress === 'number' && Number.isFinite(suite.progress)) {
                        const val = suite.progress > 1 ? suite.progress : suite.progress * 100;
                        return Math.max(6, Math.min(100, Math.round(val)));
                      }
                      if (suite.expectedDurationMs && suite.expectedDurationMs > 0) {
                        return Math.max(8, Math.min(96, Math.round((liveMs / suite.expectedDurationMs) * 100)));
                      }
                      return null;
                    })();

                    const isStalled = stall?.level === 'stalled';
                    const isWarn = stall?.level === 'warning';
                    const hasFail = track.failedCount > 0;

                    const dotCls = suite
                      ? isStalled
                        ? 'bg-rose-500 animate-pulse'
                        : isWarn
                          ? 'bg-amber-500 animate-pulse'
                          : 'bg-sky-500 animate-pulse dark:bg-sky-400'
                      : hasFail
                        ? 'bg-rose-500'
                        : track.passedCount > 0
                          ? 'bg-emerald-500 dark:bg-emerald-400'
                          : 'bg-slate-400';

                    const fillCls = suite
                      ? isStalled
                        ? 'bg-rose-500'
                        : isWarn
                          ? 'bg-amber-500 dark:bg-amber-400'
                          : 'bg-gradient-to-r from-sky-600 to-cyan-400 dark:from-sky-500 dark:to-cyan-300'
                      : hasFail
                        ? 'bg-rose-500'
                        : track.passedCount > 0
                          ? 'bg-emerald-500 dark:bg-emerald-400'
                          : 'bg-slate-400/40';

                    const lastDone = track.completed[track.completed.length - 1];

                    return (
                      <button
                        key={track.lane}
                        type="button"
                        onClick={() => onInspectLaneInPro(track.lane, suite?.id ?? lastDone?.id)}
                        className={`group td-recessed td-card-interactive hover:border-sky-500/45 flex flex-col gap-1.5 rounded-xl px-3 py-2.5 text-left ${
                          isStalled
                            ? 'border-rose-500/45 bg-rose-500/[0.06]'
                            : isWarn
                              ? 'border-amber-500/45 bg-amber-500/[0.06]'
                              : ''
                        }`}
                      >
                        {/* Lane name + status/temp badge */}
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className={`h-2 w-2 shrink-0 rounded-full ${dotCls}`} />
                            <span className="truncate font-mono text-[11px] font-semibold">
                              {track.lane}
                            </span>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums">
                            {stall && (isStalled || isWarn) ? (
                              <span
                                className={`rounded px-1.5 py-0.5 font-semibold ${
                                  isStalled
                                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                    : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                }`}
                              >
                                {t('cockpit.lanes.idleSec', { sec: Math.round(stall.idleSec) })}
                              </span>
                            ) : suite ? (
                              <span className="td-text-secondary">
                                {formatDuration(liveMs)}
                                {suite.expectedDurationMs
                                  ? ` / ~${formatDuration(suite.expectedDurationMs)}`
                                  : ''}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1">
                                {track.passedCount > 0 && (
                                  <span className="inline-flex items-center gap-0.5 text-emerald-700 dark:text-emerald-400">
                                    <CheckCircle2 className="h-3 w-3" />
                                    {track.passedCount}
                                  </span>
                                )}
                                {track.failedCount > 0 && (
                                  <span className="inline-flex items-center gap-0.5 text-rose-600 dark:text-rose-400">
                                    <XCircle className="h-3 w-3" />
                                    {track.failedCount}
                                  </span>
                                )}
                                {track.completed.length === 0 && (
                                  <span className="td-text-muted">{t('cockpit.lanes.idle')}</span>
                                )}
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Current suite name */}
                        {(() => {
                          const rawName = suite?.name ?? lastDone?.name;
                          if (!rawName) {
                            return (
                              <div className="td-text-muted truncate font-mono text-[11px]">
                                {t('cockpit.lanes.standby')}
                              </div>
                            );
                          }
                          const formatted = formatSuiteLabel(rawName);
                          return (
                            <div
                              className="flex min-w-0 items-center gap-1.5 font-mono text-[11px]"
                              title={formatted.full}
                            >
                              <span className="td-text-secondary truncate">{formatted.label}</span>
                              {formatted.prefix && (
                                <span className="td-panel td-text-muted shrink-0 rounded px-1 py-0.2 text-[9px]">
                                  {formatted.prefix}
                                </span>
                              )}
                            </div>
                          );
                        })()}

                        {/* Sleek directional shimmer track (stops cleanly when completed/idle) */}
                        <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-slate-400/18 dark:bg-white/[0.08]">
                          {barPct !== null ? (
                            <div
                              className={`relative h-full overflow-hidden rounded-full ${fillCls}`}
                              style={{
                                width: `${barPct}%`,
                                transition: 'width 420ms cubic-bezier(0.22, 1, 0.36, 1)',
                              }}
                            >
                              {suite && (
                                <span className="animate-cockpit-shimmer absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/60 to-transparent" />
                              )}
                            </div>
                          ) : (
                            <div className="animate-lane-scan h-full w-1/3 rounded-full bg-sky-500/80 dark:bg-sky-400/80" />
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {laneTracks.length > 6 && (
                <div className="mt-2 flex justify-center">
                  <button
                    type="button"
                    onClick={onOpenProMode}
                    className="td-recessed td-cta hover:border-sky-500/45 inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 font-mono text-[11px] font-medium whitespace-nowrap text-sky-700 dark:text-sky-300"
                  >
                    <span>
                      {t('cockpit.lanes.moreLanes', {
                        count: laneTracks.length - 6,
                        laneWord:
                          laneTracks.length - 6 === 1
                            ? t('lanes.laneSingle')
                            : t('lanes.lanePlural'),
                      })}
                    </span>
                  </button>
                </div>
              )}
            </div>

            {/* Multi-Project / Recent Runs Mini-Strip */}
            {runs.length > 0 && (
              <div className="td-border flex items-center gap-2 overflow-x-auto border-t pt-2.5">
                <span className="td-text-muted shrink-0 font-mono text-[10px] tracking-wider uppercase">
                  {t('cockpit.runs')}
                </span>
                <div className="flex items-center gap-1.5">
                  {runs.slice(0, 10).map((run) => {
                    const isSelected = run.runId === selectedRun.runId;
                    const active = !isTerminalPhase(run.phase);
                    const pct = computeRunProgress(run);
                    const dot = active
                      ? run.counts.failed > 0
                        ? 'bg-rose-500 animate-pulse'
                        : run.phase === 'idle_grace'
                          ? 'bg-amber-500'
                          : 'bg-sky-500 animate-pulse dark:bg-sky-400'
                      : run.phase === 'passed'
                        ? 'bg-emerald-500 dark:bg-emerald-400'
                        : run.phase === 'aborted'
                          ? 'bg-amber-500'
                          : 'bg-rose-500';

                    return (
                      <button
                        key={run.runId}
                        type="button"
                        onClick={() => onSelectRun(run.runId)}
                        className={`td-cta inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
                          isSelected
                            ? 'border-sky-500/50 bg-sky-500/12 text-sky-800 dark:border-sky-400/45 dark:bg-sky-400/14 dark:text-sky-200'
                            : 'td-border td-recessed td-text-secondary hover:border-sky-500/35'
                        }`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
                        <span className="max-w-[110px] truncate">{run.project}</span>
                        <span className="td-text-muted font-mono text-[10px] tabular-nums">
                          {active ? `${pct}%` : formatDuration(getLiveElapsedMs(run, nowMs))}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        ) : (
          /* Standby Ignition Deck (when no runs exist — live CPU/RAM gauges still breathe above!) */
          <div className="td-pod flex flex-col items-center justify-between gap-4 rounded-2xl px-5 py-5 sm:flex-row">
            <div className="min-w-0 text-center sm:text-left">
              <h2 className="text-sm font-semibold tracking-tight">
                {isOffline
                  ? t('cockpit.standby.offlineTitle')
                  : t('cockpit.standby.armedTitle')}
              </h2>
              <p className="td-text-secondary mt-1 max-w-xl text-xs leading-relaxed">
                {isOffline
                  ? t('cockpit.standby.offlineDesc', { url: daemonUrl })
                  : t('cockpit.standby.armedDesc')}
              </p>
              {isOffline && error && (
                <p className="mt-1.5 font-mono text-[11px] text-rose-600 dark:text-rose-400">
                  {error}
                </p>
              )}
              {!isOffline && (
                <div className="td-text-muted mt-2 inline-flex items-center gap-1.5 font-mono text-[11px]">
                  <Terminal className="h-3.5 w-3.5 opacity-75" />
                  <span>testdometer-wrap --project app -- pytest</span>
                </div>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                disabled={demoBusy || isOffline}
                onClick={onStartDemo}
                className="td-cta td-pill-active inline-flex items-center gap-2 rounded-xl bg-sky-500 px-4 py-2.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-45"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                <span>{t('cockpit.standby.launchDemo')}</span>
              </button>

              <button
                type="button"
                onClick={onOpenDiscover}
                className="td-surface td-cta hover:border-sky-500/45 inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold"
              >
                <FolderPlus className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
                <span>{t('header.discover')}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
