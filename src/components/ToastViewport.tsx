// Renders the global toast queue (src/lib/toast.ts). Mounted once in main.tsx.
// The legacy `toast*` classes stay on each part so existing styles.css rules
// keep applying alongside the primitive's `aha-ui-toast*` styles.

import { useSyncExternalStore } from 'react';
import { toastStore } from '../lib/toast';
import { Toast } from './ui/Toast';

export function ToastViewport() {
  const items = useSyncExternalStore(toastStore.subscribe, toastStore.getSnapshot);
  if (items.length === 0) return null;

  return (
    <div className="toast-viewport aha-ui-toast-viewport aha-ui-no-drag">
      {items.map((t) => (
        <Toast
          key={t.id}
          kind={t.kind}
          className={`toast toast-${t.kind}`}
          textClassName="toast-text"
          closeClassName="toast-close"
          onDismiss={() => toastStore.dismiss(t.id)}
        >
          {t.text}
        </Toast>
      ))}
    </div>
  );
}
