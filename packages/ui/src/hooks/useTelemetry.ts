import {
  API_ROUTES,
  DEFAULT_DAEMON_URL,
  buildProjectRemovePath,
  buildProjectRunPath,
  createEmptyRunSnapshot,
  isTerminalPhase,
  reduceRunSnapshot,
  type AbortRunResponse,
  type ClearRunsResponse,
  type ConnectTargetRequest,
  type ConnectTargetResponse,
  type DaemonOverview,
  type DemoScenario,
  type DemoStartResponse,
  type DemoStopResponse,
  type DiscoverResponse,
  type DiscoveredTarget,
  type HostHealth,
  type OnboardedProject,
  type ProjectInspectResponse,
  type ProjectListResponse,
  type ProjectOnboardResponse,
  type ProjectRemoveResponse,
  type ProjectRunResponse,
  type RunSnapshot,
  type ShellHookResponse,
  type ShellHookStatus,
  type StopIdleResponse,
  type StreamEnvelope,
  type TestEvent,
} from '@testdometer/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { translate } from '../i18n/translations';
import { detectInitialLocale } from '../i18n/useLocale';
import { invokeTauri, isTauriRuntime } from '../lib/format';

const CPU_HISTORY_MAX = 24;
const MAX_NOTIFIED_KEYS = 500;

function addBoundedNotifiedKey(set: Set<string>, key: string): boolean {
  if (set.has(key)) return false;
  while (set.size >= MAX_NOTIFIED_KEYS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  set.add(key);
  return true;
}

function extractCpuSample(health?: HostHealth): number | null {
  if (!health) return null;
  if (typeof health.cpuUsagePct === 'number' && Number.isFinite(health.cpuUsagePct)) {
    return Math.max(0, Math.min(100, Math.round(health.cpuUsagePct)));
  }
  if (
    typeof health.loadAvg1m === 'number' &&
    Number.isFinite(health.loadAvg1m) &&
    health.cpuCores > 0
  ) {
    return Math.max(0, Math.min(100, Math.round((health.loadAvg1m / health.cpuCores) * 100)));
  }
  return null;
}

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline';

declare global {
  interface Window {
    __TESTDOMETER_URL__?: string;
  }
}

function normalizeUrl(raw: string): string {
  return raw.replace(/\/+$/, '');
}

function detectInitialDaemonUrl(): string {
  if (typeof window === 'undefined') {
    return DEFAULT_DAEMON_URL;
  }
  if (window.__TESTDOMETER_URL__ && window.__TESTDOMETER_URL__.trim()) {
    return normalizeUrl(window.__TESTDOMETER_URL__.trim());
  }
  const envUrl = import.meta.env.VITE_TESTDOMETER_URL as string | undefined;
  if (envUrl && envUrl.trim()) {
    return normalizeUrl(envUrl.trim());
  }
  const { protocol, hostname, port, origin } = window.location;
  // When served directly by the local daemon (not Vite dev server on 5173 and not tauri://)
  if ((protocol === 'http:' || protocol === 'https:') && hostname && port !== '5173') {
    return normalizeUrl(origin);
  }
  return DEFAULT_DAEMON_URL;
}

function upsertRunInOverview(prev: DaemonOverview | null, updated: RunSnapshot): DaemonOverview | null {
  if (!prev) {
    return prev;
  }
  const terminal = isTerminalPhase(updated.phase);
  const activeFiltered = prev.activeRuns.filter((r) => r.runId !== updated.runId);
  const recentFiltered = prev.recentRuns.filter((r) => r.runId !== updated.runId);

  if (terminal) {
    return {
      ...prev,
      activeRuns: activeFiltered,
      recentRuns: [updated, ...recentFiltered].slice(0, 40),
    };
  }
  return {
    ...prev,
    activeRuns: [updated, ...activeFiltered].sort(
      (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt),
    ),
    recentRuns: recentFiltered,
  };
}

function applyEventToOverview(prev: DaemonOverview | null, event: TestEvent): DaemonOverview | null {
  if (!prev) {
    return prev;
  }
  const existing =
    prev.activeRuns.find((r) => r.runId === event.runId) ??
    prev.recentRuns.find((r) => r.runId === event.runId) ??
    createEmptyRunSnapshot({
      runId: event.runId,
      project: event.project,
      source: event.source,
      service: event.service,
      framework: event.framework,
      startedAt: event.at,
    });
  const nextRun = reduceRunSnapshot(existing, event);
  return upsertRunInOverview(prev, nextRun);
}

function maybeNotifyWeb(
  run: RunSnapshot,
  notifiedKeys: Set<string>,
  notificationsEnabled: boolean,
) {
  if (
    !notificationsEnabled ||
    isTauriRuntime() ||
    typeof window === 'undefined' ||
    typeof Notification === 'undefined' ||
    Notification.permission !== 'granted'
  ) {
    return;
  }

  const fire = (key: string, title: string, body: string) => {
    if (!addBoundedNotifiedKey(notifiedKeys, key)) return;
    try {
      new Notification(title, { body, tag: key });
    } catch {
      // Ignore notification errors in restricted contexts
    }
  };

  const isZh = detectInitialLocale() === 'zh';

  if (run.recentFailures.length > 0) {
    const first = run.recentFailures[0];
    if (first) {
      fire(
        `${run.runId}:first_failure`,
        isZh
          ? `Testdometer · ${run.project} 出现首个失败`
          : `Testdometer · First failure in ${run.project}`,
        `${first.suiteName}: ${first.message.slice(0, 120)}`,
      );
    }
  }

  for (const suite of run.activeSuites) {
    if (suite.status === 'stall_warning' || suite.status === 'stalled') {
      fire(
        `${run.runId}:stall:${suite.id}:${suite.status}`,
        isZh
          ? `Testdometer · ${suite.status === 'stalled' ? '套件卡死熔断' : '卡死预警'}`
          : `Testdometer · ${suite.status === 'stalled' ? 'Suite stalled' : 'Stall warning'}`,
        `${run.project} / ${suite.name} (${suite.lane})`,
      );
    }
  }

  if (run.idleGrace?.active && run.idleGrace.remainingSec > 0 && run.idleGrace.remainingSec <= 120) {
    fire(
      `${run.runId}:idle_grace_low`,
      isZh
        ? 'Testdometer · 热机待机即将释放'
        : 'Testdometer · Idle stack expiring soon',
      isZh
        ? `${run.project} 热机环境将在 ${run.idleGrace.remainingSec}s 后释放`
        : `${run.project} warm environment releases in ${run.idleGrace.remainingSec}s`,
    );
  }

  if (isTerminalPhase(run.phase)) {
    const label = isZh
      ? run.phase === 'passed'
        ? '全部通过'
        : run.phase === 'aborted'
          ? '运行中止'
          : '检测到故障'
      : run.phase === 'passed'
        ? 'Passed'
        : run.phase === 'aborted'
          ? 'Aborted'
          : 'Failed';
    fire(
      `${run.runId}:terminal:${run.phase}`,
      `Testdometer · ${run.project} ${label}`,
      isZh
        ? `${run.counts.passed} 通过，${run.counts.failed} 失败（${run.counts.completed}/${run.counts.total}）`
        : `${run.counts.passed} passed, ${run.counts.failed} failed (${run.counts.completed}/${run.counts.total})`,
    );
  }
}

export interface UseTelemetryResult {
  daemonUrl: string;
  overview: DaemonOverview | null;
  allRuns: RunSnapshot[];
  projects: OnboardedProject[];
  shellHook: ShellHookStatus | null;
  cpuHistory: number[];
  connectionState: ConnectionState;
  lastSyncAt: number | null;
  error: string | null;
  notificationsEnabled: boolean;
  canEnableWebNotifications: boolean;
  toggleWebNotifications: () => Promise<boolean>;
  refreshOverview: () => Promise<DaemonOverview | null>;
  startDemo: (scenario?: DemoScenario) => Promise<DemoStartResponse>;
  stopDemo: (runId?: string) => Promise<DemoStopResponse>;
  discover: (roots?: string[], maxDepth?: number) => Promise<DiscoverResponse>;
  connectTarget: (
    targetId: string,
    mode?: ConnectTargetRequest['mode'],
  ) => Promise<ConnectTargetResponse>;
  listProjects: () => Promise<ProjectListResponse>;
  inspectProject: (path: string) => Promise<ProjectInspectResponse>;
  onboardProject: (path: string) => Promise<ProjectOnboardResponse>;
  removeProject: (projectId: string) => Promise<ProjectRemoveResponse>;
  runProject: (projectId: string, presetId?: string) => Promise<ProjectRunResponse>;
  getShellHookStatus: () => Promise<ShellHookResponse>;
  installShellHook: () => Promise<ShellHookResponse>;
  uninstallShellHook: () => Promise<ShellHookResponse>;
  abortRun: (runId: string, reason?: string) => Promise<AbortRunResponse>;
  stopIdle: (runId?: string, project?: string) => Promise<StopIdleResponse>;
  clearRuns: () => Promise<ClearRunsResponse>;
}

export function useTelemetry(): UseTelemetryResult {
  const [daemonUrl, setDaemonUrl] = useState<string>(detectInitialDaemonUrl);
  const [overview, setOverview] = useState<DaemonOverview | null>(null);
  const [shellHook, setShellHook] = useState<ShellHookStatus | null>(null);
  const [cpuHistory, setCpuHistory] = useState<number[]>([]);
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pushCpuSample = useCallback((health?: HostHealth) => {
    const sample = extractCpuSample(health);
    if (sample === null) return;
    setCpuHistory((prev) => {
      const next = [...prev, sample];
      return next.length > CPU_HISTORY_MAX ? next.slice(next.length - CPU_HISTORY_MAX) : next;
    });
  }, []);
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(() => {
    if (typeof window === 'undefined' || isTauriRuntime()) return false;
    const saved = window.localStorage.getItem('testdometer:web-notify');
    if (saved === '0') return false;
    return typeof Notification !== 'undefined' && Notification.permission === 'granted';
  });

  const notifiedKeysRef = useRef<Set<string>>(new Set());
  const notificationsEnabledRef = useRef(notificationsEnabled);
  notificationsEnabledRef.current = notificationsEnabled;

  // Query Tauri backend for authoritative daemon URL if running in desktop app
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    void invokeTauri<string>('get_daemon_url').then((url) => {
      if (!cancelled && url && url.trim()) {
        setDaemonUrl(normalizeUrl(url.trim()));
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const requestJson = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      const url = `${daemonUrl}${path}`;
      const method = (init?.method ?? 'GET').toUpperCase();
      const isMutating =
        method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
      const headers = new Headers(init?.headers);
      if (isMutating || !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      const res = await fetch(url, {
        ...init,
        method,
        headers,
        body: method === 'POST' && init?.body === undefined ? '{}' : init?.body,
      });
      if (!res.ok) {
        let message = `HTTP ${res.status}`;
        try {
          const body = (await res.json()) as { error?: string };
          if (body?.error) message = body.error;
        } catch {
          // ignore
        }
        throw new Error(message);
      }
      return (await res.json()) as T;
    },
    [daemonUrl],
  );

  const refreshOverview = useCallback(async (): Promise<DaemonOverview | null> => {
    try {
      const data = await requestJson<DaemonOverview>(API_ROUTES.overview, { method: 'GET' });
      setOverview(data);
      if (data.shellHook) {
        setShellHook(data.shellHook);
      }
      pushCpuSample(data.hostHealth);
      setLastSyncAt(Date.now());
      setError(null);
      return data;
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : translate(detectInitialLocale(), 'error.daemonUnreachable'),
      );
      return null;
    }
  }, [requestJson, pushCpuSample]);

  // Initial hydrate + SSE subscription with exponential backoff
  useEffect(() => {
    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const handleOverview = (data: DaemonOverview) => {
      setOverview(data);
      if (data.shellHook) {
        setShellHook(data.shellHook);
      }
      pushCpuSample(data.hostHealth);
      setLastSyncAt(Date.now());
      setError(null);
      // Seed already-terminal runs into notifiedKeys on initial hydrate to avoid noise
      for (const run of data.recentRuns) {
        addBoundedNotifiedKey(notifiedKeysRef.current, `${run.runId}:terminal:${run.phase}`);
        if (run.recentFailures.length > 0) {
          addBoundedNotifiedKey(notifiedKeysRef.current, `${run.runId}:first_failure`);
        }
      }
    };

    const handleRunUpdated = (run: RunSnapshot) => {
      setOverview((prev) => upsertRunInOverview(prev, run));
      setLastSyncAt(Date.now());
      maybeNotifyWeb(run, notifiedKeysRef.current, notificationsEnabledRef.current);
    };

    const handleTestEvent = (event: TestEvent) => {
      setOverview((prev) => {
        const next = applyEventToOverview(prev, event);
        if (next) {
          const target =
            next.activeRuns.find((r) => r.runId === event.runId) ??
            next.recentRuns.find((r) => r.runId === event.runId);
          if (target) {
            maybeNotifyWeb(target, notifiedKeysRef.current, notificationsEnabledRef.current);
          }
        }
        return next;
      });
      setLastSyncAt(Date.now());
    };

    const handleHostHealth = (health: HostHealth) => {
      setOverview((prev) => (prev ? { ...prev, hostHealth: health } : prev));
      pushCpuSample(health);
      setLastSyncAt(Date.now());
    };

    const handleTargetsUpdated = (targets: DiscoveredTarget[]) => {
      setOverview((prev) => (prev ? { ...prev, discoveredTargets: targets } : prev));
      setLastSyncAt(Date.now());
    };

    const dispatchEnvelope = (envelope: StreamEnvelope | { type: string; data: unknown }) => {
      switch (envelope.type) {
        case 'overview':
          handleOverview(envelope.data as DaemonOverview);
          break;
        case 'run_updated':
          handleRunUpdated(envelope.data as RunSnapshot);
          break;
        case 'event':
          handleTestEvent(envelope.data as TestEvent);
          break;
        case 'host_health':
          handleHostHealth(envelope.data as HostHealth);
          break;
        case 'targets_updated':
        case 'discovery_updated':
          handleTargetsUpdated(envelope.data as DiscoveredTarget[]);
          break;
        case 'ping':
        case 'heartbeat':
          setLastSyncAt(Date.now());
          break;
        default:
          break;
      }
    };

    const parseAndRun = <T,>(raw: string, fn: (val: T) => void) => {
      try {
        fn(JSON.parse(raw) as T);
      } catch {
        // Ignore malformed frame
      }
    };

    const connect = () => {
      if (closed) return;
      setConnectionState(attempt === 0 ? 'connecting' : 'reconnecting');

      void refreshOverview();

      const streamUrl = `${daemonUrl}${API_ROUTES.stream}`;
      const es = new EventSource(streamUrl);
      source = es;

      es.onopen = () => {
        if (closed) return;
        attempt = 0;
        setConnectionState('live');
        setError(null);
        setLastSyncAt(Date.now());
      };

      es.onmessage = (evt) => {
        if (closed || !evt.data) return;
        parseAndRun<StreamEnvelope>(evt.data, dispatchEnvelope);
      };

      es.addEventListener('overview', (evt) => {
        parseAndRun<DaemonOverview>((evt as MessageEvent).data, handleOverview);
      });

      es.addEventListener('run_updated', (evt) => {
        parseAndRun<RunSnapshot>((evt as MessageEvent).data, handleRunUpdated);
      });

      es.addEventListener('event', (evt) => {
        parseAndRun<TestEvent>((evt as MessageEvent).data, handleTestEvent);
      });

      es.addEventListener('host_health', (evt) => {
        parseAndRun<HostHealth>((evt as MessageEvent).data, handleHostHealth);
      });

      const onTargets = (evt: Event) => {
        parseAndRun<DiscoveredTarget[]>((evt as MessageEvent).data, (payload) => {
          const list = Array.isArray(payload)
            ? payload
            : ((payload as unknown as { targets?: DiscoveredTarget[] })?.targets ?? []);
          handleTargetsUpdated(list);
        });
      };
      es.addEventListener('targets_updated', onTargets);
      es.addEventListener('discovery_updated', onTargets);

      const onPing = () => setLastSyncAt(Date.now());
      es.addEventListener('ping', onPing);
      es.addEventListener('heartbeat', onPing);

      es.onerror = () => {
        if (closed) return;
        es.close();
        source = null;
        attempt += 1;
        setConnectionState(attempt >= 3 ? 'offline' : 'reconnecting');
        const delayMs = Math.min(15000, 1000 * Math.pow(2, Math.min(attempt - 1, 4)));
        reconnectTimer = window.setTimeout(connect, delayMs);
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (source) {
        source.close();
      }
    };
  }, [daemonUrl, refreshOverview, pushCpuSample]);

  const startDemo = useCallback(
    async (scenario?: DemoScenario): Promise<DemoStartResponse> => {
      const res = await requestJson<DemoStartResponse>(API_ROUTES.demoStart, {
        method: 'POST',
        body: JSON.stringify(scenario ? { scenario } : {}),
      });
      void refreshOverview();
      return res;
    },
    [requestJson, refreshOverview],
  );

  const stopDemo = useCallback(
    async (runId?: string): Promise<DemoStopResponse> => {
      const res = await requestJson<DemoStopResponse>(API_ROUTES.demoStop, {
        method: 'POST',
        body: JSON.stringify(runId ? { runId } : {}),
      });
      void refreshOverview();
      return res;
    },
    [requestJson, refreshOverview],
  );

  const discover = useCallback(
    async (roots?: string[], maxDepth?: number): Promise<DiscoverResponse> => {
      const res = await requestJson<DiscoverResponse>(API_ROUTES.discover, {
        method: 'POST',
        body: JSON.stringify({
          ...(roots && roots.length > 0 ? { roots } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
        }),
      });
      setOverview((prev) =>
        prev ? { ...prev, discoveredTargets: res.targets } : prev,
      );
      return res;
    },
    [requestJson],
  );

  const connectTarget = useCallback(
    async (
      targetId: string,
      mode: ConnectTargetRequest['mode'] = 'auto_watch',
    ): Promise<ConnectTargetResponse> => {
      const res = await requestJson<ConnectTargetResponse>(API_ROUTES.discoverConnect, {
        method: 'POST',
        body: JSON.stringify({ targetId, mode }),
      });
      setOverview((prev) => {
        if (!prev) return prev;
        const targets = prev.discoveredTargets.map((item) =>
          item.id === res.target.id ? res.target : item,
        );
        return { ...prev, discoveredTargets: targets };
      });
      return res;
    },
    [requestJson],
  );

  const listProjects = useCallback(async (): Promise<ProjectListResponse> => {
    const res = await requestJson<ProjectListResponse>(API_ROUTES.projects, {
      method: 'GET',
    });
    setOverview((prev) => (prev ? { ...prev, projects: res.projects } : prev));
    return res;
  }, [requestJson]);

  const inspectProject = useCallback(
    async (path: string): Promise<ProjectInspectResponse> => {
      return requestJson<ProjectInspectResponse>(API_ROUTES.projectInspect, {
        method: 'POST',
        body: JSON.stringify({ path }),
      });
    },
    [requestJson],
  );

  const onboardProject = useCallback(
    async (path: string): Promise<ProjectOnboardResponse> => {
      const res = await requestJson<ProjectOnboardResponse>(API_ROUTES.projectOnboard, {
        method: 'POST',
        body: JSON.stringify({ path }),
      });
      setOverview((prev) => {
        if (!prev) return prev;
        const existing = prev.projects ?? [];
        const without = existing.filter(
          (p) => p.id !== res.project.id && p.rootPath !== res.project.rootPath,
        );
        return { ...prev, projects: [res.project, ...without] };
      });
      void refreshOverview();
      return res;
    },
    [requestJson, refreshOverview],
  );

  const removeProject = useCallback(
    async (projectId: string): Promise<ProjectRemoveResponse> => {
      const res = await requestJson<ProjectRemoveResponse>(buildProjectRemovePath(projectId), {
        method: 'DELETE',
      });
      setOverview((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          projects: (prev.projects ?? []).filter((p) => p.id !== projectId),
        };
      });
      void refreshOverview();
      return res;
    },
    [requestJson, refreshOverview],
  );

  const runProject = useCallback(
    async (projectId: string, presetId?: string): Promise<ProjectRunResponse> => {
      const res = await requestJson<ProjectRunResponse>(buildProjectRunPath(projectId), {
        method: 'POST',
        body: JSON.stringify(presetId ? { presetId } : {}),
      });
      void refreshOverview();
      return res;
    },
    [requestJson, refreshOverview],
  );

  const getShellHookStatus = useCallback(async (): Promise<ShellHookResponse> => {
    const res = await requestJson<ShellHookResponse>(API_ROUTES.shellHookStatus, {
      method: 'GET',
    });
    setShellHook(res.hook);
    setOverview((prev) => (prev ? { ...prev, shellHook: res.hook } : prev));
    return res;
  }, [requestJson]);

  const installShellHook = useCallback(async (): Promise<ShellHookResponse> => {
    const res = await requestJson<ShellHookResponse>(API_ROUTES.shellHookInstall, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    setShellHook(res.hook);
    setOverview((prev) => (prev ? { ...prev, shellHook: res.hook } : prev));
    void refreshOverview();
    return res;
  }, [requestJson, refreshOverview]);

  const uninstallShellHook = useCallback(async (): Promise<ShellHookResponse> => {
    const res = await requestJson<ShellHookResponse>(API_ROUTES.shellHookUninstall, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    setShellHook(res.hook);
    setOverview((prev) => (prev ? { ...prev, shellHook: res.hook } : prev));
    void refreshOverview();
    return res;
  }, [requestJson, refreshOverview]);

  const abortRun = useCallback(
    async (runId: string, reason?: string): Promise<AbortRunResponse> => {
      const res = await requestJson<AbortRunResponse>(API_ROUTES.actionAbortRun, {
        method: 'POST',
        body: JSON.stringify({ runId, ...(reason ? { reason } : {}) }),
      });
      void refreshOverview();
      return res;
    },
    [requestJson, refreshOverview],
  );

  const stopIdle = useCallback(
    async (runId?: string, project?: string): Promise<StopIdleResponse> => {
      const res = await requestJson<StopIdleResponse>(API_ROUTES.actionStopIdle, {
        method: 'POST',
        body: JSON.stringify({
          ...(runId ? { runId } : {}),
          ...(project ? { project } : {}),
        }),
      });
      void refreshOverview();
      return res;
    },
    [requestJson, refreshOverview],
  );

  const clearRuns = useCallback(async (): Promise<ClearRunsResponse> => {
    const res = await requestJson<ClearRunsResponse>(API_ROUTES.actionClearRuns, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    void refreshOverview();
    return res;
  }, [requestJson, refreshOverview]);

  const canEnableWebNotifications =
    !isTauriRuntime() && typeof window !== 'undefined' && typeof Notification !== 'undefined';

  const toggleWebNotifications = useCallback(async (): Promise<boolean> => {
    if (!canEnableWebNotifications) return false;
    if (notificationsEnabled) {
      setNotificationsEnabled(false);
      window.localStorage.setItem('testdometer:web-notify', '0');
      return false;
    }
    if (Notification.permission === 'granted') {
      setNotificationsEnabled(true);
      window.localStorage.setItem('testdometer:web-notify', '1');
      return true;
    }
    const perm = await Notification.requestPermission();
    const ok = perm === 'granted';
    setNotificationsEnabled(ok);
    window.localStorage.setItem('testdometer:web-notify', ok ? '1' : '0');
    return ok;
  }, [canEnableWebNotifications, notificationsEnabled]);

  const allRuns = useMemo(() => {
    if (!overview) return [];
    const seen = new Set<string>();
    const merged: RunSnapshot[] = [];
    for (const run of [...overview.activeRuns, ...overview.recentRuns]) {
      if (!seen.has(run.runId)) {
        seen.add(run.runId);
        merged.push(run);
      }
    }
    return merged;
  }, [overview]);

  const projects = useMemo(() => overview?.projects ?? [], [overview?.projects]);
  const resolvedShellHook = shellHook ?? overview?.shellHook ?? null;

  return {
    daemonUrl,
    overview,
    allRuns,
    projects,
    shellHook: resolvedShellHook,
    cpuHistory,
    connectionState,
    lastSyncAt,
    error,
    notificationsEnabled,
    canEnableWebNotifications,
    toggleWebNotifications,
    refreshOverview,
    startDemo,
    stopDemo,
    discover,
    connectTarget,
    listProjects,
    inspectProject,
    onboardProject,
    removeProject,
    runProject,
    getShellHookStatus,
    installShellHook,
    uninstallShellHook,
    abortRun,
    stopIdle,
    clearRuns,
  };
}
