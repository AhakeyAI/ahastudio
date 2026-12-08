// Keep-alive bookkeeping for the workspace main stage: which open tabs stay mounted (hidden) after
// the person switches away, and how a retained tab is hidden. Pure so the LRU and visibility rules
// are testable without React. Pattern adapted from Orca (https://github.com/stablyai/orca), MIT License,
// Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md.

/** Inactive heavy tabs kept mounted beyond the active one. Evicting one only unmounts its view. */
export const RETAINED_STAGE_LIMIT = 14;

/**
 * Next most-recently-used order of retained tab ids (index 0 = most recent).
 * The active tab moves to the front; closed tabs drop out; inactive tabs beyond `limit` are evicted.
 */
export function nextRetainedOrder(
  previous: readonly string[],
  activeId: string | null | undefined,
  openIds: ReadonlySet<string> | readonly string[],
  limit = RETAINED_STAGE_LIMIT,
): string[] {
  const open = openIds instanceof Set ? openIds : new Set(openIds as readonly string[]);
  const order: string[] = [];
  if (activeId && open.has(activeId)) order.push(activeId);
  for (const id of previous) {
    if (id === activeId || !open.has(id) || order.includes(id)) continue;
    order.push(id);
  }
  const inactiveBudget = Math.max(0, limit);
  const keep = order.slice(0, (activeId && open.has(activeId) ? 1 : 0) + inactiveBudget);
  return keep;
}

/** Returns the same array when the order did not change, so state setters can bail out. */
export function retainedOrderOrSame(previous: string[], next: string[]): string[] {
  if (previous.length === next.length && previous.every((id, index) => id === next[index])) return previous;
  return next;
}

export interface StageVisibility {
  /** The tab is mounted but not shown (`display:none`, `inert`, `aria-hidden`). */
  hidden: boolean;
  /** The tab may take keyboard/voice input: shown and not covered by an overlay (settings). */
  interactive: boolean;
}

export function stageVisibility(id: string, activeId: string | null | undefined, overlayOpen: boolean): StageVisibility {
  const hidden = id !== activeId;
  return { hidden, interactive: !hidden && !overlayOpen };
}
