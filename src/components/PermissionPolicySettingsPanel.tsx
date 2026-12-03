import type {
  OrchestrationSettings,
  OrchestrationSettingsPatch,
  PermissionPolicySettings,
} from '../types';

const DEFAULT_POLICY: PermissionPolicySettings = {
  whitelistReadOnly: false,
  whitelistVerification: false,
  unattended: false,
  autoDenyAlertThreshold: 3,
};

const THRESHOLD_OPTIONS = Array.from({ length: 20 }, (_, i) => i + 1);

/**
 * Worker permission whitelist and unattended mode (red line 13). Only the person changes these
 * here; Coordinators and Workers have no MCP tool, HTTP action or CLI command that reads or writes them.
 */
export function PermissionPolicySettingsPanel({ settings, saving, onSave }: {
  settings: OrchestrationSettings;
  saving: boolean;
  onSave: (patch: OrchestrationSettingsPatch) => Promise<boolean>;
}) {
  const policy = settings.permissionPolicy ?? DEFAULT_POLICY;
  const save = (patch: Partial<PermissionPolicySettings>) => void onSave({ permissionPolicy: patch });

  return (
    <section className="settings-card">
      <div className="settings-card-title">
        <h3>Worker 权限代答</h3>
        <p>
          Worker 请求工具权限时，宿主可按这里的规则代你回答。白名单之外的请求默认仍会挂起等你批准；
          只有你能在此修改，协调者与 Worker 无法通过 MCP、HTTP 或命令行更改。每次代答都会写入事实与脱敏审计记录。
        </p>
      </div>
      <div className="settings-orchestration-list">
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={policy.whitelistReadOnly}
            onChange={(e) => save({ whitelistReadOnly: e.target.checked })}
          />
          <span>
            自动放行只读检查命令（如 ls、cat、rg、git status / diff / log）与只读文件工具，路径限定在该 Worker 自己的 worktree 内
          </span>
        </label>
        <p className="settings-orchestration-hint">
          风险：Worker 可读取其 worktree 内的任何文件（包括未提交的内容）。含管道、命令串联、子 shell、重定向、
          未加引号的通配符、<code>..</code> 或 worktree 外路径的命令一律不放行。
        </p>
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={policy.whitelistVerification}
            onChange={(e) => save({ whitelistVerification: e.target.checked })}
          />
          <span>自动放行已授权的验证命令（与下方「宿主验证」中该仓库配置的命令逐字相同）</span>
        </label>
        <p className="settings-orchestration-hint">
          风险：验证命令会执行仓库内的脚本（如 npm test），脚本内容可被 Worker 修改。仅在你信任这些脚本没有外部副作用时开启。
        </p>
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            disabled={saving}
            checked={policy.unattended}
            onChange={(e) => save({ unattended: e.target.checked })}
          />
          <span>无人值守：白名单之外的权限请求自动拒绝（默认关闭）</span>
        </label>
        <p className="settings-orchestration-hint">
          开启后 Run 不会因权限请求挂起；被拒的 Worker 会收到改用其他方式的指引，拒绝原因与脱敏参数写入事实与审计。
          关闭时保持原行为：请求挂起，等你在审批面板中处理。
        </p>
        <div className="settings-row">
          <div>
            <div className="settings-orchestration-label">连续自动拒绝提醒阈值</div>
            <p className="settings-orchestration-hint">
              同一 Worker 连续被自动拒绝达到该次数时，在协调者的唤醒态势摘要中标出，并通知其上级协调者。
            </p>
          </div>
          <select
            className="settings-select"
            aria-label="连续自动拒绝提醒阈值"
            disabled={saving}
            value={policy.autoDenyAlertThreshold}
            onChange={(e) => save({ autoDenyAlertThreshold: Number.parseInt(e.target.value, 10) })}
          >
            {THRESHOLD_OPTIONS.map((n) => (
              <option key={n} value={n}>{n} 次</option>
            ))}
          </select>
        </div>
      </div>
    </section>
  );
}
