import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { isNearEnd, spacerPadding, windowedIndexes } from '../../lib/virtual-list';
import { measureRetainedElement, useRetainedVirtualItems } from '../ui/virtual-measure';

/** Below this many posts every post stays mounted. */
export const VIRTUALIZE_POSTS_MIN = 60;
const POST_ESTIMATE = 84;

/**
 * Windowed, measured board list inside `.swarm-board-list`: follows the bottom while the reader is
 * there, and turns a `#seq` jump into `scrollToIndex` once the (possibly re-filtered) list renders.
 */
export function useBoardVirtualizer<T>({
  listRef,
  items,
  itemKey,
}: {
  listRef: RefObject<HTMLDivElement>;
  items: readonly T[];
  itemKey: (item: T) => string | number;
}) {
  const atEnd = useRef(true);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => POST_ESTIMATE,
    getItemKey: (index) => (items[index] !== undefined ? itemKey(items[index]!) : index),
    overscan: 6,
    rangeExtractor: (range) => windowedIndexes(range, VIRTUALIZE_POSTS_MIN),
    measureElement: measureRetainedElement,
  });
  const virtualItems = useRetainedVirtualItems(virtualizer.getVirtualItems(), items.length);
  const totalSize = virtualizer.getTotalSize();
  const pad = spacerPadding(virtualItems, totalSize);

  // New posts, or rows measuring taller than estimated, keep a following reader at the bottom.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [items.length, totalSize, listRef]);

  const [jump, setJump] = useState<{ match: (item: T) => boolean } | null>(null);
  useLayoutEffect(() => {
    if (!jump) return;
    setJump(null);
    const index = items.findIndex(jump.match);
    if (index < 0) return;
    atEnd.current = false;
    virtualizer.scrollToIndex(index, { align: 'center' });
  }, [jump, items, virtualizer]);

  const onScroll = useCallback((el: HTMLElement) => { atEnd.current = isNearEnd(el); }, []);
  const followEnd = useCallback(() => { atEnd.current = true; }, []);
  // Stable: boards pass it into `jumpTo`, which a focus effect depends on.
  const scrollToMatch = useCallback((match: (item: T) => boolean) => setJump({ match }), []);

  return {
    virtualizer,
    virtualItems,
    pad,
    onScroll,
    followEnd,
    /** Scrolls to the first item matching `match` after the next render (filters may change first). */
    scrollToMatch,
  };
}
