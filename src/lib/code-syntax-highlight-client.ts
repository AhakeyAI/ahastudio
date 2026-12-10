import type { BundledLanguage } from 'shiki/langs';
import type {
  CodeHighlightAppearance,
  DiffHighlightRow,
  SyntaxToken,
} from './code-syntax-highlight';

export type CodeHighlightTokens = Array<SyntaxToken[] | null> | null;

export type CodeHighlightSource =
  | { kind: 'code'; lines: readonly string[] }
  | { kind: 'diff'; rows: readonly DiffHighlightRow[] };

export interface CodeHighlightWorkerRequest {
  id: number;
  consumer: string;
  lang: BundledLanguage;
  appearance: CodeHighlightAppearance;
  source: CodeHighlightSource;
}

interface CodeHighlightWorkerResponse {
  id: number;
  tokens: CodeHighlightTokens;
}

export const HIGHLIGHT_CACHE_MAX_ENTRIES = 128;
export const HIGHLIGHT_CACHE_MAX_CHARS = 1_500_000;

interface HighlightCacheEntry {
  tokens: NonNullable<CodeHighlightTokens>;
  chars: number;
}

/** Dual 32-bit FNV-1a fingerprint + structural counts to keep cache keys compact and collision-resistant. */
function hashSource(source: CodeHighlightSource): { fingerprint: string; chars: number } {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let chars = 0;

  const mix = (str: string) => {
    chars += str.length;
    for (let i = 0; i < str.length; i += 1) {
      const c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= c + i;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    h1 ^= 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= 0xfe;
    h2 = Math.imul(h2, 0x85ebca6b);
  };

  if (source.kind === 'code') {
    for (const line of source.lines) mix(line);
    return {
      fingerprint: `code:${source.lines.length}:${chars}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`,
      chars,
    };
  }
  for (const row of source.rows) {
    mix(row.kind);
    mix(row.text);
  }
  return {
    fingerprint: `diff:${source.rows.length}:${chars}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`,
    chars,
  };
}

export function createCodeHighlightCache(
  maxEntries = HIGHLIGHT_CACHE_MAX_ENTRIES,
  maxChars = HIGHLIGHT_CACHE_MAX_CHARS,
) {
  const entries = new Map<string, HighlightCacheEntry>();
  let totalChars = 0;

  const keyOf = (source: CodeHighlightSource, lang: BundledLanguage, appearance: CodeHighlightAppearance) => {
    const { fingerprint, chars } = hashSource(source);
    return { key: `${appearance}\0${lang}\0${fingerprint}`, chars };
  };

  const evictOldest = () => {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) return false;
    const entry = entries.get(oldest)!;
    entries.delete(oldest);
    totalChars -= entry.chars;
    return true;
  };

  return {
    get(
      source: CodeHighlightSource,
      lang: BundledLanguage,
      appearance: CodeHighlightAppearance,
    ): NonNullable<CodeHighlightTokens> | undefined {
      const { key } = keyOf(source, lang, appearance);
      const entry = entries.get(key);
      if (!entry) return undefined;
      // Bump LRU recency.
      entries.delete(key);
      entries.set(key, entry);
      return entry.tokens;
    },
    set(
      source: CodeHighlightSource,
      lang: BundledLanguage,
      appearance: CodeHighlightAppearance,
      tokens: NonNullable<CodeHighlightTokens>,
    ): void {
      const { key, chars } = keyOf(source, lang, appearance);
      if (chars > maxChars) return;
      const existing = entries.get(key);
      if (existing) {
        totalChars -= existing.chars;
        entries.delete(key);
      }
      while ((entries.size >= maxEntries || totalChars + chars > maxChars) && entries.size > 0) {
        if (!evictOldest()) break;
      }
      entries.set(key, { tokens, chars });
      totalChars += chars;
    },
    clear(): void {
      entries.clear();
      totalChars = 0;
    },
    stats(): { entries: number; totalChars: number } {
      return { entries: entries.size, totalChars };
    },
  };
}

const highlightCache = createCodeHighlightCache();

let worker: Worker | null = null;
let nextRequestId = 1;
const pending = new Map<number, (tokens: CodeHighlightTokens) => void>();

function getWorker(): Worker {
  if (worker) return worker;
  const next = new Worker(new URL('./code-syntax-highlight.worker.ts', import.meta.url), {
    type: 'module',
  });
  next.onmessage = (event: MessageEvent<CodeHighlightWorkerResponse>) => {
    const resolve = pending.get(event.data.id);
    if (!resolve) return;
    pending.delete(event.data.id);
    resolve(event.data.tokens);
  };
  next.onerror = () => {
    if (worker !== next) return;
    next.terminate();
    worker = null;
    for (const resolve of pending.values()) resolve(null);
    pending.clear();
  };
  worker = next;
  return next;
}

/** Synchronous cache lookup so remounted or repeated code blocks render highlighted on frame 0 without flashing. */
export function peekCachedCodeHighlight(
  source: CodeHighlightSource,
  lang: BundledLanguage,
  appearance: CodeHighlightAppearance,
): NonNullable<CodeHighlightTokens> | undefined {
  return highlightCache.get(source, lang, appearance);
}

export function clearCodeHighlightCache(): void {
  highlightCache.clear();
}

export function requestCodeHighlight(
  consumer: string,
  source: CodeHighlightSource,
  lang: BundledLanguage,
  appearance: CodeHighlightAppearance,
): Promise<CodeHighlightTokens> {
  const cached = highlightCache.get(source, lang, appearance);
  if (cached) return Promise.resolve(cached);
  return new Promise((resolve) => {
    const id = nextRequestId++;
    pending.set(id, (tokens) => {
      if (tokens) {
        highlightCache.set(source, lang, appearance, tokens);
      }
      resolve(tokens);
    });
    try {
      getWorker().postMessage({ id, consumer, source, lang, appearance });
    } catch {
      pending.delete(id);
      resolve(null);
    }
  });
}
