// Per-repository memory state of the `Memory candidates` a Swarm member offered on a board. Lives at module
// level so a candidate kept once stays kept when the board tab unmounts, the list virtualizes it away,
// or a re-render rebuilds the post; facts already in MEMORY.md read as kept without a click.
import type { MemoryFactView, MemoryRepoTarget } from '../types';

export type MemoryCandidateState = 'idle' | 'saving' | 'saved' | 'stated';

const KIND_PREFIX = /^(?:fact|lesson|rule|prefers|decided|事实|经验|教训|规则|偏好|决策)\s*[:：]\s*/iu;
// Mirrors electron/project-brain/memory-lines.ts: DATED_TEXT and defusedSeparators. Overview facts arrive with
// the date and the host's " · from: " source mark already split off, so a candidate's own "· from:" is text.
const DATED_TEXT = /^\d{4}-\d{2}-\d{2}(?:\s*[:\u2013\u2014-]\s*|\s+)/;

/** What quick add writes for `text`: a "· from:" the person typed is defused to " - from:". */
function defusedSeparators(text: string): string {
  const [first = '', ...rest] = text.split('·');
  const parts = [first];
  for (const piece of rest) {
    if (piece.trimStart().slice(0, 5).toLowerCase() === 'from:') {
      parts[parts.length - 1] = parts[parts.length - 1]?.trimEnd() ?? '';
      parts.push(` - ${piece.trimStart()}`);
    } else {
      parts.push(`·${piece}`);
    }
  }
  return parts.join('');
}

/** A fact as compared across the board, quick add and MEMORY.md: no bullet, date, kind prefix, case or spacing. */
export function normalizeCandidateFact(text: string): string {
  const body = text.replace(/\s+/g, ' ').trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '').replace(DATED_TEXT, '');
  return defusedSeparators(body)
    .replace(KIND_PREFIX, '')
    .replace(/[。.]\s*$/u, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function memoryTargetKey(target: MemoryRepoTarget): string {
  if (target.kind === 'workspace') return 'workspace:' + target.id;
  return target.kind === 'session' ? `session:${target.id}`
    : target.kind === 'swarm' ? `swarm:${target.id}`
      : target.kind === 'agent' ? `agent:${target.workstreamId}:${target.id}`
        : `member:${target.swarmId}:${target.id}`;
}

/** Where a Swarm board keeps member candidates: the repository the Swarm itself runs in, which in a
 *  multi-repo Workstream need not be the Orchestrator's, and which outlives its coordinator conversation. */
export function swarmMemoryTarget(session: { id: string } | null | undefined): MemoryRepoTarget | null {
  return session?.id ? { kind: 'swarm', id: session.id } : null;
}

type Listener = () => void;
type Entry = { state: MemoryCandidateState; at: number };

export class MemoryCandidateStore {
  private readonly states = new Map<string, Entry>();
  /** Normalized facts already in each target's MEMORY.md, as last read. */
  private readonly known = new Map<string, Set<string>>();
  private readonly listeners = new Set<Listener>();
  private clock = 0;

  private key(target: MemoryRepoTarget, fact: string) {
    return `${memoryTargetKey(target)}\u0000${normalizeCandidateFact(fact)}`;
  }

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit() {
    for (const listener of this.listeners) listener();
  }

  /** A mark taken before reading MEMORY.md: `noteFacts` leaves alone any state set after it. */
  mark(): number {
    return ++this.clock;
  }

  get(target: MemoryRepoTarget, fact: string): MemoryCandidateState {
    const own = this.states.get(this.key(target, fact))?.state;
    if (own && own !== 'idle') return own;
    return this.known.get(memoryTargetKey(target))?.has(normalizeCandidateFact(fact)) ? 'stated' : 'idle';
  }

  set(target: MemoryRepoTarget, fact: string, state: MemoryCandidateState) {
    const key = this.key(target, fact);
    if (state === 'idle') {
      if (!this.states.delete(key)) return;
    } else {
      if (this.states.get(key)?.state === state) return;
      this.states.set(key, { state, at: ++this.clock });
    }
    this.emit();
  }

  /** Records what MEMORY.md held when read at `readSince` (from `mark()`). A kept line the person later
   *  removed reads as offered again, but a read begun before a save never undoes that save. */
  noteFacts(target: MemoryRepoTarget, facts: readonly Pick<MemoryFactView, 'text'>[], readSince = Number.POSITIVE_INFINITY) {
    const targetKey = memoryTargetKey(target);
    const next = new Set(facts.map((fact) => normalizeCandidateFact(fact.text)).filter(Boolean));
    for (const [key, entry] of this.states) {
      if (!key.startsWith(`${targetKey}\u0000`) || entry.state === 'saving' || entry.at > readSince) continue;
      if (!next.has(key.slice(targetKey.length + 1))) this.states.delete(key);
    }
    this.known.set(targetKey, next);
    this.emit();
  }

  reset() {
    this.states.clear();
    this.known.clear();
    this.emit();
  }
}

export const memoryCandidateStore = new MemoryCandidateStore();

type QuickAdd = (opts: { target: MemoryRepoTarget; scope: 'project'; fact: string }) => Promise<({ ok: true; stated: boolean }) | { ok: false; error: string }>;

/** Saves one candidate through quick add: `stated` when MEMORY.md already said it. */
export async function keepMemoryCandidate(
  target: MemoryRepoTarget,
  fact: string,
  quickAdd: QuickAdd | undefined,
  store: MemoryCandidateStore = memoryCandidateStore,
): Promise<string | null> {
  const state = store.get(target, fact);
  if (state === 'saving' || state === 'saved' || state === 'stated') return null;
  if (!quickAdd) return '记忆功能不可用';
  store.set(target, fact, 'saving');
  try {
    const result = await quickAdd({ target, scope: 'project', fact });
    if (!result.ok) {
      store.set(target, fact, 'idle');
      return result.error;
    }
    store.set(target, fact, result.stated ? 'stated' : 'saved');
    return null;
  } catch (error) {
    store.set(target, fact, 'idle');
    return error instanceof Error ? error.message : String(error);
  }
}

/** Reads MEMORY.md for a board, dropping any answer older than the newest request. */
export function createMemoryFactsSync(
  target: MemoryRepoTarget,
  overview: (opts: { target: MemoryRepoTarget }) => Promise<{ ok: true; overview: { project: { facts: readonly Pick<MemoryFactView, 'text'>[] } | null } } | { ok: false; error: string }>,
  store: MemoryCandidateStore = memoryCandidateStore,
): { refresh: () => Promise<void>; cancel: () => void } {
  let seq = 0;
  let cancelled = false;
  return {
    refresh: async () => {
      const request = ++seq;
      const since = store.mark();
      try {
        const result = await overview({ target });
        if (cancelled || request !== seq || !result.ok || !result.overview.project) return;
        store.noteFacts(target, result.overview.project.facts, since);
      } catch { /* A failed read leaves the board as it was. */ }
    },
    cancel: () => { cancelled = true; },
  };
}
