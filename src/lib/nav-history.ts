// Back / forward history of the tabs the person visited (titlebar ‹ › buttons, Mod+[ / Mod+]).

export interface NavHistory {
  entries: readonly string[];
  index: number;
}

export const EMPTY_NAV_HISTORY: NavHistory = { entries: [], index: -1 };
const NAV_HISTORY_LIMIT = 50;

/** Records a visit. Visiting the current entry is a no-op; a new visit drops the forward branch. */
export function navVisit(history: NavHistory, id: string): NavHistory {
  if (history.entries[history.index] === id) return history;
  const entries = [...history.entries.slice(0, history.index + 1), id].slice(-NAV_HISTORY_LIMIT);
  return { entries, index: entries.length - 1 };
}

/** The nearest entry in that direction that still exists and differs from the current one. */
export function navTarget(history: NavHistory, delta: -1 | 1, alive: (id: string) => boolean): number {
  const current = history.entries[history.index];
  for (let i = history.index + delta; i >= 0 && i < history.entries.length; i += delta) {
    const id = history.entries[i];
    if (id !== current && alive(id)) return i;
  }
  return -1;
}

export function navStep(history: NavHistory, delta: -1 | 1, alive: (id: string) => boolean): { history: NavHistory; id: string } | null {
  const index = navTarget(history, delta, alive);
  if (index < 0) return null;
  return { history: { entries: history.entries, index }, id: history.entries[index] };
}
