import type { CSSProperties, ReactNode } from 'react';
import type { SyntaxToken } from '../lib/code-syntax-highlight';

const MAX_CACHED_TOKEN_STYLES = 256;
const ITALIC_ONLY_STYLE: CSSProperties = Object.freeze({ fontStyle: 'italic' });
const colorStyleCache = new Map<string, CSSProperties>();
const italicColorStyleCache = new Map<string, CSSProperties>();

/** Reuse frozen CSSProperties objects per theme color to avoid allocating thousands of objects per render. */
function tokenStyle(color: string | undefined, italic: boolean | undefined): CSSProperties | undefined {
  if (!color && !italic) return undefined;
  if (!color) return ITALIC_ONLY_STYLE;
  const cache = italic ? italicColorStyleCache : colorStyleCache;
  let style = cache.get(color);
  if (!style) {
    style = Object.freeze(italic ? { color, fontStyle: 'italic' } : { color });
    if (cache.size >= MAX_CACHED_TOKEN_STYLES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(color, style);
  }
  return style;
}

export function renderLineTokens(tokens: readonly SyntaxToken[]): ReactNode {
  if (tokens.length === 0) return null;
  return tokens.map((tok, i) => {
    const style = tokenStyle(tok.color, tok.italic);
    return style ? (
      <span key={i} style={style}>
        {tok.text}
      </span>
    ) : (
      tok.text
    );
  });
}
