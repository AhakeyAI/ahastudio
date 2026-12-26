import type { SettingsSection } from '../types';

export const SETTINGS_SECTIONS: ReadonlyArray<{ id: SettingsSection; label: string }> = [
  { id: 'appearance', label: '外观' },
  { id: 'terminal', label: '终端' },
  { id: 'voice-input', label: '语音输入' },
  { id: 'cli-agents', label: 'CLI 与 Agent' },
  { id: 'collaboration', label: '跨设备协作' },
  { id: 'updates', label: '应用更新' },
];
