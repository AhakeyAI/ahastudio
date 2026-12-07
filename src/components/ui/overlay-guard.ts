// Shared overlay behavior for the Radix wrappers in this folder: IME-safe
// Escape, the no-drag escape hatch from Electron titlebar drag regions, and
// hiding the native browser view while an overlay is up.
//
// IME Escape handling adapted from Orca
// src/renderer/src/lib/text-input/ime/ime-overlay-escape.ts
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { useEffect, type CSSProperties } from 'react';
import { requestHideBrowser } from '../../lib/browser-store';

/** Class applied to every floating surface; ui.css maps it to `-webkit-app-region: no-drag`. */
export const NO_DRAG_CLASS = 'aha-ui-no-drag';

// Titlebar drag regions swallow clicks regardless of z-index, so floating
// surfaces opt out inline too (the class alone loses if ui.css is not loaded).
export const NO_DRAG_STYLE = { WebkitAppRegion: 'no-drag' } as CSSProperties;

/** True when the key event belongs to an active IME composition (e.g. Chinese pinyin candidate list). */
export function isImeCompositionEvent(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean {
  return event.isComposing === true || event.keyCode === 229;
}

/**
 * Radix dismisses overlays from a document-level capture listener, before the
 * focused text field sees the key. An Escape that only cancels an IME
 * candidate list must not also close the dialog / popover / menu.
 */
export function handleImeSafeEscape(
  event: KeyboardEvent,
  onEscapeKeyDown?: (event: KeyboardEvent) => void,
): void {
  if (isImeCompositionEvent(event)) {
    event.preventDefault();
    return;
  }
  onEscapeKeyDown?.(event);
}

/**
 * The embedded browser is a native WebContentsView painted above all renderer
 * HTML. Mount this inside an overlay's content so the view is hidden for as
 * long as the overlay is mounted; `requestHideBrowser` is ref-counted and
 * restores the view when the last overlay closes.
 */
export function useHideBrowserWhileMounted(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    return requestHideBrowser();
  }, [enabled]);
}

/** Render-nothing form of `useHideBrowserWhileMounted`, for placing inside Radix content. */
export function BrowserHideGuard({ enabled = true }: { enabled?: boolean }): null {
  useHideBrowserWhileMounted(enabled);
  return null;
}

export function mergeNoDragStyle(style?: CSSProperties): CSSProperties {
  return style ? { ...style, ...NO_DRAG_STYLE } : NO_DRAG_STYLE;
}
