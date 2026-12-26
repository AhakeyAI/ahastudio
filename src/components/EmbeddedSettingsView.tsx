import { ArrowLeft } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { requestHideBrowser } from '../lib/browser-store';
import type { SettingsSection } from '../types';
import { AppearanceSettingsPanel } from './AppearanceSettingsPanel';
import { CollaborationSettingsPanel } from './CollaborationSettingsPanel';
import { AppUpdateSettingsPanel } from './AppUpdateSettingsPanel';
import { CliAgentSettingsPanel, type CliAgentFocus } from './CliAgentSettingsPanel';
import { SettingsAppInfo } from './SettingsAppInfo';
import { SETTINGS_SECTIONS } from '../lib/settings-sections';
import { TerminalSettingsPanel } from './TerminalSettingsPanel';
import { VoiceInputSettingsPanel, type VoiceLockController } from './VoiceInputSettingsPanel';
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
  cliFocus = null,
  onOpenQuickStart,
}: {
  section: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  onClose: () => void;
  voiceLock: VoiceLockController;
  /** Where the back button (and Esc) returns to. */
  backLabel?: string;
  /** Opens CLI 与 Agent on a tab, optionally with one tool expanded. */
  cliFocus?: CliAgentFocus | null;
  onOpenQuickStart?: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // The native browser view paints above all HTML, so it must hide while settings cover the stage.
  useEffect(() => requestHideBrowser(), []);

  useEffect(() => {
    rootRef.current?.querySelector<HTMLElement>('.settings-nav button[aria-current="page"]')?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const target = event.target instanceof Element ? event.target : null;
      // Menus, popovers and dialogs portal outside this view and close themselves first.
      if (target && !rootRef.current?.contains(target) && target !== document.body) return;
      // A dialog left inside a hidden (retained) tab is not on screen and does not own Escape.
      const openDialog = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]'))
        .some((el) => !el.closest('[data-stage-hidden]'));
      if (openDialog) return;
      event.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="settings-window is-embedded" ref={rootRef} role="region" aria-label="设置">
      <nav className="settings-nav" aria-label="设置分区">
        <button type="button" className="settings-back" onClick={onClose}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{backLabel}</span>
          <ShortcutChip keys={['Esc']} />
        </button>
        <h1 className="settings-nav-title">设置</h1>
        {SETTINGS_SECTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={section === item.id ? 'is-active' : undefined}
            aria-current={section === item.id ? 'page' : undefined}
            onClick={() => onSectionChange(item.id)}
          >
            {item.label}
          </button>
        ))}
        <SettingsAppInfo onOpenUpdates={() => onSectionChange('updates')} />
      </nav>
      <main className="settings-content scrollbar-editor">
        {section === 'appearance' && <AppearanceSettingsPanel />}
        {section === 'terminal' && <TerminalSettingsPanel />}
        {section === 'voice-input' && <VoiceInputSettingsPanel voiceLock={voiceLock} />}
        {section === 'cli-agents' && (
          <CliAgentSettingsPanel
            key={cliFocus?.nonce ?? 'default'}
            {...(cliFocus ? { initialTab: cliFocus.tab, ...(cliFocus.toolId ? { focusTool: cliFocus.toolId } : {}) } : {})}
            {...(onOpenQuickStart ? { onOpenQuickStart } : {})}
          />
        )}
        {section === 'updates' && <AppUpdateSettingsPanel />}
        {section === 'collaboration' && <CollaborationSettingsPanel />}
      </main>
    </div>
  );
}
