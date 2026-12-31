// Bottom sidebar utility bar with an in-place undo notice occupying the trailing free space.
// Adapted from T3 Code (apps/web/src/components/sidebar/SidebarChrome.tsx &
// SidebarThreadUndoNotice.tsx, MIT, Copyright (c) 2026 T3 Tools Inc.).

import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { Undo2 } from 'lucide-react';
import { sidebarUndoStore } from '../../lib/sidebar-undo';
import { formatShortcut } from '../ui';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function SidebarFooterBar({
  footer,
  shortcutsBlocked = false,
}: {
  footer?: ReactNode;
  shortcutsBlocked?: boolean;
}) {
  const undoNotice = useSyncExternalStore(sidebarUndoStore.subscribe, sidebarUndoStore.getSnapshot);

  // Capture Mod+Z while an undo notice is live (outside editable fields, terminals, dialogs, or overlays).
  useEffect(() => {
    if (!undoNotice || shortcutsBlocked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.shiftKey || event.altKey) return;
      const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.key.toLowerCase() !== 'z') return;
      if (isEditableElement(event.target)) return;
      if (event.target instanceof HTMLElement && event.target.closest('.xterm')) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      if (sidebarUndoStore.undoLatest()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [undoNotice, shortcutsBlocked]);

  if (!footer && !undoNotice) return null;

  return (
    <div className="sb-footer">
      {footer && <div className="sb-footer-tools">{footer}</div>}
      {undoNotice && (
        <div className="sb-undo-notice" role="status" aria-live="polite" title={undoNotice.detail}>
          <span className="sb-undo-label">{undoNotice.label}</span>
          <button
            type="button"
            className="sb-undo-btn"
            aria-label={`${undoNotice.detail}，撤销 (${formatShortcut(['Mod', 'Z'])})`}
            onClick={() => sidebarUndoStore.undoLatest()}
          >
            <Undo2 size={12} aria-hidden="true" />
            <span>撤销</span>
          </button>
        </div>
      )}
    </div>
  );
}
