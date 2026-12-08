import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { nextRetainedOrder, RETAINED_STAGE_LIMIT, stageVisibility, type StageVisibility } from '../../lib/keep-alive-pool';

/**
 * Keeps recently shown heavy tabs (conversations, terminals) mounted after the person switches away,
 * so coming back is instant: scroll position, expanded cards, draft and pending picks survive.
 * Hidden tabs are `display:none`, `inert` and `aria-hidden`; the least recently shown beyond
 * `limit` unmount (their PTYs live on in the terminal session store). Pattern adapted from Orca's
 * retained pane host (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).
 */
export function RetainedStageHost<T extends { id: string }>({
  items,
  activeId,
  overlayOpen,
  limit = RETAINED_STAGE_LIMIT,
  renderItem,
}: {
  /** Every open tab that can be shown, in tab order (DOM order stays stable so nodes never move). */
  items: readonly T[];
  activeId: string | null;
  /** A full-width view (embedded settings) covers the stage: nothing in it takes input. */
  overlayOpen: boolean;
  limit?: number;
  renderItem: (item: T, visibility: StageVisibility) => ReactNode;
}) {
  const orderRef = useRef<string[]>([]);
  const openIds = new Set(items.map((item) => item.id));
  // Pure and idempotent, so computing it during render is safe under StrictMode double renders.
  const order = nextRetainedOrder(orderRef.current, activeId, openIds, limit);
  orderRef.current = order;
  const retained = new Set(order);
  return (
    <>
      {items.filter((item) => retained.has(item.id)).map((item) => {
        const visibility = stageVisibility(item.id, activeId, overlayOpen);
        return (
          <RetainedStageSlot key={item.id} id={item.id} hidden={visibility.hidden}>
            {renderItem(item, visibility)}
          </RetainedStageSlot>
        );
      })}
    </>
  );
}

interface ScrollMemo { top: number; left: number }

function RetainedStageSlot({ id, hidden, children }: { id: string; hidden: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  // Chromium drops the scroll offset of a `display:none` box, so offsets are remembered while shown.
  const scrolls = useRef(new Map<Element, ScrollMemo>());

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = (event: Event) => {
      if (hiddenRef.current || !(event.target instanceof Element)) return;
      const target = event.target;
      scrolls.current.set(target, { top: target.scrollTop, left: target.scrollLeft });
    };
    el.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => el.removeEventListener('scroll', onScroll, { capture: true });
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // React 18 has no `inert` prop; set the attribute directly.
    el.toggleAttribute('inert', hidden);
    if (hidden) {
      if (el.contains(document.activeElement) && document.activeElement instanceof HTMLElement) document.activeElement.blur();
      return;
    }
    for (const [target, memo] of scrolls.current) {
      if (!target.isConnected || !el.contains(target)) {
        scrolls.current.delete(target);
        continue;
      }
      if (Math.abs(target.scrollTop - memo.top) > 1) target.scrollTop = memo.top;
      if (Math.abs(target.scrollLeft - memo.left) > 1) target.scrollLeft = memo.left;
    }
  }, [hidden]);

  return (
    <div
      ref={ref}
      className="workspace-stage-slot"
      data-stage-tab={id}
      data-stage-hidden={hidden || undefined}
      aria-hidden={hidden || undefined}
      style={hidden ? { display: 'none' } : undefined}
    >
      {children}
    </div>
  );
}
