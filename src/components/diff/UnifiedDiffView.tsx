import { memo, useEffect, useId, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import type { BundledLanguage } from 'shiki/langs';
import { detectCodeLanguage } from '../../lib/code-language';
import type { CodeHighlightAppearance } from '../../lib/code-syntax-highlight';
import { requestCodeHighlight, type CodeHighlightTokens } from '../../lib/code-syntax-highlight-client';
import type { DiffLine } from '../../lib/git-panel-model';
import { DIFF_SIGN, diffFileSegments, diffSizer, isPickableRow, type DiffLineSelection } from '../../lib/unified-diff-model';
import { selectionBounds } from '../../lib/virtual-list';
import { renderLineTokens } from '../SyntaxTokens';
import { useFixedLineWindow } from './useFixedLineWindow';
import './unified-diff.css';

/** Highlighting more files than this in one view is not worth the worker time. */
const MAX_HIGHLIGHT_SEGMENTS = 48;

/**
 * Shiki tokens for every row. Rows are split at file headers, so a multi-file worktree diff colours
 * each file with its own grammar; a single-file diff uses `fallbackPath`.
 */
function useDiffHighlight(rows: readonly DiffLine[], fallbackPath: string | null, appearance: CodeHighlightAppearance): CodeHighlightTokens {
  const consumer = useId();
  const segments = useMemo(
    () => diffFileSegments(rows, fallbackPath)
      .slice(0, MAX_HIGHLIGHT_SEGMENTS)
      .flatMap((seg) => {
        const lang = seg.path ? detectCodeLanguage(seg.path) : null;
        return lang ? [{ ...seg, lang }] : [];
      }),
    [rows, fallbackPath],
  );
  const [result, setResult] = useState<{ rows: readonly DiffLine[]; appearance: CodeHighlightAppearance; tokens: CodeHighlightTokens } | null>(null);
  useEffect(() => {
    if (!segments.length) return;
    let cancelled = false;
    void Promise.all(segments.map((seg, i) => requestCodeHighlight(
      `${consumer}:${i}`,
      { kind: 'diff', rows: rows.slice(seg.start, seg.end) },
      seg.lang as BundledLanguage,
      appearance,
    ))).then((parts) => {
      if (cancelled) return;
      const tokens: NonNullable<CodeHighlightTokens> = new Array(rows.length).fill(null);
      parts.forEach((part, i) => part?.forEach((line, j) => { tokens[segments[i]!.start + j] = line; }));
      setResult({ rows, appearance, tokens });
    });
    return () => {
      cancelled = true;
    };
  }, [consumer, rows, segments, appearance]);
  return result && result.rows === rows && result.appearance === appearance ? result.tokens : null;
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
  const tokens = useDiffHighlight(rows, path, appearance);
  const sizer = useMemo(() => diffSizer(rows), [rows]);
  const { lo, hi } = selectionBounds(selection, rows.length);
  const { scrollRef, contentRef, items, pad, windowed } = useFixedLineWindow(rows.length);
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
