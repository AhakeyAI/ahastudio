import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { nextRetainedOrder, RETAINED_STAGE_LIMIT, type StageVisibility } from '../../lib/keep-alive-pool';
import { stageSplitVisibility, type StageSplitSlot } from '../../lib/stage-split-model';
import { resolveRetainedRevealScrollTop } from '../../lib/timeline-scroll-anchoring';

/** What a retained tab is told about itself: shown or not, input allowed, and which split pane holds it. */
export interface RetainedStageVisibility extends StageVisibility {
  slot: StageSplitSlot | null;
}

/**
 * Keeps recently shown heavy tabs (conversations, terminals) mounted after the person switches away,
 * so coming back is instant: scroll position, expanded cards, draft and pending picks survive.
 * Hidden tabs are `display:none`, `inert` and `aria-hidden`; the least recently shown beyond
 * `limit` unmount (their PTYs live on in the terminal session store). Pattern adapted from Orca's
 * retained pane host (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).
 *
 * With a split, the active tab (primary) and `secondaryId` are both shown. Slots never move in the
 * DOM or change key; the panes are placed with CSS `order`, so opening, swapping or closing the
 * split never remounts a conversation or terminal.
 */
export function RetainedStageHost<T extends { id: string }>({
  items,
  activeId,
  secondaryId = null,
  overlayOpen,
  limit = RETAINED_STAGE_LIMIT,
  focused,
  onFocusSlot,
  slotStyle,
  renderSecondaryHeader,
  renderItem,
}: {
  /** Every open tab that can be shown, in tab order (DOM order stays stable so nodes never move). */
  items: readonly T[];
  activeId: string | null;
  /** The tab shown beside the active one; never equal to `activeId`. */
  secondaryId?: string | null;
  /** A full-width view (embedded settings) covers the stage: nothing in it takes input. */
  overlayOpen: boolean;
  limit?: number;
  /** The split pane that last took a pointer or keyboard focus. */
  focused?: StageSplitSlot;
  onFocusSlot?: (slot: StageSplitSlot) => void;
  /** Placement (CSS order / flex share) of a shown slot. */
  slotStyle?: (slot: StageSplitSlot) => CSSProperties | undefined;
  /** A compact bar above the secondary pane's content. */
  renderSecondaryHeader?: (item: T) => ReactNode;
  renderItem: (item: T, visibility: RetainedStageVisibility) => ReactNode;
}) {
  const orderRef = useRef<string[]>([]);
  const openIds = new Set(items.map((item) => item.id));
  const secondary = secondaryId && secondaryId !== activeId ? secondaryId : null;
  // Pure and idempotent, so computing it during render is safe under StrictMode double renders.
  // The secondary is touched first so the active tab still ends up most recent.
  const order = nextRetainedOrder(nextRetainedOrder(orderRef.current, secondary, openIds, limit), activeId, openIds, limit);
  orderRef.current = order;
  const retained = new Set(order);
  const split = Boolean(secondary);
  return (
    <>
      {items.filter((item) => retained.has(item.id)).map((item) => {
        const visibility = stageSplitVisibility(item.id, activeId, secondary, overlayOpen);
        return (
          <RetainedStageSlot
            key={item.id}
            id={item.id}
            hidden={visibility.hidden}
            slot={split ? visibility.slot : null}
            focused={split && visibility.slot !== null && visibility.slot === focused}
            onFocusSlot={onFocusSlot}
            style={visibility.slot && split ? slotStyle?.(visibility.slot) : undefined}
            header={split && visibility.slot === 'secondary' ? renderSecondaryHeader?.(item) ?? null : null}
          >
            {renderItem(item, visibility)}
          </RetainedStageSlot>
        );
      })}
    </>
  );
}

interface ScrollMemo { top: number; left: number }

function RetainedStageSlot({
  id, hidden, slot, focused, onFocusSlot, style, header, children,
}: {
  id: string;
  hidden: boolean;
  slot: StageSplitSlot | null;
  focused: boolean;
  onFocusSlot: ((slot: StageSplitSlot) => void) | undefined;
  style: CSSProperties | undefined;
  header: ReactNode;
  children: ReactNode;
}) {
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
      if (target.clientHeight === 0) return;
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
      // Transcript rows released on hide must not be retained by scroll bookmarks.
      for (const target of scrolls.current.keys()) if (!el.contains(target)) scrolls.current.delete(target);
      if (el.contains(document.activeElement) && document.activeElement instanceof HTMLElement) document.activeElement.blur();
      return;
    }
    for (const [target, memo] of scrolls.current) {
      if (!target.isConnected || !el.contains(target)) {
        scrolls.current.delete(target);
        continue;
      }
      const nextTop = resolveRetainedRevealScrollTop({
        followEnd: target.hasAttribute('data-scroll-follow-end'),
        savedTop: memo.top,
        scrollHeight: target.scrollHeight,
        clientHeight: target.clientHeight,
      });
      if (Math.abs(target.scrollTop - nextTop) > 1) target.scrollTop = nextTop;
      if (Math.abs(target.scrollLeft - memo.left) > 1) target.scrollLeft = memo.left;
      if (nextTop !== memo.top) scrolls.current.set(target, { top: nextTop, left: memo.left });
    }
  }, [hidden]);

  const claimFocus = slot && onFocusSlot ? () => onFocusSlot(slot) : undefined;
  return (
    <div
      ref={ref}
      className="workspace-stage-slot"
      data-stage-tab={id}
      data-stage-hidden={hidden || undefined}
      data-split-slot={slot ?? undefined}
      data-split-focused={focused || undefined}
      aria-hidden={hidden || undefined}
      style={hidden ? { display: 'none' } : style}
      onMouseDownCapture={claimFocus}
      onFocusCapture={claimFocus}
    >
      {header}
      {children}
    </div>
  );
}
