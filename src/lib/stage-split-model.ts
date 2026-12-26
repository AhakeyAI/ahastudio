// Main-stage side-by-side split: a primary tab (the stage's active window) plus one secondary tab
// shown beside it. Pure and dependency-free so tests can transpile it directly. The split never
// touches the persisted workspace layout: it only names two of the already open stage windows.

export type StageSplitDirection = 'horizontal' | 'vertical';
export type StageSplitSlot = 'primary' | 'secondary';

export interface StageSplitState {
  open: boolean;
  /** The window shown in the secondary pane; `null` while the split is closed. */
  secondaryId: string | null;
  /** `horizontal` puts the panes side by side, `vertical` stacks them. */
  direction: StageSplitDirection;
  /** Share of the stage given to the primary pane. */
  ratio: number;
  focused: StageSplitSlot;
}

export const STAGE_SPLIT_MIN_RATIO = 0.2;
export const STAGE_SPLIT_MAX_RATIO = 0.8;
/** Below this stage width side-by-side panes get too cramped, so they stack instead. */
export const STAGE_SPLIT_NARROW_WIDTH = 880;

export const DEFAULT_STAGE_SPLIT: StageSplitState = Object.freeze({
  open: false,
  secondaryId: null,
  direction: 'horizontal',
  ratio: 0.5,
  focused: 'primary',
});

export function clampStageSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(STAGE_SPLIT_MAX_RATIO, Math.max(STAGE_SPLIT_MIN_RATIO, ratio));
}

export function closeStageSplit(state: StageSplitState): StageSplitState {
  if (!state.open && state.secondaryId === null && state.focused === 'primary') return state;
  return { ...state, open: false, secondaryId: null, focused: 'primary' };
}

/** True when the split can be shown for `primaryId` among the windows the stage may show. */
export function isStageSplitValid(state: StageSplitState, primaryId: string | null, visibleIds: readonly string[]): boolean {
  return Boolean(
    state.open && state.secondaryId && primaryId
    && state.secondaryId !== primaryId
    && visibleIds.includes(primaryId)
    && visibleIds.includes(state.secondaryId),
  );
}

/**
 * The split as it can be shown right now: a secondary that is the primary, missing, closed, or not
 * among the visible windows (another folder or Workstream) shows no split. The stored state is not
 * changed, so coming back to a folder whose pair is still open shows the split again.
 */
export function resolveStageSplit(state: StageSplitState, primaryId: string | null, visibleIds: readonly string[]): StageSplitState {
  return isStageSplitValid(state, primaryId, visibleIds) ? state : closeStageSplit(state);
}

/** Side-by-side panes stack when the stage is narrower than {@link STAGE_SPLIT_NARROW_WIDTH}. */
export function effectiveStageSplitDirection(direction: StageSplitDirection, stageWidth: number | null | undefined): StageSplitDirection {
  return direction === 'horizontal' && typeof stageWidth === 'number' && stageWidth > 0 && stageWidth < STAGE_SPLIT_NARROW_WIDTH
    ? 'vertical'
    : direction;
}

/**
 * The window to show beside `primaryId`: the first usable preferred id, otherwise the tab after the
 * primary in tab order, otherwise the one before it. `null` when no other window is open.
 */
export function pickStageSplitCandidate(
  primaryId: string | null,
  visibleIds: readonly string[],
  preferred: readonly (string | null | undefined)[] = [],
): string | null {
  for (const id of preferred) {
    if (id && id !== primaryId && visibleIds.includes(id)) return id;
  }
  const index = primaryId ? visibleIds.indexOf(primaryId) : -1;
  if (index >= 0) {
    for (let i = index + 1; i < visibleIds.length; i++) if (visibleIds[i] !== primaryId) return visibleIds[i];
    for (let i = index - 1; i >= 0; i--) if (visibleIds[i] !== primaryId) return visibleIds[i];
    return null;
  }
  return visibleIds.find((id) => id !== primaryId) ?? null;
}

export interface StageSplitResult {
  state: StageSplitState;
  /** The window that should be the stage's active (primary) window afterwards. */
  primaryId: string | null;
}

/**
 * Shows `id` in the secondary pane. When `id` is already the primary, the panes trade places: the
 * current secondary (or another open tab) becomes the primary, so the two ids never match.
 */
export function openInStageSplit(
  state: StageSplitState,
  primaryId: string | null,
  id: string,
  visibleIds: readonly string[],
  preferredPrimary: readonly (string | null | undefined)[] = [],
): StageSplitResult {
  if (!visibleIds.includes(id)) return { state, primaryId };
  let nextPrimary = primaryId;
  if (!nextPrimary || nextPrimary === id || !visibleIds.includes(nextPrimary)) {
    const current = isStageSplitValid(state, primaryId, visibleIds) ? state.secondaryId : null;
    nextPrimary = pickStageSplitCandidate(id, visibleIds, [current, ...preferredPrimary]);
    if (!nextPrimary) return { state, primaryId };
  }
  return { state: { ...state, open: true, secondaryId: id, focused: 'secondary' }, primaryId: nextPrimary };
}

/** Opens the split beside `primaryId` with a suitable secondary, or closes it when open. */
export function toggleStageSplit(
  state: StageSplitState,
  primaryId: string | null,
  visibleIds: readonly string[],
  preferred: readonly (string | null | undefined)[] = [],
): StageSplitState {
  if (isStageSplitValid(state, primaryId, visibleIds)) return closeStageSplit(state);
  if (!primaryId || !visibleIds.includes(primaryId)) return closeStageSplit(state);
  const secondaryId = pickStageSplitCandidate(primaryId, visibleIds, preferred);
  if (!secondaryId) return closeStageSplit(state);
  return { ...state, open: true, secondaryId, focused: 'primary' };
}

/** Trades the two panes; focus stays on the same content. */
export function swapStageSplit(state: StageSplitState, primaryId: string | null, visibleIds: readonly string[]): StageSplitResult {
  if (!isStageSplitValid(state, primaryId, visibleIds)) return { state, primaryId };
  return {
    state: { ...state, secondaryId: primaryId, focused: state.focused === 'primary' ? 'secondary' : 'primary' },
    primaryId: state.secondaryId,
  };
}

/**
 * A tab picked from the tab bar (or any "show this tab" action). A tab already in the secondary pane
 * gets focus there instead of being shown twice; any other tab becomes the primary.
 */
export function selectStageSplitTab(state: StageSplitState, primaryId: string | null, id: string, visibleIds: readonly string[]): StageSplitResult {
  if (isStageSplitValid(state, primaryId, visibleIds) && state.secondaryId === id) {
    return { state: state.focused === 'secondary' ? state : { ...state, focused: 'secondary' }, primaryId };
  }
  return { state: state.focused === 'primary' ? state : { ...state, focused: 'primary' }, primaryId: id };
}

/**
 * A window was closed. Closing the secondary closes the split; closing the primary promotes the
 * secondary to primary and closes the split. Neither ever leaves a dead id behind.
 */
export function stageSplitAfterClose(state: StageSplitState, primaryId: string | null, closedId: string): StageSplitResult {
  if (state.secondaryId === closedId) return { state: closeStageSplit(state), primaryId: primaryId === closedId ? null : primaryId };
  if (state.open && state.secondaryId && primaryId === closedId) {
    return { state: closeStageSplit(state), primaryId: state.secondaryId };
  }
  return { state, primaryId: primaryId === closedId ? null : primaryId };
}

/** Drops a secondary whose window no longer exists anywhere (closed from the sidebar, a worktree release). */
export function pruneStageSplit(state: StageSplitState, liveIds: ReadonlySet<string> | readonly string[]): StageSplitState {
  if (!state.secondaryId) return state.open ? closeStageSplit(state) : state;
  const live = liveIds instanceof Set ? liveIds : new Set(liveIds as readonly string[]);
  return live.has(state.secondaryId) ? state : closeStageSplit(state);
}

export function focusStageSplit(state: StageSplitState, slot: StageSplitSlot): StageSplitState {
  if (state.focused === slot) return state;
  if (slot === 'secondary' && !state.open) return state;
  return { ...state, focused: slot };
}

export function setStageSplitRatio(state: StageSplitState, ratio: number): StageSplitState {
  const next = clampStageSplitRatio(ratio);
  return next === state.ratio ? state : { ...state, ratio: next };
}

export function setStageSplitDirection(state: StageSplitState, direction: StageSplitDirection): StageSplitState {
  return state.direction === direction ? state : { ...state, direction };
}

export function toggleStageSplitDirection(state: StageSplitState): StageSplitState {
  return { ...state, direction: state.direction === 'horizontal' ? 'vertical' : 'horizontal' };
}

/** Ratio for a pointer at `offset` px inside a stage `size` px long (minus the divider). */
export function stageSplitRatioAt(offset: number, size: number): number {
  if (!(size > 0)) return 0.5;
  return clampStageSplitRatio(offset / size);
}

/** Keyboard nudge for the divider: arrows move 2%, Home / End jump to the limits. */
export function stageSplitRatioForKey(ratio: number, key: string, direction: StageSplitDirection): number | null {
  const back = direction === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';
  const forward = direction === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
  if (key === back) return clampStageSplitRatio(ratio - 0.02);
  if (key === forward) return clampStageSplitRatio(ratio + 0.02);
  if (key === 'Home') return STAGE_SPLIT_MIN_RATIO;
  if (key === 'End') return STAGE_SPLIT_MAX_RATIO;
  return null;
}

export interface StageSlotVisibility {
  hidden: boolean;
  interactive: boolean;
  slot: StageSplitSlot | null;
}

/** Visibility of a retained stage tab when up to two tabs (primary and secondary) are shown. */
export function stageSplitVisibility(
  id: string,
  primaryId: string | null | undefined,
  secondaryId: string | null | undefined,
  overlayOpen: boolean,
): StageSlotVisibility {
  const slot: StageSplitSlot | null = primaryId && id === primaryId ? 'primary' : secondaryId && id === secondaryId ? 'secondary' : null;
  return { hidden: slot === null, interactive: slot !== null && !overlayOpen, slot };
}
