/**
 * Keyboard routing for the workspace. Global and tab-level shortcuts work whatever the active tab
 * is (terminal, desktop conversation, or the empty landing); split and pane shortcuts need a PTY tab.
 * Mod+[ / Mod+] step back / forward through visited tabs.
 * Mod+\ toggles the main-stage split (two tabs side by side), separate from a terminal's own panes.
 * `Mod` is ⌘ on macOS and Ctrl elsewhere.
 */

export type WorkspaceShortcut =
  | 'quick-jump'
  | 'open-settings'
  | 'toggle-sidebar'
  | 'new-conversation'
  | 'toggle-right-panel'
  | 'toggle-activity'
  | 'toggle-code-review'
  | 'toggle-stage-split'
  | 'nav-back'
  | 'nav-forward'
  | 'prev-tab'
  | 'next-tab'
  | 'close-tab'
  | 'split-horizontal'
  | 'split-vertical'
  | 'prev-pane'
  | 'next-pane';

export interface ShortcutKeyEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export interface ShortcutContext {
  mac: boolean;
  /** Focus is in an xterm (its helper textarea). */
  inTerminal: boolean;
  /** Focus is in a non-terminal text field (input, textarea, select, contenteditable). */
  inTextField: boolean;
  /** Focus is inside a dialog or another modal surface that owns its keys. */
  inDialog: boolean;
  activeKind: 'terminal' | 'session' | 'none';
}

export function resolveWorkspaceShortcut(event: ShortcutKeyEvent, ctx: ShortcutContext): WorkspaceShortcut | null {
  if (event.isComposing || event.keyCode === 229) return null;
  if (ctx.inDialog) return null;
  const key = event.key.toLowerCase();
  const mod = ctx.mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;

  // Ctrl+, has no meaning in shells or editors, so settings open from anywhere.
  if (mod && !event.shiftKey && !event.altKey && event.key === ',') return 'open-settings';

  if (mod && !event.shiftKey && !event.altKey && key === 'b') {
    // Ctrl+B is readline's back-char and the tmux prefix; only ⌘B is free inside a terminal.
    if (ctx.inTerminal && !ctx.mac) return null;
    return 'toggle-sidebar';
  }

  if (mod && !event.shiftKey && !event.altKey && (key === 'k' || key === 'n')) {
    // Ctrl+K / Ctrl+N are readline and editor keys inside a shell; only ⌘ is free there.
    if (ctx.inTerminal && !ctx.mac) return null;
    return key === 'k' ? 'quick-jump' : 'new-conversation';
  }

  if (mod && !event.shiftKey && !event.altKey && event.key === '\\') {
    // Ctrl+\ is SIGQUIT inside a shell; only ⌘\ is free there.
    if (ctx.inTerminal && !ctx.mac) return null;
    return ctx.activeKind === 'none' ? null : 'toggle-stage-split';
  }

  if (mod && !event.shiftKey && !event.altKey && (event.key === '[' || event.key === ']')) {
    // Ctrl+[ is Escape and Ctrl+] is the telnet escape inside a shell; only ⌘ is free there.
    if (ctx.inTerminal && !ctx.mac) return null;
    return event.key === '[' ? 'nav-back' : 'nav-forward';
  }

  if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return null;
  if (key === 'g') return 'toggle-right-panel';
  if (key === 'a') return 'toggle-activity';
  if (key === 'r') return 'toggle-code-review';
  if (event.key === 'PageUp') return ctx.activeKind === 'none' ? null : 'prev-tab';
  if (event.key === 'PageDown') return ctx.activeKind === 'none' ? null : 'next-tab';
  if (key === 'w') return ctx.activeKind === 'none' ? null : 'close-tab';

  if (ctx.activeKind !== 'terminal' || ctx.inTextField) return null;
  if (key === 'd') return 'split-horizontal';
  if (key === 'e') return 'split-vertical';
  if (event.key === '[' || event.key === '{') return 'prev-pane';
  if (event.key === ']' || event.key === '}') return 'next-pane';
  return null;
}

export type OverlayShortcutAction = 'close-overlay' | 'dismiss-and-run' | 'blocked';

/**
 * While an embedded view (settings) covers the stage: Mod+, toggles back to the workspace, keys that
 * open something new dismiss the view first so the result is visible, and keys that act on the
 * hidden tab, pane or sidebar do nothing.
 */
export function overlayShortcutAction(shortcut: WorkspaceShortcut): OverlayShortcutAction {
  switch (shortcut) {
    case 'open-settings':
      return 'close-overlay';
    case 'quick-jump':
    case 'new-conversation':
    case 'toggle-right-panel':
    case 'toggle-activity':
    case 'toggle-code-review':
      return 'dismiss-and-run';
    default:
      return 'blocked';
  }
}

/** Reads the focus context from the event target. */
export function shortcutFocusContext(target: EventTarget | null): Pick<ShortcutContext, 'inTerminal' | 'inTextField' | 'inDialog'> {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return { inTerminal: false, inTextField: false, inDialog: false };
  const inTerminal = target.classList.contains('xterm-helper-textarea') || Boolean(target.closest('.xterm'));
  const inTextField = !inTerminal && Boolean(target.closest('input, select, textarea, [contenteditable="true"], [contenteditable=""]'));
  const inDialog = Boolean(target.closest('[role="dialog"], [role="alertdialog"]'));
  return { inTerminal, inTextField, inDialog };
}
