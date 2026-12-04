import type { OrchestrationSettings, OrchestrationSettingsPatch } from '../types';

const POLICY_LINKAGE: Record<OrchestrationSettings['reviewPolicy'], string> = {
  auto: '当前评审策略为「自动」：配置了必需验证命令的仓库可由协调者按理由跳过整轮评审，其余仓库必须先通过整轮评审。',
  strict: '当前评审策略为「强制评审」：每个 Run 都必须先通过整轮评审，才会自动合入。',
  coordinator: '当前评审策略为「协调者决定」：协调者可填写理由跳过整轮评审，但宿主验证仍须通过。',
};

/**
 * Opt-in local auto-publish. Only the person changes it here; Coordinators and Workers have no
 * MCP tool, HTTP action or CLI command that reads or writes it.
 */
export function AutoPublishSettingsPanel({ settings, saving, onSave }: {
  settings: OrchestrationSettings;
  saving: boolean;
  onSave: (patch: OrchestrationSettingsPatch) => Promise<boolean>;
}) {
  const enabled = settings.autoPublish === true;
  const verifiedRepos = Object.values(settings.verification ?? {})
    .filter((config) => config.commands.some((command) => command.required)).length;

  return (
    <section className="settings-card">
      <div className="settings-card-title">
        <h3>自动发布到本地目标分支</h3>
        <p>
          开启后，Run 满足全部前提时由协调者直接把集成结果合入本地目标分支，无需你逐次确认，并在协作板贴出复盘摘要。
          只有你能在此修改，协调者与 Worker 无法通过 MCP、HTTP 或命令行读取或更改。
        </p>
      </div>
      <div className="settings-orchestration-list">
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={enabled}
            onChange={(e) => void onSave({ autoPublish: e.target.checked })}
          />
          <span>满足前提时自动合入本地目标分支（默认关闭）</span>
        </label>
        <div className="settings-orchestration-hint">
          前提（任一不满足即拒绝自动合入，并说明原因）：
          <ul>
            <li>该仓库在「宿主验证」中配置了至少一条必需命令，且集成头在当前验证配置下整轮验证通过；</li>
            <li>整轮评审已通过，或按评审策略由协调者填写理由跳过；</li>
            <li>目标分支安全：主工作区检出的就是目标分支（非游离 HEAD）、没有未提交的改动、分支未在集成后被移动。</li>
          </ul>
        </div>
        <p className="settings-orchestration-hint">{POLICY_LINKAGE[settings.reviewPolicy]}</p>
        <p className="settings-orchestration-hint">
          已配置必需验证命令的仓库：{verifiedRepos} 个。{verifiedRepos === 0 ? '没有配置时自动合入会一律被拒绝。' : ''}
        </p>
        <p className="settings-orchestration-hint">
          风险：只在本机合入，不会推送到远端；但合入后本地目标分支会立即包含 Worker 的改动，跳过评审时仅由宿主验证把关。
          需要撤回时请在本地用 Git 回退。
        </p>
      </div>
    </section>
  );
}
