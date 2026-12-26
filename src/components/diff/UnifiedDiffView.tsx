import { memo, useEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { BundledLanguage } from 'shiki/langs';
import { detectCodeLanguage } from '../../lib/code-language';
import type { CodeHighlightAppearance } from '../../lib/code-syntax-highlight';
import {
  cancelCodeHighlight,
  peekCachedCodeHighlight,
  requestCodeHighlight,
  type CodeHighlightTokens,
} from '../../lib/code-syntax-highlight-client';
import {
  startProgressiveDiffHighlight,
  type HighlightableDiffSegment,
  type ProgressiveDiffHighlightRun,
  type RowRange,
} from '../../lib/diff-highlight-queue';
import type { DiffLine } from '../../lib/git-panel-model';
import { DIFF_SIGN, diffFileSegments, diffSizer, isPickableRow, type DiffLineSelection } from '../../lib/unified-diff-model';
import { selectionBounds } from '../../lib/virtual-list';
import { renderLineTokens } from '../SyntaxTokens';
import { useFixedLineWindow } from './useFixedLineWindow';
import './unified-diff.css';

/** Highlighting more files than this in one view is not worth the worker time. */
const MAX_HIGHLIGHT_SEGMENTS = 48;

/**
 * Progressive, viewport-prioritized Shiki tokens per file segment. Cached segments paint on
 * frame 0; visible segments color first without waiting for offscreen files, and scrolling
 * re-prioritizes remaining segments on the fly.
 */
function useDiffHighlight(
  rows: readonly DiffLine[],
  fallbackPath: string | null,
  appearance: CodeHighlightAppearance,
  visibleRange: RowRange | null,
): CodeHighlightTokens {
  const consumer = useId();
  const segments = useMemo<HighlightableDiffSegment[]>(
    () => diffFileSegments(rows, fallbackPath)
      .slice(0, MAX_HIGHLIGHT_SEGMENTS)
      .flatMap((seg) => {
        const lang = seg.path ? detectCodeLanguage(seg.path) : null;
        return lang ? [{ start: seg.start, end: seg.end, lang: lang as BundledLanguage }] : [];
      }),
    [rows, fallbackPath],
  );
  const visibleRangeRef = useRef<RowRange | null>(visibleRange);
  visibleRangeRef.current = visibleRange;

  // Frame-0 synchronous cache hydration avoids monochrome flash on reopen or cached segments.
  const cachedTokens = useMemo<CodeHighlightTokens>(() => {
    if (!segments.length) return null;
    let hits = 0;
    const out: NonNullable<CodeHighlightTokens> = new Array(rows.length).fill(null);
    for (const seg of segments) {
      const cached = peekCachedCodeHighlight(
        { kind: 'diff', rows: rows.slice(seg.start, seg.end) },
        seg.lang,
        appearance,
      );
      if (!cached) continue;
      hits += 1;
      for (let j = 0; j < cached.length; j += 1) out[seg.start + j] = cached[j] ?? null;
    }
    return hits > 0 ? out : null;
  }, [rows, segments, appearance]);

  const [result, setResult] = useState<{ rows: readonly DiffLine[]; appearance: CodeHighlightAppearance; tokens: CodeHighlightTokens } | null>(null);
  const runRef = useRef<ProgressiveDiffHighlightRun | null>(null);

  useEffect(() => {
    if (!segments.length) return;
    const run = startProgressiveDiffHighlight({
      consumer,
      rows,
      segments,
      appearance,
      getVisibleRange: () => visibleRangeRef.current,
      peek: peekCachedCodeHighlight,
      request: requestCodeHighlight,
      cancel: (segConsumer) => cancelCodeHighlight(segConsumer, 'diff'),
      onUpdate: (tokens) => setResult({ rows, appearance, tokens }),
    });
    runRef.current = run;
    return () => {
      run.dispose();
      if (runRef.current === run) runRef.current = null;
    };
  }, [consumer, rows, segments, appearance]);

  const visibleKey = visibleRange ? `${visibleRange.start}:${visibleRange.end}` : '';
  useEffect(() => {
    if (visibleKey) runRef.current?.notifyScroll();
  }, [visibleKey]);

  if (result && result.rows === rows && result.appearance === appearance) {
    return result.tokens;
  }
  return cachedTokens;
}

export interface UnifiedDiffViewProps {
  rows: readonly DiffLine[];
  /** Language source for rows without file headers (a single-file diff). */
  path?: string | null;
  /**
   * `fill` grows into its flex parent and scrolls (review preview, worktree diff); `inline` is a
   * bordered card capped in height (conversation timeline). Both window large diffs.
   */
  layout: 'fill' | 'inline';
  /** Review mode: line numbers pick rows (click / Shift+click). */
  selection?: DiffLineSelection | null;
  onPickLine?: (index: number, extend: boolean) => void;
  /** Rendered inside the scroller above the rows (sticky stats bar). */
  header?: ReactNode;
  footer?: ReactNode;
  /** Syntax theme; callers pass the app appearance (kept a prop so this module has no store import). */
  appearance: CodeHighlightAppearance;
  ariaLabel?: string;
  className?: string;
}

/** The one diff renderer: line numbers, signs, Shiki tokens, hunk separators, and row picking. */
export const UnifiedDiffView = memo(function UnifiedDiffView({
  rows, path = null, layout, selection = null, onPickLine, header, footer, appearance, ariaLabel, className,
}: UnifiedDiffViewProps) {
  const sizer = useMemo(() => diffSizer(rows), [rows]);
  const { lo, hi } = selectionBounds(selection, rows.length);
  const { scrollRef, contentRef, items, pad, windowed } = useFixedLineWindow(rows.length);
  const visibleRange = items.length > 0 ? { start: items[0]!, end: items[items.length - 1]! } : null;
  const tokens = useDiffHighlight(rows, path, appearance, visibleRange);
  const pick = onPickLine
    ? (index: number) => (event: MouseEvent) => {
      event.preventDefault();
      onPickLine(index, event.shiftKey);
    }
    : null;
  const pickTitle = '点击选择行，Shift+点击扩展';

  const renderRow = (index: number) => {
    const row = rows[index]!;
    const rowTokens = tokens?.[index];
    const picked = index >= lo && index <= hi;
    const isHeader = row.kind === 'hunk' || row.kind === 'file' || row.kind === 'meta';
    // Header rows (`diff --git`, `@@`) carry no line numbers, so their gutter picks nothing.
    const lnProps = pick && isPickableRow(row)
      ? { className: 'udiff-ln is-pickable', onMouseDown: pick(index), title: pickTitle }
      : { className: 'udiff-ln' };
    return (
      <div key={index} className={`udiff-row is-${row.kind}${picked ? ' is-picked' : ''}`} role="row">
        <span {...lnProps} aria-hidden>{isHeader ? '' : row.oldLine ?? ''}</span>
        <span {...lnProps} aria-hidden>{isHeader ? '' : row.newLine ?? ''}</span>
        <span className="udiff-sign" aria-hidden>{DIFF_SIGN[row.kind] ?? ''}</span>
        <span className="udiff-text" role="cell">
          {rowTokens?.length && row.text && !isHeader ? renderLineTokens(rowTokens) : row.text || ' '}
        </span>
      </div>
    );
  };

  return (
    <div
      ref={scrollRef}
      className={`udiff is-${layout} scrollbar-editor${className ? ` ${className}` : ''}`}
      data-picking={pick ? 'true' : undefined}
      data-windowed={windowed || undefined}
    >
      {header}
      <div className="udiff-table" role="table" aria-label={ariaLabel ?? (path ? `${path} 的差异` : '差异')} ref={contentRef} data-virtual-count={rows.length}>
        <div className="udiff-row udiff-sizer" aria-hidden>
          <span className="udiff-ln">{sizer.oldLine || ''}</span>
          <span className="udiff-ln">{sizer.newLine || ''}</span>
          <span className="udiff-sign">+</span>
          <span className="udiff-text">{sizer.text}</span>
        </div>
        {pad.top > 0 && <div className="udiff-spacer" style={{ height: pad.top }} aria-hidden><span /></div>}
        {items.map(renderRow)}
        {pad.bottom > 0 && <div className="udiff-spacer" style={{ height: pad.bottom }} aria-hidden><span /></div>}
      </div>
      {footer}
    </div>
  );
});
