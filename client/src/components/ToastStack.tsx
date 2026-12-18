import { Check, CircleAlert, Info, TriangleAlert, X } from 'lucide-react';

export type ToastTone = 'info' | 'ok' | 'warn' | 'error';

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

function ToneIcon({ tone }: { tone: ToastTone }) {
  if (tone === 'ok') return <Check size={16} />;
  if (tone === 'warn') return <TriangleAlert size={16} />;
  if (tone === 'error') return <CircleAlert size={16} />;
  return <Info size={16} />;
}

export function ToastStack({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast-${toast.tone}`}>
          <span className="toast-icon" aria-hidden="true">
            <ToneIcon tone={toast.tone} />
          </span>
          <span className="toast-msg">{toast.message}</span>
          <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => onDismiss(toast.id)}>
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
