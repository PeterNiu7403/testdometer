import { isTerminalPhase, type RunSnapshot } from '@testdometer/protocol';
import {
  Bell,
  BellOff,
  ChevronDown,
  FolderPlus,
  Gauge,
  GitBranch,
  Layers,
  Moon,
  Play,
  Radar,
  Server,
  Square,
  Sun,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ConnectionState } from '../hooks/useTelemetry';
import type { ThemeMode } from '../hooks/useTheme';
import { useI18n } from '../i18n/useLocale';
import {
  computeRunProgress,
  formatDuration,
  getLiveElapsedMs,
  getRunHealthTone,
  isOverlayTitlebar,
  localizePhase,
} from '../lib/format';
import { TachometerDial } from './TachometerDial';

export type AppMode = 'cockpit' | 'pro';

interface TopHeaderProps {
  mode: AppMode;
  onChangeMode: (mode: AppMode) => void;
  runs: RunSnapshot[];
  selectedRun: RunSnapshot | null;
  onSelectRun: (runId: string) => void;
  connectionState: ConnectionState;
  nowMs: number;
  hasActiveDemo: boolean;
  demoBusy: boolean;
  onStartDemo: () => void;
  onStopDemo: () => void;
  onOpenDiscover: () => void;
  theme: ThemeMode;
  onToggleTheme: () => void;
  canEnableWebNotifications: boolean;
  notificationsEnabled: boolean;
  onToggleWebNotifications: () => void;
}

function getRunDotClass(run: RunSnapshot): string {
  if (!isTerminalPhase(run.phase)) {
    if (run.phase === 'idle_grace') return 'bg-amber-500 dark:bg-amber-400';
    if (run.counts.failed > 0 || run.counts.stalled > 0) return 'bg-rose-500 animate-pulse';
    return 'bg-sky-500 animate-pulse dark:bg-sky-400';
  }
  if (run.phase === 'passed') return 'bg-emerald-500 dark:bg-emerald-400';
  if (run.phase === 'aborted') return 'bg-amber-500 dark:bg-amber-400';
  return 'bg-rose-500';
}

export function TopHeader({
  mode,
  onChangeMode,
  runs,
  selectedRun,
  onSelectRun,
  connectionState,
  nowMs,
  hasActiveDemo,
  demoBusy,
  onStartDemo,
  onStopDemo,
  onOpenDiscover,
  theme,
  onToggleTheme,
  canEnableWebNotifications,
  notificationsEnabled,
  onToggleWebNotifications,
}: TopHeaderProps) {
  const { locale, toggleLocale, t } = useI18n();
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const overlayPad = isOverlayTitlebar();

  useEffect(() => {
    if (!dropdownOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setDropdownOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [dropdownOpen]);

  const activeRuns = runs.filter((r) => !isTerminalPhase(r.phase));
  const recentRuns = runs.filter((r) => isTerminalPhase(r.phase));

  const progress = computeRunProgress(selectedRun);
  const tone = getRunHealthTone(selectedRun, nowMs);
  const isRunning = Boolean(
    selectedRun && !isTerminalPhase(selectedRun.phase) && selectedRun.phase !== 'idle_grace',
  );

  const connectionBadge = {
    live: {
      dot: 'bg-emerald-500 dark:bg-emerald-400',
      label: t('connection.live'),
      text: 'text-emerald-700 dark:text-emerald-400',
    },
    connecting: {
      dot: 'bg-sky-500 animate-pulse dark:bg-sky-400',
      label: t('connection.connecting'),
      text: 'text-sky-700 dark:text-sky-400',
    },
    reconnecting: {
      dot: 'bg-amber-500 animate-pulse dark:bg-amber-400',
      label: t('connection.reconnecting'),
      text: 'text-amber-700 dark:text-amber-400',
    },
    offline: {
      dot: 'bg-rose-500 dark:bg-rose-400',
      label: t('connection.offline'),
      text: 'text-rose-700 dark:text-rose-400',
    },
  }[connectionState];

  return (
    <header
      data-tauri-drag-region
      className={`td-panel sticky top-0 z-30 grid h-14 shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 border-x-0 border-t-0 px-4 xl:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] ${
        overlayPad ? 'pl-[78px]' : ''
      }`}
    >
      {/* Left: Compact Testdometer emblem + Run Selector pill + minimal branch/host pill */}
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex shrink-0 items-center gap-2">
          <TachometerDial progress={progress} tone={tone} isRunning={isRunning} size="sm" />
          <span
            className={`hidden text-sm font-semibold tracking-tight whitespace-nowrap ${
              overlayPad ? 'lg:inline' : 'sm:inline'
            }`}
          >
            Testdometer
          </span>
        </div>

        {/* Run Selector Pill */}
        <div ref={menuRef} className="relative min-w-0 flex-1 max-w-[215px]" data-tauri-no-drag>
          <button
            ref={triggerRef}
            type="button"
            onClick={() => setDropdownOpen((o) => !o)}
            className="td-surface td-cta hover:border-sky-500/45 flex max-w-full items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium whitespace-nowrap"
            aria-expanded={dropdownOpen}
            aria-haspopup="listbox"
          >
            {selectedRun ? (
              <>
                <span className={`h-2 w-2 shrink-0 rounded-full ${getRunDotClass(selectedRun)}`} />
                <span className="truncate font-semibold">{selectedRun.project}</span>
                <span className="td-text-muted hidden shrink-0 font-mono text-[10px] xl:inline">
                  {selectedRun.framework}
                </span>
              </>
            ) : (
              <>
                <span className="h-2 w-2 shrink-0 rounded-full bg-slate-400" />
                <span className="td-text-secondary truncate">{t('header.standby')}</span>
              </>
            )}
            <ChevronDown
              className={`td-text-muted h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${
                dropdownOpen ? 'rotate-180' : ''
              }`}
            />
          </button>

          {dropdownOpen && (
            <div
              role="listbox"
              className="td-modal animate-td-modal absolute top-full left-0 z-40 mt-1.5 w-80 overflow-hidden rounded-xl"
            >
              {runs.length === 0 ? (
                <div className="td-text-muted px-3 py-4 text-center text-xs">
                  {t('header.noRuns')}
                </div>
              ) : (
                <div className="max-h-80 overflow-y-auto py-1">
                  {activeRuns.length > 0 && (
                    <div>
                      <div className="td-text-muted px-3 py-1 text-[11px] font-medium">
                        {t('header.activeRuns', { count: activeRuns.length })}
                      </div>
                      {activeRuns.map((run) => {
                        const selected = run.runId === selectedRun?.runId;
                        return (
                          <button
                            key={run.runId}
                            type="button"
                            onClick={() => {
                              onSelectRun(run.runId);
                              setDropdownOpen(false);
                            }}
                            className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors ${
                              selected ? 'bg-sky-500/12' : 'hover:bg-current/[0.04]'
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className={`h-2 w-2 shrink-0 rounded-full ${getRunDotClass(run)}`} />
                              <div className="min-w-0">
                                <div className="truncate font-medium">{run.project}</div>
                                <div className="td-text-muted truncate font-mono text-[10px]">
                                  {run.framework} · {localizePhase(run.phase, locale)}
                                  {run.source === 'process-watcher' &&
                                    ` · ${t('external.autoCaptured')}`}
                                </div>
                              </div>
                            </div>
                            <div className="shrink-0 text-right font-mono text-[11px] tabular-nums">
                              <div>
                                {run.counts.completed}/{run.counts.total || '—'}
                              </div>
                              <div className="td-text-muted text-[10px]">
                                {formatDuration(getLiveElapsedMs(run, nowMs))}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {recentRuns.length > 0 && (
                    <div className={activeRuns.length > 0 ? 'td-border mt-1 border-t pt-1' : ''}>
                      <div className="td-text-muted px-3 py-1 text-[11px] font-medium">
                        {t('header.recentRuns', { count: recentRuns.length })}
                      </div>
                      {recentRuns.slice(0, 12).map((run) => {
                        const selected = run.runId === selectedRun?.runId;
                        return (
                          <button
                            key={run.runId}
                            type="button"
                            onClick={() => {
                              onSelectRun(run.runId);
                              setDropdownOpen(false);
                            }}
                            className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors ${
                              selected ? 'bg-sky-500/12' : 'hover:bg-current/[0.04]'
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className={`h-2 w-2 shrink-0 rounded-full ${getRunDotClass(run)}`} />
                              <div className="min-w-0">
                                <div className="truncate font-medium">{run.project}</div>
                                <div className="td-text-muted truncate font-mono text-[10px]">
                                  {run.branch ? `${run.branch} · ` : ''}
                                  {run.framework}
                                  {run.source === 'process-watcher' &&
                                    ` · ${t('external.autoCaptured')}`}
                                </div>
                              </div>
                            </div>
                            <div className="shrink-0 text-right font-mono text-[11px] tabular-nums">
                              <span className="text-emerald-600 dark:text-emerald-400">
                                {run.counts.passed}
                              </span>
                              {run.counts.failed > 0 && (
                                <span className="ml-1 text-rose-600 dark:text-rose-400">
                                  /{run.counts.failed}✕
                                </span>
                              )}
                              <div className="td-text-muted text-[10px]">
                                {formatDuration(run.elapsedMs)}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* External Process Auto-Capture Telemetry Pill */}
        {selectedRun?.source === 'process-watcher' && (
          <div
            className="hidden shrink-0 items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-medium whitespace-nowrap text-emerald-700 2xl:inline-flex dark:border-emerald-400/35 dark:bg-emerald-500/14 dark:text-emerald-300"
            title={t('external.autoCapturedTitle')}
          >
            <Radar className="h-3 w-3 shrink-0" />
            <span className="whitespace-nowrap">{t('external.autoCaptured')}</span>
          </div>
        )}

        {/* Minimal branch / host pill */}
        {selectedRun && (selectedRun.branch || selectedRun.host) && (
          <div
            className={`td-recessed td-text-muted hidden min-w-0 items-center gap-1.5 overflow-hidden rounded-full px-2.5 py-1 font-mono text-[10px] ${
              selectedRun.branch ? 'xl:flex' : '2xl:flex'
            }`}
          >
            {selectedRun.branch && (
              <span className="flex min-w-0 items-center gap-1" title={selectedRun.branch}>
                <GitBranch className="h-3 w-3 shrink-0 opacity-70" />
                <span className="max-w-[96px] truncate">{selectedRun.branch}</span>
              </span>
            )}
            {selectedRun.branch && selectedRun.host && (
              <span className="hidden shrink-0 opacity-40 2xl:inline">·</span>
            )}
            {selectedRun.host && (
              <span
                className="hidden min-w-0 items-center gap-1 2xl:flex"
                title={selectedRun.host}
              >
                <Server className="h-3 w-3 shrink-0 opacity-70" />
                <span className="truncate">{selectedRun.host}</span>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Center: Tactile Sliding Mode Segmented Switcher (Cockpit | Pro, hotkey M) */}
      <div
        data-tauri-no-drag
        className="td-recessed relative grid grid-cols-2 items-center rounded-xl p-1"
        role="tablist"
        aria-label={t('header.workspaceMode')}
      >
        {/* Sliding machined active pill */}
        <span
          aria-hidden="true"
          className="td-pill-active pointer-events-none absolute top-1 bottom-1 left-1 w-[calc(50%-4px)] rounded-lg bg-sky-500"
          style={{
            transform: mode === 'pro' ? 'translateX(100%)' : 'translateX(0%)',
            transition: 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        />

        <button
          type="button"
          role="tab"
          aria-selected={mode === 'cockpit'}
          onClick={() => onChangeMode('cockpit')}
          className={`relative z-10 inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors duration-200 ${
            mode === 'cockpit'
              ? 'text-slate-950'
              : 'td-text-secondary hover:text-[var(--td-text)]'
          }`}
          title={t('header.mode.cockpitTitle')}
        >
          <Gauge className="h-3.5 w-3.5 shrink-0" />
          <span>{t('header.mode.cockpit')}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={mode === 'pro'}
          onClick={() => onChangeMode('pro')}
          className={`relative z-10 inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors duration-200 ${
            mode === 'pro'
              ? 'text-slate-950'
              : 'td-text-secondary hover:text-[var(--td-text)]'
          }`}
          title={t('header.mode.proTitle')}
        >
          <Layers className="h-3.5 w-3.5 shrink-0" />
          <span>{t('header.mode.pro')}</span>
          <kbd
            className={`ml-0.5 hidden rounded px-1 py-0.2 font-mono text-[9px] sm:inline ${
              mode === 'pro'
                ? 'bg-slate-950/15 text-slate-950'
                : 'bg-current/10 text-current opacity-70'
            }`}
          >
            M
          </kbd>
        </button>
      </div>

      {/* Right: SSE live status dot, Demo/Stop, Discover & Connect, Locale Pill, Notifications, Theme */}
      <div className="flex shrink-0 items-center justify-end gap-1.5 sm:gap-2" data-tauri-no-drag>
        <div
          className="td-recessed hidden shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-[11px] font-medium whitespace-nowrap lg:inline-flex xl:px-2.5"
          title={t('connection.sseTitle', { label: connectionBadge.label })}
        >
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${connectionBadge.dot}`} />
          <span className={`hidden xl:inline ${connectionBadge.text}`}>{connectionBadge.label}</span>
        </div>

        {hasActiveDemo ? (
          <button
            type="button"
            disabled={demoBusy}
            onClick={onStopDemo}
            className="td-cta inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/12 px-2.5 py-1.5 text-xs font-medium whitespace-nowrap text-rose-700 hover:bg-rose-500/20 disabled:opacity-50 dark:text-rose-300"
          >
            <Square className="h-3 w-3 shrink-0 fill-current" />
            <span className="hidden sm:inline">{t('header.demo.stop')}</span>
          </button>
        ) : (
          <button
            type="button"
            disabled={demoBusy || connectionState === 'offline'}
            onClick={onStartDemo}
            className="td-surface td-cta hover:border-sky-500/45 inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap disabled:opacity-45"
            title={t('header.demo.startTitle')}
          >
            <Play className="h-3 w-3 shrink-0 text-sky-500 dark:text-sky-400" />
            <span className="hidden sm:inline">{t('header.demo.start')}</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenDiscover}
          className="td-cta td-pill-active inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold whitespace-nowrap text-slate-950 hover:bg-sky-400"
          title={t('header.discoverTitle')}
        >
          <FolderPlus className="h-3.5 w-3.5 shrink-0" />
          <span className="hidden md:inline">{t('header.discover')}</span>
        </button>

        {/* Tactile EN / 中 Language Switcher Pill */}
        <button
          type="button"
          onClick={toggleLocale}
          className="td-recessed td-cta hover:border-sky-500/45 inline-flex h-8 shrink-0 items-center gap-0.5 rounded-lg px-1.5 font-mono text-[10px] font-semibold whitespace-nowrap"
          title={locale === 'en' ? t('header.lang.toZh') : t('header.lang.toEn')}
          aria-label={t('header.lang.aria')}
        >
          <span
            className={`rounded px-1 py-0.5 transition-colors ${
              locale === 'zh'
                ? 'bg-sky-500/20 text-sky-700 dark:text-sky-300'
                : 'td-text-muted'
            }`}
          >
            中
          </span>
          <span className="td-text-muted opacity-40">/</span>
          <span
            className={`rounded px-1 py-0.5 transition-colors ${
              locale === 'en'
                ? 'bg-sky-500/20 text-sky-700 dark:text-sky-300'
                : 'td-text-muted'
            }`}
          >
            EN
          </span>
        </button>

        {canEnableWebNotifications && (
          <button
            type="button"
            onClick={onToggleWebNotifications}
            className="td-surface td-cta td-text-secondary hover:text-sky-500 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg whitespace-nowrap"
            title={
              notificationsEnabled
                ? t('header.notify.enabledTitle')
                : t('header.notify.disabledTitle')
            }
            aria-label={t('header.notify.aria')}
          >
            {notificationsEnabled ? (
              <Bell className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
            ) : (
              <BellOff className="h-3.5 w-3.5" />
            )}
          </button>
        )}

        <button
          type="button"
          onClick={onToggleTheme}
          className="td-surface td-cta td-text-secondary hover:text-sky-500 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg whitespace-nowrap"
          title={theme === 'dark' ? t('header.theme.toLight') : t('header.theme.toDark')}
          aria-label={t('header.theme.aria')}
        >
          {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
        </button>
      </div>
    </header>
  );
}
