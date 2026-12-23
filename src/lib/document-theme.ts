// Mirrors the resolved appearance onto <html data-appearance> so every surface
// (main window, settings view, portals/overlays) reads one theme source.
// Swap-lock pattern ported from Orca src/renderer/src/app-shell/appearance/document-theme.ts (MIT).

import type { TerminalAppearance } from './terminal-appearance';
import { bindDocumentVisibilityPause } from './offscreen-animation-pause';
import { applySeedsToDocument, canvasColors, resolveSeeds, visualStyleStore } from './visual-style';

export const THEME_TRANSITION_DISABLED_CLASS = 'theme-transition-disabled';

interface AppearanceSource {
  subscribe(listener: () => void): () => void;
  subscribeAppearance?(listener: () => void): () => void;
  getAppearance(): TerminalAppearance;
}

export function applyDocumentAppearance(appearance: TerminalAppearance, root: HTMLElement = document.documentElement): void {
  if (root.dataset.appearance === appearance) return;
  const isFirstPaint = root.dataset.appearance === undefined;
  if (!isFirstPaint) root.classList.add(THEME_TRANSITION_DISABLED_CLASS);
  root.dataset.appearance = appearance;
  root.style.colorScheme = appearance;
  if (isFirstPaint) return;
  // Force a style flush so the palette swaps in one frame before transitions come back.
  void root.offsetWidth;
  requestAnimationFrame(() => root.classList.remove(THEME_TRANSITION_DISABLED_CLASS));
}

export function bindDocumentAppearance(source: AppearanceSource): () => void {
  let lastCanvas = '';
  let lastSeeds: { appearance: TerminalAppearance; style: unknown } | null = null;
  const apply = () => {
    const appearance = source.getAppearance();
    const style = visualStyleStore.getState();
    // The source notifies on every terminal state change; only touch the root when it matters.
    if (lastSeeds?.appearance === appearance && lastSeeds.style === style) return;
    lastSeeds = { appearance, style };
    // Seeds land before data-appearance flips so the swap repaints once with the final palette.
    applySeedsToDocument(resolveSeeds(style, appearance), document.documentElement);
    applyDocumentAppearance(appearance);
    const canvas = canvasColors(style);
    const key = `${canvas.light}|${canvas.dark}`;
    if (key !== lastCanvas) {
      lastCanvas = key;
      // The main process paints this before the renderer on the next launch (no startup flash).
      void window.vibeMeet?.windowControls?.setCanvasColors?.(canvas)?.catch(() => {});
    }
  };
  apply();
  const offAppearance = (source.subscribeAppearance ?? source.subscribe)(apply);
  const offStyle = visualStyleStore.subscribe(apply);
  const offVisibility = bindDocumentVisibilityPause();
  return () => {
    offAppearance();
    offStyle();
    offVisibility();
  };
}
