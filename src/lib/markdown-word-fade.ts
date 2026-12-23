// Single shared selectionchange listener and settle timer for streaming Markdown word-fade groups.
// Replaces per-text-node document listeners and per-node setTimeout clocks so rich streaming
// blocks with dozens of text nodes pay O(1) global listener and timer overhead.

export const WORD_FADE_SETTLE_MS = 300;

export interface WordFadeArrival {
  end: number;
  at: number;
}

export interface WordFadeEntry {
  getElement: () => HTMLSpanElement | null;
  arrivals: WordFadeArrival[];
  onSettle: (end: number) => void;
}

const pending = new Set<WordFadeEntry>();
let timer: ReturnType<typeof setTimeout> | null = null;
let scheduledDue = Number.POSITIVE_INFINITY;
let listeningSelection = false;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function clearTimer(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  scheduledDue = Number.POSITIVE_INFINITY;
}

function isGroupSelected(selection: Selection | null, group: HTMLSpanElement | null): boolean {
  if (!group || !selection || selection.isCollapsed) return false;
  return Boolean(
    group.contains(selection.anchorNode) ||
    group.contains(selection.focusNode) ||
    selection.containsNode(group, true),
  );
}

function syncSelectionListener(): void {
  if (typeof document === 'undefined') return;
  if (pending.size > 0 && !listeningSelection) {
    document.addEventListener('selectionchange', onSelectionChange);
    listeningSelection = true;
  } else if (pending.size === 0 && listeningSelection) {
    document.removeEventListener('selectionchange', onSelectionChange);
    listeningSelection = false;
  }
}

function armTimer(dueAt: number): void {
  clearTimer();
  if (typeof setTimeout !== 'function' || !Number.isFinite(dueAt)) return;
  scheduledDue = dueAt;
  timer = setTimeout(flushDue, Math.max(0, dueAt - nowMs()));
}

function scheduleNext(selection?: Selection | null): void {
  clearTimer();
  if (pending.size === 0 || typeof setTimeout !== 'function') {
    syncSelectionListener();
    return;
  }
  const activeSelection = selection !== undefined
    ? selection
    : (typeof document !== 'undefined' ? document.getSelection() : null);
  const hasRange = Boolean(activeSelection && !activeSelection.isCollapsed);
  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of [...pending]) {
    const first = entry.arrivals[0];
    if (!first) {
      pending.delete(entry);
      continue;
    }
    if (hasRange && isGroupSelected(activeSelection, entry.getElement())) continue;
    const due = first.at + WORD_FADE_SETTLE_MS;
    if (due < earliest) earliest = due;
  }
  syncSelectionListener();
  if (!Number.isFinite(earliest)) return;
  armTimer(earliest);
}

function flushDue(): void {
  timer = null;
  scheduledDue = Number.POSITIVE_INFINITY;
  const now = nowMs();
  const selection = typeof document !== 'undefined' ? document.getSelection() : null;
  const hasRange = Boolean(selection && !selection.isCollapsed);

  for (const entry of [...pending]) {
    if (!entry.arrivals.length) {
      pending.delete(entry);
      continue;
    }
    if (hasRange && isGroupSelected(selection, entry.getElement())) continue;
    let end = 0;
    entry.arrivals = entry.arrivals.filter((arrival) => {
      if (arrival.at + WORD_FADE_SETTLE_MS > now) return true;
      end = Math.max(end, arrival.end);
      return false;
    });
    if (!entry.arrivals.length) pending.delete(entry);
    if (end > 0) entry.onSettle(end);
  }
  scheduleNext(selection);
}

function onSelectionChange(): void {
  const selection = typeof document !== 'undefined' ? document.getSelection() : null;
  // Collapsed caret moves do not affect an already-armed settle timer.
  if ((!selection || selection.isCollapsed) && timer !== null) return;
  scheduleNext(selection);
}

/** Registers or refreshes a word-fade group with the shared settle coordinator in O(1) common-case time. */
export function registerWordFadeEntry(entry: WordFadeEntry): void {
  const first = entry.arrivals[0];
  if (!first) {
    unregisterWordFadeEntry(entry);
    return;
  }
  pending.add(entry);
  syncSelectionListener();
  const due = first.at + WORD_FADE_SETTLE_MS;
  if (timer === null || due < scheduledDue) {
    armTimer(due);
  }
}

/** Removes a word-fade group in O(1) time and cleans up immediately when the last entry leaves. */
export function unregisterWordFadeEntry(entry: WordFadeEntry): void {
  if (!pending.delete(entry)) return;
  if (pending.size === 0) {
    clearTimer();
    syncSelectionListener();
  }
}

/** Diagnostics / tests: active word groups currently waiting to settle. */
export function activeWordFadeCount(): number {
  return pending.size;
}

/** Diagnostics / tests: whether the single shared document `selectionchange` listener is mounted. */
export function hasWordFadeSelectionListener(): boolean {
  return listeningSelection;
}

/** Diagnostics / tests: whether the single shared settle timer is armed. */
export function hasWordFadeTimer(): boolean {
  return timer !== null;
}

/** Resets coordinator state between unit tests. */
export function resetWordFadeCoordinator(): void {
  pending.clear();
  clearTimer();
  if (listeningSelection && typeof document !== 'undefined') {
    document.removeEventListener('selectionchange', onSelectionChange);
    listeningSelection = false;
  }
}
