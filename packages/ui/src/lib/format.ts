import {
  computeStallRatio,
  isTerminalPhase,
  type ActiveSuite,
  type RunPhase,
  type RunSnapshot,
} from '@testdometer/protocol';
import { translate, type Locale, type TranslationKey } from '../i18n/translations';

const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, '');
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const totalSec = ms / 1000;
  if (totalSec < 10) {
    return `${totalSec.toFixed(1)}s`;
  }
  const wholeSec = Math.floor(totalSec);
  if (wholeSec < 60) {
    return `${wholeSec}s`;
  }
  const mins = Math.floor(wholeSec / 60);
  const secs = wholeSec % 60;
  if (mins < 60) {
    return `${mins}m ${secs.toString().padStart(2, '0')}s`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins.toString().padStart(2, '0')}m`;
}

export function formatClockMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '00:00';
  }
  const totalSec = Math.floor(ms / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export function formatIdleSec(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem.toString().padStart(2, '0')}s`;
}

export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs: number,
  locale: Locale = 'en',
): string {
  if (!iso) {
    return '—';
  }
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) {
    return '—';
  }
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 5) return translate(locale, 'time.justNow');
  if (diffSec < 60) return translate(locale, 'time.secAgo', { n: diffSec });
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return translate(locale, 'time.minAgo', { n: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return translate(locale, 'time.hrAgo', { n: diffHr });
  return translate(locale, 'time.dayAgo', { n: Math.floor(diffHr / 24) });
}

export function getLiveElapsedMs(run: RunSnapshot, nowMs: number): number {
  if (isTerminalPhase(run.phase) || run.finishedAt) {
    return run.elapsedMs;
  }
  const startMs = Date.parse(run.startedAt);
  if (!Number.isFinite(startMs)) {
    return run.elapsedMs;
  }
  return Math.max(run.elapsedMs, Math.max(0, nowMs - startMs));
}

export function getLiveSuiteDurationMs(suite: ActiveSuite, nowMs: number): number {
  const startMs = Date.parse(suite.startedAt);
  if (!Number.isFinite(startMs)) {
    return suite.durationMs;
  }
  return Math.max(suite.durationMs, Math.max(0, nowMs - startMs));
}

export function getLiveIdleGraceRemaining(run: RunSnapshot, nowMs: number): number {
  if (!run.idleGrace?.active) {
    return 0;
  }
  if (run.idleGrace.expiresAt) {
    const exp = Date.parse(run.idleGrace.expiresAt);
    if (Number.isFinite(exp)) {
      return Math.max(0, Math.round((exp - nowMs) / 1000));
    }
  }
  const updated = Date.parse(run.updatedAt);
  if (Number.isFinite(updated)) {
    const delta = Math.max(0, (nowMs - updated) / 1000);
    return Math.max(0, Math.round(run.idleGrace.remainingSec - delta));
  }
  return run.idleGrace.remainingSec;
}

export interface FormattedSuiteLabel {
  label: string;
  prefix?: string;
  full: string;
}

/**
 * Extracts a concise, human-legible suite name from prefixed or deeply nested paths
 * (e.g. `studio-001:test/integration/foo.spec.ts` -> label `foo.spec.ts`, prefix `studio-001`).
 */
export function formatSuiteLabel(raw: string): FormattedSuiteLabel {
  const full = raw.trim();
  if (!full) return { label: 'suite', full: raw };

  let prefix: string | undefined;
  let remainder = full;

  // Match prefix like `studio-001:test/...` or `server-l1:grading` (avoid Windows drive letters)
  const colonIdx = remainder.indexOf(':');
  if (colonIdx > 1 && colonIdx < 28 && !remainder.slice(0, colonIdx).includes('/')) {
    const candidatePrefix = remainder.slice(0, colonIdx);
    const afterColon = remainder.slice(colonIdx + 1);
    if (afterColon.length > 0 && !afterColon.startsWith('//')) {
      prefix = candidatePrefix;
      remainder = afterColon;
    }
  }

  // Extract file basename when remainder looks like a slash-separated path
  if (remainder.includes('/')) {
    const parts = remainder.split('/').filter(Boolean);
    const basename = parts[parts.length - 1];
    if (basename) {
      if (!prefix && parts.length > 1) {
        prefix = parts.slice(-2, -1)[0];
      }
      return { label: basename, prefix, full };
    }
  }

  return { label: remainder, prefix, full };
}

const ALERT_TYPE_KEYS: Record<string, TranslationKey> = {
  suite_stall_warning: 'alert.suite_stall_warning',
  suite_stalled: 'alert.suite_stalled',
  run_aborted: 'alert.run_aborted',
  suite_failed: 'alert.suite_failed',
  first_failure: 'alert.first_failure',
  idle_grace_expiring: 'alert.idle_grace_expiring',
  daemon_error: 'alert.daemon_error',
};

export function humanizeAlertType(raw: string, locale: Locale = 'en'): string {
  const normalized = raw.trim().toLowerCase();
  const key = ALERT_TYPE_KEYS[normalized];
  if (key) {
    return translate(locale, key);
  }
  return normalized
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

const PHASE_KEYS: Record<RunPhase, TranslationKey> = {
  queued: 'phase.queued',
  starting: 'phase.starting',
  preparing: 'phase.preparing',
  running: 'phase.running',
  cleaning: 'phase.cleaning',
  idle_grace: 'phase.idle_grace',
  passed: 'phase.passed',
  failed: 'phase.failed',
  aborted: 'phase.aborted',
};

export function localizePhase(phase: RunPhase, locale: Locale = 'en'): string {
  return translate(locale, PHASE_KEYS[phase]);
}

export function computeRunProgress(run: RunSnapshot | null): number {
  if (!run) {
    return 0;
  }
  const total = run.counts.total;
  const completed = run.counts.completed;

  if (run.phase === 'aborted') {
    if (total > 0) {
      return Math.max(0, Math.min(100, Math.round((completed / total) * 100)));
    }
    return completed > 0 ? 100 : 0;
  }
  if (run.phase === 'passed' || run.phase === 'failed' || run.phase === 'idle_grace') {
    if (total > 0 && completed < total) {
      return Math.max(0, Math.min(100, Math.round((completed / total) * 100)));
    }
    return 100;
  }
  if (run.phase === 'cleaning') {
    return total > 0 ? Math.max(92, Math.min(98, Math.round((completed / total) * 100))) : 96;
  }
  if (total <= 0) {
    if (run.phase === 'starting' || run.phase === 'queued') return 8;
    if (run.phase === 'preparing') return 18;
    return run.activeSuites.length > 0 ? 35 : 12;
  }
  const inFlightFraction = run.activeSuites.reduce((acc, suite) => {
    if (typeof suite.progress === 'number' && Number.isFinite(suite.progress)) {
      const normalized = suite.progress > 1 ? suite.progress / 100 : suite.progress;
      return acc + Math.max(0, Math.min(0.95, normalized));
    }
    return acc + 0.25;
  }, 0);
  const raw = ((completed + inFlightFraction) / total) * 100;
  return Math.max(0, Math.min(99, Math.round(raw)));
}

export type RunHealthTone = 'idle' | 'running' | 'warning' | 'failed' | 'passed' | 'aborted' | 'idle_grace';

export function getRunHealthTone(run: RunSnapshot | null, nowMs: number): RunHealthTone {
  if (!run) {
    return 'idle';
  }
  if (run.phase === 'aborted') {
    return 'aborted';
  }
  if (run.phase === 'failed') {
    return 'failed';
  }
  if (run.phase === 'passed') {
    return 'passed';
  }
  if (run.phase === 'idle_grace') {
    return run.counts.failed > 0 || run.counts.stalled > 0 ? 'failed' : 'idle_grace';
  }
  if (run.counts.failed > 0 || run.counts.stalled > 0 || run.recentFailures.length > 0) {
    return 'failed';
  }
  const hasStall = run.activeSuites.some((suite) => {
    const assess = computeStallRatio(suite, nowMs);
    return assess.level === 'stalled' || assess.level === 'warning';
  });
  if (hasStall) {
    return 'warning';
  }
  return 'running';
}

export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.__TAURI_INTERNALS__ || w.__TAURI__);
}

export function isOverlayTitlebar(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  if (window.location.search.includes('overlay=1')) {
    return true;
  }
  return isTauriRuntime() && !window.location.hash.startsWith('#/popover');
}

export async function invokeTauri<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  if (typeof window === 'undefined') {
    return null;
  }
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: (cmd: string, payload?: Record<string, unknown>) => Promise<T> };
    __TAURI__?: { core?: { invoke?: (cmd: string, payload?: Record<string, unknown>) => Promise<T> } };
  };
  const fn = w.__TAURI_INTERNALS__?.invoke ?? w.__TAURI__?.core?.invoke;
  if (!fn) {
    return null;
  }
  try {
    return await fn(command, args);
  } catch {
    return null;
  }
}

export async function listenTauriEvent(
  eventName: string,
  handler: () => void,
): Promise<(() => void) | null> {
  if (typeof window === 'undefined') {
    return null;
  }
  const w = window as unknown as {
    __TAURI__?: {
      event?: {
        listen?: (
          name: string,
          cb: () => void,
        ) => Promise<() => void>;
      };
    };
  };
  const listen = w.__TAURI__?.event?.listen;
  if (!listen) {
    return null;
  }
  try {
    return await listen(eventName, handler);
  } catch {
    return null;
  }
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document === 'undefined') {
    return false;
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
