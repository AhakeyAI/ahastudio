// Right-panel split between the change / file list and the preview below it.

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const PREVIEW_SPLIT_KEY = 'aha.rightPanel.previewSplit';
/** Share of the body height the list keeps by default (the preview gets the rest). */
export const PREVIEW_SPLIT_DEFAULT = 0.42;
/** Neither the list nor the preview gets shorter than this. */
export const PREVIEW_PANE_MIN_PX = 120;

/**
 * Clamps the list share so both panes keep `minPx`. Without a known height only the share range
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

/** List share after dragging the separator from `startY` to `currentY` in a body `totalPx` tall. */
export function splitFromDrag(startRatio: number, startY: number, currentY: number, totalPx: number, minPx = PREVIEW_PANE_MIN_PX): number {
  if (!(totalPx > 0)) return clampPreviewSplit(startRatio);
  return clampPreviewSplit(startRatio + (currentY - startY) / totalPx, totalPx, minPx);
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
