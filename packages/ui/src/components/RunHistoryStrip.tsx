import { isTerminalPhase, type RunSnapshot } from '@testdometer/protocol';
import { History, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n/useLocale';
import { formatDuration, formatRelativeTime, getLiveElapsedMs } from '../lib/format';

interface RunHistoryStripProps {
  runs: RunSnapshot[];
  selectedRunId: string | null;
  nowMs: number;
  onSelectRun: (runId: string) => void;
  onClearRuns: () => void;
}

export function RunHistoryStrip({
  runs,
  selectedRunId,
  nowMs,
  onSelectRun,
  onClearRuns,
}: RunHistoryStripProps) {
  const { locale, t } = useI18n();
  if (runs.length === 0) return null;

  const hasTerminalRuns = runs.some((r) => isTerminalPhase(r.phase));

  return (
    <footer className="td-panel mx-4 mb-3 shrink-0 rounded-xl px-3 py-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="td-text-secondary flex items-center gap-1.5 text-xs font-medium">
          <History className="h-3.5 w-3.5" />
          <span>{t('history.title')}</span>
          <span className="td-text-muted font-mono text-[11px] tabular-nums">({runs.length})</span>
        </div>

        {hasTerminalRuns && (
          <button
            type="button"
            onClick={onClearRuns}
            className="td-text-muted td-cta hover:text-rose-500 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px]"
            title={t('history.clearTitle')}
          >
            <Trash2 className="h-3 w-3" />
            <span>{t('history.clear')}</span>
          </button>
        )}
      </div>

      <div className="flex gap-2 overflow-x-auto pb-0.5">
        {runs.slice(0, 16).map((run) => {
          const isSelected = run.runId === selectedRunId;
          const total = Math.max(run.counts.total, run.counts.completed, 1);
          const passPct = Math.round((run.counts.passed / total) * 100);
          const failPct = Math.round((run.counts.failed / total) * 100);
          const skipPct = Math.round((run.counts.skipped / total) * 100);
          const active = !isTerminalPhase(run.phase);

          return (
            <button
              key={run.runId}
              type="button"
              onClick={() => onSelectRun(run.runId)}
              className={`td-card-interactive min-w-[190px] max-w-[220px] shrink-0 rounded-lg border px-2.5 py-2 text-left ${
                isSelected
                  ? 'border-sky-400/55 bg-sky-500/10'
                  : 'td-border td-surface hover:border-sky-400/35'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      active
                        ? 'bg-sky-400 animate-pulse'
                        : run.phase === 'passed'
                          ? 'bg-emerald-400'
                          : run.phase === 'aborted'
                            ? 'bg-amber-400'
                            : 'bg-rose-400'
                    }`}
                  />
                  <span className="truncate text-xs font-semibold">{run.project}</span>
                </div>
                <span className="td-text-muted shrink-0 font-mono text-[10px] tabular-nums">
                  {formatDuration(getLiveElapsedMs(run, nowMs))}
                </span>
              </div>

              {/* Mini pass / fail / skip ratio bar */}
              <div className="mt-1.5 flex h-1.5 w-full overflow-hidden rounded-full bg-current/10">
                {passPct > 0 && (
                  <div className="bg-emerald-400" style={{ width: `${passPct}%` }} />
                )}
                {failPct > 0 && (
                  <div className="bg-rose-500" style={{ width: `${failPct}%` }} />
                )}
                {skipPct > 0 && (
                  <div className="bg-slate-400/60" style={{ width: `${skipPct}%` }} />
                )}
              </div>

              <div className="td-text-muted mt-1.5 flex items-center justify-between gap-2 font-mono text-[10px] tabular-nums">
                <span className="truncate">{run.framework}</span>
                <span className="shrink-0">
                  {run.counts.completed}/{run.counts.total || run.counts.completed}
                  {run.counts.failed > 0 && (
                    <span className="ml-1 text-rose-600 dark:text-rose-400">
                      ({run.counts.failed}✕)
                    </span>
                  )}{' '}
                  · {formatRelativeTime(run.updatedAt, nowMs, locale)}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </footer>
  );
}
