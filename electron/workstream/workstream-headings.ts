/**
 * Markdown heading anchors for `document://<path>#<slug>` targets. The slug rule mirrors the
 * renderer's `slugifyHeading` (src/lib/workstream-panel-model.ts) and repeats get `-2`, `-3`, so a
 * slug the host returns is the one the Docs tab scrolls to; tests/workstream-ui-models.test.mjs
 * checks both sides against the same fixtures.
 */

export interface MarkdownHeading {
  level: number;
  /** Heading text as rendered (link / image / code markup removed). */
  text: string;
  /** Unique anchor within the document ('' when the text has no letters or digits). */
  slug: string;
}

export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** First occurrence keeps its slug; later ones get `-2`, `-3`, … skipping any slug already taken. */
export function dedupeHeadingSlugs(slugs: readonly string[]): string[] {
  const counts = new Map<string, number>();
  const used = new Set<string>();
  return slugs.map((slug) => {
    if (!slug) return '';
    let n = counts.get(slug) ?? 0;
    let out = n === 0 ? slug : `${slug}-${n + 1}`;
    while (used.has(out)) {
      n += 1;
      out = `${slug}-${n + 1}`;
    }
    counts.set(slug, n + 1);
    used.add(out);
    return out;
  });
}

/** Inline Markdown to the text a renderer shows: images and links keep their label, code its content. */
export function headingPlainText(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const ATX_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const BLOCK_START_RE = /^ {0,3}(?:[>|]|[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}(?:[ \t]|$)|(?:`{3,}|~{3,}))/;

/** ATX and setext headings outside fenced and indented code, in document order. */
export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const found: Array<{ level: number; text: string }> = [];
  let fence: { char: string; length: number } | null = null;
  let paragraph: string[] = [];
  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1]![0] === fence.char && fenceMatch[1]!.length >= fence.length && !line.trim().slice(fenceMatch[1]!.length).trim()) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
      paragraph = [];
      continue;
    }
    if (!line.trim()) { paragraph = []; continue; }
    if (/^(?: {4}|\t)/.test(line) && paragraph.length === 0) continue;
    const atx = ATX_RE.exec(line);
    if (atx) {
      const content = (atx[2] ?? '').replace(/(?:^|[ \t]+)#+$/, '');
      found.push({ level: atx[1]!.length, text: headingPlainText(content) });
      paragraph = [];
      continue;
    }
    const setext = SETEXT_RE.exec(line);
    if (setext && paragraph.length > 0) {
      found.push({ level: setext[1]![0] === '=' ? 1 : 2, text: headingPlainText(paragraph.join(' ')) });
      paragraph = [];
      continue;
    }
    if (paragraph.length === 0 && BLOCK_START_RE.test(line)) continue;
    if (/^ {0,3}(?:[-*_][ \t]*){3,}$/.test(line)) { paragraph = []; continue; }
    paragraph.push(line.trim());
  }
  const slugs = dedupeHeadingSlugs(found.map((h) => slugifyHeading(h.text)));
  return found.map((h, i) => ({ level: h.level, text: h.text, slug: slugs[i]! }));
}

/**
 * Finds the heading a `#fragment` names: the exact (deduplicated) slug first, then the first heading
 * whose own slug equals the fragment's slug (a fragment typed from the heading text).
 */
export function findHeading(headings: readonly MarkdownHeading[], fragment: string): MarkdownHeading | null {
  const raw = fragment.trim();
  if (!raw) return null;
  const exact = headings.find((h) => h.slug && h.slug === raw.toLowerCase());
  if (exact) return exact;
  const wanted = slugifyHeading(raw);
  if (!wanted) return null;
  return headings.find((h) => h.slug === wanted) ?? headings.find((h) => slugifyHeading(h.text) === wanted) ?? null;
}

/** Parses `document://<path>[#<heading>]`; the path and heading are percent-decoded when valid. */
export function parseDocumentTarget(target: string): { path: string; heading: string | null } | null {
  const match = /^document:\/\/(.+)$/i.exec(target.trim());
  if (!match) return null;
  const rest = match[1]!;
  const hash = rest.indexOf('#');
  const decode = (value: string) => {
    try { return decodeURIComponent(value); } catch { return value; }
  };
  const path = decode(hash >= 0 ? rest.slice(0, hash) : rest).replace(/^\/+/, '');
  const heading = hash >= 0 ? decode(rest.slice(hash + 1)) : null;
  if (!path) return null;
  return { path, heading: heading ? heading : null };
}
