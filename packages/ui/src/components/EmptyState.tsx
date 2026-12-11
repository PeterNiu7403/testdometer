import { Play, Radar, Terminal } from 'lucide-react';
import type { ConnectionState } from '../hooks/useTelemetry';
import { useI18n } from '../i18n/useLocale';
import { TachometerDial } from './TachometerDial';

interface EmptyStateProps {
  daemonUrl: string;
  connectionState: ConnectionState;
  error: string | null;
  demoBusy: boolean;
  onStartDemo: () => void;
  onOpenDiscover: () => void;
}

export function EmptyState({
  daemonUrl,
  connectionState,
  error,
  demoBusy,
  onStartDemo,
  onOpenDiscover,
}: EmptyStateProps) {
  const { t } = useI18n();
  const isOffline = connectionState === 'offline';

  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <div className="td-pod w-full max-w-xl rounded-2xl p-8 text-center">
        <div className="mx-auto flex justify-center">
          <TachometerDial
            progress={isOffline ? 0 : 14}
            tone={isOffline ? 'failed' : 'idle'}
            size="lg"
            showReadout={false}
          />
        </div>

        <h1 className="mt-4 text-lg font-semibold tracking-tight">
          {isOffline ? t('empty.offlineTitle') : t('empty.readyTitle')}
        </h1>

        <p className="td-text-secondary mx-auto mt-2 max-w-md text-xs leading-relaxed">
          {isOffline
            ? t('empty.offlineDesc', { url: daemonUrl })
            : t('empty.readyDesc')}
        </p>

        {error && isOffline && (
          <div className="mx-auto mt-3 max-w-md rounded-lg border border-rose-500/25 bg-rose-500/8 px-3 py-1.5 font-mono text-[11px] text-rose-600 dark:text-rose-400">
            {error}
          </div>
        )}

        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            disabled={demoBusy || isOffline}
            onClick={onStartDemo}
            className="td-cta td-pill-active inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-45"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            <span>{t('empty.launchDemo')}</span>
          </button>

          <button
            type="button"
            onClick={onOpenDiscover}
            className="td-surface td-cta hover:border-sky-400/45 inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-medium"
          >
            <Radar className="h-3.5 w-3.5 text-sky-500 dark:text-sky-400" />
            <span>{t('empty.scanProjects')}</span>
          </button>
        </div>

        <div className="td-border td-text-muted mt-6 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 border-t pt-4 font-mono text-[11px]">
          <span className="inline-flex items-center gap-1.5">
            <Terminal className="h-3.5 w-3.5 opacity-75" />
            testdometer-wrap --project app -- pytest
          </span>
          <span>{t('empty.shortcutDiscover')}</span>
        </div>
      </div>
    </main>
  );
}
