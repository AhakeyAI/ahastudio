import { useEffect, useRef } from 'react';
import { attentionKeys, attentionNotice, type ActivityBadge, type ActivityItem } from '../lib/activity-center-model';

/** New requests during this long after start are the restored backlog, not news. */
const STARTUP_GRACE_MS = 4_000;

function badgeOverlay(count: number): string | undefined {
  if (count <= 0 || typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  const g = canvas.getContext('2d');
  if (!g) return undefined;
  g.fillStyle = '#e5484d';
  g.beginPath();
  g.arc(16, 16, 15, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#ffffff';
  const label = count > 99 ? '99+' : String(count);
  g.font = `bold ${label.length > 2 ? 13 : label.length > 1 ? 17 : 20}px "Segoe UI", sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(label, 16, 17);
  return canvas.toDataURL('image/png');
}

/**
 * Carries the activity center outside the window: the to-do count on the taskbar / dock, and a system
 * notification for requests that arrive while the window is in the background. Clicking it opens the
 * center on that request.
 */
export function useActivityAttention({ visible, badge, onOpenItem }: {
  visible: readonly ActivityItem[];
  badge: ActivityBadge;
  onOpenItem: (itemId: string) => void;
}) {
  const api = typeof window === 'undefined' ? undefined : window.vibeMeet?.activity;
  const count = badge.tone === 'needs' ? badge.count : 0;

  useEffect(() => {
    if (!api) return;
    void api.setBadge({ count, ...(count > 0 ? { overlay: badgeOverlay(count) } : {}) }).catch(() => undefined);
  }, [api, count]);
  useEffect(() => () => {
    void api?.setBadge({ count: 0 }).catch(() => undefined);
  }, [api]);

  const openRef = useRef(onOpenItem);
  openRef.current = onOpenItem;
  useEffect(() => api?.onOpenItem(({ itemId }) => openRef.current(itemId)), [api]);

  const startedAt = useRef(Date.now());
  const known = useRef<Set<string>>(new Set());
  useEffect(() => {
    const current = attentionKeys(visible);
    const fresh = [...current].filter(([key]) => !known.current.has(key)).map(([, item]) => item);
    known.current = new Set(current.keys());
    if (!api || !fresh.length || Date.now() - startedAt.current < STARTUP_GRACE_MS) return;
    if (document.hasFocus()) return;
    const notice = attentionNotice(fresh);
    if (notice) void api.notify(notice).catch(() => undefined);
  }, [api, visible]);
}
