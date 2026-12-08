// Shared timeline snapshots for direct agent sessions. One patch subscription keeps every cached
// snapshot current (also for tabs that are not mounted), a bounded LRU keeps recently viewed
// sessions, and a view that comes back paints its cached snapshot at once while a background
// refetch merges in.

import type { WorkerTimelinePatch, WorkerTimelineSnapshot } from '../types';
import { createSnapshotCache } from './snapshot-cache';
import { applyWorkerTimelinePatch } from './worker-timeline-model';

export const TIMELINE_CACHE_LIMIT = 24;

export interface WorkerTimelineState {
  timeline: WorkerTimelineSnapshot | null;
  loading: boolean;
  error: string | null;
}

export interface TimelineApi {
  timeline?: (req: { id: string }) => Promise<{ ok: true; timeline: WorkerTimelineSnapshot | null } | { ok: false; error?: string }>;
  onTimelinePatch?: (cb: (patch: WorkerTimelinePatch) => void) => () => void;
}

const IDLE: WorkerTimelineState = { timeline: null, loading: false, error: null };
const LOADING: WorkerTimelineState = { timeline: null, loading: true, error: null };

/**
 * Patches go to every subscriber, so a session only takes its own. No wildcard for a snapshot
 * without a handle: with several fetches in flight that would merge another session's stream here.
 */
function patchMatches(sessionId: string, current: WorkerTimelineSnapshot | null, patch: WorkerTimelinePatch): boolean {
  return patch.workerHandle === sessionId || (Boolean(current?.workerHandle) && patch.workerHandle === current!.workerHandle);
}

export function createTimelineSnapshotStore(getApi: () => TimelineApi | undefined, limit = TIMELINE_CACHE_LIMIT) {
  const mounted = new Map<string, number>();
  const states = new Map<string, WorkerTimelineState>();
  // An evicted session stops receiving patches, so its view state would go stale: drop it too, and
  // a later open starts from LOADING instead of flashing the stale snapshot first.
  const cache = createSnapshotCache<WorkerTimelineSnapshot>(limit, (key) => (mounted.get(key) ?? 0) > 0, (key) => states.delete(key));
  /** Patches seen while a fetch is in flight; replayed onto the fetched snapshot (seq makes replays idempotent). */
  const inflight = new Map<string, { token: number; buffered: WorkerTimelinePatch[] }>();
  const listeners = new Map<string, Set<() => void>>();
  let tokens = 0;
  let unsubscribePatches: (() => void) | null = null;

  const emit = (sessionId: string) => {
    for (const listener of listeners.get(sessionId) ?? []) listener();
  };
  const setState = (sessionId: string, next: WorkerTimelineState) => {
    states.set(sessionId, next);
    emit(sessionId);
  };

  const onPatch = (patch: WorkerTimelinePatch) => {
    for (const flight of inflight.values()) flight.buffered.push(patch);
    for (const sessionId of cache.keys()) {
      const current = cache.peek(sessionId)!;
      if (!patchMatches(sessionId, current, patch)) continue;
      const next = applyWorkerTimelinePatch(current, patch);
      if (next === current) continue;
      // A patch keeps LRU order: only a view opening a session counts as use.
      cache.update(sessionId, next);
      if (states.has(sessionId)) setState(sessionId, { timeline: next, loading: false, error: null });
    }
  };

  const ensureSubscribed = (api: TimelineApi) => {
    if (unsubscribePatches || !api.onTimelinePatch) return;
    unsubscribePatches = api.onTimelinePatch(onPatch);
  };

  const fetch = (sessionId: string, api: TimelineApi) => {
    const token = ++tokens;
    inflight.set(sessionId, { token, buffered: [] });
    void api.timeline!({ id: sessionId }).then(
      (res) => res,
      (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
    ).then((res) => {
      const flight = inflight.get(sessionId);
      if (!flight || flight.token !== token) return;
      inflight.delete(sessionId);
      if (!res.ok) {
        const cached = cache.peek(sessionId);
        setState(sessionId, cached
          ? { timeline: cached, loading: false, error: null }
          : { timeline: null, loading: false, error: res.error ?? '会话记录不可用' });
        return;
      }
      let current: WorkerTimelineSnapshot | null = res.timeline;
      for (const patch of flight.buffered) {
        if (patchMatches(sessionId, current, patch)) current = applyWorkerTimelinePatch(current, patch);
      }
      if (!current) {
        setState(sessionId, { timeline: null, loading: false, error: null });
        return;
      }
      // A snapshot the cache already advanced past (live patches) is not replaced by an older read.
      const cached = cache.peek(sessionId);
      if (cached && cached.workerHandle === current.workerHandle && cached.seq > current.seq) current = cached;
      cache.set(sessionId, current);
      setState(sessionId, { timeline: current, loading: false, error: null });
    });
  };

  return {
    subscribe(sessionId: string, listener: () => void): () => void {
      let set = listeners.get(sessionId);
      if (!set) listeners.set(sessionId, (set = new Set()));
      set.add(listener);
      return () => {
        set!.delete(listener);
        if (!set!.size) listeners.delete(sessionId);
      };
    },
    getState(sessionId: string | undefined): WorkerTimelineState {
      if (!sessionId) return IDLE;
      const state = states.get(sessionId);
      if (state) return state;
      const cached = cache.peek(sessionId);
      if (!cached) return LOADING;
      // Stored so repeated reads return the same object (useSyncExternalStore requires it).
      const next = { timeline: cached, loading: false, error: null };
      states.set(sessionId, next);
      return next;
    },
    /** A view shows `sessionId`: cached snapshot now, fresh read in the background. Returns release. */
    open(sessionId: string): () => void {
      const api = getApi();
      if (!api?.timeline) {
        setState(sessionId, IDLE);
        return () => {};
      }
      ensureSubscribed(api);
      mounted.set(sessionId, (mounted.get(sessionId) ?? 0) + 1);
      const cached = cache.get(sessionId);
      const previous = states.get(sessionId);
      if (cached) {
        if (previous?.timeline !== cached || previous.loading || previous.error) {
          setState(sessionId, { timeline: cached, loading: false, error: null });
        }
      } else if (!previous || !previous.loading || previous.timeline) {
        setState(sessionId, LOADING);
      }
      fetch(sessionId, api);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const count = (mounted.get(sessionId) ?? 1) - 1;
        if (count > 0) mounted.set(sessionId, count);
        else mounted.delete(sessionId);
      };
    },
    /** Drops everything kept for a closed or deleted session. */
    forget(sessionId: string) {
      cache.delete(sessionId);
      inflight.delete(sessionId);
      states.delete(sessionId);
      emit(sessionId);
    },
    cachedIds(): string[] {
      return cache.keys();
    },
    /** Test hook: drops all state and the patch subscription. */
    reset() {
      unsubscribePatches?.();
      unsubscribePatches = null;
      cache.clear();
      states.clear();
      inflight.clear();
      mounted.clear();
    },
  };
}

export type TimelineSnapshotStore = ReturnType<typeof createTimelineSnapshotStore>;

export const timelineSnapshotStore = createTimelineSnapshotStore(
  () => (typeof window === 'undefined' ? undefined : (window.vibeMeet?.agentSessions as TimelineApi | undefined)),
);
