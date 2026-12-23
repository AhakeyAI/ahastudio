// Shiki syntax highlight client with dual worker lanes ('code' vs 'diff') and idle worker
// termination to reclaim Oniguruma WASM memory (idle TTL pattern adapted from T3 Code
// apps/web/src/components/DiffWorkerPoolProvider.tsx, MIT, Copyright (c) 2026 T3 Tools Inc.).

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

export type CodeHighlightLane = 'code' | 'diff';

export interface CodeHighlightWorkerRequest {
  type?: 'highlight';
  id: number;
  consumer: string;
  lang: BundledLanguage;
  appearance: CodeHighlightAppearance;
  source: CodeHighlightSource;
}

export interface CodeHighlightWorkerCancel {
  type: 'cancel';
  consumer: string;
}

export type CodeHighlightWorkerMessage = CodeHighlightWorkerRequest | CodeHighlightWorkerCancel;

export interface CodeHighlightWorkerResponse {
  id: number;
  tokens: CodeHighlightTokens;
}

export const HIGHLIGHT_CACHE_MAX_ENTRIES = 128;
export const HIGHLIGHT_CACHE_MAX_CHARS = 1_500_000;
/** Terminate an idle Shiki + Oniguruma WASM worker after 60s; main-thread token LRU stays warm. */
export const HIGHLIGHT_WORKER_IDLE_TTL_MS = 60_000;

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

export interface HighlightWorkerLike {
  onmessage: ((event: MessageEvent<CodeHighlightWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage: (message: CodeHighlightWorkerMessage) => void;
  terminate: () => void;
}

export interface HighlightClientDeps {
  createWorker?: (lane: CodeHighlightLane) => HighlightWorkerLike;
  idleTtlMs?: number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  maxEntries?: number;
  maxChars?: number;
}

interface WorkerLaneState {
  worker: HighlightWorkerLike | null;
  pending: Map<number, (tokens: CodeHighlightTokens) => void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  spawns: number;
  terminations: number;
}

function defaultCreateWorker(): HighlightWorkerLike {
  return new Worker(new URL('./code-syntax-highlight.worker.ts', import.meta.url), {
    type: 'module',
  });
}

export function createCodeHighlightClient(deps: HighlightClientDeps = {}) {
  const createWorker = deps.createWorker ?? defaultCreateWorker;
  const idleTtlMs = deps.idleTtlMs ?? HIGHLIGHT_WORKER_IDLE_TTL_MS;
  const setT = deps.setTimeoutFn ?? setTimeout;
  const clearT = deps.clearTimeoutFn ?? clearTimeout;
  const cache = createCodeHighlightCache(deps.maxEntries, deps.maxChars);

  let nextRequestId = 1;
  const lanes: Record<CodeHighlightLane, WorkerLaneState> = {
    code: { worker: null, pending: new Map(), idleTimer: null, spawns: 0, terminations: 0 },
    diff: { worker: null, pending: new Map(), idleTimer: null, spawns: 0, terminations: 0 },
  };

  const clearIdleTimer = (state: WorkerLaneState) => {
    if (state.idleTimer !== null) {
      clearT(state.idleTimer);
      state.idleTimer = null;
    }
  };

  const terminateLane = (state: WorkerLaneState) => {
    clearIdleTimer(state);
    if (!state.worker) return;
    const old = state.worker;
    state.worker = null;
    state.terminations += 1;
    old.onmessage = null;
    old.onerror = null;
    old.terminate();
  };

  const scheduleIdleTermination = (state: WorkerLaneState) => {
    clearIdleTimer(state);
    if (!state.worker || state.pending.size > 0 || idleTtlMs <= 0) return;
    state.idleTimer = setT(() => {
      state.idleTimer = null;
      if (state.pending.size === 0) terminateLane(state);
    }, idleTtlMs);
  };

  const getLaneWorker = (lane: CodeHighlightLane): HighlightWorkerLike => {
    const state = lanes[lane];
    clearIdleTimer(state);
    if (state.worker) return state.worker;
    const next = createWorker(lane);
    state.spawns += 1;
    next.onmessage = (event: MessageEvent<CodeHighlightWorkerResponse>) => {
      const resolve = state.pending.get(event.data.id);
      if (!resolve) return;
      state.pending.delete(event.data.id);
      resolve(event.data.tokens);
      if (state.pending.size === 0) scheduleIdleTermination(state);
    };
    next.onerror = () => {
      if (state.worker !== next) return;
      terminateLane(state);
      const inflight = [...state.pending.values()];
      state.pending.clear();
      for (const resolve of inflight) resolve(null);
    };
    state.worker = next;
    return next;
  };

  return {
    peek(
      source: CodeHighlightSource,
      lang: BundledLanguage,
      appearance: CodeHighlightAppearance,
    ): NonNullable<CodeHighlightTokens> | undefined {
      return cache.get(source, lang, appearance);
    },

    clearCache(): void {
      cache.clear();
    },

    cacheStats() {
      return cache.stats();
    },

    request(
      consumer: string,
      source: CodeHighlightSource,
      lang: BundledLanguage,
      appearance: CodeHighlightAppearance,
      lane: CodeHighlightLane = source.kind,
    ): Promise<CodeHighlightTokens> {
      const cached = cache.get(source, lang, appearance);
      if (cached) return Promise.resolve(cached);
      const state = lanes[lane];
      return new Promise((resolve) => {
        const id = nextRequestId++;
        state.pending.set(id, (tokens) => {
          if (tokens) cache.set(source, lang, appearance, tokens);
          resolve(tokens);
        });
        try {
          getLaneWorker(lane).postMessage({ type: 'highlight', id, consumer, source, lang, appearance });
        } catch {
          state.pending.delete(id);
          if (state.pending.size === 0) scheduleIdleTermination(state);
          resolve(null);
        }
      });
    },

    cancel(consumer: string, lane: CodeHighlightLane): void {
      const state = lanes[lane];
      if (!state.worker) return;
      try {
        state.worker.postMessage({ type: 'cancel', consumer });
      } catch {
        // Ignore postMessage failure on a closing worker.
      }
    },

    disposeAll(): void {
      for (const lane of ['code', 'diff'] as const) {
        const state = lanes[lane];
        terminateLane(state);
        const inflight = [...state.pending.values()];
        state.pending.clear();
        for (const resolve of inflight) resolve(null);
      }
    },

    /** Diagnostics / tests: active worker state, pending counts, and spawn/termination counts per lane. */
    workerStats() {
      return {
        code: {
          alive: lanes.code.worker !== null,
          pending: lanes.code.pending.size,
          idleArmed: lanes.code.idleTimer !== null,
          spawns: lanes.code.spawns,
          terminations: lanes.code.terminations,
        },
        diff: {
          alive: lanes.diff.worker !== null,
          pending: lanes.diff.pending.size,
          idleArmed: lanes.diff.idleTimer !== null,
          spawns: lanes.diff.spawns,
          terminations: lanes.diff.terminations,
        },
      };
    },
  };
}

const defaultClient = createCodeHighlightClient();

/** Synchronous cache lookup so remounted or repeated code blocks render highlighted on frame 0 without flashing. */
export function peekCachedCodeHighlight(
  source: CodeHighlightSource,
  lang: BundledLanguage,
  appearance: CodeHighlightAppearance,
): NonNullable<CodeHighlightTokens> | undefined {
  return defaultClient.peek(source, lang, appearance);
}

export function clearCodeHighlightCache(): void {
  defaultClient.clearCache();
}

export function requestCodeHighlight(
  consumer: string,
  source: CodeHighlightSource,
  lang: BundledLanguage,
  appearance: CodeHighlightAppearance,
): Promise<CodeHighlightTokens> {
  return defaultClient.request(consumer, source, lang, appearance, source.kind);
}

export function cancelCodeHighlight(consumer: string, lane: CodeHighlightLane = 'diff'): void {
  defaultClient.cancel(consumer, lane);
}

export function codeHighlightWorkerStats() {
  return defaultClient.workerStats();
}
