import { useState } from 'react';
import { useWorkstreamAgentModels } from '../../hooks/useWorkstreamAgentModels';
import { ROLE_META, workstreamModelRows } from '../../lib/agent-model-settings';
import type { AgentModelRole } from '../../types';
import { AgentModelDialog, AgentModelRows } from '../AgentModelEditor';
import { Button } from '../ui';

/** Settings of one Workstream; nothing here touches another Workstream or the global defaults. */
export function WorkstreamSettingsTab({ workstreamId, locked, onNotify }: {
  workstreamId: string;
  /** Archived or read-only: shown, not editable. */
  locked: boolean;
  onNotify?: (message: string) => void;
}) {
  const { view, error, save } = useWorkstreamAgentModels(workstreamId);
  const [editing, setEditing] = useState<AgentModelRole | null>(null);
  return (
    <section className="ams-section" aria-label="模型">
      <div className="ams-section-head">
        <h3>模型</h3>
        <Button variant="outline" size="sm" disabled={locked || !view} onClick={() => setEditing('coordinator')}>编辑</Button>
      </div>
      <p>只对当前 Workstream 生效。没有单独设置的角色继承「设置 › CLI 与 Agent › 协作与调度」里的全局默认。</p>
      {error && <p className="ams-error" role="alert">{error}</p>}
      {view ? <AgentModelRows rows={workstreamModelRows(view)} disabled={locked} onEdit={setEditing} /> : !error && <p>正在读取…</p>}
      {editing && view && !locked && (
        <AgentModelDialog
          scope="workstream"
          initialRole={editing}
          settings={{ coordinator: view.override.coordinator ?? null, task: view.override.task ?? null, swarm: view.override.swarm ?? null }}
          runningCli={view.orchestrator.cliId}
          onSave={async (role, setting) => {
            const problem = await save(role, setting);
            if (!problem) onNotify?.(`模型设置已保存：${ROLE_META[role].label}`);
            return problem;
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}
