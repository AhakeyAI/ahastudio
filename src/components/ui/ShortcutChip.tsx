// ShortcutChip — platform-correct keyboard shortcut label.
// Pass logical keys (`['Mod', 'Shift', 'K']`); `Mod` is ⌘ on macOS and Ctrl
// elsewhere, so the chip always matches a handler that checks metaKey on macOS
// and ctrlKey on Windows/Linux.
// Adapted from Orca src/renderer/src/components/ui/ShortcutKeyCombo.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import type { HTMLAttributes } from 'react';
import { cx } from './class-names';

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
    || navigator.platform
    || '';
  return /mac/i.test(platform) || /Mac OS X|Macintosh/.test(navigator.userAgent ?? '');
}

const MAC_LABELS: Record<string, string> = {
  mod: '⌘', cmd: '⌘', meta: '⌘', ctrl: '⌃', control: '⌃', alt: '⌥', option: '⌥', shift: '⇧',
  enter: '↩', return: '↩', backspace: '⌫', delete: '⌦', escape: 'Esc', esc: 'Esc', tab: '⇥',
  up: '↑', down: '↓', left: '←', right: '→', arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→',
  space: 'Space',
};

const OTHER_LABELS: Record<string, string> = {
  mod: 'Ctrl', cmd: 'Ctrl', meta: 'Win', ctrl: 'Ctrl', control: 'Ctrl', alt: 'Alt', option: 'Alt',
  shift: 'Shift', enter: 'Enter', return: 'Enter', backspace: 'Backspace', delete: 'Del', escape: 'Esc',
  esc: 'Esc', tab: 'Tab', up: '↑', down: '↓', left: '←', right: '→', arrowup: '↑', arrowdown: '↓',
  arrowleft: '←', arrowright: '→', space: 'Space',
};

export function shortcutKeyLabels(keys: readonly string[], mac: boolean = isMacPlatform()): string[] {
  const table = mac ? MAC_LABELS : OTHER_LABELS;
  return keys.map((key) => table[key.toLowerCase()] ?? (key.length === 1 ? key.toUpperCase() : key));
}

/** `['Mod','K']` → `⌘K` on macOS, `Ctrl+K` elsewhere. */
export function formatShortcut(keys: readonly string[], mac: boolean = isMacPlatform()): string {
  return shortcutKeyLabels(keys, mac).join(mac ? '' : '+');
}

export interface ShortcutChipProps extends HTMLAttributes<HTMLElement> {
  keys: readonly string[];
  /** Overrides platform detection (tests, previews). */
  mac?: boolean;
}

export function ShortcutChip({ keys, mac, className, ...props }: ShortcutChipProps) {
  const label = formatShortcut(keys, mac ?? isMacPlatform());
  return (
    <kbd className={cx('aha-ui-shortcut', className)} {...props}>
      {label}
    </kbd>
  );
}
