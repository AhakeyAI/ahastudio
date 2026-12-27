import { useState } from 'react';
import { useWorkstreamAgentModels } from '../../hooks/useWorkstreamAgentModels';
import { roleName, storedSettings, workstreamKindRows, workstreamModelRows } from '../../lib/agent-model-settings';
import type { AgentModelRole } from '../../types';
import { AgentModelDialog, AgentModelRows } from '../AgentModelEditor';
import { Button } from '../ui';
import { ObjectiveSection } from './ObjectiveSection';
import { DeliveriesSection } from './DeliveriesSection';
import { NetworkSection } from './NetworkSection';
import { TrustedCommandsSection } from './TrustedCommandsSection';

/** Settings of one Workstream; nothing here touches another Workstream or the global defaults. */
export function WorkstreamSettingsTab({ workstreamId, network, locked, onNotify }: {
  workstreamId: string;
  network: boolean;
  /** Archived or read-only: shown, not editable. */
  locked: boolean;
  onNotify?: (message: string) => void;
}) {
  const { view, error, save } = useWorkstreamAgentModels(workstreamId);
  const [editing, setEditing] = useState<AgentModelRole | null>(null);
  return (
    <>
      <ObjectiveSection key={workstreamId} workstreamId={workstreamId} locked={locked} {...(onNotify ? { onNotify } : {})} />
      <section className="ams-section" aria-label="模型">
        <div className="ams-section-head">
          <h3>模型</h3>
          <Button variant="outline" size="sm" disabled={locked || !view} onClick={() => setEditing('coordinator')}>编辑</Button>
        </div>
        <p>只对当前 Workstream 生效。没有单独设置的角色继承「设置 › CLI 与 Agent › 协作与调度」里的全局默认。</p>
        {error && <p className="ams-error" role="alert">{error}</p>}
        {view ? <AgentModelRows rows={workstreamModelRows(view)} kindRows={workstreamKindRows(view)} disabled={locked} onEdit={setEditing} /> : !error && <p>正在读取…</p>}
        {editing && view && !locked && (
          <AgentModelDialog
            scope="workstream"
            initialRole={editing}
            settings={storedSettings(view.override, view.kinds)}
            kinds={view.kinds}
            runningCli={view.orchestrator.cliId}
            onSave={async (role, setting) => {
              const problem = await save(role, setting ?? null);
              if (!problem) onNotify?.(`模型设置已保存：${roleName(role, view.kinds)}`);
              return problem;
            }}
            onClose={() => setEditing(null)}
          />
        )}
      </section>
      {view && view.orchestrator.cliId !== 'codex' && <NetworkSection workstreamId={workstreamId} network={network} locked={locked} />}
      <DeliveriesSection key={`deliveries:${workstreamId}`} workstreamId={workstreamId} locked={locked} onNotify={onNotify} />
      <TrustedCommandsSection key={`commands:${workstreamId}`} workstreamId={workstreamId} locked={locked} />
    </>
  );
}
