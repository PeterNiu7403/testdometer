import type { HostHealth, RunSnapshot } from '@testdometer/protocol';
import type { ConnectionState } from '../hooks/useTelemetry';
import { EmptyState } from './EmptyState';
import { LaneSwimlanes, type LaneViewMode } from './LaneSwimlanes';
import { LifecyclePipeline } from './LifecyclePipeline';
import { RunHistoryStrip } from './RunHistoryStrip';
import type { ToastItem } from './ToastHost';
import { TriageDrawer, type DrawerTab } from './TriageDrawer';

interface ProViewProps {
  runs: RunSnapshot[];
  selectedRun: RunSnapshot | null;
  hostHealth?: HostHealth;
  daemonUrl: string;
  connectionState: ConnectionState;
  error: string | null;
  nowMs: number;
  demoBusy: boolean;
  actionBusy: boolean;
  viewMode: LaneViewMode;
  onChangeViewMode: (mode: LaneViewMode) => void;
  laneQuery: string;
  onChangeLaneQuery: (query: string) => void;
  selectedSuiteId: string | null;
  onSelectSuite: (suiteId: string | null) => void;
  drawerCollapsed: boolean;
  onToggleDrawerCollapsed: () => void;
  drawerTab: DrawerTab;
  onChangeDrawerTab: (tab: DrawerTab) => void;
  onSelectRun: (runId: string) => void;
  onStartDemo: () => void;
  onOpenDiscover: () => void;
  onAbortRun: (runId: string) => void;
  onStopIdle: (runId: string, project: string) => void;
  onClearRuns: () => void;
  onNotifyToast: (message: string, tone?: ToastItem['tone']) => void;
}

export function ProView({
  runs,
  selectedRun,
  hostHealth,
  daemonUrl,
  connectionState,
  error,
  nowMs,
  demoBusy,
  actionBusy,
  viewMode,
  onChangeViewMode,
  laneQuery,
  onChangeLaneQuery,
  selectedSuiteId,
  onSelectSuite,
  drawerCollapsed,
  onToggleDrawerCollapsed,
  drawerTab,
  onChangeDrawerTab,
  onSelectRun,
  onStartDemo,
  onOpenDiscover,
  onAbortRun,
  onStopIdle,
  onClearRuns,
  onNotifyToast,
}: ProViewProps) {
  if (!selectedRun) {
    return (
      <EmptyState
        daemonUrl={daemonUrl}
        connectionState={connectionState}
        error={error}
        demoBusy={demoBusy}
        onStartDemo={onStartDemo}
        onOpenDiscover={onOpenDiscover}
      />
    );
  }

  return (
    <>
      <LifecyclePipeline
        run={selectedRun}
        hostHealth={hostHealth}
        nowMs={nowMs}
        actionBusy={actionBusy}
        onAbortRun={onAbortRun}
        onStopIdle={onStopIdle}
      />

      <main className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-4 py-3 min-[900px]:flex-row">
        <LaneSwimlanes
          run={selectedRun}
          nowMs={nowMs}
          viewMode={viewMode}
          onChangeViewMode={onChangeViewMode}
          selectedSuiteId={selectedSuiteId}
          onSelectSuite={onSelectSuite}
          query={laneQuery}
          onChangeQuery={onChangeLaneQuery}
        />

        <TriageDrawer
          run={selectedRun}
          nowMs={nowMs}
          collapsed={drawerCollapsed}
          onToggleCollapsed={onToggleDrawerCollapsed}
          activeTab={drawerTab}
          onChangeActiveTab={onChangeDrawerTab}
          onNotifyToast={onNotifyToast}
        />
      </main>

      <RunHistoryStrip
        runs={runs}
        selectedRunId={selectedRun.runId}
        nowMs={nowMs}
        onSelectRun={onSelectRun}
        onClearRuns={onClearRuns}
      />
    </>
  );
}
