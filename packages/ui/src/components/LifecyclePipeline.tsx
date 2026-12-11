import {
  isTerminalPhase,
  type HostHealth,
  type RunPhase,
  type RunSnapshot,
} from '@testdometer/protocol';
import {
  Check,
  Clock,
  Cpu,
  HardDrive,
  Layers,
  OctagonX,
  Power,
  Timer,
  Users,
} from 'lucide-react';
import { useI18n } from '../i18n/useLocale';
import {
  formatClockMs,
  formatDuration,
  formatIdleSec,
  getLiveElapsedMs,
  getLiveIdleGraceRemaining,
} from '../lib/format';

interface LifecyclePipelineProps {
  run: RunSnapshot;
  hostHealth?: HostHealth;
  nowMs: number;
  actionBusy: boolean;
  onAbortRun: (runId: string) => void;
  onStopIdle: (runId: string, project: string) => void;
}

function getStageIndex(phase: RunPhase): number {
  if (phase === 'queued' || phase === 'starting') return 0;
  if (phase === 'preparing') return 1;
  if (phase === 'running') return 2;
  if (phase === 'cleaning') return 3;
  if (phase === 'idle_grace') return 4;
  return 5; // terminal
}

export function LifecyclePipeline({
  run,
  hostHealth,
  nowMs,
  actionBusy,
  onAbortRun,
  onStopIdle,
}: LifecyclePipelineProps) {
  const { t } = useI18n();
  const terminal = isTerminalPhase(run.phase);
  const activeIndex = getStageIndex(run.phase);
  const elapsedMs = getLiveElapsedMs(run, nowMs);
  const idleRemainingSec = getLiveIdleGraceRemaining(run, nowMs);
  const showIdleGrace = Boolean(run.phase === 'idle_grace' || run.idleGrace?.active);

  const stages = [
    { id: 'lock', label: t('pipeline.stage.lock') },
    { id: 'prepare', label: t('pipeline.stage.prepare') },
    { id: 'run', label: t('pipeline.stage.run') },
    { id: 'cleanup', label: t('pipeline.stage.cleanup') },
    { id: 'idle', label: t('pipeline.stage.idle') },
  ];

  const terminalBadge =
    run.phase === 'passed'
      ? {
          label: t('phase.passed'),
          cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-400',
        }
      : run.phase === 'aborted'
        ? {
            label: t('phase.aborted'),
            cls: 'border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-400',
          }
        : run.phase === 'failed'
          ? {
              label: t('phase.failed'),
              cls: 'border-rose-500/35 bg-rose-500/12 text-rose-700 dark:text-rose-400',
            }
          : null;

  const budget = run.resourceBudget;

  return (
    <section className="td-panel mx-4 mt-3 shrink-0 rounded-xl px-4 py-3">
      {/* Top row: 5-Stage Lifecycle Rail + Live Timers + Contextual Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* 5-Stage Step Rail */}
        <ol className="flex flex-wrap items-center gap-1.5" aria-label={t('pipeline.aria')}>
          {stages.map((stage, idx) => {
            const passedTerminal = run.phase === 'passed';
            const enteredIdleGrace = Boolean(run.idleGrace && (run.idleGrace.active || run.idleGrace.totalSec > 0));
            const isComplete = terminal
              ? passedTerminal
                ? idx <= 3 || (idx === 4 && enteredIdleGrace)
                : idx < 2
              : idx < activeIndex;
            const isActive = !terminal && idx === activeIndex;
            const isFailedAtStage = run.phase === 'failed' && idx === 2;
            const isAbortedAtStage = run.phase === 'aborted' && idx === 2;
            const isFaultAtStage = isFailedAtStage || isAbortedAtStage;
            const connectorComplete = terminal
              ? passedTerminal
                ? idx < 3 || (idx === 3 && enteredIdleGrace)
                : idx < 2
              : idx < activeIndex;

            return (
              <li key={stage.id} className="flex items-center gap-1.5">
                <div
                  className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition-colors ${
                    isActive
                      ? stage.id === 'idle'
                        ? 'border-amber-500/45 bg-amber-500/12 text-amber-800 dark:text-amber-400'
                        : 'border-sky-500/45 bg-sky-500/12 text-sky-700 dark:text-sky-400'
                      : isFailedAtStage
                        ? 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-400'
                        : isAbortedAtStage
                          ? 'border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-400'
                          : isComplete
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-500/25 dark:bg-emerald-500/8 dark:text-emerald-400'
                            : 'td-border td-text-muted bg-transparent'
                  }`}
                >
                  <span
                    className={`flex h-4 w-4 items-center justify-center rounded-full font-mono text-[10px] font-semibold ${
                      isActive
                        ? stage.id === 'idle'
                          ? 'bg-amber-400 text-slate-950'
                          : 'bg-sky-400 text-slate-950'
                        : isFailedAtStage
                          ? 'bg-rose-500 text-white'
                          : isAbortedAtStage
                            ? 'bg-amber-500 text-slate-950'
                            : isComplete
                              ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-400'
                              : 'bg-current/10'
                    }`}
                  >
                    {isComplete && !isFaultAtStage ? (
                      <Check className="h-2.5 w-2.5" />
                    ) : (
                      idx + 1
                    )}
                  </span>
                  <span>{stage.label}</span>
                </div>
                {idx < stages.length - 1 && (
                  <span
                    className={`hidden h-px w-3 sm:inline-block ${
                      connectorComplete ? 'bg-emerald-500/45' : 'bg-current/15'
                    }`}
                    aria-hidden="true"
                  />
                )}
              </li>
            );
          })}

          {terminalBadge && (
            <li className="ml-1">
              <span
                className={`inline-flex items-center rounded-md border px-2 py-1 font-mono text-[11px] font-semibold ${terminalBadge.cls}`}
              >
                {terminalBadge.label}
              </span>
            </li>
          )}
        </ol>

        {/* Right: Elapsed + ETA + Contextual Actions */}
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-3 font-mono text-xs tabular-nums">
            <div className="flex items-center gap-1.5" title={t('pipeline.elapsedTitle')}>
              <Clock className="td-text-muted h-3.5 w-3.5" />
              <span className="font-semibold">{formatClockMs(elapsedMs)}</span>
            </div>
            {!terminal && !showIdleGrace && run.etaMs !== null && run.etaMs !== undefined && (
              <div className="td-text-secondary flex items-center gap-1" title={t('pipeline.etaTitle')}>
                <Timer className="h-3.5 w-3.5 text-sky-400" />
                <span>{t('pipeline.etaLabel', { time: formatDuration(run.etaMs) })}</span>
              </div>
            )}
            {showIdleGrace && (
              <div className="flex items-center gap-1.5 text-amber-600 dark:text-amber-400" title={t('pipeline.idleTitle')}>
                <Timer className="h-3.5 w-3.5" />
                <span>{t('pipeline.idleLabel', { time: formatIdleSec(idleRemainingSec) })}</span>
              </div>
            )}
          </div>

          {!terminal && !showIdleGrace && (
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => onAbortRun(run.runId)}
              className="td-cta inline-flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-500/20 disabled:opacity-45 dark:text-rose-400"
            >
              <OctagonX className="h-3.5 w-3.5" />
              <span>{t('pipeline.abortRun')}</span>
            </button>
          )}

          {showIdleGrace && (
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => onStopIdle(run.runId, run.project)}
              className="td-cta inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-500/25 disabled:opacity-45 dark:text-amber-400"
            >
              <Power className="h-3.5 w-3.5" />
              <span>{t('pipeline.releaseIdle')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Bottom strip: Phase detail + Counts + Resource Budget + Host Metrics */}
      <div className="td-border mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t pt-2.5 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <span className="td-text-secondary truncate">{run.phaseDetail}</span>
          <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums">
            <span className="text-emerald-700 dark:text-emerald-400">
              {t('pipeline.counts.pass', { n: run.counts.passed })}
            </span>
            {run.counts.failed > 0 && (
              <span className="text-rose-600 dark:text-rose-400">
                {t('pipeline.counts.fail', { n: run.counts.failed })}
              </span>
            )}
            {run.counts.stalled > 0 && (
              <span className="text-amber-700 dark:text-amber-400">
                {t('pipeline.counts.stalled', { n: run.counts.stalled })}
              </span>
            )}
            {run.counts.skipped > 0 && (
              <span className="td-text-muted">
                {t('pipeline.counts.skip', { n: run.counts.skipped })}
              </span>
            )}
            {run.counts.running > 0 && (
              <span className="text-sky-600 dark:text-sky-400">
                {t('pipeline.counts.active', { n: run.counts.running })}
              </span>
            )}
          </div>
        </div>

        {/* Resource budget & host strip */}
        <div className="td-text-muted flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums">
          {budget ? (
            <>
              {budget.cpuLimit !== undefined && (
                <span className="td-surface inline-flex items-center gap-1 rounded px-1.5 py-0.5">
                  <Cpu className="h-3 w-3 opacity-70" />
                  {t('sysload.cpuLimit', { n: budget.cpuLimit })}
                </span>
              )}
              {budget.memoryMiB !== undefined && (
                <span className="td-surface inline-flex items-center gap-1 rounded px-1.5 py-0.5">
                  <HardDrive className="h-3 w-3 opacity-70" />
                  {budget.memoryMiB >= 1024
                    ? `${(budget.memoryMiB / 1024).toFixed(1)} GiB`
                    : `${budget.memoryMiB} MiB`}
                </span>
              )}
              {budget.workers !== undefined && (
                <span className="td-surface inline-flex items-center gap-1 rounded px-1.5 py-0.5">
                  <Users className="h-3 w-3 opacity-70" />
                  {budget.workers}w
                </span>
              )}
              {budget.parallelLanes !== undefined && (
                <span className="td-surface inline-flex items-center gap-1 rounded px-1.5 py-0.5">
                  <Layers className="h-3 w-3 opacity-70" />
                  {t('pipeline.budget.lanes', { n: budget.parallelLanes })}
                </span>
              )}
              <span
                className={`rounded border px-1.5 py-0.5 ${
                  budget.mode === 'exclusive'
                    ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-400'
                    : 'td-border td-surface'
                }`}
              >
                {budget.mode === 'exclusive'
                  ? t('pipeline.budget.exclusive')
                  : t('pipeline.budget.shared')}
              </span>
            </>
          ) : hostHealth ? (
            <>
              <span className="td-surface inline-flex items-center gap-1 rounded px-1.5 py-0.5">
                <Cpu className="h-3 w-3 opacity-70" />
                {t('pipeline.budget.cores', { n: hostHealth.cpuCores })}
                {hostHealth.cpuUsagePct !== undefined
                  ? ` (${Math.round(hostHealth.cpuUsagePct)}%)`
                  : ''}
              </span>
              <span className="td-surface inline-flex items-center gap-1 rounded px-1.5 py-0.5">
                <HardDrive className="h-3 w-3 opacity-70" />
                {hostHealth.memoryUsedMiB !== undefined
                  ? `${(hostHealth.memoryUsedMiB / 1024).toFixed(1)}/`
                  : ''}
                {(hostHealth.memoryTotalMiB / 1024).toFixed(0)} GiB
              </span>
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}
