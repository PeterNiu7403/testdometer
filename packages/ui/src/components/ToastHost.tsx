import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';

export interface ToastItem {
  id: number;
  message: string;
  tone?: 'success' | 'info' | 'error';
}

interface ToastHostProps {
  toasts: ToastItem[];
}

export function ToastHost({ toasts }: ToastHostProps) {
  if (toasts.length === 0) return null;

  return (
    <div
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex flex-col gap-2"
      role="status"
      aria-live="polite"
    >
      {toasts.map((toast) => {
        const icon =
          toast.tone === 'error' ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-500 dark:text-rose-400" />
          ) : toast.tone === 'info' ? (
            <Info className="h-3.5 w-3.5 shrink-0 text-sky-500 dark:text-sky-400" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500 dark:text-emerald-400" />
          );

        return (
          <div
            key={toast.id}
            className="td-modal animate-td-toast pointer-events-auto flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium"
          >
            {icon}
            <span>{toast.message}</span>
          </div>
        );
      })}
    </div>
  );
}
