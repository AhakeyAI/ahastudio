import { useRef } from 'react';
import { measureElement, type VirtualItem, type Virtualizer } from '@tanstack/react-virtual';
import { keepMeasuredSize, retainWindow } from '../../lib/virtual-list';

/** The virtualizer's current rows, or the last non-empty window while the list is hidden. */
export function useRetainedVirtualItems(items: VirtualItem[], count: number): readonly VirtualItem[] {
  const ref = useRef<readonly VirtualItem[]>(items);
  ref.current = retainWindow(ref.current, items, count);
  return ref.current;
}

/** `measureElement` that ignores the 0 size a row reports while its stage is `display: none`. */
export function measureRetainedElement<TScroll extends Element, TItem extends Element>(
  element: TItem,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<TScroll, TItem>,
): number {
  const size = measureElement(element, entry, instance);
  if (size > 0) return size;
  const index = instance.indexFromElement(element);
  return keepMeasuredSize(size, instance.itemSizeCache.get(instance.options.getItemKey(index)), instance.options.estimateSize(index));
}
