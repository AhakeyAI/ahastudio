/**
 * Push-to-talk / tap-to-mute on the spacebar applies only while voice input is on, and only when
 * the space would not do anything else: never in text fields, terminals, buttons, menus or dialogs.
 */

export interface SpacebarEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

const INTERACTIVE_SELECTOR = [
  'input', 'textarea', 'select', 'button', 'a[href]', 'summary', '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]', '[role="menu"]', '[role="menuitem"]', '[role="menuitemradio"]', '[role="menuitemcheckbox"]',
  '[role="listbox"]', '[role="option"]', '[role="combobox"]', '[role="tab"]', '[role="checkbox"]', '[role="switch"]',
  '[role="radio"]', '[role="slider"]', '[role="dialog"]', '[role="alertdialog"]', '.xterm',
].join(', ');

export function isSpacebarOwnedByFocus(el: Element | null): boolean {
  if (!el) return false;
  if (typeof (el as Element).closest !== 'function') return false;
  if ((el as HTMLElement).isContentEditable) return true;
  return Boolean(el.closest(INTERACTIVE_SELECTOR));
}

export function shouldHandleSpacebar(event: SpacebarEvent, micEnabled: boolean, focused: Element | null): boolean {
  if (!micEnabled) return false;
  if (event.key !== ' ' && event.code !== 'Space') return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  return !isSpacebarOwnedByFocus(focused);
}
