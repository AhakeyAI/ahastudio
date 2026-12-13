import type { WorkerTimelinePatch } from '../types';

type Listener = (patch: WorkerTimelinePatch) => void;

/** One transport subscription per channel, shared by all mounted member views. */
export function createTimelinePatchRouter<T extends object>(listen: (source: T, listener: Listener) => () => void) {
  const sources = new WeakMap<T, { routes: Map<string, Set<Listener>>; off: () => void }>();
  return (source: T, handle: string, callback: Listener) => {
    const listener: Listener = patch => callback(patch);
    const entry = sources.get(source);
    const routes = entry?.routes ?? new Map<string, Set<Listener>>();
    let listeners = routes.get(handle);
    if (!listeners) routes.set(handle, listeners = new Set());
    // A transport may replay its latest patch synchronously during registration.
    listeners.add(listener);
    if (!entry) {
      const off = listen(source, patch => {
        const targets = routes.get(patch.workerHandle);
        if (targets) for (const target of [...targets]) target(patch);
      });
      sources.set(source, { routes, off });
    }
    return () => {
      if (!listeners.delete(listener)) return;
      if (!listeners.size) routes.delete(handle);
      if (!routes.size) {
        const current = sources.get(source);
        sources.delete(source);
        current?.off();
      }
    };
  };
}
