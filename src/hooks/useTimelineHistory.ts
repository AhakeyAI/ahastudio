import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  addItemsPage, addOlderPage, EMPTY_TIMELINE_HISTORY, mergeTimelineHistory, olderPageRequest, reconcileTimelineHistory,
  type TimelineHistoryState,
} from '../lib/timeline-history-model';
import type { TimelineHistoryControls } from '../components/agent-session/timeline-history';
import type { WorkerTimelineSnapshot } from '../types';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Pages a timeline's durable history (any `workerHandle`: conversation, sub-agent or Swarm member)
 * in front of its live snapshot. Without the history API the live snapshot is returned unchanged.
 */
export function useTimelineHistory(live: WorkerTimelineSnapshot | null, scrollerRef: RefObject<HTMLElement>) {
  const handle = live?.workerHandle ?? null;
  const api = window.vibeMeet?.agentSessions;
  const [stored, setStored] = useState<{ handle: string | null; state: TimelineHistoryState }>({ handle, state: EMPTY_TIMELINE_HISTORY });
  const [olderLoading, setOlderLoading] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [loadingItems, setLoadingItems] = useState<ReadonlySet<string>>(() => new Set());
  const [itemErrors, setItemErrors] = useState<Readonly<Record<string, string>>>({});
  const pinned = useRef<{ height: number; top: number } | null>(null);
  const base = stored.handle === handle ? stored.state : EMPTY_TIMELINE_HISTORY;
  const state = reconcileTimelineHistory(base, live);
  useEffect(() => {
    if (stored.handle !== handle || state !== stored.state) setStored({ handle, state });
  }, [handle, state, stored]);
  useEffect(() => {
    pinned.current = null;
    setOlderError(null);
    setOlderLoading(false);
    setLoadingItems(new Set());
    setItemErrors({});
  }, [handle]);
  const timeline = useMemo(() => mergeTimelineHistory(live, state), [live, state]);
  const latest = useRef({ handle, timeline, live });
  latest.current = { handle, timeline, live };

  const update = useCallback((owner: string, apply: (state: TimelineHistoryState) => TimelineHistoryState) => {
    setStored((previous) => (previous.handle === owner ? { handle: owner, state: apply(previous.state) } : previous));
  }, []);

  const loadOlder = useCallback(async () => {
    const { handle: owner, timeline: shown, live: current } = latest.current;
    const request = olderPageRequest(shown);
    if (!owner || !request || !api?.timelinePage) {
      pinned.current = null;
      return;
    }
    const prevFirstKey = shown?.turns[0]?.key ?? null;
    setOlderLoading(true);
    setOlderError(null);
    try {
      const res = await api.timelinePage({ id: owner, ...request });
      if (!res.ok) throw new Error(res.error);
      if (latest.current.handle !== owner) return;
      const nextFirstKey = res.page.turns[0]?.key ?? null;
      if (!res.page.turns.length || nextFirstKey === prevFirstKey) pinned.current = null;
      update(owner, (previous) => addOlderPage(previous, res.page, current?.turns[0]?.key ?? null));
    } catch (error) {
      pinned.current = null;
      if (latest.current.handle === owner) setOlderError(errorText(error));
    } finally {
      if (latest.current.handle === owner) setOlderLoading(false);
    }
  }, [api, update]);

  const loadEarlierItems = useCallback(async (turnKey: string, before: number) => {
    const owner = latest.current.handle;
    if (!owner || !api?.timelinePage) return;
    setLoadingItems((previous) => new Set(previous).add(turnKey));
    setItemErrors((previous) => {
      if (!(turnKey in previous)) return previous;
      const next = { ...previous };
      delete next[turnKey];
      return next;
    });
    try {
      const res = await api.timelinePage({ id: owner, beforeTurn: turnKey, beforeItem: before });
      if (!res.ok) throw new Error(res.error);
      update(owner, (previous) => addItemsPage(previous, turnKey, res.page));
    } catch (error) {
      if (latest.current.handle === owner) {
        setItemErrors((previous) => ({ ...previous, [turnKey]: errorText(error) }));
      }
    } finally {
      setLoadingItems((previous) => {
        const next = new Set(previous);
        next.delete(turnKey);
        return next;
      });
    }
  }, [api, update]);

  const controls = useMemo<TimelineHistoryControls | null>(() => {
    if (!handle || !api?.timelinePage || !api.timelineText) return null;
    const readText = api.timelineText;
    return {
      handle,
      readText: async (input) => {
        const res = await readText({ id: handle, ...input });
        if (!res.ok) throw new Error(res.error);
        return res.text;
      },
      loadEarlierItems: (turnKey, before) => void loadEarlierItems(turnKey, before),
      loadingItems,
      itemErrors,
    };
  }, [api, handle, itemErrors, loadEarlierItems, loadingItems]);

  // Older pages are prepended above the reader; keep what they were looking at in place.
  const firstKey = timeline?.turns[0]?.key ?? null;
  useLayoutEffect(() => {
    const saved = pinned.current;
    const scroller = scrollerRef.current;
    if (!saved || !scroller) return;
    pinned.current = null;
    scroller.scrollTop = saved.top + (scroller.scrollHeight - saved.height);
  }, [firstKey, scrollerRef]);
  const loadOlderKeepingPosition = useCallback(() => {
    const scroller = scrollerRef.current;
    pinned.current = scroller ? { height: scroller.scrollHeight, top: scroller.scrollTop } : null;
    void loadOlder();
  }, [loadOlder, scrollerRef]);

  return {
    timeline, controls, olderLoading, olderError,
    loadOlder: loadOlderKeepingPosition,
    /** History was paged back to its first turn (the older-records slot stays, so the list does not jump). */
    exhausted: state.more === false && state.older.length > 0,
  };
}
