import { InitialMain } from './artifacts/RoomComposerConfigPopover';
import { useState, useSyncExternalStore } from 'react';
import { customKindRole, globalKindRows, globalModelRows, globalSetting, KIND_LIMITS, storedSettings } from '../lib/agent-model-settings';
import { launcherPrefs } from '../lib/launcher-catalog';
import type { AgentModelRole, CustomTaskKindId, OrchestrationSettings, OrchestrationSettingsPatch } from '../types';
import { AgentModelDialog, AgentModelRows } from './AgentModelEditor';
import { Button } from './ui';

/** Global model defaults of the three roles, for Workstreams without their own choice. */
export function AgentModelDefaultsPanel({ settings, onSave, manage }: {
  manage: (id?: string) => void;
  settings: OrchestrationSettings;
  onSave: (patch: OrchestrationSettingsPatch) => Promise<boolean>;
}) {
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const [editing, setEditing] = useState<AgentModelRole | null>(null);
  const models = settings.agentModels ?? {};
  const kinds = settings.taskKinds ?? [];
  const addKind = () => setEditing(customKindRole(`custom-${crypto.randomUUID().slice(0, 8)}` as CustomTaskKindId));
  return (
    <section className="settings-card" aria-label="Agent 模型">
      <div className="ams-section">
        <div className="ams-section-head">
          <h3>Agent 模型</h3>
          <Button variant="outline" size="sm" onClick={() => setEditing('coordinator')}>编辑</Button>
        </div>
        <p>协调者、Task agent 和 Swarm 成员默认使用的 CLI、模型和思考等级。每个 Workstream 可以在右侧「设置」标签里单独修改，只影响它自己。</p>
        <InitialMain manage={manage} key={JSON.stringify(models.coordinator)} scope={{ onboarding: true }} defaultPick
          change={async ({ modelConfig: pick }) => {
            if (pick?.mode !== 'custom') return false;
            const coordinator = { cliId: pick.cliId, model: pick.model ?? null, effort: pick.effort ?? null, mode: 'fixed' as const };
            if (!await onSave({ agentModels: { coordinator } })) return false;
            launcherPrefs.update({ defaultOrchestratorCli: pick.cliId });
            return (await window.vibeMeet.artifacts.roomAction({ op: 'preferredCli', value: pick.cliId })).ok;
          }} />
        <AgentModelRows rows={globalModelRows(models, prefs.defaultOrchestratorCli)} kindRows={globalKindRows(models, kinds)} onEdit={setEditing} onAddKind={addKind} canAddKind={kinds.length < KIND_LIMITS.count} />
      </div>
      {editing && (
        <AgentModelDialog
          scope="global"
          initialRole={editing}
          kinds={kinds}
          settings={{ ...storedSettings(models, kinds), coordinator: globalSetting(models, 'coordinator', prefs.defaultOrchestratorCli) }}
          onSave={async (role, next, kind) => {
            if (!await onSave({
              ...(kind ? { taskKinds: { [kind.id]: { name: kind.name, description: kind.description } } } : {}),
              ...(next !== undefined ? { agentModels: { [role]: next } } : {}),
            })) return '设置没有写入，请重试。';
            // New Workstreams take their CLI from the launcher default, so both stay the same choice.
            if (role === 'coordinator' && next !== undefined) launcherPrefs.update({ defaultOrchestratorCli: next?.cliId ?? null });
            return null;
          }}
          onDeleteKind={async (id) => (await onSave({ taskKinds: { [id]: null } }) ? null : '类型没有删除，请重试。')}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}
