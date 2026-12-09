// Pure display model behind UnifiedDiffView: the right-panel review preview, the inline diff
// cards in conversations, and a Swarm / Workstream member's worktree diff all render rows from here.

import { parseUnifiedDiff, type DiffLine } from './git-panel-model';

export type DiffChangeKind = 'add' | 'delete' | 'update';

/** Fixed row height of every diff / code line (`white-space: pre`, never wraps). */
export const DIFF_LINE_HEIGHT = 18;
/** Below this many rows every row stays mounted; above it the view windows its rows. */
export const DIFF_VIRTUALIZE_MIN = 400;

export interface DiffLineSelection {
  anchor: number;
  focus: number;
}

/** Providers send whole-file text for adds and deletes; present it as one hunk of that kind. */
export function rowsFromRawContent(content: string, change: DiffChangeKind): DiffLine[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map((text, i) =>
    change === 'add'
      ? { kind: 'add', text, oldLine: null, newLine: i + 1 }
      : change === 'delete'
        ? { kind: 'del', text, oldLine: i + 1, newLine: null }
        : { kind: 'context', text, oldLine: i + 1, newLine: i + 1 });
}

/** `diff --git a/x b/y` → `y`; null for any other header line. */
export function filePathFromDiffHeader(text: string): string | null {
  const match = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(text);
  if (match) return match[2] ?? match[1] ?? null;
  const cc = /^diff --(?:cc|combined) (.+)$/.exec(text);
  return cc?.[1] ?? null;
}

export interface DiffDisplayOptions {
  /** What a non-unified payload is (whole-file text from a provider); defaults to `update`. */
  change?: DiffChangeKind;
  /**
   * `drop` removes git headers (single-file cards); `compact` keeps one row per file showing its
   * path and drops the `index` / `---` / `+++` meta (multi-file worktree diffs); `keep` shows all.
   */
  headers?: 'drop' | 'compact' | 'keep';
  maxRows?: number;
}

export interface DiffDisplayRows {
  rows: DiffLine[];
  /** Rows before `maxRows` cut the list. */
  total: number;
  /** The payload had no hunks and was shown as raw whole-file text. */
  raw: boolean;
}

/**
 * Rows to show for a diff payload. Unified diffs keep their hunks; anything without a hunk header
 * (whole-file text from a provider) degrades to a single add / delete / context run.
 */
export function diffDisplayRows(diff: string, options: DiffDisplayOptions = {}): DiffDisplayRows {
  const parsed = parseUnifiedDiff(diff);
  const hasHunk = parsed.some((row) => row.kind === 'hunk');
  let body: DiffLine[];
  if (!hasHunk) {
    body = diff.trim() ? rowsFromRawContent(diff, options.change ?? 'update') : [];
  } else if (options.headers === 'keep') {
    body = parsed;
  } else if (options.headers === 'compact') {
    body = parsed.flatMap((row): DiffLine[] => {
      if (row.kind === 'meta') return [];
      if (row.kind !== 'file') return [row];
      return [{ ...row, text: filePathFromDiffHeader(row.text) ?? row.text }];
    });
  } else {
    body = parsed.filter((row) => row.kind !== 'file' && row.kind !== 'meta');
  }
  const max = options.maxRows ?? Number.POSITIVE_INFINITY;
  return { rows: body.length > max ? body.slice(0, max) : body, total: body.length, raw: !hasHunk };
}

/**
 * A brand-new file reads as plain numbered lines: when every content row is an addition, the
 * `@@ -0,0 +1,N @@` banner rows carry no information and are dropped.
 */
export function dropPureAddHunkRows(rows: readonly DiffLine[]): DiffLine[] {
  const content = rows.filter((row) => row.kind !== 'hunk' && row.kind !== 'note');
  if (content.length === 0 || !content.every((row) => row.kind === 'add')) return [...rows];
  return rows.filter((row) => row.kind !== 'hunk');
}

export interface DiffFileSegment {
  /** First row of the segment (its file header row when there is one). */
  start: number;
  /** One past the last row. */
  end: number;
  path: string | null;
}

/**
 * Splits rows at their file header rows so each file is highlighted with its own language.
 * Rows before the first header (or with no headers at all) form one segment with `fallbackPath`.
 */
export function diffFileSegments(rows: readonly DiffLine[], fallbackPath: string | null = null): DiffFileSegment[] {
  const segments: DiffFileSegment[] = [];
  let current: DiffFileSegment | null = null;
  rows.forEach((row, index) => {
    if (row.kind === 'file') {
      if (current) segments.push({ ...current, end: index });
      current = { start: index, end: index + 1, path: filePathFromDiffHeader(row.text) ?? (row.text || null) };
      return;
    }
    if (!current) current = { start: index, end: index + 1, path: fallbackPath };
  });
  if (current) segments.push({ ...(current as DiffFileSegment), end: rows.length });
  return segments;
}

/** The widest row text and the largest line numbers, so windowed rows keep the full width. */
export function diffSizer(rows: readonly DiffLine[]): { text: string; oldLine: number; newLine: number } {
  let text = '';
  let cells = -1;
  let oldLine = 0;
  let newLine = 0;
  for (const row of rows) {
    if (row.oldLine && row.oldLine > oldLine) oldLine = row.oldLine;
    if (row.newLine && row.newLine > newLine) newLine = row.newLine;
    const width = row.text.replace(/\t/g, '    ').length;
    if (width > cells) {
      cells = width;
      text = row.text;
    }
  }
  return { text, oldLine, newLine };
}

/** Click picks one row (clicking it again clears), Shift+click extends from the anchor. */
export function nextLineSelection(prev: DiffLineSelection | null, index: number, extend: boolean): DiffLineSelection | null {
  if (index < 0) return prev;
  if (extend && prev) return { anchor: prev.anchor, focus: index };
  if (prev && prev.anchor === index && prev.focus === index) return null;
  return { anchor: index, focus: index };
}

/** Rows that can be picked for a prompt: code rows and notes, never headers. */
export function isPickableRow(row: DiffLine | undefined): boolean {
  return Boolean(row && (row.kind === 'add' || row.kind === 'del' || row.kind === 'context'));
}

export const DIFF_SIGN: Partial<Record<DiffLine['kind'], string>> = { add: '+', del: '-' };
