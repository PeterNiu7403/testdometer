import {
  computeStallRatio,
  type ActiveSuite,
  type CompletedSuite,
  type RunSnapshot,
} from '@testdometer/protocol';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Columns3,
  List,
  MinusCircle,
  Search,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useI18n } from '../i18n/useLocale';
import {
  formatDuration,
  formatSuiteLabel,
  getLiveSuiteDurationMs,
  stripAnsi,
} from '../lib/format';
import { StallGauge } from './StallGauge';

export type LaneViewMode = 'swimlanes' | 'list';

interface LaneSwimlanesProps {
  run: RunSnapshot;
  nowMs: number;
  viewMode: LaneViewMode;
  onChangeViewMode: (mode: LaneViewMode) => void;
  selectedSuiteId: string | null;
  onSelectSuite: (suiteId: string | null) => void;
  query?: string;
  onChangeQuery?: (query: string) => void;
}

interface LaneGroup {
  lane: string;
  worker?: string;
  active: ActiveSuite[];
  completed: CompletedSuite[];
}

function getCompletedChipClasses(status: CompletedSuite['status'], selected: boolean): string {
  const ring = selected ? 'ring-2 ring-sky-400 border-sky-400/70' : '';
  switch (status) {
    case 'passed':
      return `border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/18 dark:border-emerald-500/25 dark:text-emerald-400 ${ring}`;
    case 'failed':
      return `border-rose-500/35 bg-rose-500/12 text-rose-700 hover:bg-rose-500/20 dark:text-rose-400 ${ring}`;
    case 'stalled':
      return `border-amber-500/40 bg-amber-500/14 text-amber-800 hover:bg-amber-500/22 dark:text-amber-400 ${ring}`;
    case 'skipped':
    default:
      return `td-border td-surface td-text-muted hover:opacity-90 ${ring}`;
  }
}

export function LaneSwimlanes({
  run,
  nowMs,
  viewMode,
  onChangeViewMode,
  selectedSuiteId,
  onSelectSuite,
  query: controlledQuery,
  onChangeQuery,
}: LaneSwimlanesProps) {
  const { t } = useI18n();
  const [internalQuery, setInternalQuery] = useState('');
  const query = controlledQuery !== undefined ? controlledQuery : internalQuery;
  const setQuery = (next: string) => {
    if (onChangeQuery) {
      onChangeQuery(next);
    } else {
      setInternalQuery(next);
    }
  };

  const normalizedQuery = query.trim().toLowerCase();

  const laneGroups = useMemo<LaneGroup[]>(() => {
    const map = new Map<string, LaneGroup>();
    const ensure = (laneName: string, worker?: string): LaneGroup => {
      const key = laneName || 'default';
      let entry = map.get(key);
      if (!entry) {
        entry = { lane: key, worker, active: [], completed: [] };
        map.set(key, entry);
      } else if (!entry.worker && worker) {
        entry.worker = worker;
      }
      return entry;
    };

    if (run.laneNames) {
      for (const lane of run.laneNames) {
        ensure(lane);
      }
    }
    for (const suite of run.activeSuites) {
      if (
        normalizedQuery &&
        !suite.name.toLowerCase().includes(normalizedQuery) &&
        !suite.lane.toLowerCase().includes(normalizedQuery)
      ) {
        continue;
      }
      ensure(suite.lane, suite.worker).active.push(suite);
    }
    for (const suite of run.completedSuites) {
      if (
        normalizedQuery &&
        !suite.name.toLowerCase().includes(normalizedQuery) &&
        !suite.lane.toLowerCase().includes(normalizedQuery)
      ) {
        continue;
      }
      ensure(suite.lane, suite.worker).completed.push(suite);
    }

    const groups = Array.from(map.values());
    if (normalizedQuery) {
      return groups.filter((g) => g.active.length > 0 || g.completed.length > 0);
    }
    return groups;
  }, [run.laneNames, run.activeSuites, run.completedSuites, normalizedQuery]);

  const listItems = useMemo(() => {
    const active = run.activeSuites
      .filter(
        (s) =>
          !normalizedQuery ||
          s.name.toLowerCase().includes(normalizedQuery) ||
          s.lane.toLowerCase().includes(normalizedQuery),
      )
      .map((s) => ({ kind: 'active' as const, suite: s }));

    const completed = [...run.completedSuites]
      .reverse()
      .filter(
        (s) =>
          !normalizedQuery ||
          s.name.toLowerCase().includes(normalizedQuery) ||
          s.lane.toLowerCase().includes(normalizedQuery),
      )
      .map((s) => ({ kind: 'completed' as const, suite: s }));

    return [...active, ...completed];
  }, [run.activeSuites, run.completedSuites, normalizedQuery]);

  const inspectedActive = selectedSuiteId
    ? run.activeSuites.find((s) => s.id === selectedSuiteId)
    : undefined;
  const inspectedCompleted =
    selectedSuiteId && !inspectedActive
      ? run.completedSuites.find((s) => s.id === selectedSuiteId)
      : undefined;
  const inspectedFailure = selectedSuiteId
    ? run.recentFailures.find((f) => f.suiteId === selectedSuiteId)
    : undefined;
  const inspectedLogs = useMemo(() => {
    if (!selectedSuiteId) return [];
    if (inspectedActive && inspectedActive.logTail.length > 0) {
      return inspectedActive.logTail.map((line) => stripAnsi(line));
    }
    if (inspectedFailure && inspectedFailure.logTail.length > 0) {
      return inspectedFailure.logTail.map((line) => stripAnsi(line));
    }
    return run.recentLogs
      .filter((entry) => entry.suiteId === selectedSuiteId)
      .slice(-30)
      .map((entry) => stripAnsi(entry.line));
  }, [selectedSuiteId, inspectedActive, inspectedFailure, run.recentLogs]);

  const localizeSuiteStatus = (status: CompletedSuite['status']): string => {
    switch (status) {
      case 'passed':
        return t('lanes.status.passed');
      case 'failed':
        return t('lanes.status.failed');
      case 'stalled':
        return t('lanes.status.stalled');
      case 'skipped':
      default:
        return t('lanes.status.skipped');
    }
  };

  return (
    <div className="flex min-h-[180px] flex-1 flex-col overflow-hidden min-[900px]:min-h-0">
      {/* Sub-header toolbar: View switcher + search */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div
            className="td-surface inline-flex rounded-lg p-0.5"
            role="tablist"
            aria-label={t('lanes.layoutAria')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'swimlanes'}
              onClick={() => onChangeViewMode('swimlanes')}
              className={`td-cta inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
                viewMode === 'swimlanes'
                  ? 'td-panel text-sky-600 shadow-xs dark:text-sky-400'
                  : 'td-text-secondary hover:opacity-90'
              }`}
            >
              <Columns3 className="h-3.5 w-3.5" />
              <span>{t('lanes.swimlanes')}</span>
              <kbd className="td-text-muted hidden font-mono text-[10px] sm:inline">1</kbd>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'list'}
              onClick={() => onChangeViewMode('list')}
              className={`td-cta inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
                viewMode === 'list'
                  ? 'td-panel text-sky-600 shadow-xs dark:text-sky-400'
                  : 'td-text-secondary hover:opacity-90'
              }`}
            >
              <List className="h-3.5 w-3.5" />
              <span>{t('lanes.suiteList')}</span>
              <kbd className="td-text-muted hidden font-mono text-[10px] sm:inline">2</kbd>
            </button>
          </div>

          <span className="td-text-muted font-mono text-[11px] tabular-nums">
            {t('lanes.summary', {
              lanes: laneGroups.length,
              laneWord: laneGroups.length === 1 ? t('lanes.laneSingle') : t('lanes.lanePlural'),
              running: run.activeSuites.length,
              finished: run.completedSuites.length,
            })}
          </span>
        </div>

        <div className="relative w-full sm:w-56">
          <Search className="td-text-muted pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('lanes.filterPlaceholder')}
            className="td-surface w-full rounded-lg py-1.5 pr-7 pl-8 text-xs outline-none focus:border-sky-400/50"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="td-text-muted hover:text-sky-400 absolute top-1/2 right-2 -translate-y-1/2"
              aria-label={t('lanes.clearFilter')}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Main scrollable telemetry canvas */}
      <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        {viewMode === 'swimlanes' ? (
          laneGroups.length === 0 ? (
            <div className="td-panel flex flex-col items-center justify-center rounded-xl py-12 text-center">
              <p className="text-sm font-medium">{t('lanes.emptyTitle')}</p>
              <p className="td-text-muted mt-1 text-xs">
                {t('lanes.emptyDesc')}
              </p>
            </div>
          ) : (
            <div
              className={`grid gap-3 ${
                laneGroups.length === 1 ? 'grid-cols-1' : 'grid-cols-1 xl:grid-cols-2'
              }`}
            >
              {laneGroups.map((group) => {
                const passedCount = group.completed.filter((c) => c.status === 'passed').length;
                const failedCount = group.completed.filter(
                  (c) => c.status === 'failed' || c.status === 'stalled',
                ).length;

                return (
                  <div key={group.lane} className="td-panel flex flex-col rounded-xl p-3">
                    {/* Lane header */}
                    <div className="mb-2.5 flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            group.active.length > 0
                              ? 'bg-sky-400 animate-pulse'
                              : failedCount > 0
                                ? 'bg-rose-400'
                                : passedCount > 0
                                  ? 'bg-emerald-400'
                                  : 'bg-slate-500'
                          }`}
                        />
                        <h3 className="truncate font-mono text-xs font-semibold">{group.lane}</h3>
                        {group.worker && (
                          <span className="td-surface td-text-muted rounded px-1.5 py-0.5 font-mono text-[10px]">
                            {group.worker}
                          </span>
                        )}
                      </div>

                      <div className="td-text-muted flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
                        {group.active.length > 0 && (
                          <span className="text-sky-600 dark:text-sky-400">
                            {t('lanes.activeBadge', { n: group.active.length })}
                          </span>
                        )}
                        {passedCount > 0 && (
                          <span className="text-emerald-700 dark:text-emerald-400">
                            {passedCount}✓
                          </span>
                        )}
                        {failedCount > 0 && (
                          <span className="text-rose-600 dark:text-rose-400">{failedCount}✕</span>
                        )}
                      </div>
                    </div>

                    {/* Active suite cards in this lane */}
                    {group.active.length > 0 && (
                      <div className="mb-2.5 flex flex-col gap-2">
                        {group.active.map((suite) => {
                          const liveMs = getLiveSuiteDurationMs(suite, nowMs);
                          const stall = computeStallRatio(suite, nowMs);
                          const isSelected = selectedSuiteId === suite.id;
                          const pct =
                            typeof suite.progress === 'number' && Number.isFinite(suite.progress)
                              ? Math.max(
                                  0,
                                  Math.min(
                                    100,
                                    Math.round(suite.progress > 1 ? suite.progress : suite.progress * 100),
                                  ),
                                )
                              : suite.expectedDurationMs && suite.expectedDurationMs > 0
                                ? Math.min(96, Math.round((liveMs / suite.expectedDurationMs) * 100))
                                : null;

                          const heartbeatLine = stripAnsi(
                            suite.lastActivity ||
                              suite.logTail[suite.logTail.length - 1] ||
                              t('lanes.runningFallback'),
                          );

                          const borderTone =
                            stall.level === 'stalled'
                              ? 'border-rose-500/50 bg-rose-500/6'
                              : stall.level === 'warning'
                                ? 'border-amber-500/45 bg-amber-500/6'
                                : isSelected
                                  ? 'border-sky-400/60 bg-sky-500/8'
                                  : 'td-border td-surface hover:border-sky-400/35';

                          return (
                            <button
                              key={suite.id}
                              type="button"
                              onClick={() => onSelectSuite(isSelected ? null : suite.id)}
                              className={`td-card-interactive w-full rounded-lg border p-2.5 text-left ${borderTone}`}
                            >
                              <div className="flex items-start justify-between gap-2.5">
                                <div className="min-w-0 flex-1">
                                  {(() => {
                                    const formatted = formatSuiteLabel(suite.name);
                                    return (
                                      <div
                                        className="flex flex-wrap items-center gap-1.5"
                                        title={formatted.full}
                                      >
                                        <span className="truncate font-mono text-xs font-semibold">
                                          {formatted.label}
                                        </span>
                                        {formatted.prefix && (
                                          <span className="td-panel td-text-muted shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]">
                                            {formatted.prefix}
                                          </span>
                                        )}
                                        {suite.framework && (
                                          <span className="td-panel td-text-muted shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]">
                                            {suite.framework}
                                          </span>
                                        )}
                                      </div>
                                    );
                                  })()}

                                  {/* Duration vs expected */}
                                  <div className="td-text-secondary mt-1 flex items-center gap-2 font-mono text-[11px] tabular-nums">
                                    <span className="inline-flex items-center gap-1">
                                      <Clock className="h-3 w-3 opacity-70" />
                                      {formatDuration(liveMs)}
                                    </span>
                                    {suite.expectedDurationMs ? (
                                      <span className="td-text-muted">
                                        / ~{formatDuration(suite.expectedDurationMs)}
                                      </span>
                                    ) : null}
                                    {stall.level === 'warning' && (
                                      <span className="text-amber-700 dark:text-amber-400">
                                        {t('lanes.stallWarning')}
                                      </span>
                                    )}
                                    {stall.level === 'stalled' && (
                                      <span className="text-rose-600 dark:text-rose-400">
                                        {t('lanes.stalled')}
                                      </span>
                                    )}
                                  </div>
                                </div>

                                <StallGauge suite={suite} nowMs={nowMs} />
                              </div>

                              {/* Live progress bar with directional shimmer beam */}
                              <div className="relative mt-2 h-1.5 w-full overflow-hidden rounded-full bg-current/10">
                                {pct !== null && pct > 0 ? (
                                  <div
                                    className={`relative h-full overflow-hidden rounded-full ${
                                      stall.level === 'stalled'
                                        ? 'bg-rose-500'
                                        : stall.level === 'warning'
                                          ? 'bg-amber-400'
                                          : 'bg-gradient-to-r from-sky-600 to-cyan-400 dark:from-sky-500 dark:to-cyan-300'
                                    }`}
                                    style={{
                                      width: `${pct}%`,
                                      transition: 'width 420ms cubic-bezier(0.22, 1, 0.36, 1)',
                                    }}
                                  >
                                    <span className="animate-cockpit-shimmer absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/60 to-transparent" />
                                  </div>
                                ) : (
                                  <div className="animate-lane-scan h-full w-1/3 rounded-full bg-sky-400/80" />
                                )}
                              </div>

                              {/* 1-line heartbeat output */}
                              <div className="td-text-muted mt-2 flex items-center gap-1.5 truncate font-mono text-[11px]">
                                <Terminal className="h-3 w-3 shrink-0 opacity-60" />
                                <span className="truncate">{heartbeatLine}</span>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* Completed suite chips */}
                    {group.completed.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {group.completed.map((suite) => {
                          const isSelected = selectedSuiteId === suite.id;
                          const formatted = formatSuiteLabel(suite.name);
                          return (
                            <button
                              key={`${suite.id}-${suite.finishedAt}`}
                              type="button"
                              onClick={() => onSelectSuite(isSelected ? null : suite.id)}
                              className={`td-cta inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11px] ${getCompletedChipClasses(
                                suite.status,
                                isSelected,
                              )}`}
                              title={`${formatted.full} (${localizeSuiteStatus(suite.status)}, ${formatDuration(suite.durationMs)})`}
                            >
                              {suite.status === 'passed' ? (
                                <CheckCircle2 className="h-3 w-3 shrink-0" />
                              ) : suite.status === 'failed' ? (
                                <XCircle className="h-3 w-3 shrink-0" />
                              ) : suite.status === 'stalled' ? (
                                <AlertTriangle className="h-3 w-3 shrink-0" />
                              ) : (
                                <MinusCircle className="h-3 w-3 shrink-0" />
                              )}
                              {formatted.prefix && (
                                <span className="shrink-0 opacity-60">{formatted.prefix}:</span>
                              )}
                              <span className="max-w-[260px] truncate">{formatted.label}</span>
                              <span className="opacity-70 tabular-nums">
                                {formatDuration(suite.durationMs)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ) : group.active.length === 0 ? (
                      <div className="td-text-muted py-2 text-xs">{t('lanes.idleLane')}</div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          /* Suite List View */
          <div className="td-panel overflow-hidden rounded-xl">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="td-border td-text-muted border-b font-mono text-[11px]">
                    <th className="px-3 py-2 font-medium whitespace-nowrap">{t('lanes.table.status')}</th>
                    <th className="px-3 py-2 font-medium whitespace-nowrap">{t('lanes.table.suite')}</th>
                    <th className="px-3 py-2 font-medium whitespace-nowrap">{t('lanes.table.lane')}</th>
                    <th className="px-3 py-2 font-medium whitespace-nowrap">{t('lanes.table.framework')}</th>
                    <th className="px-3 py-2 text-right font-medium whitespace-nowrap">{t('lanes.table.duration')}</th>
                    <th className="px-3 py-2 font-medium whitespace-nowrap">{t('lanes.table.heartbeat')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--td-border)]">
                  {listItems.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="td-text-muted px-3 py-8 text-center">
                        {t('lanes.table.noMatch')}
                      </td>
                    </tr>
                  ) : (
                    listItems.map((item) => {
                      const isSelected = selectedSuiteId === item.suite.id;
                      if (item.kind === 'active') {
                        const s = item.suite;
                        const liveMs = getLiveSuiteDurationMs(s, nowMs);
                        return (
                          <tr
                            key={`active-${s.id}`}
                            onClick={() => onSelectSuite(isSelected ? null : s.id)}
                            className={`cursor-pointer transition-colors ${
                              isSelected ? 'bg-sky-500/10' : 'hover:bg-current/[0.03]'
                            }`}
                          >
                            <td className="px-3 py-2">
                              <StallGauge suite={s} nowMs={nowMs} compact />
                            </td>
                            <td className="px-3 py-2 font-mono font-medium" title={s.name}>
                              {(() => {
                                const f = formatSuiteLabel(s.name);
                                return (
                                  <span className="inline-flex items-center gap-1.5">
                                    <span>{f.label}</span>
                                    {f.prefix && (
                                      <span className="td-surface td-text-muted shrink-0 rounded px-1 py-0.2 text-[10px] font-normal whitespace-nowrap">
                                        {f.prefix}
                                      </span>
                                    )}
                                  </span>
                                );
                              })()}
                            </td>
                            <td className="td-text-secondary px-3 py-2 font-mono whitespace-nowrap">{s.lane}</td>
                            <td className="td-text-muted px-3 py-2 font-mono whitespace-nowrap">
                              {s.framework ?? run.framework}
                            </td>
                            <td className="px-3 py-2 text-right font-mono whitespace-nowrap tabular-nums">
                              {formatDuration(liveMs)}
                            </td>
                            <td className="td-text-muted max-w-[260px] truncate px-3 py-2 font-mono text-[11px]">
                              {stripAnsi(
                                s.lastActivity ||
                                  s.logTail[s.logTail.length - 1] ||
                                  t('lanes.runningFallback'),
                              )}
                            </td>
                          </tr>
                        );
                      }

                      const c = item.suite;
                      return (
                        <tr
                          key={`done-${c.id}-${c.finishedAt}`}
                          onClick={() => onSelectSuite(isSelected ? null : c.id)}
                          className={`cursor-pointer transition-colors ${
                            isSelected ? 'bg-sky-500/10' : 'hover:bg-current/[0.03]'
                          }`}
                        >
                          <td className="px-3 py-2 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap ${
                                c.status === 'passed'
                                  ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
                                  : c.status === 'failed'
                                    ? 'bg-rose-500/14 text-rose-700 dark:text-rose-400'
                                    : c.status === 'stalled'
                                      ? 'bg-amber-500/15 text-amber-800 dark:text-amber-400'
                                      : 'td-surface td-text-muted'
                              }`}
                            >
                              {localizeSuiteStatus(c.status)}
                            </span>
                          </td>
                          <td className="px-3 py-2 font-mono font-medium" title={c.name}>
                            {(() => {
                              const f = formatSuiteLabel(c.name);
                              return (
                                <span className="inline-flex items-center gap-1.5">
                                  <span>{f.label}</span>
                                  {f.prefix && (
                                    <span className="td-surface td-text-muted shrink-0 rounded px-1 py-0.2 text-[10px] font-normal whitespace-nowrap">
                                      {f.prefix}
                                    </span>
                                  )}
                                </span>
                              );
                            })()}
                          </td>
                          <td className="td-text-secondary px-3 py-2 font-mono whitespace-nowrap">{c.lane}</td>
                          <td className="td-text-muted px-3 py-2 font-mono whitespace-nowrap">
                            {c.framework ?? run.framework}
                          </td>
                          <td className="px-3 py-2 text-right font-mono whitespace-nowrap tabular-nums">
                            {formatDuration(c.durationMs)}
                          </td>
                          <td className="td-text-muted max-w-[260px] truncate px-3 py-2 font-mono text-[11px]">
                            {c.reason ? stripAnsi(c.reason) : t('lanes.completedFallback')}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Suite detail / log slice drawer at bottom of centerpiece when any suite is clicked */}
      {selectedSuiteId && (inspectedActive || inspectedCompleted) && (
        <div className="td-panel animate-td-view-enter mt-3 shrink-0 rounded-xl p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate font-mono text-xs font-semibold">
                {inspectedActive?.name ?? inspectedCompleted?.name}
              </span>
              <span className="td-surface td-text-muted rounded px-1.5 py-0.5 font-mono text-[10px]">
                {t('lanes.inspector.lane', {
                  lane: inspectedActive?.lane ?? inspectedCompleted?.lane ?? '',
                })}
              </span>
              <span className="td-text-muted font-mono text-[11px] tabular-nums">
                {formatDuration(
                  inspectedActive
                    ? getLiveSuiteDurationMs(inspectedActive, nowMs)
                    : inspectedCompleted?.durationMs,
                )}
              </span>
            </div>
            <button
              type="button"
              onClick={() => onSelectSuite(null)}
              className="td-text-muted hover:text-sky-400 rounded p-1"
              aria-label={t('lanes.inspector.close')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {inspectedCompleted?.reason && (
            <div className="mt-1.5 text-xs text-rose-600 dark:text-rose-400">
              {stripAnsi(inspectedCompleted.reason)}
            </div>
          )}

          <div className="td-surface mt-2 max-h-36 overflow-y-auto rounded-lg p-2.5 font-mono text-[11px] leading-relaxed">
            {inspectedLogs.length > 0 ? (
              inspectedLogs.map((line, idx) => (
                <div key={idx} className="break-words whitespace-pre-wrap">
                  {line}
                </div>
              ))
            ) : (
              <div className="td-text-muted">{t('lanes.inspector.noLogs')}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
