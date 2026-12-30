import { useState, useSyncExternalStore } from 'react';
import { customKindRole, globalKindRows, globalModelRows, globalSetting, isTaskRole, KIND_LIMITS, storedSettings } from '../lib/agent-model-settings';
import { launcherPrefs } from '../lib/launcher-catalog';
import type { AgentModelRole, CustomTaskKindId, OrchestrationSettings, OrchestrationSettingsPatch } from '../types';
import { AgentModelDialog, AgentModelRows } from './AgentModelEditor';
import { SettingsGroup } from './settings/SettingsLayout';
import { Button } from './ui';

/** Global model and SOP skill defaults of the three roles, for Workstreams without their own choice. */
export function AgentModelDefaultsPanel({ settings, onSave }: {
  settings: OrchestrationSettings;
  onSave: (patch: OrchestrationSettingsPatch) => Promise<boolean>;
}) {
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const [editing, setEditing] = useState<AgentModelRole | null>(null);
  const models = settings.agentModels ?? {};
  const skills = settings.taskSkills ?? {};
  const kinds = settings.taskKinds ?? [];
  const addKind = () => setEditing(customKindRole(`custom-${crypto.randomUUID().slice(0, 8)}` as CustomTaskKindId));
  return (
    <>
      <SettingsGroup
        settingId="agent-models"
        title="Agent 模型"
        description="协调者、Task agent 和 Swarm 成员默认使用的 CLI、模型、思考等级，以及按任务类型自动注入的 SKILL.md SOP。"
        actions={<Button variant="outline" size="sm" onClick={() => setEditing('coordinator')}>编辑</Button>}
        footer="每个 Workstream 可以在右侧「设置」标签里单独修改，只影响它自己。"
      >
        <AgentModelRows rows={globalModelRows(models, prefs.defaultOrchestratorCli, skills)} kindRows={globalKindRows(models, kinds, skills)} onEdit={setEditing} onAddKind={addKind} canAddKind={kinds.length < KIND_LIMITS.count} />
      </SettingsGroup>
      {editing && (
        <AgentModelDialog
          scope="global"
          initialRole={editing}
          kinds={kinds}
          settings={{ ...storedSettings(models, kinds), coordinator: globalSetting(models, 'coordinator', prefs.defaultOrchestratorCli) }}
          skillSettings={skills}
          onSave={async (role, next, kind, skill) => {
            const skillPatch = skill && isTaskRole(role)
              ? { taskSkills: { [role]: skill.mode === 'set' ? skill.skill : null } }
              : {};
            if (!await onSave({
              ...(kind ? { taskKinds: { [kind.id]: { name: kind.name, description: kind.description } } } : {}),
              ...(next !== undefined ? { agentModels: { [role]: next } } : {}),
              ...skillPatch,
            })) return '设置没有写入，请重试。';
            // New Workstreams take their CLI from the launcher default, so both stay the same choice.
            if (role === 'coordinator' && next !== undefined) launcherPrefs.update({ defaultOrchestratorCli: next?.cliId ?? null });
            return null;
          }}
          onDeleteKind={async (id) => (await onSave({ taskKinds: { [id]: null } }) ? null : '类型没有删除，请重试。')}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
