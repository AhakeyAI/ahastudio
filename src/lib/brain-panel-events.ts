// Lets a conversation open the right-panel memory tool on one entry. `openBrainPanel` returns false
// when no workspace is listening, so callers can fall back to showing the entry inline.
export const OPEN_BRAIN_EVENT = 'aha:open-brain';

let listeners = 0;

export function onOpenBrain(handler: (detail: { entryId?: string }) => void): () => void {
  const listener = (event: Event) => handler((event as CustomEvent<{ entryId?: string }>).detail ?? {});
  listeners += 1;
  window.addEventListener(OPEN_BRAIN_EVENT, listener);
  return () => {
    listeners -= 1;
    window.removeEventListener(OPEN_BRAIN_EVENT, listener);
  };
}

export function openBrainPanel(entryId?: string): boolean {
  if (typeof window === 'undefined' || listeners <= 0) return false;
  window.dispatchEvent(new CustomEvent(OPEN_BRAIN_EVENT, { detail: entryId ? { entryId } : {} }));
  return true;
}
