// Ported from Orca (https://github.com/stablyai/orca), MIT License,
// Copyright (c) 2026 Lovecast Inc. — src/renderer/src/lib/window-activity/offscreen-animation-pause.ts
// Document visibility pause adapted from T3 Code apps/web/src/lib/visibleAnimation.ts (MIT, Copyright (c) 2026 T3 Tools Inc.).

// Running CSS animations make the compositor tick every refresh even when scrolled out of view,
// clipped, or while the desktop window is hidden/minimized.
export const OFFSCREEN_ANIMATION_ATTRIBUTE = 'data-animation-offscreen';
export const WINDOW_HIDDEN_ATTRIBUTE = 'data-window-hidden';

interface ObservedTarget {
  attribute: string;
  intersecting: boolean;
}

let observer: IntersectionObserver | null = null;
let observedCount = 0;
let listeningVisibility = false;
// Entries can arrive after unobserve; only registered targets are marked.
const targets = new Map<Element, ObservedTarget>();

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function syncTarget(element: Element, state: ObservedTarget): void {
  element.toggleAttribute(state.attribute, !state.intersecting || isDocumentHidden());
}

function onVisibilityChange(): void {
  for (const [element, state] of targets) syncTarget(element, state);
}

function getObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver !== 'function') return null;
  if (!observer) {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const state = targets.get(entry.target);
        if (!state) continue;
        state.intersecting = entry.isIntersecting;
        syncTarget(entry.target, state);
      }
    });
  }
  if (!listeningVisibility && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
    listeningVisibility = true;
  }
  return observer;
}

function observe(element: Element | null, attribute: string): () => void {
  const shared = getObserver();
  if (element === null || shared === null) return () => {};
  const state: ObservedTarget = { attribute, intersecting: true };
  targets.set(element, state);
  if (isDocumentHidden()) syncTarget(element, state);
  shared.observe(element);
  observedCount++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    shared.unobserve(element);
    targets.delete(element);
    element.removeAttribute(attribute);
    observedCount--;
    if (observedCount === 0) {
      shared.disconnect();
      observer = null;
      if (listeningVisibility && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        listeningVisibility = false;
      }
    }
  };
}

/** Marks the element while it is outside the viewport or the window is hidden so CSS stops its animation. */
export function observeOffscreenAnimation(element: Element | null): () => void {
  return observe(element, OFFSCREEN_ANIMATION_ATTRIBUTE);
}

/** Number of elements the shared observer currently watches (diagnostics and tests). */
export function observedOffscreenAnimationCount(): number {
  return observedCount;
}

/** Mirrors `document.visibilityState === 'hidden'` onto `<html data-window-hidden>` to pause all CSS animations. */
export function bindDocumentVisibilityPause(
  doc: Pick<Document, 'visibilityState' | 'documentElement' | 'addEventListener' | 'removeEventListener'> | undefined =
    typeof document !== 'undefined' ? document : undefined,
): () => void {
  if (!doc || !doc.documentElement) return () => {};
  const apply = () => {
    doc.documentElement.toggleAttribute(WINDOW_HIDDEN_ATTRIBUTE, doc.visibilityState === 'hidden');
  };
  apply();
  doc.addEventListener('visibilitychange', apply);
  return () => {
    doc.removeEventListener('visibilitychange', apply);
    doc.documentElement.removeAttribute(WINDOW_HIDDEN_ATTRIBUTE);
  };
}
