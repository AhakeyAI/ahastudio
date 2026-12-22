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

/** Preserves open-viewer `liveOutput` tokens on equal-seq refetches so expanded rows keep their viewers. */
function carryLiveCommandTokens(cached: WorkerTimelineSnapshot, current: WorkerTimelineSnapshot): WorkerTimelineSnapshot {
  const openTokens = new Map<string, Map<string, { token: string; preview: false }>>();
  for (const turn of cached.turns) {
    if (turn.status !== 'running') continue;
    for (const item of turn.items) {
      if (item.kind !== 'command' || item.status !== 'running' || !item.liveOutput || item.liveOutput.preview) continue;
      let byId = openTokens.get(turn.key);
      if (!byId) openTokens.set(turn.key, (byId = new Map()));
      byId.set(item.id, { token: item.liveOutput.token, preview: false });
    }
  }
  if (!openTokens.size) return current;
  let changed = false;
  const turns = current.turns.map((turn) => {
    const byId = openTokens.get(turn.key);
    if (!byId || turn.status !== 'running') return turn;
    let turnChanged = false;
    const items = turn.items.map((item) => {
      if (item.kind !== 'command' || item.status !== 'running' || item.liveOutput) return item;
      const liveOutput = byId.get(item.id);
      if (!liveOutput) return item;
      turnChanged = true;
      return { ...item, liveOutput };
    });
    if (!turnChanged) return turn;
    changed = true;
    return { ...turn, items };
  });
  return changed ? { ...current, turns } : current;
}

export function createTimelineSnapshotStore(getApi: () => TimelineApi | undefined, limit = TIMELINE_CACHE_LIMIT) {
  const mounted = new Map<string, number>();
  const states = new Map<string, WorkerTimelineState>();
  // Direct sessions use their ID as workerHandle. Index alternate handles once a read resolves.
  const aliases = new Map<string, Set<string>>();
  const handles = new Map<string, string>();
  const unindex = (id: string) => {
    const handle = handles.get(id);
    if (!handle) return;
    handles.delete(id);
    const ids = aliases.get(handle)!;
    ids.delete(id);
    if (!ids.size) aliases.delete(handle);
  };
  const cache = createSnapshotCache<WorkerTimelineSnapshot>(limit, (key) => (mounted.get(key) ?? 0) > 0, key => {
    unindex(key);
    states.delete(key);
  });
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

  const deliver = (sessionId: string, patch: WorkerTimelinePatch) => {
    inflight.get(sessionId)?.buffered.push(patch);
    const current = cache.peek(sessionId);
    if (!current) return;
    const next = applyWorkerTimelinePatch(current, patch);
    if (next === current) return;
    cache.update(sessionId, next);
    if (states.has(sessionId)) setState(sessionId, { timeline: next, loading: false, error: null });
  };

  let received = 0;
  const onPatch = (patch: WorkerTimelinePatch) => {
    received++;
    deliver(patch.workerHandle, patch);
    const ids = aliases.get(patch.workerHandle);
    if (ids) for (const id of [...ids]) deliver(id, patch);
  };

  const ensureSubscribed = (api: TimelineApi) => {
    if (unsubscribePatches || !api.onTimelinePatch) return;
    unsubscribePatches = api.onTimelinePatch(onPatch);
  };

  const fetch = (sessionId: string, api: TimelineApi, catchUp = false) => {
    const start = received;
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
      if (cached && cached.workerHandle === current.workerHandle && cached.seq > current.seq) {
        current = cached;
      } else if (!catchUp && cached && cached.workerHandle === current.workerHandle && cached.seq === current.seq) {
        // Keep active open-viewer tokens on equal-seq refetches so expanded rows do not drop viewers.
        current = carryLiveCommandTokens(cached, current);
      }
      const handle = current.workerHandle;
      const newAlias = handle && handle !== sessionId && handles.get(sessionId) !== handle;
      if (handles.get(sessionId) !== handle) {
        unindex(sessionId);
        if (newAlias) {
          handles.set(sessionId, handle);
          let ids = aliases.get(handle);
          if (!ids) aliases.set(handle, ids = new Set());
          ids.add(sessionId);
        }
      }
      cache.set(sessionId, current);
      // A first read can reveal an unexpected handle. Close that race with one indexed
      // reread instead of buffering every other session's payload during each request.
      if (newAlias && !catchUp && received !== start) fetch(sessionId, api, true);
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
      unindex(sessionId);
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
      aliases.clear();
      handles.clear();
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
