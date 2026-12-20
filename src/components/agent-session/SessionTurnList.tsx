import { memo, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { WorkerTimelineTurn } from '../../types';
import { shouldVirtualizeTurns, spacerPadding, windowedIndexes } from '../../lib/virtual-list';
import { measureRetainedElement, useRetainedVirtualItems } from '../ui/virtual-measure';
import { TurnView } from './SessionTurnView';

/** Below this many turns small sessions stay mounted unless total item/prose volume crosses the threshold. */
export const VIRTUALIZE_TURNS_MIN = 16;
const TURN_ESTIMATE = 320;
/** Matches the `.asv-content` / `.asv-turn-list` flex gap. */
const TURN_GAP = 28;
/** A turn's time stamp stays visible only when the next turn came at least this long after it. */
const QUIET_TIME_GAP_MS = 10 * 60_000;

/**
 * Windowed list of turns laid out in normal flow (spacer padding above and below), so
 * `useTimelineScroll` keeps working unchanged: the content still resizes as rows are measured,
 * following-end still pins to `scrollHeight`, and the anchored turn's min-height is measured.
 */
export const SessionTurnList = memo(function SessionTurnList({
  turns,
  scrollerRef,
  anchoredTurnKey,
  anchoredMinHeight,
  stopping,
  latestResponseKey,
  following,
}: {
  turns: readonly WorkerTimelineTurn[];
  scrollerRef: RefObject<HTMLDivElement>;
  anchoredTurnKey: string | null;
  anchoredMinHeight: number;
  /** An interrupt is in flight for the running turn. */
  stopping: boolean;
  latestResponseKey: string | null;
  /** The timeline is pinned to its end (`useTimelineScroll` re-pins after every resize). */
  following: boolean;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const list = listRef.current;
    const scroller = scrollerRef.current;
    if (!list || !scroller) return;
    const next = Math.round(list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
    if (next >= 0) setScrollMargin((prev) => (prev === next ? prev : next));
    // Rows above the list (the older-records slot) can come and go, so re-measure as turns change.
  }, [turns, scrollerRef]);

  const virtualize = useMemo(
    () => shouldVirtualizeTurns(turns, { minTurns: VIRTUALIZE_TURNS_MIN }),
    [turns],
  );
  const virtualizer = useVirtualizer({
    count: turns.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => TURN_ESTIMATE,
    getItemKey: (index) => turns[index]?.key ?? index,
    overscan: 4,
    gap: TURN_GAP,
    scrollMargin,
    rangeExtractor: (range) => windowedIndexes(range, virtualize ? 0 : turns.length),
    measureElement: measureRetainedElement,
  });
  // While pinned, a turn above the viewport re-measuring must not nudge scrollTop: that nudge reads
  // as the reader scrolling up and releases the pin a few pixels short of the end.
  const followingRef = useRef(following);
  followingRef.current = following;
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    !followingRef.current && item.start < (instance.scrollOffset ?? 0);
  const items = useRetainedVirtualItems(virtualizer.getVirtualItems(), turns.length);
  const pad = spacerPadding(items, virtualizer.getTotalSize(), scrollMargin);

  return (
    <div
      ref={listRef}
      className="asv-turn-list"
      data-virtual-count={turns.length}
      style={pad.top || pad.bottom ? { paddingTop: pad.top, paddingBottom: pad.bottom } : undefined}
    >
      {items.map((item) => {
        const turn = turns[item.index];
        if (!turn) return null;
        const next = turns[item.index + 1];
        const quietTime = Boolean(next && turn.completedAt && next.startedAt - turn.completedAt < QUIET_TIME_GAP_MS);
        return (
          <div key={item.key} className="asv-turn-slot" data-index={item.index} ref={virtualizer.measureElement}>
            <TurnView
              turn={turn}
              minHeight={turn.key === anchoredTurnKey ? anchoredMinHeight : undefined}
              stopping={stopping && turn.status === 'running'}
              latestResponseKey={latestResponseKey?.startsWith(`${turn.key}:`) ? latestResponseKey : null}
              quietTime={quietTime}
              latest={item.index === turns.length - 1}
            />
          </div>
        );
      })}
    </div>
  );
});
