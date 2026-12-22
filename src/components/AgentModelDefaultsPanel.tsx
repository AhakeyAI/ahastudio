import { useState, useSyncExternalStore } from 'react';
import { globalModelRows, globalSetting } from '../lib/agent-model-settings';
import { launcherPrefs } from '../lib/launcher-catalog';
import type { AgentModelRole, OrchestrationSettings, OrchestrationSettingsPatch } from '../types';
import { AgentModelDialog, AgentModelRows } from './AgentModelEditor';
import { Button } from './ui';

/** Global model defaults of the three roles, for Workstreams without their own choice. */
export function AgentModelDefaultsPanel({ settings, onSave }: {
  settings: OrchestrationSettings;
  onSave: (patch: OrchestrationSettingsPatch) => Promise<boolean>;
}) {
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const [editing, setEditing] = useState<AgentModelRole | null>(null);
  const models = settings.agentModels ?? {};
  const setting = (role: AgentModelRole) => globalSetting(models, role, prefs.defaultOrchestratorCli);
  return (
    <section className="settings-card" aria-label="Agent 模型">
      <div className="ams-section">
        <div className="ams-section-head">
          <h3>Agent 模型</h3>
          <Button variant="outline" size="sm" onClick={() => setEditing('coordinator')}>编辑</Button>
        </div>
        <p>协调者、Task agent 和 Swarm 成员默认使用的 CLI、模型和思考等级。每个 Workstream 可以在右侧「设置」标签里单独修改，只影响它自己。</p>
        <AgentModelRows rows={globalModelRows(models, prefs.defaultOrchestratorCli)} onEdit={setEditing} />
      </div>
      {editing && (
        <AgentModelDialog
          scope="global"
          initialRole={editing}
          settings={{ coordinator: setting('coordinator'), task: setting('task'), swarm: setting('swarm') }}
          onSave={async (role, next) => {
            if (!await onSave({ agentModels: { [role]: next } })) return '设置没有写入，请重试。';
            // New Workstreams take their CLI from the launcher default, so both stay the same choice.
            if (role === 'coordinator') launcherPrefs.update({ defaultOrchestratorCli: next?.cliId ?? null });
            return null;
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}
