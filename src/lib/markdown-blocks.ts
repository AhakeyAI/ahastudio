// Pure top-level Markdown block splitter for streaming memoization.
// Settled blocks keep stable text and lineOffset so React.memo skips re-parsing them on every streaming frame.

export interface MarkdownBlockSlice {
  text: string;
  /** 0-based line index of this block in the normalized source, so `lineOffset + position.start.line` matches unsplit line numbers. */
  lineOffset: number;
}

const BLANK_LINE_RE = /^[ \t]*$/;
const REF_DEF_RE = /^[ ]{0,3}\[[^\]\n]+\]:/;
const LIST_ITEM_RE = /^[ ]{0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const INDENTED_RE = /^(?: {2,}|\t)/;
const DEEP_INDENTED_RE = /^(?: {4,}|\t)/;
const TOP_LEVEL_FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const LIST_FENCE_OPEN_RE = /^[ ]*(`{3,}|~{3,})(.*)$/;
const TOP_LEVEL_FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const LIST_FENCE_CLOSE_RE = /^[ ]*(`{3,}|~{3,})[ \t]*$/;

/** `linkNativeChatFilePaths` only touches text with path separators, inline code spans, or explicit markdown links. */
const MAY_HAVE_FILE_LINK_RE = /[\\/`]|\]\(/;

export function mayContainWorkspaceFileLink(blockText: string): boolean {
  return MAY_HAVE_FILE_LINK_RE.test(blockText);
}

function matchFenceOpen(
  line: string,
  allowDeepIndent: boolean,
): { char: '`' | '~'; length: number } | null {
  const match = (allowDeepIndent ? LIST_FENCE_OPEN_RE : TOP_LEVEL_FENCE_OPEN_RE).exec(line);
  if (!match) return null;
  const marker = match[1]!;
  const info = match[2] ?? '';
  const char = marker[0] as '`' | '~';
  // CommonMark: backtick fence info strings cannot contain backticks (avoids matching inline ```code```).
  if (char === '`' && info.includes('`')) return null;
  return { char, length: marker.length };
}

function isFenceClose(
  line: string,
  fence: { char: '`' | '~'; length: number },
  allowDeepIndent: boolean,
): boolean {
  const match = (allowDeepIndent ? LIST_FENCE_CLOSE_RE : TOP_LEVEL_FENCE_CLOSE_RE).exec(line);
  if (!match) return false;
  const marker = match[1]!;
  return marker[0] === fence.char && marker.length >= fence.length;
}

/**
 * Splits Markdown into independent top-level blocks safe to render in separate `<Markdown>` instances.
 * Falls back to a single block whenever reference-style link or footnote definitions appear outside
 * fenced code blocks, and never splits inside fenced code blocks, loose lists, or indented code blocks.
 */
export function splitMarkdownBlocks(source: string): MarkdownBlockSlice[] {
  if (!source) return [{ text: '', lineOffset: 0 }];
  const normalized = source.includes('\r') ? source.replace(/\r\n?/g, '\n') : source;
  const lines = normalized.split('\n');

  const blocks: MarkdownBlockSlice[] = [];
  let fence: { char: '`' | '~'; length: number } | null = null;
  let blockStart = 0;
  let blockHasContent = false;
  let blockIsList = false;
  let blockIsIndentedCode = false;
  let sawBlankLine = false;
  let lastNonBlankInBlock = -1;
  let justClosedTopLevelFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (fence !== null) {
      if (isFenceClose(line, fence, blockIsList)) {
        fence = null;
        justClosedTopLevelFence = !blockIsList;
      }
      lastNonBlankInBlock = i;
      continue;
    }

    if (BLANK_LINE_RE.test(line)) {
      if (blockHasContent) {
        sawBlankLine = true;
      }
      continue;
    }

    // Cross-block link/footnote definitions require a single unified AST.
    if (REF_DEF_RE.test(line)) {
      return [{ text: normalized, lineOffset: 0 }];
    }

    if (blockHasContent && (sawBlankLine || justClosedTopLevelFence)) {
      const isListItem = LIST_ITEM_RE.test(line);
      const isContinuation = sawBlankLine
        ? (blockIsList && (INDENTED_RE.test(line) || isListItem)) ||
          (blockIsIndentedCode && DEEP_INDENTED_RE.test(line))
        : false;

      if (!isContinuation) {
        blocks.push({
          text: lines.slice(blockStart, lastNonBlankInBlock + 1).join('\n'),
          lineOffset: blockStart,
        });
        blockStart = i;
        blockHasContent = false;
        blockIsList = false;
        blockIsIndentedCode = false;
        sawBlankLine = false;
        justClosedTopLevelFence = false;
      }
    }

    if (!blockHasContent) {
      blockStart = i;
      blockHasContent = true;
      blockIsList = LIST_ITEM_RE.test(line);
      blockIsIndentedCode = !blockIsList && DEEP_INDENTED_RE.test(line);
    } else {
      sawBlankLine = false;
      if (LIST_ITEM_RE.test(line)) {
        blockIsList = true;
      }
    }

    justClosedTopLevelFence = false;
    lastNonBlankInBlock = i;

    const opened = matchFenceOpen(line, blockIsList);
    if (opened) {
      fence = opened;
    }
  }

  if (!blockHasContent) {
    return blocks.length > 0 ? blocks : [{ text: normalized, lineOffset: 0 }];
  }

  blocks.push({
    text: lines.slice(blockStart).join('\n'),
    lineOffset: blockStart,
  });
  return blocks;
}
