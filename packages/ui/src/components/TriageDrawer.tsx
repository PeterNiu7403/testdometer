import {
  buildAgentFailureContext,
  type FailureRecord,
  type RunSnapshot,
} from '@testdometer/protocol';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronRight,
  Copy,
  Lock,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Terminal,
  Unlock,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/useLocale';
import {
  copyToClipboard,
  formatRelativeTime,
  formatSuiteLabel,
  humanizeAlertType,
  stripAnsi,
} from '../lib/format';

export type DrawerTab = 'failures' | 'logs';

interface TriageDrawerProps {
  run: RunSnapshot;
  nowMs: number;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onNotifyToast: (message: string, tone?: 'success' | 'info' | 'error') => void;
  activeTab?: DrawerTab;
  onChangeActiveTab?: (tab: DrawerTab) => void;
}

export function TriageDrawer({
  run,
  nowMs,
  collapsed,
  onToggleCollapsed,
  onNotifyToast,
  activeTab: controlledTab,
  onChangeActiveTab,
}: TriageDrawerProps) {
  const { locale, t } = useI18n();
  const [internalTab, setInternalTab] = useState<DrawerTab>('failures');
  const activeTab = controlledTab ?? internalTab;
  const setActiveTab = (tab: DrawerTab) => {
    if (onChangeActiveTab) {
      onChangeActiveTab(tab);
    } else {
      setInternalTab(tab);
    }
  };
  const [logSearch, setLogSearch] = useState('');
  const [streamFilter, setStreamFilter] = useState<'all' | 'stdout' | 'stderr' | 'system'>('all');
  const [autoScroll, setAutoScroll] = useState(true);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const logContainerRef = useRef<HTMLDivElement>(null);
  const prevFailureCountRef = useRef<number>(run.recentFailures.length);
  const prevRunIdRef = useRef<string>(run.runId);

  // Auto-focus Failures tab when first failure arrives in a run!
  useEffect(() => {
    if (prevRunIdRef.current !== run.runId) {
      prevRunIdRef.current = run.runId;
      prevFailureCountRef.current = run.recentFailures.length;
      if (run.recentFailures.length > 0) {
        setActiveTab('failures');
      }
      return;
    }
    if (prevFailureCountRef.current === 0 && run.recentFailures.length > 0) {
      setActiveTab('failures');
      if (collapsed) {
        onToggleCollapsed();
      }
    }
    prevFailureCountRef.current = run.recentFailures.length;
  }, [run.runId, run.recentFailures.length, collapsed, onToggleCollapsed]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return run.recentLogs.filter((entry) => {
      if (streamFilter !== 'all' && entry.stream !== streamFilter) {
        return false;
      }
      if (!q) return true;
      return (
        entry.line.toLowerCase().includes(q) ||
        (entry.lane?.toLowerCase().includes(q) ?? false) ||
        (entry.suiteId?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [run.recentLogs, logSearch, streamFilter]);

  useEffect(() => {
    if (activeTab !== 'logs' || !autoScroll || !logContainerRef.current) return;
    logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
  }, [filteredLogs.length, activeTab, autoScroll]);

  const handleCopy = async (key: string, text: string, label: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      onNotifyToast(label, 'success');
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    } else {
      onNotifyToast(t('triage.clipboardError'), 'error');
    }
  };

  const handleCopyAgentContext = (failure: FailureRecord, idx: number) => {
    const context =
      failure.agentPromptContext?.trim() || buildAgentFailureContext(run, failure);
    void handleCopy(
      `agent-${failure.suiteId}-${idx}`,
      context,
      t('triage.copiedAgentContext'),
    );
  };

  const issueCount = run.recentFailures.length + run.alerts.length;

  if (collapsed) {
    return (
      <aside className="td-panel flex shrink-0 flex-row items-center justify-between gap-3 rounded-xl px-3 py-2 min-[900px]:flex-col min-[900px]:justify-start min-[900px]:px-2 min-[900px]:py-3">
        <button
          type="button"
          onClick={onToggleCollapsed}
          className="td-surface td-cta hover:text-sky-400 flex h-8 w-8 items-center justify-center rounded-lg"
          title={t('triage.expandTitle')}
          aria-label={t('triage.expandAria')}
        >
          <PanelRightOpen className="h-4 w-4" />
        </button>

        {issueCount > 0 && (
          <button
            type="button"
            onClick={() => {
              setActiveTab('failures');
              onToggleCollapsed();
            }}
            className="td-cta flex flex-col items-center gap-1 rounded-lg bg-rose-500/15 px-1.5 py-2 text-rose-600 dark:text-rose-400"
            title={t('triage.issuesTitle', { count: issueCount })}
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            <span className="font-mono text-[10px] font-bold tabular-nums">{issueCount}</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => {
            setActiveTab('logs');
            onToggleCollapsed();
          }}
          className="td-text-muted hover:text-sky-400 flex flex-col items-center gap-1 rounded-lg p-1.5"
          title={t('triage.tab.logs')}
        >
          <Terminal className="h-3.5 w-3.5" />
        </button>
      </aside>
    );
  }

  return (
    <aside className="td-panel flex min-h-0 max-h-[45%] w-full shrink-0 flex-col overflow-hidden rounded-xl min-[900px]:max-h-none min-[900px]:w-[340px] lg:w-[400px] xl:w-[430px]">
      {/* Drawer header & tabs */}
      <div className="td-border flex items-center justify-between gap-2 border-b px-3 py-2.5">
        <div className="td-surface inline-flex rounded-lg p-0.5" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'failures'}
            onClick={() => setActiveTab('failures')}
            className={`td-cta inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
              activeTab === 'failures'
                ? 'td-panel shadow-xs'
                : 'td-text-secondary hover:opacity-90'
            }`}
          >
            <AlertTriangle
              className={`h-3.5 w-3.5 ${
                run.recentFailures.length > 0
                  ? 'text-rose-600 dark:text-rose-400'
                  : run.alerts.length > 0
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'td-text-muted'
              }`}
            />
            <span>{t('triage.tab.failures')}</span>
            {issueCount > 0 && (
              <span
                className={`rounded-full px-1.5 py-0.2 font-mono text-[10px] font-semibold tabular-nums ${
                  run.recentFailures.length > 0
                    ? 'bg-rose-500/15 text-rose-700 dark:bg-rose-500/20 dark:text-rose-400'
                    : 'bg-amber-500/15 text-amber-800 dark:bg-amber-500/20 dark:text-amber-400'
                }`}
              >
                {issueCount}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'logs'}
            onClick={() => setActiveTab('logs')}
            className={`td-cta inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
              activeTab === 'logs'
                ? 'td-panel shadow-xs'
                : 'td-text-secondary hover:opacity-90'
            }`}
          >
            <Terminal className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
            <span>{t('triage.tab.logs')}</span>
            <span className="td-text-muted font-mono text-[10px] tabular-nums">
              {run.recentLogs.length}
            </span>
          </button>
        </div>

        <button
          type="button"
          onClick={onToggleCollapsed}
          className="td-text-muted hover:text-sky-400 rounded-md p-1 transition-colors"
          title={t('triage.collapseTitle')}
          aria-label={t('triage.collapseAria')}
        >
          <PanelRightClose className="h-4 w-4" />
        </button>
      </div>

      {/* Tab Body */}
      {activeTab === 'failures' ? (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {run.recentFailures.length === 0 && run.alerts.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-500/12 text-emerald-500 dark:text-emerald-400">
                <Check className="h-5 w-5" />
              </div>
              <p className="mt-3 text-xs font-medium">{t('triage.emptyTitle')}</p>
              <p className="td-text-muted mt-1 max-w-[260px] text-[11px]">
                {t('triage.emptyDesc')}
              </p>
            </div>
          ) : (
            <>
              {/* First-failure-first cards */}
              {run.recentFailures.map((failure, idx) => {
                const agentKey = `agent-${failure.suiteId}-${idx}`;
                const rerunKey = `rerun-${failure.suiteId}-${idx}`;
                const rerunCmd =
                  failure.rerunCommand ||
                  (run.command.length > 0 ? run.command.join(' ') : undefined);

                return (
                  <article
                    key={`${failure.suiteId}-${failure.testName ?? idx}`}
                    className="rounded-xl border border-rose-500/30 bg-rose-500/[0.05] p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-rose-700 dark:bg-rose-500/20 dark:text-rose-400">
                            {idx === 0
                              ? t('triage.badge.firstFailure')
                              : failure.stalled
                                ? t('triage.badge.stalled')
                                : t('triage.badge.fail')}
                          </span>
                          <span className="td-text-muted font-mono text-[10px]">
                            {formatRelativeTime(failure.occurredAt, nowMs, locale)}
                          </span>
                        </div>
                        <h4
                          className="mt-1.5 truncate font-mono text-xs font-semibold"
                          title={failure.suiteName}
                        >
                          {formatSuiteLabel(failure.suiteName).label}
                        </h4>
                        {failure.testName && (
                          <p className="td-text-secondary truncate font-mono text-[11px]">
                            {failure.testName}
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Error summary */}
                    <p className="mt-2 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed break-words text-rose-700 dark:text-rose-300">
                      {stripAnsi(failure.message)}
                    </p>

                    {/* ANSI-cleaned log tail */}
                    {failure.logTail.length > 0 && (
                      <div className="td-surface mt-2 max-h-36 overflow-y-auto rounded-lg p-2 font-mono text-[10px] leading-relaxed">
                        {failure.logTail.slice(-12).map((line, lineIdx) => (
                          <div key={lineIdx} className="break-words whitespace-pre-wrap">
                            {stripAnsi(line)}
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Optional stack details */}
                    {failure.stack && (
                      <details className="group mt-2">
                        <summary className="td-text-muted hover:text-sky-400 inline-flex cursor-pointer items-center gap-1 text-[11px]">
                          <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
                          <span>{t('triage.stackTrace')}</span>
                        </summary>
                        <pre className="td-surface mt-1 max-h-32 overflow-x-auto overflow-y-auto rounded-lg p-2 font-mono text-[10px] leading-relaxed whitespace-pre">
                          {stripAnsi(failure.stack)}
                        </pre>
                      </details>
                    )}

                    {/* Rerun command */}
                    {rerunCmd && (
                      <div className="td-surface mt-2.5 flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5">
                        <code className="td-text-secondary truncate text-[11px]">{rerunCmd}</code>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(rerunKey, rerunCmd, t('triage.copiedRerun'))
                          }
                          className="td-text-muted hover:text-sky-400 shrink-0 rounded p-1"
                          title={t('triage.copyRerunTitle')}
                        >
                          {copiedKey === rerunKey ? (
                            <Check className="h-3.5 w-3.5 text-emerald-500 dark:text-emerald-400" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    )}

                    {/* Prominent Copy Agent Fix Context button */}
                    <button
                      type="button"
                      onClick={() => handleCopyAgentContext(failure, idx)}
                      className="td-cta td-pill-active mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-lg bg-sky-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400"
                    >
                      {copiedKey === agentKey ? (
                        <>
                          <Check className="h-3.5 w-3.5" />
                          <span>{t('triage.copiedAgentContext')}</span>
                        </>
                      ) : (
                        <>
                          <Bot className="h-3.5 w-3.5" />
                          <span>{t('triage.copyAgentContext')}</span>
                        </>
                      )}
                    </button>
                  </article>
                );
              })}

              {/* Alerts section */}
              {run.alerts.length > 0 && (
                <div className="space-y-2 pt-1">
                  <div className="td-text-muted text-[11px] font-medium">
                    {t('triage.alertsHeader', { count: run.alerts.length })}
                  </div>
                  {[...run.alerts].reverse().slice(0, 15).map((alert) => (
                    <div
                      key={alert.id}
                      className={`rounded-lg border p-2.5 text-xs ${
                        alert.severity === 'critical'
                          ? 'border-rose-500/35 bg-rose-500/8'
                          : alert.severity === 'warning'
                            ? 'border-amber-500/35 bg-amber-500/8'
                            : 'td-border td-surface'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`text-[11px] font-semibold ${
                            alert.severity === 'critical'
                              ? 'text-rose-600 dark:text-rose-400'
                              : alert.severity === 'warning'
                                ? 'text-amber-700 dark:text-amber-400'
                                : 'text-sky-600 dark:text-sky-400'
                          }`}
                        >
                          {humanizeAlertType(alert.type, locale)}
                        </span>
                        <span className="td-text-muted font-mono text-[10px]">
                          {formatRelativeTime(alert.occurredAt, nowMs, locale)}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] leading-snug">{stripAnsi(alert.message)}</p>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        /* Live Logs Tab */
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="td-border flex flex-wrap items-center gap-1.5 border-b px-3 py-2">
            <div className="relative min-w-[140px] flex-1">
              <Search className="td-text-muted pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2" />
              <input
                type="text"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                placeholder={t('triage.logs.searchPlaceholder')}
                className="td-surface w-full rounded-md py-1 pr-2 pl-7 text-[11px] outline-none focus:border-sky-400/50"
              />
            </div>

            <select
              value={streamFilter}
              onChange={(e) =>
                setStreamFilter(e.target.value as 'all' | 'stdout' | 'stderr' | 'system')
              }
              className="td-surface rounded-md px-2 py-1 font-mono text-[11px] outline-none"
              aria-label={t('triage.logs.filterAria')}
            >
              <option value="all">{t('triage.logs.all')}</option>
              <option value="stdout">stdout</option>
              <option value="stderr">stderr</option>
              <option value="system">system</option>
            </select>

            <button
              type="button"
              onClick={() => setAutoScroll((v) => !v)}
              className={`td-surface td-cta inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] ${
                autoScroll ? 'text-sky-600 dark:text-sky-400' : 'td-text-muted'
              }`}
              title={autoScroll ? t('triage.logs.tailLocked') : t('triage.logs.tailPaused')}
            >
              {autoScroll ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
              <span>{t('triage.logs.tail')}</span>
            </button>

            <button
              type="button"
              disabled={filteredLogs.length === 0}
              onClick={() =>
                void handleCopy(
                  'copy-live-logs',
                  filteredLogs
                    .map(
                      (entry) =>
                        `${entry.at.slice(11, 19)}${entry.lane ? ` [${entry.lane}]` : ''} ${stripAnsi(entry.line)}`,
                    )
                    .join('\n'),
                  t('triage.logs.copiedCount', { count: filteredLogs.length }),
                )
              }
              className="td-surface td-cta td-text-secondary hover:text-sky-500 inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] disabled:opacity-40"
              title={t('triage.logs.copyTitle')}
            >
              {copiedKey === 'copy-live-logs' ? (
                <Check className="h-3 w-3 text-emerald-500" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              <span>
                {copiedKey === 'copy-live-logs' ? t('discover.copied') : t('triage.logs.copy')}
              </span>
            </button>
          </div>

          <div className="td-border td-text-muted flex items-center justify-between border-b px-3 py-1 font-mono text-[10px] tabular-nums">
            <span>
              {t('triage.logs.showing', { count: filteredLogs.length })}
              {filteredLogs.length !== run.recentLogs.length
                ? t('triage.logs.ofTotal', { total: run.recentLogs.length })
                : ''}
              {filteredLogs.length === 1
                ? t('triage.logs.lineSingle')
                : t('triage.logs.linePlural')}
            </span>
            {logSearch.trim() && (
              <span>{t('triage.logs.filterTerm', { q: logSearch.trim() })}</span>
            )}
          </div>

          <div
            ref={logContainerRef}
            className="min-h-0 flex-1 overflow-y-auto p-3 font-mono text-[11px] leading-relaxed"
          >
            {filteredLogs.length === 0 ? (
              <div className="td-text-muted py-10 text-center">{t('triage.logs.noMatch')}</div>
            ) : (
              filteredLogs.map((entry, idx) => {
                const cleanLine = stripAnsi(entry.line);
                const q = logSearch.trim();
                const highlighted = (() => {
                  if (!q) return cleanLine;
                  const lower = cleanLine.toLowerCase();
                  const qLower = q.toLowerCase();
                  const matchIdx = lower.indexOf(qLower);
                  if (matchIdx === -1) return cleanLine;
                  return (
                    <>
                      {cleanLine.slice(0, matchIdx)}
                      <mark className="rounded bg-amber-400/35 px-0.5 text-inherit">
                        {cleanLine.slice(matchIdx, matchIdx + q.length)}
                      </mark>
                      {cleanLine.slice(matchIdx + q.length)}
                    </>
                  );
                })();

                return (
                  <div
                    key={`${entry.at}-${idx}`}
                    className={`flex gap-2 py-0.5 ${
                      entry.stream === 'stderr'
                        ? 'text-rose-600 dark:text-rose-400'
                        : entry.stream === 'system'
                          ? 'text-sky-600 dark:text-sky-400'
                          : ''
                    }`}
                  >
                    <span className="td-text-muted shrink-0 select-none tabular-nums">
                      {entry.at.slice(11, 19)}
                    </span>
                    {entry.lane && (
                      <span className="td-text-muted shrink-0">[{entry.lane}]</span>
                    )}
                    <span className="min-w-0 break-words whitespace-pre-wrap">{highlighted}</span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
