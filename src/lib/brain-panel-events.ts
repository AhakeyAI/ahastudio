// Lets a conversation open the right-panel memory tool on one entry or queue. `openBrainPanel` returns
// false when no workspace is listening, so callers can fall back to showing the entry inline.
import type { BrainFilter } from './brain-panel-model';

export const OPEN_BRAIN_EVENT = 'aha:open-brain';

export interface OpenBrainDetail { entryId?: string; filter?: BrainFilter }

let listeners = 0;

export function onOpenBrain(handler: (detail: OpenBrainDetail) => void): () => void {
  const listener = (event: Event) => handler((event as CustomEvent<OpenBrainDetail>).detail ?? {});
  listeners += 1;
  window.addEventListener(OPEN_BRAIN_EVENT, listener);
  return () => {
    listeners -= 1;
    window.removeEventListener(OPEN_BRAIN_EVENT, listener);
  };
}

export function openBrainPanel(entryId?: string, filter?: BrainFilter): boolean {
  if (typeof window === 'undefined' || listeners <= 0) return false;
  const detail: OpenBrainDetail = { ...(entryId ? { entryId } : {}), ...(filter ? { filter } : {}) };
  window.dispatchEvent(new CustomEvent(OPEN_BRAIN_EVENT, { detail }));
  return true;
}
