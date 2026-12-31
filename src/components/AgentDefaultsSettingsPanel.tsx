import { useOrchestrationSettings } from '../hooks/useOrchestrationSettings';
import type { SettingsSection } from '../types';
import { AgentModelDefaultsPanel } from './AgentModelDefaultsPanel';
import { AgentPermissionsSettingsSection, useAgentPermissionsSettings } from './AgentPermissionsSettingsSection';
import { SettingsPage } from './settings/SettingsLayout';

export function AgentDefaultsSettingsPanel({ onOpenSection }: { onOpenSection?: (section: SettingsSection) => void }) {
  const orchestration = useOrchestrationSettings();
  const permissions = useAgentPermissionsSettings();
  return (
    <SettingsPage title="模型与权限" description="所有 Agent 共用的默认值。单个 CLI 和单个 Workstream 可以有自己的设置。">
      {orchestration.error && <div className="settings-notice" data-tone="danger" role="alert">{orchestration.error}</div>}
      <AgentPermissionsSettingsSection model={permissions} {...(onOpenSection ? { onOpenClis: () => onOpenSection('cli-agents') } : {})} />
      {orchestration.settings && <AgentModelDefaultsPanel settings={orchestration.settings} onSave={orchestration.save} />}
    </SettingsPage>
  );
}
