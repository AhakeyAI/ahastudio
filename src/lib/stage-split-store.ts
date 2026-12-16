// Remembers the main-stage split between launches. Only the person's layout preferences and the last
// pair are kept; the pair is reconciled against the open windows on mount (resolveStageSplit), so a
// stale id never renders. Lives in localStorage, never in the persisted workspace layout.
import {
  DEFAULT_STAGE_SPLIT,
  clampStageSplitRatio,
  type StageSplitState,
} from './stage-split-model';

export const STAGE_SPLIT_STORAGE_KEY = 'aha.stageSplit';

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function parseStageSplit(raw: string | null | undefined): StageSplitState {
  if (!raw) return DEFAULT_STAGE_SPLIT;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return DEFAULT_STAGE_SPLIT;
  }
  if (!value || typeof value !== 'object') return DEFAULT_STAGE_SPLIT;
  const record = value as Record<string, unknown>;
  const direction = record.direction === 'vertical' ? 'vertical' : 'horizontal';
  const ratio = typeof record.ratio === 'number' ? clampStageSplitRatio(record.ratio) : DEFAULT_STAGE_SPLIT.ratio;
  const secondaryId = typeof record.secondaryId === 'string' && record.secondaryId ? record.secondaryId : null;
  const open = record.open === true && secondaryId !== null;
  return { open, secondaryId: open ? secondaryId : null, direction, ratio, focused: 'primary' };
}

export function serializeStageSplit(state: StageSplitState): string {
  return JSON.stringify({
    open: state.open && Boolean(state.secondaryId),
    secondaryId: state.open ? state.secondaryId : null,
    direction: state.direction,
    ratio: clampStageSplitRatio(state.ratio),
  });
}

export function readStageSplit(storage: StorageLike | undefined): StageSplitState {
  try {
    return parseStageSplit(storage?.getItem(STAGE_SPLIT_STORAGE_KEY));
  } catch {
    return DEFAULT_STAGE_SPLIT;
  }
}

export function writeStageSplit(storage: StorageLike | undefined, state: StageSplitState): void {
  try {
    storage?.setItem(STAGE_SPLIT_STORAGE_KEY, serializeStageSplit(state));
  } catch {
    // Storage full or unavailable: the split still works for this launch.
  }
}
