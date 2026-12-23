// Viewport-prioritized progressive segment highlighter for multi-file UnifiedDiffView.
// Paints cached segments synchronously on frame 0, highlights visible segments first so time to
// first syntax color is O(1 file) instead of waiting for all 48 files via Promise.all, and
// re-prioritizes dynamically as the person scrolls to another file in a large diff.

import type { BundledLanguage } from 'shiki/langs';
import type { CodeHighlightAppearance, DiffHighlightRow, SyntaxToken } from './code-syntax-highlight';
import type { CodeHighlightSource, CodeHighlightTokens } from './code-syntax-highlight-client';

export interface HighlightableDiffSegment {
  start: number;
  end: number;
  lang: BundledLanguage;
}

export interface RowRange {
  start: number;
  end: number;
}

/** Distance in rows from a segment `[start, end)` to the visible range `[vStart, vEnd]` (0 if overlapping). */
export function segmentViewportDistance(seg: { start: number; end: number }, visible: RowRange | null): number {
  if (!visible) return seg.start;
  if (seg.end <= visible.start) return visible.start - seg.end + 1;
  if (seg.start > visible.end) return seg.start - visible.end;
  return 0;
}

/** Picks the next uncompleted segment index closest to `visible` (ties break in document order). */
export function pickNextDiffSegment(
  segments: readonly HighlightableDiffSegment[],
  completed: ReadonlySet<number>,
  inflight: ReadonlySet<number>,
  visible: RowRange | null,
): number {
  let bestIdx = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < segments.length; i += 1) {
    if (completed.has(i) || inflight.has(i)) continue;
    const dist = segmentViewportDistance(segments[i]!, visible);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
      if (dist === 0) break;
    }
  }
  return bestIdx;
}

export interface ProgressiveDiffHighlightOptions {
  consumer: string;
  rows: readonly DiffHighlightRow[];
  segments: readonly HighlightableDiffSegment[];
  appearance: CodeHighlightAppearance;
  getVisibleRange: () => RowRange | null;
  peek: (source: CodeHighlightSource, lang: BundledLanguage, appearance: CodeHighlightAppearance) => NonNullable<CodeHighlightTokens> | undefined;
  request: (consumer: string, source: CodeHighlightSource, lang: BundledLanguage, appearance: CodeHighlightAppearance) => Promise<CodeHighlightTokens>;
  cancel?: (consumer: string) => void;
  onUpdate: (tokens: Array<SyntaxToken[] | null>) => void;
  concurrency?: number;
  backgroundBatchSize?: number;
}

export interface ProgressiveDiffHighlightRun {
  /** Initial tokens hydrated synchronously from cache (null if no segment was cached yet). */
  initialTokens: Array<SyntaxToken[] | null> | null;
  /** Re-prioritizes remaining queued segments after scroll. */
  notifyScroll: () => void;
  /** Cancels pending work when the diff unmounts or changes. */
  dispose: () => void;
}

/**
 * Runs progressive highlighting for all segments of one diff snapshot.
 * Viewport-overlapping segments flush immediately on completion; offscreen segments coalesce into
 * small batches (`backgroundBatchSize`) to keep React commit counts low while filling the whole diff.
 */
export function startProgressiveDiffHighlight(opts: ProgressiveDiffHighlightOptions): ProgressiveDiffHighlightRun {
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  const bgBatchSize = Math.max(1, opts.backgroundBatchSize ?? 4);
  const tokens: Array<SyntaxToken[] | null> = new Array(opts.rows.length).fill(null);
  const completed = new Set<number>();
  const inflight = new Set<number>();
  const inflightConsumers = new Map<number, string>();
  let disposed = false;
  let hydratedCount = 0;
  let pendingBgFlush = 0;

  // Frame-0 synchronous cache hydration.
  for (let i = 0; i < opts.segments.length; i += 1) {
    const seg = opts.segments[i]!;
    const slice = opts.rows.slice(seg.start, seg.end);
    const cached = opts.peek({ kind: 'diff', rows: slice }, seg.lang, opts.appearance);
    if (cached) {
      for (let j = 0; j < cached.length; j += 1) tokens[seg.start + j] = cached[j] ?? null;
      completed.add(i);
      hydratedCount += 1;
    }
  }

  const initialTokens = hydratedCount > 0 ? tokens.slice() : null;

  const emitUpdate = () => {
    pendingBgFlush = 0;
    if (!disposed) opts.onUpdate(tokens.slice());
  };

  const pump = () => {
    if (disposed) return;
    while (inflight.size < concurrency) {
      const idx = pickNextDiffSegment(opts.segments, completed, inflight, opts.getVisibleRange());
      if (idx === -1) break;
      const seg = opts.segments[idx]!;
      const segConsumer = `${opts.consumer}:${idx}`;
      inflight.add(idx);
      inflightConsumers.set(idx, segConsumer);
      const slice = opts.rows.slice(seg.start, seg.end);
      void opts.request(segConsumer, { kind: 'diff', rows: slice }, seg.lang, opts.appearance).then((part) => {
        inflight.delete(idx);
        inflightConsumers.delete(idx);
        if (disposed) return;
        completed.add(idx);
        let applied = false;
        if (part) {
          for (let j = 0; j < part.length; j += 1) {
            if (part[j]) applied = true;
            tokens[seg.start + j] = part[j] ?? null;
          }
        }
        const remaining = opts.segments.length - completed.size;
        if (applied) {
          const isVisible = segmentViewportDistance(seg, opts.getVisibleRange()) === 0;
          if (isVisible || remaining === 0) {
            emitUpdate();
          } else {
            pendingBgFlush += 1;
            if (pendingBgFlush >= bgBatchSize) emitUpdate();
          }
        } else if (remaining === 0 && pendingBgFlush > 0) {
          emitUpdate();
        }
        pump();
      });
    }
  };

  if (completed.size < opts.segments.length) {
    pump();
  }

  return {
    initialTokens,
    notifyScroll() {
      if (!disposed) pump();
    },
    dispose() {
      disposed = true;
      if (opts.cancel) {
        for (const segConsumer of inflightConsumers.values()) opts.cancel(segConsumer);
      }
      inflight.clear();
      inflightConsumers.clear();
    },
  };
}
