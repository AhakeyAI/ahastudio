// Renders the global toast queue (src/lib/toast.ts). Mounted once in main.tsx.
// A dismissed toast stays mounted for its exit animation (`data-leaving`).

import { useEffect, useState, useSyncExternalStore } from 'react';
import { toastStore, type ToastEntry } from '../lib/toast';
import { Toast } from './ui/Toast';

const EXIT_MS = 160;

type ShownToast = ToastEntry & { leaving?: boolean };

export function ToastViewport() {
  const items = useSyncExternalStore(toastStore.subscribe, toastStore.getSnapshot);
  const [shown, setShown] = useState<ShownToast[]>(items);

  useEffect(() => {
    const live = new Set(items.map((t) => t.id));
    setShown((prev) => {
      const known = new Set(prev.map((t) => t.id));
      return [
        ...prev.map((t) => (live.has(t.id) || t.leaving ? t : { ...t, leaving: true })),
        ...items.filter((t) => !known.has(t.id)),
      ];
    });
    const timer = setTimeout(() => setShown((prev) => prev.filter((t) => live.has(t.id))), EXIT_MS);
    return () => clearTimeout(timer);
  }, [items]);

  if (shown.length === 0) return null;

  return (
    <div className="toast-viewport aha-ui-toast-viewport aha-ui-no-drag">
      {shown.map((t) => (
        <Toast
          key={t.id}
          kind={t.kind}
          data-leaving={t.leaving || undefined}
          onDismiss={() => toastStore.dismiss(t.id)}
        >
          {t.text}
        </Toast>
      ))}
    </div>
  );
}
