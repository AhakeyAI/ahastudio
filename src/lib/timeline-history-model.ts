// Older pages of a durable timeline, kept apart from the live snapshot and merged for display.
// The live snapshot holds the newest turns (patched as they stream); pages read from history sit
// in front of it, and earlier items of a large turn are prepended to that turn.
import type { WorkerTimelineItem, WorkerTimelineSnapshot, WorkerTimelineTurn } from '../types';

export interface TimelinePage { turns: WorkerTimelineTurn[]; more: boolean; bytes?: number }

export interface TimelineHistoryState {
  /** Turns read from durable history, oldest first, all older than the live window. */
  older: WorkerTimelineTurn[];
  /** History still holds turns older than `older`; null until a page was read. */
  more: boolean | null;
  /** The live window's first turn when `older` was read; another one means turns left the window since. */
  anchor: string | null;
  /** Earlier items of a turn read from history, and the item ordinal before which more remain. */
  extras: Record<string, { items: WorkerTimelineItem[]; before: number | null }>;
}

export const EMPTY_TIMELINE_HISTORY: TimelineHistoryState = { older: [], more: null, anchor: null, extras: {} };

/** Drops loaded older pages once the live window moved past them, so no gap is shown. */
export function reconcileTimelineHistory(state: TimelineHistoryState, live: WorkerTimelineSnapshot | null): TimelineHistoryState {
  const moved = state.anchor !== null && (live?.turns[0]?.key ?? null) !== state.anchor;
  const next = moved ? { ...EMPTY_TIMELINE_HISTORY, extras: state.extras } : state;
  const keys = Object.keys(next.extras);
  if (!keys.length) return next;
  // Extra pages are only useful while their parent turn can still be displayed.
  const shown = new Set((live?.turns ?? []).map(turn => turn.key));
  for (const turn of next.older) shown.add(turn.key);
  if (keys.every(key => shown.has(key))) return next;
  return { ...next, extras: Object.fromEntries(Object.entries(next.extras).filter(([key]) => shown.has(key))) };
}

function withExtras(turn: WorkerTimelineTurn, extra: TimelineHistoryState['extras'][string] | undefined): WorkerTimelineTurn {
  if (!extra) return turn;
  const ids = new Set(turn.items.map((item) => item.id));
  const next: WorkerTimelineTurn = { ...turn, items: [...extra.items.filter((item) => !ids.has(item.id)), ...turn.items] };
  if (extra.before !== null && extra.before > 0) next.itemsBefore = extra.before;
  else delete next.itemsBefore;
  return next;
}

export function mergeTimelineHistory(live: WorkerTimelineSnapshot | null, state: TimelineHistoryState): WorkerTimelineSnapshot | null {
  if (!live) return null;
  const hasExtras = Object.keys(state.extras).length > 0;
  if (!state.older.length && state.more === null && !hasExtras) return live;
  const liveKeys = new Set(live.turns.map((turn) => turn.key));
  const older = state.older.filter((turn) => !liveKeys.has(turn.key));
  const turns = [...older, ...live.turns];
  const next: WorkerTimelineSnapshot = { ...live, turns: hasExtras ? turns.map((turn) => withExtras(turn, state.extras[turn.key])) : turns };
  const olderHistory = state.more === null ? live.olderHistory : state.more;
  if (olderHistory) next.olderHistory = true;
  else delete next.olderHistory;
  return next;
}

/** The request for the next older page, or null when history holds nothing older. */
export function olderPageRequest(merged: WorkerTimelineSnapshot | null): { beforeTurn: string } | null {
  const first = merged?.turns[0];
  return merged?.olderHistory && first ? { beforeTurn: first.key } : null;
}

export function addOlderPage(state: TimelineHistoryState, page: TimelinePage, liveFirstKey: string | null): TimelineHistoryState {
  const known = new Set(state.older.map((turn) => turn.key));
  return {
    ...state,
    older: [...page.turns.filter((turn) => !known.has(turn.key)), ...state.older],
    more: page.more,
    anchor: state.anchor ?? liveFirstKey,
  };
}

/** Prepends earlier items of one turn (a `beforeItem` page holds just that turn). */
export function addItemsPage(state: TimelineHistoryState, turnKey: string, page: TimelinePage): TimelineHistoryState {
  const turn = page.turns.find((entry) => entry.key === turnKey);
  if (!turn) return state;
  const current = state.extras[turnKey];
  const ids = new Set(current?.items.map((item) => item.id));
  return {
    ...state,
    extras: {
      ...state.extras,
      [turnKey]: { items: [...turn.items.filter((item) => !ids.has(item.id)), ...(current?.items ?? [])], before: turn.itemsBefore ?? null },
    },
  };
}
