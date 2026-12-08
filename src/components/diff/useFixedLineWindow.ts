import { useLayoutEffect, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { DIFF_LINE_HEIGHT, DIFF_VIRTUALIZE_MIN } from '../../lib/unified-diff-model';
import { spacerPadding, windowedIndexes } from '../../lib/virtual-list';
import { useRetainedVirtualItems } from '../ui/virtual-measure';

const NO_PAD = { top: 0, bottom: 0 };
const allIndexes = (count: number) => Array.from({ length: count }, (_, i) => i);

/**
 * Windows a fixed-line-height block inside its scroller. Rows are never measured: every diff row
 * and code line is exactly DIFF_LINE_HEIGHT tall (`white-space: pre`, no wrapping). Below
 * DIFF_VIRTUALIZE_MIN rows everything stays mounted, so small diffs never change behaviour.
 */
export function useFixedLineWindow(count: number) {
  // Short blocks never touch the virtualizer: an auto-height (inline) scroller measures 0 before its
  // rows exist, and a 0-height viewport would yield no rows at all.
  const windowed = count > DIFF_VIRTUALIZE_MIN;
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    // Content above the lines (diff stats, banners) only moves when the document changes or that
    // header resizes, so measure then instead of on every scroll-driven render.
    const measure = () => {
      if (scroller.clientHeight === 0) return; // hidden retained stage
      const next = Math.round(content.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
      if (next >= 0) setScrollMargin((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (let el = content.previousElementSibling; el; el = el.previousElementSibling) observer.observe(el);
    return () => observer.disconnect();
  }, [count]);
  const virtualizer = useVirtualizer({
    count: windowed ? count : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => DIFF_LINE_HEIGHT,
    overscan: 40,
    scrollMargin,
    rangeExtractor: (range) => windowedIndexes(range, DIFF_VIRTUALIZE_MIN),
  });
  const virtualItems = useRetainedVirtualItems(virtualizer.getVirtualItems(), windowed ? count : 0);
  if (!windowed) return { scrollRef, contentRef, items: allIndexes(count), pad: NO_PAD, windowed };
  const pad = spacerPadding(virtualItems, virtualizer.getTotalSize(), scrollMargin);
  const items = virtualItems.map((item) => item.index);
  return { scrollRef, contentRef, items, pad, windowed };
}
