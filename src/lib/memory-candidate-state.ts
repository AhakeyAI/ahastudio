// Per-target memory state of the `Memory candidates` a Swarm member offered on a board. Lives at module
// level so a candidate kept once stays kept when the board tab unmounts, the list virtualizes it away,
// or a re-render rebuilds the post; facts already in MEMORY.md read as kept without a click.
import type { BrainTarget, MemoryFactView } from '../types';

export type MemoryCandidateState = 'idle' | 'saving' | 'saved' | 'stated';

const KIND_PREFIX = /^(?:fact|lesson|rule|prefers|decided|事实|经验|教训|规则|偏好|决策)\s*[:：]\s*/iu;

/** A fact as compared across the board, quick add and MEMORY.md: no bullet, date, kind prefix, case or spacing. */
export function normalizeCandidateFact(text: string): string {
  return text
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')
    .replace(/^\d{4}-\d{2}-\d{2}\s+/, '')
    .replace(KIND_PREFIX, '')
    .replace(/[。.]\s*$/u, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function memoryTargetKey(target: BrainTarget): string {
  return target.kind === 'session' ? `session:${target.id}`
    : target.kind === 'agent' ? `agent:${target.workstreamId}:${target.id}`
      : `member:${target.swarmId}:${target.id}`;
}

/** Where a Swarm board keeps member candidates: the coordinating conversation's repository (for a nested
 *  Swarm, the Orchestrator conversation). Null when no conversation coordinates it. */
export function swarmMemoryTarget(session: { coordinatorSessionId?: string | null } | null | undefined): BrainTarget | null {
  const id = session?.coordinatorSessionId;
  return id ? { kind: 'session', id } : null;
}

type Listener = () => void;

export class MemoryCandidateStore {
  private readonly states = new Map<string, MemoryCandidateState>();
  /** Normalized facts already in each target's MEMORY.md, as last read. */
  private readonly known = new Map<string, Set<string>>();
  private readonly listeners = new Set<Listener>();

  private key(target: BrainTarget, fact: string) {
    return `${memoryTargetKey(target)}\u0000${normalizeCandidateFact(fact)}`;
  }

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit() {
    for (const listener of this.listeners) listener();
  }

  get(target: BrainTarget, fact: string): MemoryCandidateState {
    const own = this.states.get(this.key(target, fact));
    if (own && own !== 'idle') return own;
    return this.known.get(memoryTargetKey(target))?.has(normalizeCandidateFact(fact)) ? 'stated' : own ?? 'idle';
  }

  set(target: BrainTarget, fact: string, state: MemoryCandidateState) {
    const key = this.key(target, fact);
    if (this.states.get(key) === state) return;
    if (state === 'idle') this.states.delete(key);
    else this.states.set(key, state);
    this.emit();
  }

  /** Records what MEMORY.md holds now; a kept line the person later removed reads as offered again. */
  noteFacts(target: BrainTarget, facts: readonly Pick<MemoryFactView, 'text'>[]) {
    const targetKey = memoryTargetKey(target);
    const next = new Set(facts.map((fact) => normalizeCandidateFact(fact.text)).filter(Boolean));
    for (const [key, state] of this.states) {
      if (!key.startsWith(`${targetKey}\u0000`) || state === 'saving') continue;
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

/** Saves one candidate through quick add: `stated` when MEMORY.md already said it. */
export async function keepMemoryCandidate(
  target: BrainTarget,
  fact: string,
  quickAdd: ((opts: { target: BrainTarget; scope: 'project'; fact: string }) => Promise<({ ok: true; stated: boolean }) | { ok: false; error: string }>) | undefined,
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
