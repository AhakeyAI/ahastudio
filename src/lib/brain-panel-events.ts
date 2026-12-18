// Lets a conversation open the right-panel memory tool, on a tab or the last tidy-up's review.
// `openBrainPanel` returns false when no workspace is listening.
import type { MemoryScope } from '../types';

export const OPEN_BRAIN_EVENT = 'aha:open-brain';

export interface OpenBrainDetail { tab?: 'facts' | 'history'; scope?: MemoryScope; review?: true; salvage?: true }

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

export function openBrainPanel(detail: OpenBrainDetail = {}): boolean {
  if (typeof window === 'undefined' || listeners <= 0) return false;
  window.dispatchEvent(new CustomEvent(OPEN_BRAIN_EVENT, { detail }));
  return true;
}
