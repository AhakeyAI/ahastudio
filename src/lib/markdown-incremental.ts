// Incremental streaming Markdown parser plugin for react-markdown / remark.
// Top-level fenced code prefix caching ported from T3 Code apps/web/src/markdown-incremental.ts
// (MIT License, Copyright (c) 2026 T3 Tools Inc.; see THIRD_PARTY_NOTICES.md), extended with
// settled loose-list item prefix caching so long streaming lists stay O(tail) instead of O(N^2).

export interface MdastPoint {
  line: number;
  column: number;
  offset?: number;
}

export interface MdastPosition {
  start: MdastPoint;
  end: MdastPoint;
}

export interface MdastNode {
  type: string;
  position?: MdastPosition;
  children?: MdastNode[];
  ordered?: boolean | null;
  start?: number | null;
  spread?: boolean | null;
  [key: string]: unknown;
}

export interface MdastRoot extends MdastNode {
  type: 'root';
  children: MdastNode[];
}

export type RemarkParser = (source: string, file?: unknown) => MdastRoot;

interface TopLevelPrefix {
  kind: 'top-level';
  source: string;
  offset: number;
  line: number;
  rootStart?: MdastPoint;
  children: MdastNode[];
}

interface LooseListPrefix {
  kind: 'loose-list';
  source: string;
  offset: number;
  line: number;
  rootStart?: MdastPoint;
  precedingChildren: MdastNode[];
  listOrdered: boolean;
  listStart: number | null;
  listMarker: string;
  listPositionStart?: MdastPoint;
  listItems: MdastNode[];
}

type CachedPrefix = TopLevelPrefix | LooseListPrefix;

const ORDERED_MARKER_RE = /^([ ]{0,3})\d{1,9}([.)])(?:[ \t]|$)/;
const UNORDERED_MARKER_RE = /^([ ]{0,3})([-+*])(?:[ \t]|$)/;
const BLANK_GAP_RE = /^\n(?:[ \t]*\n)+$/;
const TOP_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/;
const AFTER_FENCE_BLANK_RE = /^\n[ \t]*\n/;

function cloneAst<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => cloneAst(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = cloneAst(entry);
  }
  return out as T;
}

function hasDefinitions(node: MdastNode): boolean {
  return (
    node.type === 'definition' ||
    node.type === 'footnoteDefinition' ||
    (Array.isArray(node.children) && node.children.some((child) => hasDefinitions(child)))
  );
}

function shiftPositions(node: MdastNode, offset: number, lineDelta: number): void {
  if (node.position) {
    for (const point of [node.position.start, node.position.end]) {
      if (point.offset !== undefined) point.offset += offset;
      point.line += lineDelta;
    }
  }
  if (node.children) {
    for (const child of node.children) shiftPositions(child, offset, lineDelta);
  }
}

function lineStartOffsetOf(point: MdastPoint): number | null {
  if (point.offset === undefined) return null;
  const start = point.offset - (point.column - 1);
  return start >= 0 ? start : null;
}

function listMarkerSignature(line: string, ordered: boolean): string | null {
  const match = (ordered ? ORDERED_MARKER_RE : UNORDERED_MARKER_RE).exec(line);
  if (!match) return null;
  return match[2] ?? null;
}

function lineAt(source: string, lineStartOffset: number): string {
  const nl = source.indexOf('\n', lineStartOffset);
  return nl === -1 ? source.slice(lineStartOffset) : source.slice(lineStartOffset, nl);
}

function findTopLevelFencePrefix(
  source: string,
  root: MdastRoot,
  minOffset: number,
): TopLevelPrefix | null {
  for (let index = root.children.length - 1; index >= 0; index -= 1) {
    const node = root.children[index];
    if (node?.type !== 'code') continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    if (end <= minOffset) break;
    const value = source.slice(start, end);
    const opening = TOP_FENCE_OPEN_RE.exec(value)?.[1];
    if (!opening) continue;
    const lastLine = value.slice(value.lastIndexOf('\n') + 1);
    const closing = new RegExp(`^ {0,3}${opening[0]}{${opening.length},}[ \\t]*$`);
    const separator = AFTER_FENCE_BLANK_RE.exec(source.slice(end))?.[0];
    if (!closing.test(lastLine) || !separator) continue;
    const offset = end + separator.length;
    if (offset <= minOffset || offset >= source.length) continue;
    return {
      kind: 'top-level',
      source: source.slice(0, offset),
      offset,
      line: node.position!.end.line + 2,
      rootStart: root.position ? cloneAst(root.position.start) : undefined,
      children: cloneAst(root.children.slice(0, index + 1)),
    };
  }
  return null;
}

function findLooseListPrefix(
  source: string,
  root: MdastRoot,
  minOffset: number,
): LooseListPrefix | null {
  const last = root.children[root.children.length - 1];
  if (!last || last.type !== 'list' || last.spread !== true) return null;
  const items = last.children;
  if (!items || items.length < 2 || !last.position) return null;
  const splitIndex = items.length - 1;
  const prevItem = items[splitIndex - 1];
  const tailItem = items[splitIndex];
  const prevEnd = prevItem?.position?.end.offset;
  if (prevEnd === undefined || !tailItem?.position) return null;
  const listLineStart = lineStartOffsetOf(last.position.start);
  const tailLineStart = lineStartOffsetOf(tailItem.position.start);
  if (listLineStart === null || tailLineStart === null || tailLineStart <= minOffset) return null;
  if (prevEnd > tailLineStart) return null;
  // Require at least one blank line strictly separating the settled item from the tail item.
  const gap = source.slice(prevEnd, tailLineStart);
  if (!BLANK_GAP_RE.test(gap)) return null;
  const ordered = Boolean(last.ordered);
  const firstMarker = listMarkerSignature(lineAt(source, listLineStart), ordered);
  const tailMarker = listMarkerSignature(lineAt(source, tailLineStart), ordered);
  if (!firstMarker || firstMarker !== tailMarker) return null;
  return {
    kind: 'loose-list',
    source: source.slice(0, tailLineStart),
    offset: tailLineStart,
    line: tailItem.position.start.line,
    rootStart: root.position ? cloneAst(root.position.start) : undefined,
    precedingChildren: cloneAst(root.children.slice(0, -1)),
    listOrdered: ordered,
    listStart: last.start ?? null,
    listMarker: firstMarker,
    listPositionStart: cloneAst(last.position.start),
    listItems: cloneAst(items.slice(0, splitIndex)),
  };
}

export interface IncrementalMarkdownStats {
  fullParses: number;
  incrementalParses: number;
  cachedOffset: number;
}

export interface IncrementalMarkdownController {
  plugin: () => void;
  clear: () => void;
  stats: () => IncrementalMarkdownStats;
}

/**
 * Wraps a remark parser with prefix AST caching for a single live streaming `<Markdown>` block.
 * Safe under any CommonMark / GFM input: falls back to a full parse on CRLF, BOM, link/footnote
 * definitions, non-prefix edits, or marker mismatches.
 */
export function createIncrementalMarkdownController(): IncrementalMarkdownController {
  let cached: CachedPrefix | undefined;
  let fullParses = 0;
  let incrementalParses = 0;

  const parseWithCache = (parse: RemarkParser, source: string, file?: unknown): MdastRoot => {
    if (source.includes('\r') || source.includes('\uFEFF')) {
      cached = undefined;
      fullParses += 1;
      return parse(source, file);
    }

    const prefix = cached && source.startsWith(cached.source) ? cached : undefined;
    let root: MdastRoot | undefined;

    if (prefix) {
      const tailSource = source.slice(prefix.offset);
      const tailRoot = parse(tailSource, file);
      if (!hasDefinitions(tailRoot)) {
        if (prefix.kind === 'top-level') {
          shiftPositions(tailRoot, prefix.offset, prefix.line - 1);
          if (tailRoot.position && prefix.rootStart) {
            tailRoot.position.start = cloneAst(prefix.rootStart);
          }
          tailRoot.children.unshift(...cloneAst(prefix.children));
          root = tailRoot;
          incrementalParses += 1;
        } else {
          const firstTail = tailRoot.children[0];
          const tailMarker = firstTail?.type === 'list'
            ? listMarkerSignature(lineAt(tailSource, 0), prefix.listOrdered)
            : null;
          if (
            firstTail &&
            firstTail.type === 'list' &&
            Boolean(firstTail.ordered) === prefix.listOrdered &&
            tailMarker === prefix.listMarker &&
            Array.isArray(firstTail.children)
          ) {
            shiftPositions(tailRoot, prefix.offset, prefix.line - 1);
            firstTail.start = prefix.listStart;
            firstTail.spread = true;
            if (firstTail.position && prefix.listPositionStart) {
              firstTail.position.start = cloneAst(prefix.listPositionStart);
            }
            firstTail.children.unshift(...cloneAst(prefix.listItems));
            if (prefix.precedingChildren.length > 0) {
              tailRoot.children.unshift(...cloneAst(prefix.precedingChildren));
            }
            if (tailRoot.position && prefix.rootStart) {
              tailRoot.position.start = cloneAst(prefix.rootStart);
            }
            root = tailRoot;
            incrementalParses += 1;
          }
        }
      }
    }

    if (!root) {
      root = parse(source, file);
      fullParses += 1;
      if (hasDefinitions(root)) {
        cached = undefined;
        return root;
      }
    }

    const minOffset = prefix?.offset ?? 0;
    const fenceCandidate = findTopLevelFencePrefix(source, root, minOffset);
    const listCandidate = findLooseListPrefix(source, root, minOffset);
    const nextCache =
      fenceCandidate && listCandidate
        ? (fenceCandidate.offset >= listCandidate.offset ? fenceCandidate : listCandidate)
        : (fenceCandidate ?? listCandidate);
    if (nextCache) {
      cached = nextCache;
    }

    return root;
  };

  function plugin(this: { parser?: RemarkParser }): void {
    const original = this.parser;
    if (!original) return;
    // react-markdown may invoke parser a second time on recovery text; only the primary document parse uses cache.
    let documentParsed = false;
    this.parser = (source: string, file?: unknown) => {
      if (documentParsed) return original(source, file);
      documentParsed = true;
      return parseWithCache(original, source, file);
    };
  }

  return {
    plugin,
    clear() {
      cached = undefined;
    },
    stats: () => ({ fullParses, incrementalParses, cachedOffset: cached?.offset ?? 0 }),
  };
}
