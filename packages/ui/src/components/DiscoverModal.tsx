import type {
  DiscoveredTarget,
  OnboardedProject,
  ProjectInspection,
  ProjectOnboardResponse,
  ShellHookStatus,
} from '@testdometer/protocol';
import {
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  Code2,
  Copy,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Loader2,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TranslationKey } from '../i18n/translations';
import { useI18n } from '../i18n/useLocale';
import { copyToClipboard, invokeTauri, isTauriRuntime } from '../lib/format';
import {
  getAgentMcpSnippets,
  getReporterSnippets,
  getSelfWireAgentPrompt,
  type AgentClientId,
  type ReporterFrameworkId,
} from '../lib/snippets';

type AdvancedTab = 'cli' | 'reporters' | 'mcp';

interface QuickRepoCandidate {
  key: string;
  name: string;
  rootPath: string;
  frameworks: string[];
}

interface DiscoverModalProps {
  open: boolean;
  onClose: () => void;
  daemonUrl: string;
  targets: DiscoveredTarget[];
  projects: OnboardedProject[];
  shellHook: ShellHookStatus | null;
  onRefreshProjects: () => Promise<void>;
  onRefreshShellHook: () => Promise<void>;
  onInstallShellHook: () => Promise<void>;
  onUninstallShellHook: () => Promise<void>;
  onDiscover: (roots?: string[]) => Promise<{ targets: DiscoveredTarget[]; scannedRoots: string[] }>;
  onInspectProject: (path: string) => Promise<ProjectInspection>;
  onOnboardProject: (path: string) => Promise<ProjectOnboardResponse>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onRunProject: (projectId: string, presetId?: string) => Promise<void>;
  onNotifyToast: (message: string, tone?: 'success' | 'info' | 'error') => void;
}

function formatFrameworkLabel(
  raw: string,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
): string {
  const norm = raw.trim().toLowerCase();
  if (norm === 'vitest') return 'Vitest';
  if (norm === 'playwright') return 'Playwright';
  if (norm === 'jest') return 'Jest';
  if (norm === 'node:test' || norm === 'node') return 'node:test';
  if (norm === 'pytest') return 'Pytest';
  if (norm === 'go') return 'Go';
  if (norm === 'cargo') return 'Cargo';
  if (norm === 'file-status' || norm === 'file_status' || norm === 'live-status') {
    return t('discover.framework.fileStatus');
  }
  return raw;
}

export function DiscoverModal({
  open,
  onClose,
  daemonUrl,
  targets,
  projects,
  shellHook,
  onRefreshProjects,
  onRefreshShellHook,
  onInstallShellHook,
  onUninstallShellHook,
  onDiscover,
  onInspectProject,
  onOnboardProject,
  onRemoveProject,
  onRunProject,
  onNotifyToast,
}: DiscoverModalProps) {
  const { t } = useI18n();
  const inTauri = isTauriRuntime();
  const dialogRef = useRef<HTMLDivElement>(null);

  // Primary folder-pick + auto-inspection flow state
  const [pickingFolder, setPickingFolder] = useState(false);
  const [showManualPath, setShowManualPath] = useState(!inTauri);
  const [manualPath, setManualPath] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspection, setInspection] = useState<ProjectInspection | null>(null);
  const [onboarding, setOnboarding] = useState(false);
  const [scanningQuick, setScanningQuick] = useState(false);
  const [runningProjectId, setRunningProjectId] = useState<string | null>(null);
  const [removingProjectId, setRemovingProjectId] = useState<string | null>(null);
  const [selectedPresets, setSelectedPresets] = useState<Record<string, string>>({});
  const [shellHookBusy, setShellHookBusy] = useState(false);

  // Collapsible Advanced Manual Setup drawer (CLI / Reporters / AI Agent MCP)
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advancedTab, setAdvancedTab] = useState<AdvancedTab>('cli');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [cliProject, setCliProject] = useState('my-app');
  const [cliFramework, setCliFramework] = useState('auto');
  const [cliCmd, setCliCmd] = useState('pytest -v');
  const [reporterTab, setReporterTab] = useState<ReporterFrameworkId>('vitest');
  const [agentTab, setAgentTab] = useState<AgentClientId>('claude');

  const autoScannedRef = useRef(false);

  // Refresh connected projects and shell hook status whenever the modal opens
  useEffect(() => {
    if (!open) return;
    void onRefreshProjects().catch(() => {
      // Ignore silent refresh failure if daemon is offline
    });
    void onRefreshShellHook().catch(() => {
      // Ignore silent refresh failure if daemon is offline
    });
  }, [open, onRefreshProjects, onRefreshShellHook]);

  // Quietly seed local repo quick-picks on first open if empty
  useEffect(() => {
    if (!open || targets.length > 0 || autoScannedRef.current) return;
    autoScannedRef.current = true;
    setScanningQuick(true);
    void onDiscover()
      .catch(() => {
        // Ignore silent background discovery errors (e.g. daemon offline)
      })
      .finally(() => {
        setScanningQuick(false);
      });
  }, [open, targets.length, onDiscover]);

  // Focus containment + Escape to close + restore prior focus
  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    const focusTimer = window.setTimeout(() => {
      const container = dialogRef.current;
      if (!container) return;
      const firstInteractive = container.querySelector<HTMLElement>(
        'button:not([disabled]), input:not([disabled])',
      );
      (firstInteractive ?? container).focus();
    }, 0);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (e.shiftKey) {
          if (document.activeElement === first || !dialogRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !dialogRef.current.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      prevFocus?.focus?.();
    };
  }, [open, onClose]);

  // Deduplicate discovered targets into clean top-level local repo pills
  const quickRepos = useMemo<QuickRepoCandidate[]>(() => {
    const sorted = [...targets].sort((a, b) => a.rootPath.length - b.rootPath.length);
    const groups: QuickRepoCandidate[] = [];

    for (const target of sorted) {
      const normPath = target.rootPath.replace(/\/+$/, '');
      if (!normPath) continue;
      const existing = groups.find(
        (g) =>
          g.rootPath === normPath ||
          normPath.startsWith(`${g.rootPath}/`) ||
          g.name.toLowerCase() === target.projectName.toLowerCase(),
      );
      if (existing) {
        if (target.framework && !existing.frameworks.includes(target.framework)) {
          existing.frameworks.push(target.framework);
        }
      } else {
        groups.push({
          key: normPath,
          name: target.projectName,
          rootPath: normPath,
          frameworks: target.framework ? [target.framework] : [],
        });
      }
    }

    return groups.slice(0, 12);
  }, [targets]);

  const connectedRootSet = useMemo(() => {
    const map = new Map<string, OnboardedProject>();
    for (const proj of projects) {
      map.set(proj.rootPath.replace(/\/+$/, ''), proj);
    }
    return map;
  }, [projects]);

  // Extract local working CLI / MCP invocations from daemon-provided target snippets when available
  const resolvedLocalBins = useMemo(() => {
    let wrapBin = 'testdometer-wrap';
    let ingestBin = 'testdometer-ingest';
    let mcpCommand = 'testdometer-mcp';
    let mcpArgs: string[] = [];

    const sampleWrap = targets.find((item) => item.cliWrapCommand)?.cliWrapCommand;
    if (sampleWrap) {
      const match = sampleWrap.match(/(?:TESTDOMETER_URL=\S+\s+)?(.+?)\s+--project\b/);
      if (match && match[1] && !match[1].includes('npx ')) {
        wrapBin = match[1].trim();
        ingestBin = wrapBin.replace(/testdometer-wrap(\.js)?$/, 'testdometer-ingest$1');
      }
    }

    const sampleMcp = targets.find((item) => item.mcpSnippet)?.mcpSnippet;
    if (sampleMcp) {
      try {
        const parsed = JSON.parse(sampleMcp) as {
          mcpServers?: { testdometer?: { command?: string; args?: string[] } };
        };
        const cfg = parsed.mcpServers?.testdometer;
        if (cfg?.command && cfg.command !== 'npx') {
          mcpCommand = cfg.command;
          mcpArgs = Array.isArray(cfg.args) ? cfg.args : [];
        }
      } catch {
        // fallback to local binary name
      }
    }

    return { wrapBin, ingestBin, mcpCommand, mcpArgs };
  }, [targets]);

  const runInspect = useCallback(
    async (folderPath: string) => {
      const trimmed = folderPath.trim();
      if (!trimmed) return;
      setInspecting(true);
      setInspectError(null);
      try {
        const result = await onInspectProject(trimmed);
        setInspection(result);
        setManualPath(result.rootPath);
        setCliProject(result.projectName);
      } catch (err) {
        const msg = err instanceof Error ? err.message : t('discover.toast.inspectFailed');
        setInspectError(msg);
        setInspection(null);
      } finally {
        setInspecting(false);
      }
    },
    [onInspectProject, t],
  );

  if (!open) return null;

  const handleChooseFolder = async () => {
    if (!inTauri) {
      setShowManualPath(true);
      return;
    }
    setPickingFolder(true);
    setInspectError(null);
    try {
      const picked = await invokeTauri<string | null>('pick_project_folder');
      if (picked && picked.trim()) {
        setManualPath(picked.trim());
        await runInspect(picked.trim());
      }
    } finally {
      setPickingFolder(false);
    }
  };

  const handleRefreshQuickPicks = async () => {
    setScanningQuick(true);
    try {
      const res = await onDiscover();
      onNotifyToast(t('discover.toast.discovered', { count: res.targets.length }), 'info');
    } catch (err) {
      onNotifyToast(
        err instanceof Error ? err.message : t('discover.toast.scanFailed'),
        'error',
      );
    } finally {
      setScanningQuick(false);
    }
  };

  const handleOnboard = async () => {
    if (!inspection) return;
    setOnboarding(true);
    try {
      const res = await onOnboardProject(inspection.rootPath);
      setInspection({
        ...res.inspection,
        alreadyConnected: true,
        connectedProjectId: res.project.id,
      });
      onNotifyToast(t('discover.toast.onboarded', { project: res.project.name }), 'success');
    } catch (err) {
      onNotifyToast(
        err instanceof Error ? err.message : t('discover.toast.onboardFailed'),
        'error',
      );
    } finally {
      setOnboarding(false);
    }
  };

  const handleRunProject = async (project: OnboardedProject) => {
    const presetId = selectedPresets[project.id] ?? project.presets[0]?.id;
    setRunningProjectId(project.id);
    try {
      await onRunProject(project.id, presetId);
      onNotifyToast(t('discover.toast.runStarted', { project: project.name }), 'success');
      onClose();
    } catch (err) {
      onNotifyToast(
        err instanceof Error ? err.message : t('discover.toast.runFailed'),
        'error',
      );
    } finally {
      setRunningProjectId(null);
    }
  };

  const handleRemoveProject = async (project: OnboardedProject) => {
    setRemovingProjectId(project.id);
    try {
      await onRemoveProject(project.id);
      setInspection((prev) =>
        prev && prev.connectedProjectId === project.id
          ? { ...prev, alreadyConnected: false, connectedProjectId: undefined }
          : prev,
      );
      onNotifyToast(t('discover.toast.removed', { project: project.name }), 'info');
    } catch (err) {
      onNotifyToast(
        err instanceof Error ? err.message : t('discover.toast.removeFailed'),
        'error',
      );
    } finally {
      setRemovingProjectId(null);
    }
  };

  const handleToggleShellHook = async () => {
    setShellHookBusy(true);
    try {
      if (shellHook?.installed) {
        await onUninstallShellHook();
        onNotifyToast(t('discover.shellHook.toastDisabled'), 'info');
      } else {
        await onInstallShellHook();
        onNotifyToast(t('discover.shellHook.toastEnabled'), 'success');
      }
    } catch (err) {
      onNotifyToast(
        err instanceof Error ? err.message : t('discover.shellHook.toastFailed'),
        'error',
      );
    } finally {
      setShellHookBusy(false);
    }
  };

  const handleCopy = async (key: string, text: string, label: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      onNotifyToast(label, 'success');
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1800);
    } else {
      onNotifyToast(t('discover.toast.clipboardFailed'), 'error');
    }
  };

  const previewConnectedProject = inspection
    ? projects.find(
        (p) =>
          p.id === inspection.connectedProjectId ||
          p.rootPath.replace(/\/+$/, '') === inspection.rootPath.replace(/\/+$/, ''),
      )
    : undefined;
  const previewIsConnected = Boolean(inspection?.alreadyConnected || previewConnectedProject);

  // Build localized plain-language auto-adaptation checklist
  const previewChecklist = (() => {
    if (!inspection) return [];
    const items: string[] = [t('discover.preview.planExternal')];
    const hasWatch =
      inspection.evidenceDirs.length > 0 ||
      inspection.adaptationPlan.some((s) => s.kind === 'watch_evidence');
    if (hasWatch) {
      items.push(t('discover.preview.planWatch'));
    }
    items.push(t('discover.preview.planRunner'));
    return items;
  })();

  // Advanced Manual Setup snippets
  const generatedWrapCmd = `TESTDOMETER_URL=${daemonUrl} ${resolvedLocalBins.wrapBin} --project ${
    cliProject.trim() || 'my-app'
  }${cliFramework !== 'auto' ? ` --framework ${cliFramework}` : ''} -- ${
    cliCmd.trim() || 'npm test'
  }`;

  const reporterSnippets = getReporterSnippets(
    daemonUrl,
    resolvedLocalBins.wrapBin,
    resolvedLocalBins.ingestBin,
  );
  const activeReporter =
    reporterSnippets.find((s) => s.id === reporterTab) ?? reporterSnippets[0]!;
  const localizedReporterFileHint =
    activeReporter.id === 'pytest'
      ? t('discover.reporter.pytestHint')
      : activeReporter.id === 'go'
        ? t('discover.reporter.goHint')
        : activeReporter.id === 'cargo'
          ? t('discover.reporter.cargoHint')
          : activeReporter.fileHint;
  const localizedReporterInstall =
    activeReporter.installCmd.includes('@testdometer/adapters')
      ? t('discover.reporter.localPkg')
      : activeReporter.installCmd;

  const agentSnippets = getAgentMcpSnippets(
    daemonUrl,
    resolvedLocalBins.mcpCommand,
    resolvedLocalBins.mcpArgs,
  );
  const activeAgent =
    agentSnippets.find((s) => s.id === agentTab) ?? agentSnippets[0]!;
  const selfWirePrompt = getSelfWireAgentPrompt(daemonUrl, resolvedLocalBins.wrapBin);

  return (
    <div
      className="animate-td-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={t('discover.aria')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="td-modal animate-td-modal flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl outline-none"
      >
        {/* Clean Friendly Header (zero jargon tabs crowding the top) */}
        <div className="td-border flex items-start justify-between gap-3 border-b px-5 py-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-500/15 text-sky-600 dark:text-sky-400">
              <FolderPlus className="h-4.5 w-4.5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold tracking-tight">{t('discover.title')}</h2>
              <p className="td-text-secondary mt-0.5 text-xs leading-relaxed">
                {t('discover.subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="td-text-muted hover:text-sky-500 rounded-lg p-1.5 transition-colors"
            aria-label={t('discover.closeAria')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Main Scrollable Onboarding Flow with subtle bottom overflow fade */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 pb-7">
          {/* 1. HERO ACTION BOX — Choose Project Folder + Quick Pick Local Projects */}
          <div className="rounded-2xl border border-sky-500/30 bg-sky-500/[0.045] p-4 dark:border-sky-400/25 dark:bg-sky-400/[0.05]">
            {inTauri ? (
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
                <button
                  type="button"
                  disabled={pickingFolder || inspecting}
                  onClick={() => void handleChooseFolder()}
                  className="td-cta td-pill-active inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-sky-500 px-4 py-2.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-55"
                >
                  {pickingFolder ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <FolderOpen className="h-4 w-4" />
                  )}
                  <span>
                    {pickingFolder ? t('discover.choosingFolder') : t('discover.chooseFolder')}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowManualPath((v) => !v)}
                  className="td-surface td-cta td-text-secondary hover:border-sky-500/45 inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl px-3.5 py-2.5 text-xs font-medium"
                >
                  <span>
                    {showManualPath ? t('discover.hidePathToggle') : t('discover.enterPathToggle')}
                  </span>
                </button>
              </div>
            ) : (
              <div className="mb-2 flex items-center gap-2 text-xs font-semibold">
                <FolderOpen className="h-4 w-4 text-sky-500 dark:text-sky-400" />
                <span>{t('discover.chooseFolder')}</span>
              </div>
            )}

            {/* Inline Path Input (shown by default in browser, collapsible toggle in Tauri) */}
            {showManualPath && (
              <div className={`flex flex-col gap-2 sm:flex-row ${inTauri ? 'mt-3' : ''}`}>
                <input
                  type="text"
                  value={manualPath}
                  onChange={(e) => setManualPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void runInspect(manualPath);
                  }}
                  placeholder={t('discover.pathPlaceholder')}
                  className="td-panel flex-1 rounded-xl px-3 py-2 font-mono text-xs outline-none focus:border-sky-500/55"
                />
                <button
                  type="button"
                  disabled={inspecting || !manualPath.trim()}
                  onClick={() => void runInspect(manualPath)}
                  className="td-cta td-pill-active inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
                >
                  {inspecting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FolderOpen className="h-3.5 w-3.5" />
                  )}
                  <span>{t('discover.inspectBtn')}</span>
                </button>
              </div>
            )}

            {/* Quick Pick from Local Projects */}
            <div className="td-border mt-3.5 border-t pt-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="td-text-secondary text-[11px] font-semibold">
                  {t('discover.quickPickTitle')}
                </span>
                <button
                  type="button"
                  disabled={scanningQuick}
                  onClick={() => void handleRefreshQuickPicks()}
                  className="td-text-muted hover:text-sky-500 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition-colors disabled:opacity-50"
                  title={t('discover.quickPickRefresh')}
                >
                  <RefreshCw className={`h-3 w-3 ${scanningQuick ? 'animate-spin' : ''}`} />
                </button>
              </div>

              {quickRepos.length === 0 ? (
                <p className="td-text-muted text-[11px]">
                  {scanningQuick ? t('discover.scanning') : t('discover.quickPickEmpty')}
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {quickRepos.map((repo) => {
                    const isConnected = connectedRootSet.has(repo.rootPath);
                    const isSelected =
                      inspection?.rootPath.replace(/\/+$/, '') === repo.rootPath;
                    return (
                      <button
                        key={repo.key}
                        type="button"
                        disabled={inspecting}
                        onClick={() => void runInspect(repo.rootPath)}
                        title={repo.rootPath}
                        className={`td-cta inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${
                          isSelected
                            ? 'border-sky-500/60 bg-sky-500/16 text-sky-700 dark:border-sky-400/55 dark:text-sky-300'
                            : 'td-panel td-border hover:border-sky-500/45'
                        }`}
                      >
                        <Folder className="h-3 w-3 shrink-0 text-sky-500 dark:text-sky-400" />
                        <span className="max-w-[150px] truncate">{repo.name}</span>
                        {isConnected && (
                          <Check className="h-3 w-3 shrink-0 text-emerald-500 dark:text-emerald-400" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* 2. LIVE AUTO-INSPECTION PREVIEW CARD */}
          {inspecting && (
            <div className="td-surface flex items-center justify-center gap-2.5 rounded-2xl px-4 py-6 text-xs">
              <Loader2 className="h-4 w-4 animate-spin text-sky-500 dark:text-sky-400" />
              <span className="td-text-secondary font-medium">{t('discover.inspecting')}</span>
            </div>
          )}

          {!inspecting && inspectError && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-2xl border border-rose-500/35 bg-rose-500/[0.08] px-4 py-3 text-xs text-rose-700 dark:border-rose-400/35 dark:text-rose-300"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 flex-1">{inspectError}</div>
            </div>
          )}

          {!inspecting && inspection && (
            <div className="td-surface rounded-2xl border-sky-500/35 p-4">
              {/* Project Identity Header */}
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="truncate text-sm font-semibold">{inspection.projectName}</h3>
                    {inspection.branch && (
                      <span className="td-recessed td-text-secondary inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px]">
                        <GitBranch className="h-2.5 w-2.5 opacity-70" />
                        <span>{inspection.branch}</span>
                        {inspection.gitSha && (
                          <span className="td-text-muted">· {inspection.gitSha.slice(0, 7)}</span>
                        )}
                      </span>
                    )}
                    {previewIsConnected && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                        <Check className="h-2.5 w-2.5" />
                        <span>{t('discover.preview.alreadyConnected')}</span>
                      </span>
                    )}
                  </div>
                  <div className="td-text-muted mt-1 truncate font-mono text-[11px]">
                    {inspection.rootPath}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setInspection(null);
                    setInspectError(null);
                  }}
                  className="td-text-muted hover:text-sky-500 rounded-md p-1 transition-colors"
                  aria-label={t('discover.preview.clearAria')}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Detected Framework Chips */}
              <div className="mt-3">
                <div className="td-text-muted mb-1.5 text-[11px] font-medium">
                  {t('discover.preview.detectedFrameworks')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {inspection.frameworks.length > 0 ? (
                    inspection.frameworks.map((fw) => (
                      <span
                        key={fw}
                        className="td-panel td-border rounded-lg border px-2.5 py-0.5 font-mono text-[11px] font-medium"
                      >
                        {formatFrameworkLabel(fw, t)}
                      </span>
                    ))
                  ) : (
                    <span className="td-panel td-border td-text-secondary rounded-lg border px-2.5 py-0.5 text-[11px]">
                      {t('discover.preview.noFrameworks')}
                    </span>
                  )}
                  {inspection.presets.length > 0 && (
                    <span className="rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-0.5 font-mono text-[11px] font-medium text-sky-700 dark:text-sky-300">
                      {t('discover.preview.presetsCount', { count: inspection.presets.length })}
                    </span>
                  )}
                </div>
              </div>

              {/* Auto-Adaptation Checklist */}
              <div className="td-recessed mt-3 rounded-xl p-3">
                <div className="td-text-secondary mb-2 text-[11px] font-semibold">
                  {t('discover.preview.planTitle')}
                </div>
                <ul className="space-y-1.5">
                  {previewChecklist.map((line) => (
                    <li key={line} className="flex items-start gap-2 text-xs">
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500 dark:text-emerald-400" />
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              </div>

              {/* One Big Glowing Primary CTA */}
              <div className="mt-3.5 flex flex-wrap items-center justify-end gap-2">
                {previewIsConnected && previewConnectedProject && previewConnectedProject.presets.length > 0 ? (
                  <>
                    <button
                      type="button"
                      disabled={onboarding}
                      onClick={() => void handleOnboard()}
                      className="td-panel td-cta hover:border-sky-500/45 inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium disabled:opacity-50"
                    >
                      {onboarding ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5" />
                      )}
                      <span>{t('discover.preview.resyncBtn')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={runningProjectId === previewConnectedProject.id}
                      onClick={() => void handleRunProject(previewConnectedProject)}
                      className="td-cta td-pill-active inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-55"
                    >
                      {runningProjectId === previewConnectedProject.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Play className="h-3.5 w-3.5 fill-current" />
                      )}
                      <span>{t('discover.preview.runNowBtn')}</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={onboarding}
                    onClick={() => void handleOnboard()}
                    className="td-cta td-pill-active inline-flex w-full items-center justify-center gap-2 rounded-xl bg-sky-500 px-4 py-2.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-55 sm:w-auto"
                  >
                    {onboarding ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Sparkles className="h-4 w-4" />
                    )}
                    <span>
                      {onboarding
                        ? t('discover.preview.adaptingBtn')
                        : previewIsConnected
                          ? t('discover.preview.resyncBtn')
                          : t('discover.preview.autoAdaptBtn')}
                    </span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 3. CONNECTED PROJECTS SECTION */}
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-tight">
                {t('discover.connected.title')}
              </h3>
              <span className="td-text-muted font-mono text-[11px] tabular-nums">
                {t('discover.connected.count', { count: projects.length })}
              </span>
            </div>

            {projects.length === 0 ? (
              <div className="td-recessed td-text-muted rounded-xl px-4 py-4 text-center text-xs">
                {t('discover.connected.empty')}
              </div>
            ) : (
              <div className="space-y-2">
                {projects.map((project) => {
                  const statusMeta =
                    project.status === 'running'
                      ? {
                          dot: 'bg-sky-500 animate-pulse dark:bg-sky-400',
                          cls: 'border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300',
                          label: t('discover.connected.status.running'),
                        }
                      : {
                          dot: 'bg-emerald-500 animate-pulse dark:bg-emerald-400',
                          cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-400',
                          label: t('discover.connected.status.watching'),
                        };
                  const activePresetId =
                    selectedPresets[project.id] ?? project.presets[0]?.id ?? '';
                  const isStarting = runningProjectId === project.id;
                  const isRemoving = removingProjectId === project.id;

                  return (
                    <div
                      key={project.id}
                      className="td-recessed flex flex-col justify-between gap-3 rounded-xl p-3 sm:flex-row sm:items-center"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-semibold">{project.name}</span>
                          <span
                            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.2 font-mono text-[10px] font-medium ${statusMeta.cls}`}
                          >
                            <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dot}`} />
                            <span>{statusMeta.label}</span>
                          </span>
                          {project.frameworks.slice(0, 3).map((fw) => (
                            <span
                              key={fw}
                              className="td-panel td-text-secondary rounded px-1.5 py-0.2 font-mono text-[10px]"
                            >
                              {formatFrameworkLabel(fw, t)}
                            </span>
                          ))}
                        </div>
                        <div className="td-text-muted mt-1 truncate font-mono text-[11px]">
                          {project.rootPath}
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        {project.presets.length > 1 && (
                          <select
                            value={activePresetId}
                            onChange={(e) =>
                              setSelectedPresets((prev) => ({
                                ...prev,
                                [project.id]: e.target.value,
                              }))
                            }
                            aria-label={t('discover.connected.presetAria')}
                            className="td-panel max-w-[136px] truncate rounded-lg px-2 py-1.5 font-mono text-[11px] outline-none"
                          >
                            {project.presets.map((preset) => (
                              <option key={preset.id} value={preset.id}>
                                {preset.label}
                              </option>
                            ))}
                          </select>
                        )}

                        {project.presets.length > 0 ? (
                          <button
                            type="button"
                            disabled={isStarting || isRemoving}
                            onClick={() => void handleRunProject(project)}
                            className="td-cta td-pill-active inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-[11px] font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-55"
                          >
                            {isStarting ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Play className="h-3 w-3 fill-current" />
                            )}
                            <span>
                              {isStarting
                                ? t('discover.connected.starting')
                                : t('discover.connected.runTests')}
                            </span>
                          </button>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                            <Check className="h-3 w-3" />
                            <span>{t('discover.connected.listeningOnly')}</span>
                          </span>
                        )}

                        <button
                          type="button"
                          disabled={isRemoving || isStarting}
                          onClick={() => void handleRemoveProject(project)}
                          className="td-text-muted hover:text-rose-500 inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium transition-colors disabled:opacity-50"
                          title={t('discover.connected.remove')}
                        >
                          {isRemoving ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Trash2 className="h-3 w-3" />
                          )}
                          <span>{t('discover.connected.remove')}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* OPTIONAL 1-CLICK TERMINAL DEEP CAPTURE HOOK */}
          <div
            className={`flex flex-col justify-between gap-3 rounded-xl border p-3.5 transition-colors sm:flex-row sm:items-center ${
              shellHook?.installed
                ? 'border-emerald-500/35 bg-emerald-500/[0.06] dark:border-emerald-400/30 dark:bg-emerald-500/[0.08]'
                : 'td-recessed td-border'
            }`}
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <div
                className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                  shellHook?.installed
                    ? 'bg-emerald-500/18 text-emerald-600 dark:text-emerald-400'
                    : 'bg-sky-500/14 text-sky-600 dark:text-sky-400'
                }`}
              >
                <Terminal className="h-3.5 w-3.5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold tracking-tight">
                    {t('discover.shellHook.title')}
                  </span>
                  {shellHook?.installed && shellHook.rcFilePath && (
                    <span
                      className="td-panel td-text-muted truncate rounded px-1.5 py-0.2 font-mono text-[10px]"
                      title={shellHook.rcFilePath}
                    >
                      {t('discover.shellHook.rcHint', {
                        rc: shellHook.rcFilePath.replace(/^\/Users\/[^/]+/, '~'),
                      })}
                    </span>
                  )}
                </div>
                <p className="td-text-secondary mt-0.5 text-[11px] leading-relaxed">
                  {t('discover.shellHook.desc')}
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={shellHookBusy}
              onClick={() => void handleToggleShellHook()}
              className={`td-cta inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-semibold whitespace-nowrap disabled:opacity-55 ${
                shellHook?.installed
                  ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/24 dark:border-emerald-400/40 dark:text-emerald-300'
                  : 'border-sky-500/40 bg-sky-500/12 text-sky-700 hover:bg-sky-500/20 dark:border-sky-400/35 dark:text-sky-300'
              }`}
            >
              {shellHookBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : shellHook?.installed ? (
                <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse dark:bg-emerald-400" />
              ) : (
                <Terminal className="h-3.5 w-3.5" />
              )}
              <span>
                {shellHookBusy
                  ? shellHook?.installed
                    ? t('discover.shellHook.disablingBtn')
                    : t('discover.shellHook.enablingBtn')
                  : shellHook?.installed
                    ? t('discover.shellHook.enabledBtn')
                    : t('discover.shellHook.enableBtn')}
              </span>
            </button>
          </div>

          {/* 4. COLLAPSIBLE ADVANCED MANUAL SETUP DRAWER (Power-User CLI / Reporters / AI Agent MCP) */}
          <div className="td-border border-t pt-3">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              aria-expanded={advancedOpen}
              className="td-text-secondary hover:text-[var(--td-text)] flex w-full items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-left text-xs font-medium transition-colors"
            >
              <span className="inline-flex items-center gap-2">
                <SlidersHorizontal className="h-3.5 w-3.5 opacity-75" />
                <span>{t('discover.advanced.toggle')}</span>
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <code className="td-text-muted hidden font-mono text-[10px] sm:inline">
                  {t('discover.advanced.daemonLabel')}: {daemonUrl}
                </code>
                <ChevronDown
                  className={`h-4 w-4 transition-transform duration-200 ${
                    advancedOpen ? 'rotate-180' : ''
                  }`}
                />
              </span>
            </button>

            {advancedOpen && (
              <div className="td-recessed mt-2.5 space-y-4 rounded-2xl p-4">
                {/* Power-User Sub-Tabs */}
                <div className="flex flex-wrap gap-1.5" role="tablist">
                  {(
                    [
                      { id: 'cli', label: t('discover.tab.cli'), icon: Terminal },
                      { id: 'reporters', label: t('discover.tab.reporters'), icon: Code2 },
                      { id: 'mcp', label: t('discover.tab.mcp'), icon: Bot },
                    ] as const
                  ).map(({ id, label, icon: Icon }) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={advancedTab === id}
                      onClick={() => setAdvancedTab(id)}
                      className={`td-cta inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
                        advancedTab === id
                          ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                          : 'td-panel td-text-secondary hover:opacity-90'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>

                {advancedTab === 'cli' && (
                  <div className="space-y-3">
                    <p className="td-text-secondary text-xs leading-relaxed">
                      {t('discover.cli.desc')}
                    </p>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                      <label className="block">
                        <span className="td-text-muted text-[11px]">
                          {t('discover.cli.projectName')}
                        </span>
                        <input
                          type="text"
                          value={cliProject}
                          onChange={(e) => setCliProject(e.target.value)}
                          className="td-panel mt-1 w-full rounded-lg px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-400/50"
                        />
                      </label>

                      <label className="block">
                        <span className="td-text-muted text-[11px]">
                          {t('discover.cli.frameworkParser')}
                        </span>
                        <select
                          value={cliFramework}
                          onChange={(e) => setCliFramework(e.target.value)}
                          className="td-panel mt-1 w-full rounded-lg px-2.5 py-1.5 font-mono text-xs outline-none"
                        >
                          <option value="auto">{t('discover.cli.autoDetect')}</option>
                          <option value="pytest">pytest</option>
                          <option value="go">go</option>
                          <option value="cargo">cargo</option>
                          <option value="node">node:test</option>
                          <option value="generic">{t('discover.cli.generic')}</option>
                        </select>
                      </label>

                      <label className="block">
                        <span className="td-text-muted text-[11px]">
                          {t('discover.cli.testCommand')}
                        </span>
                        <input
                          type="text"
                          value={cliCmd}
                          onChange={(e) => setCliCmd(e.target.value)}
                          className="td-panel mt-1 w-full rounded-lg px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-400/50"
                        />
                      </label>
                    </div>

                    <div className="td-panel rounded-xl p-3">
                      <div className="mb-1.5 flex items-center justify-between">
                        <span className="td-text-muted font-mono text-[11px]">
                          {t('discover.cli.zeroCodeLabel')}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              'cli-wrap-gen',
                              generatedWrapCmd,
                              t('discover.toast.copiedWrapCmd'),
                            )
                          }
                          className="td-cta inline-flex items-center gap-1 rounded-md bg-sky-500/15 px-2 py-1 text-[11px] font-medium text-sky-600 hover:bg-sky-500/25 dark:text-sky-400"
                        >
                          {copiedKey === 'cli-wrap-gen' ? (
                            <Check className="h-3 w-3" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          <span>
                            {copiedKey === 'cli-wrap-gen'
                              ? t('discover.copied')
                              : t('discover.copy')}
                          </span>
                        </button>
                      </div>
                      <pre className="overflow-x-auto font-mono text-xs whitespace-pre-wrap break-all">
                        {generatedWrapCmd}
                      </pre>
                    </div>

                    <div className="td-panel min-w-0 overflow-hidden rounded-xl p-3">
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="td-text-muted truncate font-mono text-[11px]">
                          {t('discover.cli.ingestLabel')}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              'cli-ingest',
                              `${resolvedLocalBins.ingestBin} --format junit --project ${cliProject.trim() || 'my-app'} report.xml\n${resolvedLocalBins.ingestBin} --format tap --project ${cliProject.trim() || 'my-app'} results.tap\ngo test -json ./... | ${resolvedLocalBins.ingestBin} --format go-json --project ${cliProject.trim() || 'my-app'} -`,
                              t('discover.toast.copiedIngest'),
                            )
                          }
                          className="td-text-secondary hover:text-sky-400 inline-flex shrink-0 items-center gap-1 text-[11px] whitespace-nowrap"
                        >
                          {copiedKey === 'cli-ingest' ? (
                            <Check className="h-3 w-3 text-emerald-500 dark:text-emerald-400" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          <span>
                            {copiedKey === 'cli-ingest'
                              ? t('discover.copied')
                              : t('discover.copy')}
                          </span>
                        </button>
                      </div>
                      <pre className="td-recessed td-text-secondary max-w-full overflow-x-auto rounded-lg p-2.5 pb-2 font-mono text-[11px] leading-relaxed whitespace-pre">
{`${resolvedLocalBins.ingestBin} --format junit --project ${cliProject.trim() || 'my-app'} report.xml
${resolvedLocalBins.ingestBin} --format tap --project ${cliProject.trim() || 'my-app'} results.tap
go test -json ./... | ${resolvedLocalBins.ingestBin} --format go-json --project ${cliProject.trim() || 'my-app'} -`}
                      </pre>
                    </div>
                  </div>
                )}

                {advancedTab === 'reporters' && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap gap-1.5">
                      {reporterSnippets.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => setReporterTab(item.id)}
                          className={`td-cta rounded-lg border px-2.5 py-1 text-xs font-medium ${
                            reporterTab === item.id
                              ? 'border-sky-400/50 bg-sky-500/14 text-sky-600 dark:text-sky-400'
                              : 'td-border td-panel td-text-secondary hover:opacity-90'
                          }`}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>

                    <div className="td-panel rounded-xl p-3.5">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div>
                          <div className="text-xs font-semibold">{activeReporter.label}</div>
                          <div className="td-text-muted font-mono text-[11px]">
                            {localizedReporterFileHint} · {localizedReporterInstall}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              `rep-${activeReporter.id}`,
                              activeReporter.code,
                              t('discover.toast.copiedSnippet', { framework: activeReporter.label }),
                            )
                          }
                          className="td-cta inline-flex items-center gap-1 rounded-lg bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-600 hover:bg-sky-500/25 dark:text-sky-400"
                        >
                          {copiedKey === `rep-${activeReporter.id}` ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          <span>
                            {copiedKey === `rep-${activeReporter.id}`
                              ? t('discover.copied')
                              : t('discover.copySnippet')}
                          </span>
                        </button>
                      </div>

                      <pre className="td-recessed overflow-x-auto rounded-lg p-3 font-mono text-[11px] leading-relaxed">
                        {activeReporter.code}
                      </pre>
                    </div>
                  </div>
                )}

                {advancedTab === 'mcp' && (
                  <div className="space-y-3">
                    <div>
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap gap-1.5">
                          {agentSnippets.map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => setAgentTab(item.id)}
                              className={`td-cta rounded-lg border px-2.5 py-1 text-xs font-medium ${
                                agentTab === item.id
                                  ? 'border-sky-400/50 bg-sky-500/14 text-sky-600 dark:text-sky-400'
                                  : 'td-border td-panel td-text-secondary hover:opacity-90'
                              }`}
                            >
                              {item.label}
                            </button>
                          ))}
                        </div>
                        <span className="td-text-muted font-mono text-[11px]">
                          {activeAgent.configPath}
                        </span>
                      </div>

                      <div className="td-panel rounded-xl p-3">
                        <div className="mb-2 flex items-center justify-between">
                          <span className="text-xs font-medium">
                            {t('discover.mcp.configHeading', { agent: activeAgent.label })}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopy(
                                `mcp-${activeAgent.id}`,
                                activeAgent.code,
                                t('discover.toast.copiedAgentMcp', { agent: activeAgent.label }),
                              )
                            }
                            className="td-cta inline-flex items-center gap-1 rounded-md bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-600 hover:bg-sky-500/25 dark:text-sky-400"
                          >
                            {copiedKey === `mcp-${activeAgent.id}` ? (
                              <Check className="h-3 w-3" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                            <span>
                              {copiedKey === `mcp-${activeAgent.id}`
                                ? t('discover.copied')
                                : t('discover.mcp.copyConfig')}
                            </span>
                          </button>
                        </div>
                        <pre className="td-recessed overflow-x-auto rounded-lg p-3 font-mono text-[11px] leading-relaxed">
                          {activeAgent.code}
                        </pre>
                      </div>
                    </div>

                    {/* Self-Wire Agent Prompt */}
                    <div className="rounded-xl border border-sky-500/30 bg-sky-500/[0.06] p-3.5">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-sky-600 dark:text-sky-400">
                          <Bot className="h-4 w-4" />
                          <span>{t('discover.mcp.selfWireTitle')}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              'agent-wire-prompt',
                              selfWirePrompt,
                              t('discover.toast.copiedPrompt'),
                            )
                          }
                          className="td-cta td-pill-active inline-flex items-center gap-1 rounded-lg bg-sky-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-sky-400"
                        >
                          {copiedKey === 'agent-wire-prompt' ? (
                            <Check className="h-3 w-3" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          <span>
                            {copiedKey === 'agent-wire-prompt'
                              ? t('discover.copied')
                              : t('discover.mcp.copyPrompt')}
                          </span>
                        </button>
                      </div>
                      <p className="td-text-secondary font-mono text-[11px] leading-relaxed whitespace-pre-wrap">
                        {selfWirePrompt}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-[var(--td-panel)] to-transparent"
        />
        </div>
      </div>
    </div>
  );
}
