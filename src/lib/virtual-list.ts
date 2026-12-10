/**
 * Pure windowing math shared by the virtualized lists (timeline turns, preview lines, board posts).
 * The React side uses @tanstack/react-virtual; these helpers keep the decisions testable.
 */

export interface VirtualRangeInput {
  startIndex: number;
  endIndex: number;
  overscan: number;
  count: number;
}

/**
 * Indexes to render: every item while the list is short (so small lists keep their plain DOM and
 * nothing remounts as they grow), otherwise the visible window plus overscan.
 */
export function windowedIndexes(range: VirtualRangeInput, minCount: number): number[] {
  const { count } = range;
  if (count <= 0) return [];
  const all = count <= minCount;
  const start = all ? 0 : Math.max(0, range.startIndex - range.overscan);
  const end = all ? count - 1 : Math.min(count - 1, range.endIndex + range.overscan);
  const out: number[] = [];
  for (let i = start; i <= end; i += 1) out.push(i);
  return out;
}

/** Space above and below the rendered window, for lists laid out in normal flow. */
export function spacerPadding(
  items: ReadonlyArray<{ start: number; end: number }>,
  totalSize: number,
  scrollMargin = 0,
): { top: number; bottom: number } {
  const first = items[0];
  const last = items[items.length - 1];
  if (!first || !last) return { top: 0, bottom: 0 };
  return {
    top: Math.max(0, first.start - scrollMargin),
    bottom: Math.max(0, totalSize + scrollMargin - last.end),
  };
}

/**
 * A row inside a `display: none` (retained, hidden) stage measures 0. Keep its last real size
 * instead, so revealing the stage does not start from a collapsed layout.
 */
export function keepMeasuredSize(measured: number, previous: number | undefined, estimate: number): number {
  if (measured > 0) return measured;
  return previous ?? estimate;
}

/**
 * While a retained stage is `display: none` its scroller measures 0 and the virtualizer yields no
 * rows. Keep the last window instead, so the content keeps its height (the scroll offset can be
 * restored on reveal) and no row unmounts just because the tab is hidden.
 */
export function retainWindow<T extends { index: number }>(previous: readonly T[], next: readonly T[], count: number): readonly T[] {
  if (next.length > 0 || count === 0) return next;
  // Same array while nothing changes, so hidden renders do not churn the row list.
  return previous.every((item) => item.index < count) ? previous : previous.filter((item) => item.index < count);
}

/** Line under a pointer offset in a fixed-line-height block, or -1 outside it. */
export function lineIndexAt(offsetY: number, lineHeight: number, count: number): number {
  if (!(lineHeight > 0) || offsetY < 0) return -1;
  const index = Math.floor(offsetY / lineHeight);
  return index < count ? index : -1;
}

/** Inclusive picked range clamped to the shown rows; `{ lo: -1, hi: -1 }` with nothing picked. */
export function selectionBounds(
  selection: { anchor: number; focus: number } | null,
  count: number,
): { lo: number; hi: number } {
  if (!selection || count <= 0) return { lo: -1, hi: -1 };
  const last = count - 1;
  return {
    lo: Math.min(selection.anchor, selection.focus, last),
    hi: Math.min(Math.max(selection.anchor, selection.focus), last),
  };
}

/**
 * The widest line (index and width in monospace cells; tabs expand to `tabSize`, wide CJK glyphs
 * take two), so a windowed code view can keep the horizontal scroll width of the whole file.
 */
export function widestLine(lines: readonly string[], tabSize = 4): { index: number; cells: number } {
  let widest = { index: -1, cells: 0 };
  lines.forEach((line, index) => {
    let cells = 0;
    for (const ch of line) {
      if (ch === '\t') cells += tabSize - (cells % tabSize);
      else cells += isWide(ch.codePointAt(0) ?? 0) ? 2 : 1;
    }
    if (cells > widest.cells) widest = { index, cells };
  });
  return widest;
}

function isWide(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1faff)
    || (code >= 0x20000 && code <= 0x3fffd);
}

/** Whether a scroller sits within `threshold` px of its end (bottom-follow for live boards). */
export function isNearEnd(el: { scrollTop: number; scrollHeight: number; clientHeight: number }, threshold = 48): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

/** Index of the first item matching `predicate`, or -1; used to turn `#seq` jumps into scrollToIndex. */
export function indexWhere<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let i = 0; i < items.length; i += 1) if (predicate(items[i]!)) return i;
  return -1;
}

export interface TurnVolumeLike {
  readonly prompt?: string;
  readonly items: ReadonlyArray<{
    readonly kind?: string;
    readonly text?: string;
  }>;
}

export const TURN_VIRTUALIZE_FLOOR = 4;
export const TURN_VIRTUALIZE_ITEMS_MIN = 120;
export const TURN_VIRTUALIZE_CHARS_MIN = 48_000;

/**
 * Decide whether the turn list should virtualize: either enough turns have accumulated, or a
 * medium session carries enough rendered items / prose characters to benefit from windowing.
 */
export function shouldVirtualizeTurns(
  turns: readonly TurnVolumeLike[],
  opts: { minTurns?: number; minItems?: number; minChars?: number; floorTurns?: number } = {},
): boolean {
  const minTurns = opts.minTurns ?? 16;
  const minItems = opts.minItems ?? TURN_VIRTUALIZE_ITEMS_MIN;
  const minChars = opts.minChars ?? TURN_VIRTUALIZE_CHARS_MIN;
  const floorTurns = opts.floorTurns ?? TURN_VIRTUALIZE_FLOOR;
  if (turns.length >= minTurns) return true;
  if (turns.length < floorTurns) return false;
  let items = 0;
  let chars = 0;
  for (const turn of turns) {
    items += turn.items.length;
    if (items >= minItems) return true;
    chars += turn.prompt?.length ?? 0;
    for (const item of turn.items) {
      // Only count eagerly rendered text; collapsed command/tool outputs stay unmounted.
      if (item.kind === 'message' || item.kind === 'notice' || item.kind === 'plan') {
        chars += item.text?.length ?? 0;
      }
    }
    if (chars >= minChars) return true;
  }
  return false;
}
