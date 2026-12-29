import type { OrchestrationSettings, OrchestrationSettingsPatch } from '../types';
import { SelectBox } from './ui';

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
        <p>Workstream 管一摊长期的事，把任务分别派给子 Agent；Swarm 只为一个任务组队，成员边做边互相讨论，做完就解散。主对话即协调者。成员继承主对话的权限档位：设为「自动」时，成员在自己的 worktree 里自动执行，无需审批。Workstream 的 Orchestrator 同样把自己的档位作为子 Agent 的权限天花板。</p>
      </div>
      <div className="settings-orchestration-list">
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={settings.swarmAutoTeam === true}
            onChange={(e) => void onSave({ swarmAutoTeam: e.target.checked })}
          />
          <span>普通对话自动组 Swarm（默认关闭）：开启后小任务自己做，大任务自动组队。关闭时仍可输入 /swarm 或 /teamwork 手动组队。只影响普通对话</span>
        </label>
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={settings.workstreamAutoTeam !== false}
            onChange={(e) => void onSave({ workstreamAutoTeam: e.target.checked })}
          />
          <span>Workstream 自动组 Swarm（默认开启）：某个任务需要几个 Agent 边做边互相讨论时，Orchestrator 会为它组一支 Swarm；互不相关的任务仍分别派给子 Agent。关闭后只在你输入 /swarm 或 /teamwork 时才组队。只影响 Workstream</span>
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
            checked={settings.autoMemoryEnabled !== false}
            onChange={(e) => void onSave({ autoMemoryEnabled: e.target.checked })}
          />
          <span>自动记忆（默认开启）：会话开始时加载项目的 MEMORY.md（前 200 行）和跨项目偏好；模型可以直接记一条或删一条，无需审批，每次修改都记入右侧「记忆 › 历史」并可一键撤回。你写的规则、偏好、决策和无日期行，模型与定期整理都改不了。关闭后已保存的记忆保留不动</span>
        </label>
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={settings.htmlWidgetsEnabled !== false}
            onChange={(e) => void onSave({ htmlWidgetsEnabled: e.target.checked })}
          />
          <span>交互组件（默认开启）。模型可以在对话中放入图表、表单或原型。组件默认离线，联网和发送消息需要你确认。关闭后停止显示组件和画布，保留已有数据。</span>
        </label>
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving || settings.htmlWidgetsEnabled === false}
            checked={settings.htmlWidgetsEnabled !== false && settings.widgetCanvasEnabled !== false}
            onChange={(e) => void onSave({ widgetCanvasEnabled: e.target.checked })}
          />
          <span>成果画布（默认开启）。在对话旁固定组件、查看历史、标注和导出。单独关闭画布后，仍可使用对话中的组件卡片。</span>
        </label>
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={settings.agentBrowserEnabled !== false}
            onChange={(e) => void onSave({ agentBrowserEnabled: e.target.checked })}
          />
          <span>Agent 本地网页验证。Agent 可直接在隔离页读取、截图和操作本对话打开的本地网页。关闭会立即停止验证，保留原网页。</span>
        </label>
        <label className="settings-row" htmlFor="max-running-agents">
          <div>
            <h3>同时运行的子 Agent</h3>
            <p>Workstream 子 Agent 和 Swarm 成员合计同时执行的回合数（默认 4）。超出的会排队，有空位时按任务优先级依次开始。</p>
          </div>
          <SelectBox
            id="max-running-agents"
            className="settings-select"
            disabled={saving}
            value={settings.maxRunningAgents ?? 4}
            onChange={(e) => void onSave({ maxRunningAgents: Number(e.target.value) })}
          >
            {[1, 2, 3, 4, 6, 8, 12, 16].map((n) => <option key={n} value={n}>{n}</option>)}
            <option value={0}>不限制</option>
          </SelectBox>
        </label>
        <label className="settings-row" htmlFor="max-running-agents-per-cli">
          <div>
            <h3>每个 CLI 同时运行</h3>
            <p>同一个 CLI 同时执行的回合数（默认 4），用来避开单家的用量限额。某个 CLI 报告限额后，宿主会暂停给它开新回合，冷却结束后自动继续。</p>
          </div>
          <SelectBox
            id="max-running-agents-per-cli"
            className="settings-select"
            disabled={saving}
            value={settings.maxRunningAgentsPerCli ?? 4}
            onChange={(e) => void onSave({ maxRunningAgentsPerCli: Number(e.target.value) })}
          >
            {[1, 2, 3, 4, 6, 8].map((n) => <option key={n} value={n}>{n}</option>)}
            <option value={0}>不限制</option>
          </SelectBox>
        </label>
        <label className="settings-row" htmlFor="agent-stall-warning">
          <div>
            <h3>卡住提醒</h3>
            <p>子 Agent 的回合连续这么久没有任何输出时提醒协调者（默认 10 分钟）。只提醒，不会中断它。</p>
          </div>
          <SelectBox
            id="agent-stall-warning"
            className="settings-select"
            disabled={saving}
            value={settings.agentStallWarningMinutes ?? 10}
            onChange={(e) => void onSave({ agentStallWarningMinutes: Number(e.target.value) })}
          >
            {[5, 10, 20, 30, 60].map((n) => <option key={n} value={n}>{n} 分钟</option>)}
            <option value={0}>不提醒</option>
          </SelectBox>
        </label>
        <p className="settings-orchestration-hint">
          蓝图批准和成员的一次性权限放行，都可以直接在主对话里回复确认；只有你亲自发出的那条消息才算数，协调者自己发起的回合不能代替你确认。Agent 能否提交、合并或推送，取决于你在右侧总览的「Git」里设定的交付上限；没有你的授权，宿主不会合并到主检出，也不会推送。上限为「仅保留修改」时，改动保持未提交，由你在「变更 / 工作树」查看后自行处理。
        </p>
      </div>
    </section>
  );
}
