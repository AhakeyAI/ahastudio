// Ported from Orca (https://github.com/stablyai/orca), MIT License,
// Copyright (c) 2026 Lovecast Inc. — src/renderer/src/lib/window-activity/offscreen-animation-pause.ts

// Running CSS animations make the compositor tick every refresh even when scrolled out of view or clipped.
export const OFFSCREEN_ANIMATION_ATTRIBUTE = 'data-animation-offscreen';

let observer: IntersectionObserver | null = null;
let observedCount = 0;
// Entries can arrive after unobserve; only registered targets are marked.
const attributeByTarget = new Map<Element, string>();

function getObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver !== 'function') return null;
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const attribute = attributeByTarget.get(entry.target);
      if (attribute !== undefined) entry.target.toggleAttribute(attribute, !entry.isIntersecting);
    }
  });
  return observer;
}

function observe(element: Element | null, attribute: string): () => void {
  const shared = getObserver();
  if (element === null || shared === null) return () => {};
  attributeByTarget.set(element, attribute);
  shared.observe(element);
  observedCount++;
  return () => {
    shared.unobserve(element);
    attributeByTarget.delete(element);
    element.removeAttribute(attribute);
    observedCount--;
    if (observedCount === 0) {
      shared.disconnect();
      observer = null;
    }
  };
}

/** Marks the element while it is outside the viewport so CSS can stop its animation. */
export function observeOffscreenAnimation(element: Element | null): () => void {
  return observe(element, OFFSCREEN_ANIMATION_ATTRIBUTE);
}

/** Number of elements the shared observer currently watches (diagnostics and tests). */
export function observedOffscreenAnimationCount(): number {
  return observedCount;
}
