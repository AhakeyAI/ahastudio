import { Minus, Plus } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { terminalSessionStore } from '../lib/terminal-session-store';
import { SettingsGroup, SettingsPage, SettingsRow } from './settings/SettingsLayout';
import { Button } from './ui';

const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 24;
const DEFAULT_FONT_SIZE = 14;

export function TerminalSettingsPanel() {
  const fontSize = useSyncExternalStore(terminalSessionStore.subscribeAppearance, terminalSessionStore.getFontSize);

  return (
    <SettingsPage title="终端" description="所有本地 CLI 和 Shell 终端的显示效果。">
      <SettingsGroup title="显示">
        <SettingsRow
          settingId="terminal-font-size"
          title="终端字号"
          description="立即应用到已打开的终端，与终端底部的字号控制同步。"
        >
          {fontSize !== DEFAULT_FONT_SIZE && (
            <Button variant="ghost" size="sm" onClick={() => terminalSessionStore.setFontSize(DEFAULT_FONT_SIZE)}>恢复默认</Button>
          )}
          <div className="settings-stepper" role="group" aria-label="终端字号">
            <button type="button" aria-label="减小字号" disabled={fontSize <= MIN_FONT_SIZE} onClick={() => terminalSessionStore.setFontSize(fontSize - 1)}>
              <Minus size={13} aria-hidden="true" />
            </button>
            <output aria-live="polite">{fontSize} px</output>
            <button type="button" aria-label="增大字号" disabled={fontSize >= MAX_FONT_SIZE} onClick={() => terminalSessionStore.setFontSize(fontSize + 1)}>
              <Plus size={13} aria-hidden="true" />
            </button>
          </div>
        </SettingsRow>
        <div className="settings-terminal-preview" style={{ fontSize }} aria-hidden="true">
          <div><span className="is-green">➜</span> workspace <span className="is-blue">git:(main)</span></div>
          <div>$ codex</div>
          <div className="is-muted">AhaStudio 已就绪</div>
        </div>
      </SettingsGroup>
    </SettingsPage>
  );
}
