import { useEffect, useMemo, useState } from 'react';
import type {
  OrchestrationSettings,
  OrchestrationSettingsPatch,
  OrchestrationVerificationPolicy,
  VerificationCommandConfig,
} from '../types';
import { findVerificationRepoKey, normalizeVerificationRepoInput } from '../lib/verification-repo-key';

interface CommandDraft {
  name: string;
  command: string;
  timeoutSec: string;
  required: boolean;
}

const POLICY_LABELS: Record<OrchestrationVerificationPolicy, string> = {
  off: '关闭（默认，仅可手动验证与支撑跳审）',
  advisory: '建议：完成后自动验证，只提示不拦截',
  required: '必需：未通过不得评审、合入或收尾发布',
};

const emptyCommand = (): CommandDraft => ({ name: '', command: '', timeoutSec: '600', required: true });

function toDrafts(commands: readonly VerificationCommandConfig[] | undefined): CommandDraft[] {
  return commands?.length
    ? commands.map((c) => ({ name: c.name, command: c.command, timeoutSec: String(Math.round(c.timeoutMs / 1000)), required: c.required }))
    : [emptyCommand()];
}

/**
 * Host verification settings per repository (red line 13). Commands are only ever entered and
 * confirmed here by the person; Coordinators and Workers cannot add or change them.
 */
export function VerificationSettingsPanel({ settings, saving, onSave }: {
  settings: OrchestrationSettings;
  saving: boolean;
  onSave: (patch: OrchestrationSettingsPatch) => Promise<boolean>;
}) {
  const repos = useMemo(() => Object.keys(settings.verification ?? {}).sort(), [settings.verification]);
  const [repoPath, setRepoPath] = useState(repos[0] ?? '');
  // Saved keys are normalized by the main process (slashes, case on Windows); match the same way.
  const repoKey = useMemo(() => findVerificationRepoKey(repoPath, repos), [repoPath, repos]);
  const existing = repoKey ? settings.verification?.[repoKey] : undefined;
  const [policy, setPolicy] = useState<OrchestrationVerificationPolicy>(existing?.policy ?? 'off');
  const [commands, setCommands] = useState<CommandDraft[]>(toDrafts(existing?.commands));
  const [copyIgnored, setCopyIgnored] = useState((existing?.copyIgnored ?? []).join('\n'));
  const [confirmed, setConfirmed] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  // Load the draft whenever the selected repository or its saved configuration changes.
  useEffect(() => {
    setPolicy(existing?.policy ?? 'off');
    setCommands(toDrafts(existing?.commands));
    setCopyIgnored((existing?.copyIgnored ?? []).join('\n'));
    setConfirmed(false);
  }, [existing]);

  // A save notice belongs to the repository it was shown for.
  useEffect(() => {
    setSaved(null);
  }, [repoKey]);

  const updateCommand = (index: number, patch: Partial<CommandDraft>) =>
    setCommands((list) => list.map((c, i) => (i === index ? { ...c, ...patch } : c)));

  const save = async () => {
    const list = commands.filter((c) => c.command.trim());
    const ok = await onSave({
      verification: {
        repoRootPath: repoPath.trim(),
        config: {
          policy,
          commands: list.map((c) => ({
            name: c.name.trim() || c.command.trim().slice(0, 64),
            command: c.command.trim(),
            timeoutMs: Math.max(1, Number.parseInt(c.timeoutSec, 10) || 600) * 1000,
            required: c.required,
          })),
          copyIgnored: copyIgnored.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
        },
      },
    });
    if (ok) {
      setConfirmed(false);
      setSaved('已保存；旧的验证记录随配置变更自动失效。');
    }
  };

  const remove = async () => {
    if (await onSave({ verification: { repoRootPath: repoPath.trim(), config: null } })) setSaved('已删除该仓库的验证配置。');
  };

  // After a save the typed path may differ from the normalized key; keep the notice on the same repo.
  useEffect(() => {
    if (repoKey && repoKey !== repoPath && normalizeVerificationRepoInput(repoPath) === repoKey) setRepoPath(repoKey);
  }, [repoKey, repoPath]);

  return (
    <section className="settings-card">
      <div className="settings-card-title">
        <h3>宿主验证</h3>
        <p>
          按仓库配置宿主在不可变快照上执行的验证命令。命令只在这里由你确认，不读取仓库内文件；协调者与 Worker 无法新增或改写。
          命令在独立的分离 worktree 中串行运行，不得有外部副作用（发布、推送、写远端数据）。
        </p>
      </div>
      <div className="settings-orchestration-list">
        <div className="settings-row">
          <div>
            <div className="settings-orchestration-label">仓库根目录</div>
            <p className="settings-orchestration-hint">主仓库的绝对路径（不是 Worker worktree）。</p>
          </div>
          <input
            className="settings-input"
            aria-label="仓库根目录"
            list="verification-repos"
            placeholder="例如 D:/work/my-repo"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
          />
          <datalist id="verification-repos">
            {repos.map((repo) => <option key={repo} value={repo} />)}
          </datalist>
        </div>
        <div className="settings-row">
          <div>
            <div className="settings-orchestration-label">验证策略</div>
            <p className="settings-orchestration-hint">「协调者决定」跳过 L1/L2 评审时，无论策略如何都需要该快照的通过记录。</p>
          </div>
          <select
            className="settings-select"
            aria-label="验证策略"
            value={policy}
            onChange={(e) => setPolicy(e.target.value as OrchestrationVerificationPolicy)}
          >
            {(Object.keys(POLICY_LABELS) as OrchestrationVerificationPolicy[]).map((key) => (
              <option key={key} value={key}>{POLICY_LABELS[key]}</option>
            ))}
          </select>
        </div>
        <div className="settings-verification-commands">
          <div className="settings-orchestration-label">验证命令</div>
          {commands.map((command, index) => (
            <div className="settings-verification-command" key={index}>
              <input className="settings-input settings-input-compact" aria-label="名称" placeholder="名称（如 typecheck）"
                value={command.name} onChange={(e) => updateCommand(index, { name: e.target.value })} />
              <input className="settings-input" aria-label="命令" placeholder="npm run typecheck"
                value={command.command} onChange={(e) => updateCommand(index, { command: e.target.value })} />
              <input className="settings-input settings-input-compact" aria-label="超时（秒）" inputMode="numeric"
                value={command.timeoutSec} onChange={(e) => updateCommand(index, { timeoutSec: e.target.value })} />
              <label className="settings-checkbox-row">
                <input type="checkbox" checked={command.required} onChange={(e) => updateCommand(index, { required: e.target.checked })} />
                <span>必需</span>
              </label>
              <button type="button" className="settings-button" aria-label="删除命令"
                onClick={() => setCommands((list) => (list.length > 1 ? list.filter((_, i) => i !== index) : [emptyCommand()]))}>
                删除
              </button>
            </div>
          ))}
          <button type="button" className="settings-button" disabled={commands.length >= 10}
            onClick={() => setCommands((list) => [...list, emptyCommand()])}>
            添加命令
          </button>
        </div>
        <div className="settings-row">
          <div>
            <div className="settings-orchestration-label">复制本地忽略文件</div>
            <p className="settings-orchestration-hint">
              每行一个仓库相对路径（如 .env.local）。必须是被 .gitignore 忽略且未跟踪的普通文件；路径经过符号链接时拒绝复制。文件中的值会从输出中脱敏。
            </p>
          </div>
          <textarea
            className="settings-input"
            aria-label="复制本地忽略文件"
            rows={3}
            value={copyIgnored}
            onChange={(e) => setCopyIgnored(e.target.value)}
          />
        </div>
        <label className="settings-checkbox-row">
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          <span>我已核对以上命令，允许 AhaStation 在验证 worktree 中执行它们</span>
        </label>
        <div className="settings-verification-actions">
          <button type="button" className="settings-button is-primary" disabled={saving || !confirmed || !repoPath.trim()} onClick={() => void save()}>
            确认并保存
          </button>
          {existing && (
            <button type="button" className="settings-button" disabled={saving} onClick={() => void remove()}>
              删除此仓库配置
            </button>
          )}
          {saved && <span className="settings-orchestration-hint">{saved}</span>}
        </div>
      </div>
    </section>
  );
}
