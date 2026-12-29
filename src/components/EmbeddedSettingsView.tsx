import { ArrowLeft } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { requestHideBrowser } from '../lib/browser-store';
import type { SettingsSection } from '../types';
import { SettingsContent, type SettingsTarget } from './settings/SettingsContent';
import { SettingsNav } from './settings/SettingsNav';
import type { VoiceLockController } from './VoiceInputSettingsPanel';
import { ShortcutChip } from './ui';
import './settings-window.css';

/**
 * Settings shown inside the main window, below the titlebar. Esc or the back button returns to the
 * workspace; overlays (menus, dialogs) keep their own Esc.
 */
export function EmbeddedSettingsView({
  section,
  onSectionChange,
  onClose,
  voiceLock,
  backLabel = '返回工作区',
  focus = null,
  onOpenQuickStart,
}: {
  section: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  onClose: () => void;
  voiceLock: VoiceLockController;
  /** Where the back button (and Esc) returns to. */
  backLabel?: string;
  /** A deep link to one setting or one CLI. */
  focus?: SettingsTarget | null;
  onOpenQuickStart?: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [target, setTarget] = useState<SettingsTarget | null>(focus);
  useEffect(() => setTarget(focus), [focus]);

  // The native browser view paints above all HTML, so it must hide while settings cover the stage.
  useEffect(() => requestHideBrowser(), []);

  useEffect(() => {
    rootRef.current?.querySelector<HTMLElement>('.settings-nav button[aria-current="page"]')?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const findKey = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f';
      if (event.key !== 'Escape' && !findKey) return;
      const eventTarget = event.target instanceof Element ? event.target : null;
      // Menus, popovers and dialogs portal outside this view and close themselves first.
      if (eventTarget && !rootRef.current?.contains(eventTarget) && eventTarget !== document.body) return;
      // A dialog left inside a hidden (retained) tab is not on screen and does not own Escape.
      const openDialog = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]'))
        .some((el) => !el.closest('[data-stage-hidden]'));
      if (openDialog) return;
      event.preventDefault();
      if (findKey) searchRef.current?.select();
      else onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const select = (next: SettingsSection) => {
    setTarget(null);
    onSectionChange(next);
  };

  return (
    <div className="settings-window is-embedded" ref={rootRef} role="region" aria-label="设置">
      <SettingsNav
        section={section}
        onSelect={select}
        onOpenEntry={(entry) => {
          setTarget({ section: entry.section, settingId: entry.settingId, nonce: Date.now() });
          onSectionChange(entry.section);
        }}
        searchRef={searchRef}
        lead={(
          <button type="button" className="settings-back" onClick={onClose}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>{backLabel}</span>
            <ShortcutChip keys={['Esc']} />
          </button>
        )}
      />
      <SettingsContent
        section={section}
        onSectionChange={select}
        target={target}
        voiceLock={voiceLock}
        {...(onOpenQuickStart ? { onOpenQuickStart } : {})}
      />
    </div>
  );
}
