import { isTerminalPhase } from '@testdometer/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CockpitView } from './components/CockpitView';
import { DiscoverModal } from './components/DiscoverModal';
import type { LaneViewMode } from './components/LaneSwimlanes';
import { PopoverView } from './components/PopoverView';
import { ProView } from './components/ProView';
import { ToastHost, type ToastItem } from './components/ToastHost';
import { TopHeader, type AppMode } from './components/TopHeader';
import type { DrawerTab } from './components/TriageDrawer';
import { useNow } from './hooks/useNow';
import { useTelemetry } from './hooks/useTelemetry';
import { useTheme } from './hooks/useTheme';
import { useI18n } from './i18n/useLocale';
import { listenTauriEvent } from './lib/format';

function readRouteMode(): {
  isPopover: boolean;
  openDiscoverInitially: boolean;
  initialMode: AppMode;
} {
  if (typeof window === 'undefined') {
    return { isPopover: false, openDiscoverInitially: false, initialMode: 'cockpit' };
  }
  const hash = window.location.hash || '';
  const search = window.location.search || '';
  const isPopover = hash.startsWith('#/popover');
  const openDiscoverInitially =
    hash.includes('discover=1') || search.includes('discover=1');
  const initialMode: AppMode =
    hash.includes('mode=pro') || search.includes('mode=pro') ? 'pro' : 'cockpit';
  return { isPopover, openDiscoverInitially, initialMode };
}

export function App() {
  const { theme, toggleTheme } = useTheme();
  const { t } = useI18n();
  const telemetry = useTelemetry();

  const [route, setRoute] = useState(readRouteMode);
  const [appMode, setAppMode] = useState<AppMode>(() => route.initialMode);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectedSuiteId, setSelectedSuiteId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<LaneViewMode>('swimlanes');
  const [laneQuery, setLaneQuery] = useState('');
  const [drawerCollapsed, setDrawerCollapsed] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('failures');
  const [discoverOpen, setDiscoverOpen] = useState(() => route.openDiscoverInitially);
  const [demoBusy, setDemoBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeqRef = useRef(0);

  useEffect(() => {
    const onHashChange = () => {
      const next = readRouteMode();
      setRoute(next);
      if (next.openDiscoverInitially) {
        setDiscoverOpen(true);
      }
      if (next.initialMode === 'pro') {
        setAppMode('pro');
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Sync mode switches triggered by the macOS menu bar popover in Tauri
  useEffect(() => {
    if (route.isPopover) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'testdometer:pending-mode' && e.newValue) {
        if (e.newValue.startsWith('pro:')) {
          setAppMode('pro');
        } else if (e.newValue.startsWith('cockpit:')) {
          setAppMode('cockpit');
        }
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [route.isPopover]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void listenTauriEvent('testdometer://open-discover', () => {
      setDiscoverOpen(true);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  const pushToast = useCallback((message: string, tone: ToastItem['tone'] = 'info') => {
    const id = ++toastSeqRef.current;
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 2800);
  }, []);

  const hasActiveRuns = (telemetry.overview?.activeRuns.length ?? 0) > 0;
  const nowMs = useNow(hasActiveRuns);

  // Auto-select latest active run (or most recent run) if current selection is absent
  const selectedRun = useMemo(() => {
    if (selectedRunId) {
      const match = telemetry.allRuns.find((r) => r.runId === selectedRunId);
      if (match) return match;
    }
    return telemetry.overview?.activeRuns[0] ?? telemetry.allRuns[0] ?? null;
  }, [selectedRunId, telemetry.allRuns, telemetry.overview]);

  // Reset selected suite and lane filter when switching runs
  useEffect(() => {
    setSelectedSuiteId(null);
    setLaneQuery('');
  }, [selectedRun?.runId]);

  const hasActiveDemo = useMemo(
    () =>
      (telemetry.overview?.activeRuns ?? []).some(
        (r) => r.source === 'demo' && !isTerminalPhase(r.phase),
      ),
    [telemetry.overview],
  );

  // Keyboard shortcuts:
  // M (Cockpit <-> Pro), 1 (Swimlanes), 2 (List), D (Discover), L (Live Logs in Pro), T (Triage drawer), Escape (clear inspector)
  useEffect(() => {
    if (route.isPopover) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (discoverOpen) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const key = e.key.toLowerCase();
      if (key === 'm') {
        e.preventDefault();
        setAppMode((m) => (m === 'cockpit' ? 'pro' : 'cockpit'));
      } else if (e.key === '1') {
        setViewMode('swimlanes');
        setAppMode('pro');
      } else if (e.key === '2') {
        setViewMode('list');
        setAppMode('pro');
      } else if (key === 'd') {
        e.preventDefault();
        setDiscoverOpen((o) => !o);
      } else if (key === 'l') {
        e.preventDefault();
        setAppMode('pro');
        setDrawerCollapsed(false);
        setDrawerTab('logs');
      } else if (key === 't') {
        e.preventDefault();
        if (appMode === 'cockpit') {
          setAppMode('pro');
          setDrawerCollapsed(false);
          setDrawerTab('failures');
        } else {
          setDrawerCollapsed((c) => !c);
        }
      } else if (e.key === 'Escape' && selectedSuiteId) {
        setSelectedSuiteId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [route.isPopover, discoverOpen, selectedSuiteId, appMode]);

  const handleRefreshProjects = useCallback(async () => {
    await telemetry.listProjects();
  }, [telemetry.listProjects]);

  const handleRefreshShellHook = useCallback(async () => {
    await telemetry.getShellHookStatus();
  }, [telemetry.getShellHookStatus]);

  const handleInstallShellHook = useCallback(async () => {
    await telemetry.installShellHook();
  }, [telemetry.installShellHook]);

  const handleUninstallShellHook = useCallback(async () => {
    await telemetry.uninstallShellHook();
  }, [telemetry.uninstallShellHook]);

  const handleDiscoverTargets = useCallback(
    async (roots?: string[]) => {
      const res = await telemetry.discover(roots);
      return { targets: res.targets, scannedRoots: res.scannedRoots };
    },
    [telemetry.discover],
  );

  const handleInspectProject = useCallback(
    async (path: string) => {
      const res = await telemetry.inspectProject(path);
      return res.inspection;
    },
    [telemetry.inspectProject],
  );

  const handleOnboardProject = useCallback(
    async (path: string) => telemetry.onboardProject(path),
    [telemetry.onboardProject],
  );

  const handleRemoveProject = useCallback(
    async (projectId: string) => {
      await telemetry.removeProject(projectId);
    },
    [telemetry.removeProject],
  );

  const handleRunProject = useCallback(
    async (projectId: string, presetId?: string) => {
      await telemetry.runProject(projectId, presetId);
      setAppMode('cockpit');
      setSelectedRunId(null);
    },
    [telemetry.runProject],
  );

  if (route.isPopover) {
    return (
      <PopoverView
        telemetry={telemetry}
        nowMs={nowMs}
        theme={theme}
        onToggleTheme={toggleTheme}
      />
    );
  }

  const handleStartDemo = async () => {
    setDemoBusy(true);
    try {
      const res = await telemetry.startDemo();
      setSelectedRunId(res.runId);
      pushToast(t('toast.demoStarted'), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : t('toast.demoStartFailed'), 'error');
    } finally {
      setDemoBusy(false);
    }
  };

  const handleStopDemo = async () => {
    setDemoBusy(true);
    try {
      await telemetry.stopDemo();
      pushToast(t('toast.demoStopped'), 'info');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : t('toast.demoStopFailed'), 'error');
    } finally {
      setDemoBusy(false);
    }
  };

  const handleAbortRun = async (runId: string) => {
    setActionBusy(true);
    try {
      const res = await telemetry.abortRun(runId, 'Aborted from Testdometer UI');
      pushToast(res.message || t('toast.abortRequested'), 'info');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : t('toast.abortFailed'), 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const handleStopIdle = async (runId: string, project: string) => {
    setActionBusy(true);
    try {
      const res = await telemetry.stopIdle(runId, project);
      pushToast(res.message || t('toast.idleReleased'), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : t('toast.idleReleaseFailed'), 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const handleClearRuns = async () => {
    try {
      const res = await telemetry.clearRuns();
      pushToast(t('toast.runsCleared', { count: res.cleared }), 'info');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : t('toast.runsClearFailed'), 'error');
    }
  };

  const handleToggleWebNotifications = async () => {
    const enabled = await telemetry.toggleWebNotifications();
    pushToast(
      enabled ? t('toast.notifyEnabled') : t('toast.notifyMuted'),
      'info',
    );
  };

  const handleInspectIssueInPro = (suiteId?: string) => {
    setAppMode('pro');
    setDrawerCollapsed(false);
    setDrawerTab('failures');
    setLaneQuery('');
    if (suiteId) {
      setSelectedSuiteId(suiteId);
    }
  };

  const handleInspectLaneInPro = (lane: string, suiteId?: string) => {
    setAppMode('pro');
    setViewMode('swimlanes');
    setLaneQuery(lane);
    if (suiteId) {
      setSelectedSuiteId(suiteId);
    }
  };

  return (
    <div className="td-canvas flex h-screen flex-col overflow-hidden">
      <TopHeader
        mode={appMode}
        onChangeMode={setAppMode}
        runs={telemetry.allRuns}
        selectedRun={selectedRun}
        onSelectRun={(runId) => setSelectedRunId(runId)}
        connectionState={telemetry.connectionState}
        nowMs={nowMs}
        hasActiveDemo={hasActiveDemo}
        demoBusy={demoBusy}
        onStartDemo={() => void handleStartDemo()}
        onStopDemo={() => void handleStopDemo()}
        onOpenDiscover={() => setDiscoverOpen(true)}
        theme={theme}
        onToggleTheme={toggleTheme}
        canEnableWebNotifications={telemetry.canEnableWebNotifications}
        notificationsEnabled={telemetry.notificationsEnabled}
        onToggleWebNotifications={() => void handleToggleWebNotifications()}
      />

      {appMode === 'cockpit' ? (
        <div key="mode-cockpit" className="animate-td-view-enter flex min-h-0 flex-1 flex-col">
          <CockpitView
            runs={telemetry.allRuns}
            selectedRun={selectedRun}
            hostHealth={telemetry.overview?.hostHealth}
            cpuHistory={telemetry.cpuHistory}
            connectionState={telemetry.connectionState}
            daemonUrl={telemetry.daemonUrl}
            error={telemetry.error}
            nowMs={nowMs}
            demoBusy={demoBusy}
            actionBusy={actionBusy}
            onSelectRun={(runId) => setSelectedRunId(runId)}
            onStartDemo={() => void handleStartDemo()}
            onOpenDiscover={() => setDiscoverOpen(true)}
            onAbortRun={(id) => void handleAbortRun(id)}
            onStopIdle={(id, project) => void handleStopIdle(id, project)}
            onInspectIssueInPro={handleInspectIssueInPro}
            onInspectLaneInPro={handleInspectLaneInPro}
            onOpenProMode={() => setAppMode('pro')}
          />
        </div>
      ) : (
        <div key="mode-pro" className="animate-td-view-enter flex min-h-0 flex-1 flex-col">
          <ProView
            runs={telemetry.allRuns}
            selectedRun={selectedRun}
            hostHealth={telemetry.overview?.hostHealth}
            daemonUrl={telemetry.daemonUrl}
            connectionState={telemetry.connectionState}
            error={telemetry.error}
            nowMs={nowMs}
            demoBusy={demoBusy}
            actionBusy={actionBusy}
            viewMode={viewMode}
            onChangeViewMode={setViewMode}
            laneQuery={laneQuery}
            onChangeLaneQuery={setLaneQuery}
            selectedSuiteId={selectedSuiteId}
            onSelectSuite={setSelectedSuiteId}
            drawerCollapsed={drawerCollapsed}
            onToggleDrawerCollapsed={() => setDrawerCollapsed((c) => !c)}
            drawerTab={drawerTab}
            onChangeDrawerTab={setDrawerTab}
            onSelectRun={(runId) => setSelectedRunId(runId)}
            onStartDemo={() => void handleStartDemo()}
            onOpenDiscover={() => setDiscoverOpen(true)}
            onAbortRun={(id) => void handleAbortRun(id)}
            onStopIdle={(id, project) => void handleStopIdle(id, project)}
            onClearRuns={() => void handleClearRuns()}
            onNotifyToast={pushToast}
          />
        </div>
      )}

      <DiscoverModal
        open={discoverOpen}
        onClose={() => setDiscoverOpen(false)}
        daemonUrl={telemetry.daemonUrl}
        targets={telemetry.overview?.discoveredTargets ?? []}
        projects={telemetry.projects}
        shellHook={telemetry.shellHook}
        onRefreshProjects={handleRefreshProjects}
        onRefreshShellHook={handleRefreshShellHook}
        onInstallShellHook={handleInstallShellHook}
        onUninstallShellHook={handleUninstallShellHook}
        onDiscover={handleDiscoverTargets}
        onInspectProject={handleInspectProject}
        onOnboardProject={handleOnboardProject}
        onRemoveProject={handleRemoveProject}
        onRunProject={handleRunProject}
        onNotifyToast={pushToast}
      />

      <ToastHost toasts={toasts} />
    </div>
  );
}

export default App;
