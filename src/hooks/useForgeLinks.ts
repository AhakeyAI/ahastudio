import { useEffect, useSyncExternalStore } from 'react';
import type { ForgeLinkOwner, ForgeLinks } from '../types';

interface Linked { links: ForgeLinks; viewed: ForgeLinkOwner | null }

// One copy for the whole window: the host pushes every change, and says which it holds when asked.
let state: Linked = { links: {}, viewed: null };
const listeners = new Set<() => void>();
const update = (next: Partial<Linked>) => {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The linked pull requests, and the conversation or Workstream on screen. */
export function useForgeLinks(): Linked {
  return useSyncExternalStore(subscribe, () => state);
}

/** Mounted once by the workspace: keeps the links current and tells the host what is on screen. */
export function useForgeLinkSync(viewed: ForgeLinkOwner | null): void {
  useEffect(() => window.vibeMeet.forge?.onLinksChanged?.((links) => update({ links })), []);
  useEffect(() => {
    update({ viewed });
    let live = true;
    void window.vibeMeet.forge?.links?.({ viewed }).then((reply) => { if (live && reply.ok) update({ links: reply.value }); }).catch(() => undefined);
    return () => { live = false; };
  }, [viewed]);
}
