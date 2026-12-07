// Mirrors the resolved appearance onto <html data-appearance> so every surface
// (main window, settings view, portals/overlays) reads one theme source.
// Swap-lock pattern ported from Orca src/renderer/src/app-shell/appearance/document-theme.ts (MIT).

import type { TerminalAppearance } from './terminal-appearance';

export const THEME_TRANSITION_DISABLED_CLASS = 'theme-transition-disabled';

interface AppearanceSource {
  subscribe(listener: () => void): () => void;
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
  applyDocumentAppearance(source.getAppearance());
  return source.subscribe(() => applyDocumentAppearance(source.getAppearance()));
}
