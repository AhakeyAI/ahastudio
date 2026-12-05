import type { OrchestrationSettings, OrchestrationSettingsPatch } from '../types';

/** Swarm 2.0 behaviour of the main conversation; only the person changes these here. */
export function SwarmSettingsPanel({ settings, saving, onSave }: {
  settings: OrchestrationSettings;
  saving: boolean;
  onSave: (patch: OrchestrationSettingsPatch) => Promise<boolean>;
}) {
  return (
    <section className="settings-card">
      <div className="settings-card-title">
        <h3>Swarm 团队</h3>
        <p>主对话即协调者。成员继承主对话的权限档位：设为「自动」时，成员在自己的 worktree 里自动执行，无需审批。</p>
      </div>
      <div className="settings-orchestration-list">
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={settings.swarmAutoTeam !== false}
            onChange={(e) => void onSave({ swarmAutoTeam: e.target.checked })}
          />
          <span>主对话自动判断是否组队（默认开启）：小任务自己做，大任务自动拉起 Swarm，无需输入 /swarm</span>
        </label>
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={settings.swarmAutoCleanup !== false}
            onChange={(e) => void onSave({ swarmAutoCleanup: e.target.checked })}
          />
          <span>合入主线后自动结束成员并清理 worktree（默认开启；仍有未落盘改动的 worktree 会保留）</span>
        </label>
        <p className="settings-orchestration-hint">
          蓝图、合入主线和成员的一次性权限放行，都可以直接在主对话里回复确认；只有你亲自发出的那条消息才算数，协调者自己发起的回合不能代替你确认。
        </p>
      </div>
    </section>
  );
}
