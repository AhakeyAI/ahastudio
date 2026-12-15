// Registry of the composer each open conversation tab shows, so app-level input (voice dictation,
// code review context from the right panel / a stage preview) can reach a conversation's composer
// without threading refs through the workspace tree.

import { composerDrafts } from './composer-drafts';

export interface ComposerTarget {
  /** Appends text to the draft and focuses the composer; never sends. */
  append(text: string): void;
  /** Appends a block (file context) on its own paragraph and focuses the composer; never sends. */
  appendBlock?(text: string): void;
  /** Briefly highlights the composer so the person sees where the text went. */
  pulse?(): void;
  /** Sends the draft as if the person pressed Enter; only the hardware voice button asks for this. */
  submit?(): void;
  /** Stops the agent's current reply. */
  interrupt?(): void;
}

export type ComposerDelivery = 'append' | 'queue' | 'draft';

const targets = new Map<string, ComposerTarget>();
const windowBySession = new Map<string, string>();
const mountedSessions = new Map<string, number>();
const pending = new Map<string, { blocks: string[]; pulse: boolean }>();

/** Joins a context block to an existing draft with a blank line between them. */
export function appendDraftBlock(prev: string, block: string): string {
  if (!prev.trim()) return block;
  return `${prev.replace(/\s+$/u, '')}\n\n${block}`;
}

/**
 * A composer that is shown takes the text now; one that is mounted but hidden (retained tab) gets
 * it when it is shown again, so its local draft state is never overwritten; with no view at all
 * the text goes into the saved draft the composer starts from.
 */
export function planComposerDelivery(state: { interactive: boolean; mounted: boolean }): ComposerDelivery {
  if (state.interactive) return 'append';
  return state.mounted ? 'queue' : 'draft';
}

function pendingFor(sessionId: string) {
  let entry = pending.get(sessionId);
  if (!entry) {
    entry = { blocks: [], pulse: false };
    pending.set(sessionId, entry);
  }
  return entry;
}

function liveTarget(sessionId: string): ComposerTarget | undefined {
  const windowId = windowBySession.get(sessionId);
  return windowId ? targets.get(windowId) : undefined;
}

export const composerTargets = {
  /** `sessionId` lets queued context for that conversation land once its composer is shown. */
  register(windowId: string, target: ComposerTarget, sessionId?: string): () => void {
    targets.set(windowId, target);
    if (sessionId) {
      windowBySession.set(sessionId, windowId);
      const queued = pending.get(sessionId);
      if (queued) {
        pending.delete(sessionId);
        for (const block of queued.blocks) (target.appendBlock ?? target.append)(block);
        if (queued.pulse || queued.blocks.length) target.pulse?.();
      }
    }
    return () => {
      if (targets.get(windowId) === target) targets.delete(windowId);
      if (sessionId && windowBySession.get(sessionId) === windowId && !targets.has(windowId)) windowBySession.delete(sessionId);
    };
  },
  get(windowId: string): ComposerTarget | undefined {
    return targets.get(windowId);
  },
  /** A conversation view exists for this session (shown or retained hidden). */
  markMounted(sessionId: string): () => void {
    mountedSessions.set(sessionId, (mountedSessions.get(sessionId) ?? 0) + 1);
    return () => {
      const left = (mountedSessions.get(sessionId) ?? 1) - 1;
      if (left > 0) mountedSessions.set(sessionId, left);
      else mountedSessions.delete(sessionId);
    };
  },
  /** Puts a context block into a conversation's composer draft (never sends) and highlights it. */
  deliver(sessionId: string, block: string): ComposerDelivery {
    const target = liveTarget(sessionId);
    const plan = planComposerDelivery({ interactive: Boolean(target), mounted: mountedSessions.has(sessionId) });
    if (plan === 'append' && target) {
      (target.appendBlock ?? target.append)(block);
      target.pulse?.();
    } else if (plan === 'queue') {
      pendingFor(sessionId).blocks.push(block);
    } else {
      composerDrafts.set(sessionId, { text: appendDraftBlock(composerDrafts.get(sessionId).text, block) });
      pendingFor(sessionId).pulse = true;
    }
    return plan;
  },
  /** Highlights the composer now, or the next time it is shown. */
  pulse(sessionId: string): void {
    const target = liveTarget(sessionId);
    if (target?.pulse) target.pulse();
    else pendingFor(sessionId).pulse = true;
  },
};
