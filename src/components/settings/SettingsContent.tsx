import { useEffect, useRef } from 'react';
import type { SettingsSection } from '../../types';
import { AboutSettingsPanel } from '../AboutSettingsPanel';
import { AgentDefaultsSettingsPanel } from '../AgentDefaultsSettingsPanel';
import { AgentHooksPanel } from '../AgentHooksPanel';
import { AppearanceSettingsPanel } from '../AppearanceSettingsPanel';
import { AppUpdateSettingsPanel } from '../AppUpdateSettingsPanel';
import { EnvironmentSettingsPanel } from '../EnvironmentSettingsPanel';
import { ForgeSettingsPanel } from '../ForgeSettingsPanel';
import { LocalToolsPage } from '../LocalToolsPage';
import { MemorySettingsPanel } from '../MemorySettingsPanel';
import { SwarmSettingsPanel } from '../SwarmSettingsPanel';
import { TerminalSettingsPanel } from '../TerminalSettingsPanel';
import { VoiceInputSettingsPanel, type VoiceLockController } from '../VoiceInputSettingsPanel';

/** A request to open one setting: its row is scrolled into view and highlighted once. */
export interface SettingsTarget {
  section: SettingsSection;
  settingId?: string;
  /** Expands this CLI on the 本机 CLI page. */
  toolId?: string;
  nonce: number;
}

// Panels that read their state over IPC render their rows late; past this the jump is given up.
const TARGET_WAIT_MS = 3000;

export function SettingsContent({ section, onSectionChange, target = null, voiceLock, onOpenQuickStart }: {
  section: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  target?: SettingsTarget | null;
  voiceLock?: VoiceLockController;
  onOpenQuickStart?: () => void;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const settingId = target?.section === section ? target.settingId : undefined;
  const toolId = target?.section === section ? target.toolId : undefined;
  const nonce = target?.nonce;

  useEffect(() => {
    if (rootRef.current) rootRef.current.scrollTop = 0;
  }, [section]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !settingId) return;
    let flashed: HTMLElement | null = null;
    let timer = 0;
    const reveal = () => {
      const row = root.querySelector<HTMLElement>(`[data-setting-id="${CSS.escape(settingId)}"]`);
      if (!row) return false;
      flashed = row;
      const tall = row.offsetHeight > root.clientHeight * 0.6;
      row.scrollIntoView({ block: tall ? 'start' : 'center' });
      row.dataset.flash = 'true';
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { delete row.dataset.flash; }, 1600);
      return true;
    };
    const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
    if (!reveal()) {
      observer.observe(root, { childList: true, subtree: true });
      timer = window.setTimeout(() => observer.disconnect(), TARGET_WAIT_MS);
    }
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      if (flashed) delete flashed.dataset.flash;
    };
  }, [section, settingId, nonce]);

  return (
    <main className="settings-content scrollbar-editor" ref={rootRef}>
      {section === 'appearance' && <AppearanceSettingsPanel />}
      {section === 'terminal' && <TerminalSettingsPanel />}
      {section === 'voice-input' && <VoiceInputSettingsPanel {...(voiceLock ? { voiceLock } : {})} />}
      {section === 'cli-agents' && (
        <LocalToolsPage
          key={toolId ? nonce : 'default'}
          onOpenSection={onSectionChange}
          {...(toolId ? { focusTool: toolId } : {})}
          {...(onOpenQuickStart ? { onOpenQuickStart } : {})}
        />
      )}
      {section === 'agent-defaults' && <AgentDefaultsSettingsPanel onOpenSection={onSectionChange} />}
      {section === 'collaboration' && <SwarmSettingsPanel />}
      {section === 'memory' && <MemorySettingsPanel />}
      {section === 'environment' && <EnvironmentSettingsPanel />}
      {section === 'hooks' && <AgentHooksPanel onOpenSection={onSectionChange} />}
      {section === 'forge' && <ForgeSettingsPanel />}
      {section === 'updates' && <AppUpdateSettingsPanel />}
      {section === 'about' && <AboutSettingsPanel />}
    </main>
  );
}
