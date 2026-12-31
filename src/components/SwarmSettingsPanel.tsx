import { useOrchestrationSettings } from '../hooks/useOrchestrationSettings';
import { SettingsGroup, SettingsPage, SettingsRow, SettingsSwitchRow } from './settings/SettingsLayout';
import { SelectBox } from './ui';

/** Workstream and Swarm autonomy of the main conversation; only the person changes these here (I3). */
export function SwarmSettingsPanel() {
  const { available, settings, error, save } = useOrchestrationSettings();
  return (
    <SettingsPage title="协作与调度" description="Agent 何时自己组队、同时跑多少个，以及哪些事必须由你确认。">
      {error && <div className="settings-notice" data-tone="danger" role="alert">{error}</div>}
      {!available && <p className="settings-empty">当前环境暂不支持修改协作与调度设置。</p>}
      {settings && (
        <>
          <SettingsGroup title="自动组队" footer="Swarm 只为一个任务组队，成员边做边讨论，做完就解散。互不相关的任务适合交给 Workstream 分别派给子 Agent。">
            <SettingsSwitchRow
              settingId="swarm-auto-team"
              title="普通对话自动组队"
              description="大任务自动组建 Swarm，小任务仍自己完成。关闭时可以输入 /swarm 或 /teamwork 手动组队。默认关闭。"
              checked={settings.swarmAutoTeam === true}
              onCheckedChange={(checked) => void save({ swarmAutoTeam: checked })}
            />
            <SettingsSwitchRow
              settingId="workstream-auto-team"
              title="Workstream 自动组队"
              description="某个任务需要几个 Agent 边做边讨论时，由 Orchestrator 组建 Swarm。关闭后只在你输入 /swarm 或 /teamwork 时组队。默认开启。"
              checked={settings.workstreamAutoTeam !== false}
              onCheckedChange={(checked) => void save({ workstreamAutoTeam: checked })}
            />
          </SettingsGroup>

          <SettingsGroup title="运行与调度">
            <SettingsRow
              settingId="max-running-agents"
              htmlFor="max-running-agents"
              title="同时运行的子 Agent"
              description="Workstream 子 Agent 和 Swarm 成员合计。超出的按任务优先级排队。默认 4。"
            >
              <SelectBox
                id="max-running-agents"
                value={settings.maxRunningAgents ?? 4}
                onChange={(event) => void save({ maxRunningAgents: Number(event.target.value) })}
              >
                {[1, 2, 3, 4, 6, 8, 12, 16].map((n) => <option key={n} value={n}>{n} 个</option>)}
                <option value={0}>不限制</option>
              </SelectBox>
            </SettingsRow>
            <SettingsRow
              settingId="max-running-agents-per-cli"
              htmlFor="max-running-agents-per-cli"
              title="每个 CLI 同时运行"
              description="避开单家的用量限额。CLI 报告限额后会暂停新回合，冷却结束自动继续。默认 4。"
            >
              <SelectBox
                id="max-running-agents-per-cli"
                value={settings.maxRunningAgentsPerCli ?? 4}
                onChange={(event) => void save({ maxRunningAgentsPerCli: Number(event.target.value) })}
              >
                {[1, 2, 3, 4, 6, 8].map((n) => <option key={n} value={n}>{n} 个</option>)}
                <option value={0}>不限制</option>
              </SelectBox>
            </SettingsRow>
            <SettingsRow
              settingId="agent-stall-warning"
              htmlFor="agent-stall-warning"
              title="卡住提醒"
              description="子 Agent 连续这么久没有任何输出时提醒协调者。只提醒，不会中断它。默认 10 分钟。"
            >
              <SelectBox
                id="agent-stall-warning"
                value={settings.agentStallWarningMinutes ?? 10}
                onChange={(event) => void save({ agentStallWarningMinutes: Number(event.target.value) })}
              >
                {[5, 10, 20, 30, 60].map((n) => <option key={n} value={n}>{n} 分钟</option>)}
                <option value={0}>不提醒</option>
              </SelectBox>
            </SettingsRow>
            <SettingsSwitchRow
              settingId="swarm-auto-cleanup"
              title="自动清理工作树"
              description="成员结束后清理干净的 worktree，也用于每个 Workstream。有未提交改动的会保留，可在「变更 / 工作树」里查看。默认开启。"
              checked={settings.swarmAutoCleanup !== false}
              onCheckedChange={(checked) => void save({ swarmAutoCleanup: checked })}
            />
          </SettingsGroup>

          <SettingsGroup title="始终由你决定" description="这些规则固定生效，不能在这里关闭。">
            <SettingsRow title="权限上限" description="子 Agent 和 Swarm 成员的权限不会超过主对话。主对话设为「自动」时，成员在自己的 worktree 里执行无需审批。" />
            <SettingsRow title="批准与放行" description="蓝图批准和一次性放行，只认你在主对话里亲自发出的消息。协调者自己发起的回合不算。" />
            <SettingsRow title="合并与推送" description="能否提交、合并或推送，取决于右侧总览「Git」里的交付上限。没有你的授权，不会合并到主检出，也不会推送。上限为「仅保留修改」时，改动保持未提交，由你处理。" />
          </SettingsGroup>
        </>
      )}
    </SettingsPage>
  );
}
