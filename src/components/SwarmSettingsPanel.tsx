import type { OrchestrationSettings, OrchestrationSettingsPatch } from '../types';

/** Workstream and Swarm autonomy of the main conversation; only the person changes these here (I3). */
export function SwarmSettingsPanel({ settings, saving, onSave }: {
  settings: OrchestrationSettings;
  saving: boolean;
  onSave: (patch: OrchestrationSettingsPatch) => Promise<boolean>;
}) {
  return (
    <section className="settings-card">
      <div className="settings-card-title">
        <h3>Workstream 与 Swarm 自治</h3>
        <p>主对话即协调者。成员继承主对话的权限档位：设为「自动」时，成员在自己的 worktree 里自动执行，无需审批。Workstream 的 Orchestrator 同样把自己的档位作为子 Agent 的权限天花板。</p>
      </div>
      <div className="settings-orchestration-list">
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={settings.swarmAutoTeam !== false}
            onChange={(e) => void onSave({ swarmAutoTeam: e.target.checked })}
          />
          <span>主对话自动判断是否组队（默认开启）：小任务自己做，大任务自动拉起 Swarm，无需输入 /swarm。同步为每个 Workstream 的「复杂任务自动组队」；关闭后 Orchestrator 只有在你输入 /swarm 或 /teamwork 时才拉起嵌套 Swarm</span>
        </label>
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={settings.swarmAutoCleanup !== false}
            onChange={(e) => void onSave({ swarmAutoCleanup: e.target.checked })}
          />
          <span>成员结束后自动清理干净的 worktree（默认开启；仍有未提交改动的 worktree 会保留，由你在「变更 / 工作树」里查看并自行合并）。同步为每个 Workstream 的自动清理</span>
        </label>
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={settings.workstreamsEnabled !== false}
            onChange={(e) => void onSave({ workstreamsEnabled: e.target.checked })}
          />
          <span>启用 Workstreams（默认开启）：左栏按 Workstream 组织仓库，Orchestrator 统一派发任务 Agent 与嵌套 Swarm。关闭后重启应用回到纯 Swarm 直聊模式，已有数据保留不动</span>
        </label>
        <p className="settings-orchestration-hint">
          蓝图批准和成员的一次性权限放行，都可以直接在主对话里回复确认；只有你亲自发出的那条消息才算数，协调者自己发起的回合不能代替你确认。宿主永不合并或发布：成员改动保持未提交，由你在「变更 / 工作树」查看 diff 后自行提交合并。
        </p>
      </div>
    </section>
  );
}
