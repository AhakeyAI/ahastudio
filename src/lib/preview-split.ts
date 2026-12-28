// Right-panel split between the preview and the change / file list to its right.

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const PREVIEW_SPLIT_KEY = 'aha.rightPanel.listShare';
/** Share of the body width the list keeps by default (the preview gets the rest). */
export const PREVIEW_SPLIT_DEFAULT = 0.38;
/** Neither the list nor the preview gets narrower than this. */
export const PREVIEW_PANE_MIN_PX = 120;

/**
 * Clamps the list share so both panes keep `minPx`. Without a known width only the share range
 * (0.1–0.9) applies; when the body cannot fit two minimum panes it splits evenly.
 */
export function clampPreviewSplit(ratio: number, totalPx?: number, minPx = PREVIEW_PANE_MIN_PX): number {
  const value = Number.isFinite(ratio) ? ratio : PREVIEW_SPLIT_DEFAULT;
  let lo = 0.1;
  let hi = 0.9;
  if (totalPx !== undefined && Number.isFinite(totalPx) && totalPx > 0) {
    if (totalPx < minPx * 2) return 0.5;
    lo = Math.max(lo, minPx / totalPx);
    hi = Math.min(hi, 1 - minPx / totalPx);
  }
  return Math.round(Math.min(hi, Math.max(lo, value)) * 1000) / 1000;
}

/** List share after dragging the separator from `startX` to `currentX` in a body `totalPx` wide; the list is on the right. */
export function splitFromDrag(startRatio: number, startX: number, currentX: number, totalPx: number, minPx = PREVIEW_PANE_MIN_PX): number {
  if (!(totalPx > 0)) return clampPreviewSplit(startRatio);
  return clampPreviewSplit(startRatio + (startX - currentX) / totalPx, totalPx, minPx);
}

export function readPreviewSplit(storage: KeyValueStorage | null | undefined): number {
  const raw = storage?.getItem(PREVIEW_SPLIT_KEY);
  if (raw === null || raw === undefined || raw.trim() === '') return PREVIEW_SPLIT_DEFAULT;
  return clampPreviewSplit(Number(raw));
}

export function writePreviewSplit(storage: KeyValueStorage | null | undefined, ratio: number): number {
  const next = clampPreviewSplit(ratio);
  try {
    storage?.setItem(PREVIEW_SPLIT_KEY, String(next));
  } catch {
    // Storage full or unavailable: the split still applies for this run.
  }
  return next;
}

/** The panel grows to this width when a preview opens beside its list. */
export const PREVIEW_BESIDE_LIST_WIDTH = 640;

/** Panel tabs whose list is hidden while a preview is open; each tab keeps its own choice. */
export const HIDDEN_LISTS_KEY = 'aha.rightPanel.hiddenLists';

export function readHiddenLists(storage: KeyValueStorage | null | undefined): string[] {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(HIDDEN_LISTS_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((tab): tab is string => typeof tab === 'string') : [];
  } catch {
    return [];
  }
}

export function toggleHiddenList(storage: KeyValueStorage | null | undefined, hidden: readonly string[], tab: string): string[] {
  const next = hidden.includes(tab) ? hidden.filter((one) => one !== tab) : [...hidden, tab];
  try {
    storage?.setItem(HIDDEN_LISTS_KEY, JSON.stringify(next));
  } catch {
    // Storage full or unavailable: the choice still applies for this run.
  }
  return next;
}
