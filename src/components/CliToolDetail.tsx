import { Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import type {
  CliEnvSettings,
  CliTerminalAction,
  CliUpdateCheck,
  CodexAccountSummary,
  LocalCliMeta,
  LocalToolChecks,
  SettingsSection,
} from '../types';
import { isPermissionAgentId } from '../lib/agent-permissions';
import { parseCliEnvDraft, stringifyCliEnvDraft } from '../lib/cli-env';
import { cliEnvClient } from '../lib/cli-env-client';
import { launcherPrefs, type SessionSurface } from '../lib/launcher-catalog';
import { localToolsStore } from '../lib/local-tools-store';
import {
  CODEX_ACCOUNT_LABELS,
  ISSUE_TEXT,
  TERMINAL_ACTION_LABELS,
  canSetDefault,
  detailActions,
  formatCheckedAt,
  sourceText,
  updateView,
  type CliRowModel,
  type UsageMode,
} from '../lib/cli-management-model';
import { summarizeUsage } from '../lib/usage-limits';
import { AgentPermissionRow, type AgentPermissionsModel } from './AgentPermissionsSettingsSection';
import { CodexRuntimePanel } from './CodexRuntimePanel';
import type { DefaultAgents } from './LocalToolsPage';
import { Button, Segmented } from './ui';
import './local-tools.css';

export interface CliLaunchView {
  /** The command line a new terminal would run; empty while the CLI is not found. */
  preview: string;
  /** Null when the CLI has only one way to open a conversation. */
  surface: SessionSurface | null;
  enabled: boolean;
  onSurfaceChange: (next: SessionSurface) => void;
}

const SURFACE_OPTIONS = [{ value: 'desktop', label: '桌面' }, { value: 'terminal', label: '终端' }] as const;

const PLATFORM_LABELS = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' } as const;
const USAGE_STATE_TEXT: Record<UsageMode['state'], string> = { ok: '可用', blocked: '暂不可用', unsupported: '不支持' };

function useCopied(): [string | null, (key: string, run: () => Promise<{ ok: boolean }>) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return [copied, (key, run) => void run().then((result) => { if (result.ok) setCopied(key); })];
}

function defaultText(saved: boolean, status: DefaultAgents['statuses']['session'], id: string): string {
  if (saved) return status.effective === id ? '已设为默认' : '已设为默认（暂不可用）';
  if (status.effective === id) return '当前默认（自动选择，未保存偏好）';
  return `当前默认 ${status.effectiveLabel ?? '无可用工具'}`;
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="cli-mgr-fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function CliEnvEditor({
  cliId,
  label,
  cliEnv,
}: {
  cliId: string;
  label: string;
  cliEnv: CliEnvSettings | null;
}) {
  const savedText = stringifyCliEnvDraft(cliEnv?.[cliId]);
  const [draft, setDraft] = useState(savedText);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedHint, setSavedHint] = useState(false);

  useEffect(() => {
    if (!dirty) {
      setDraft(savedText);
      setError(null);
    }
  }, [savedText, dirty]);

  useEffect(() => {
    if (!savedHint) return;
    const timer = window.setTimeout(() => setSavedHint(false), 1800);
    return () => window.clearTimeout(timer);
  }, [savedHint]);

  const commit = async (raw: string) => {
    const parsed = parseCliEnvDraft(raw);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError(null);
    const nextText = stringifyCliEnvDraft(parsed.env);
    if (nextText === savedText) {
      setDraft(nextText);
      setDirty(false);
      return;
    }
    const nextSettings: CliEnvSettings = { ...(cliEnv ?? {}) };
    if (Object.keys(parsed.env).length > 0) nextSettings[cliId] = parsed.env;
    else delete nextSettings[cliId];
    setSaving(true);
    const res = await cliEnvClient.save(nextSettings);
    setSaving(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setDraft(nextText);
    setDirty(false);
    setSavedHint(true);
  };

  return (
    <div className="cli-mgr-env-editor">
      <div className="cli-mgr-env-editor-head">
        <label htmlFor={`cli-env-${cliId}`}>默认环境变量</label>
        <div className="cli-mgr-env-editor-actions">
          {savedHint && <span className="cli-mgr-saved">已保存</span>}
          {savedText && (
            <button
              type="button"
              className="settings-inline-link"
              disabled={saving}
              onClick={() => void commit('')}
            >
              清空
            </button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={saving || (!dirty && draft === savedText)}
            onClick={() => void commit(draft)}
          >
            {saving ? '保存中…' : '保存'}
          </Button>
        </div>
      </div>
      <textarea
        id={`cli-env-${cliId}`}
        className="aha-ui-input cli-mgr-env-textarea"
        rows={Math.min(6, Math.max(2, draft.split('\n').length))}
        value={draft}
        disabled={saving}
        spellCheck={false}
        placeholder={'每行一个 KEY=VALUE，例如：\nHTTP_PROXY=http://127.0.0.1:7890'}
        aria-label={`${label} 默认环境变量`}
        aria-invalid={error ? true : undefined}
        onChange={(event) => {
          setDraft(event.target.value);
          setDirty(true);
          if (error) setError(null);
        }}
        onBlur={() => {
          if (dirty) void commit(draft);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setDraft(savedText);
            setDirty(false);
            setError(null);
          } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void commit(draft);
          }
        }}
      />
      {error && <p className="cli-mgr-problem" role="alert">{error}</p>}
      <p className="cli-mgr-note">
        应用于新开的终端和桌面对话；仅保存在本机配置中，不会写入日志，行头预览只显示变量名。
      </p>
    </div>
  );
}

function CodexAccountSection() {
  const [summary, setSummary] = useState<CodexAccountSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const read = async () => {
    setLoading(true);
    setSummary(null);
    setError(null);
    const result = await localToolsStore.codexAccount();
    setLoading(false);
    if (result.ok) setSummary(result.summary);
    else setError(result.error);
  };
  const usage = summary ? summarizeUsage(summary.limits, Date.now()) : null;
  const account = summary?.account ?? null;
  return (
    <div className="cli-mgr-section" data-section="codex-account">
      <div className="cli-mgr-section-head">
        <h5>账号与额度</h5>
        <Button variant="outline" size="sm" disabled={loading} onClick={() => void read()}>
          {loading ? '正在读取…' : summary ? '重新读取' : '读取账号与额度'}
        </Button>
      </div>
      <p className="cli-mgr-note">只在你点击时通过 Codex 读取，不发送对话、不消耗模型额度，结果不会保存。</p>
      {error && <p className="cli-mgr-problem">{error}</p>}
      {summary && (
        <dl className="cli-mgr-facts">
          <Fact label="登录方式">{account ? CODEX_ACCOUNT_LABELS[account.type] : summary.accountError ?? '未登录'}</Fact>
          {account?.email && <Fact label="账号">{account.email}</Fact>}
          {(account?.planType ?? usage?.planType) && <Fact label="套餐">{account?.planType ?? usage?.planType}</Fact>}
          {account?.workspaceName && <Fact label="工作区">{account.workspaceName}</Fact>}
          {summary.accountError && account && <Fact label="账号">{summary.accountError}</Fact>}
          <Fact label="额度">
            {usage ? (
              <div className="cli-mgr-usage-lines">
                <span data-level={usage.level}>{usage.text}</span>
                {usage.windows.map((line) => (
                  <div key={line.label} className="cli-mgr-usage-line" data-level={line.level}>
                    <span>{line.label}</span>
                    <span className="cli-mgr-bar" aria-hidden><i style={{ width: `${Math.min(100, Math.max(0, line.percent))}%` }} /></span>
                    <span>{line.used}{line.reset ? ` · ${line.reset}` : ''}</span>
                  </div>
                ))}
              </div>
            ) : summary.limitsError ?? '没有额度信息'}
          </Fact>
        </dl>
      )}
    </div>
  );
}

export function GuideSection({
  row,
  meta,
  platform,
  kind,
}: {
  row: CliRowModel;
  meta: LocalCliMeta;
  platform: keyof typeof PLATFORM_LABELS | null;
  kind: 'install' | 'update';
}) {
  const [copied, copy] = useCopied();
  const commands = kind === 'install' ? meta.install : meta.update;
  const id = row.tool.id;
  return (
    <div className="cli-mgr-section" data-section={`${kind}-guide`}>
      <div className="cli-mgr-section-head">
        <h5>{kind === 'install' ? '官方安装方式' : '更新'}{platform ? `（${PLATFORM_LABELS[platform]}）` : ''}</h5>
      </div>
      <p className="cli-mgr-note">AhaStudio 不会替你安装或更新，也不会修改 PATH。复制命令到终端中运行，完成后点「重新检测」。</p>
      {meta.guideNote && <p className="cli-mgr-note">{meta.guideNote}</p>}
      {commands.length > 0 ? (
        <ul className="cli-mgr-commands">
          {commands.map((command, index) => (
            <li key={`${kind}-${index}`}>
              <span className="cli-mgr-command-label">{command.label}</span>
              <code>{command.command}</code>
              <Button
                variant="outline"
                size="sm"
                aria-label={`复制命令：${command.command}`}
                onClick={() => copy(`${kind}-${index}`, () => localToolsStore.copy({ id, what: kind, index }))}
              >
                <Copy size={13} aria-hidden />
                {copied === `${kind}-${index}` ? '已复制' : '复制'}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="cli-mgr-note">这个平台没有可直接复制的命令，请按官方说明操作。</p>
      )}
      <div className="cli-mgr-actions">
        <Button variant="outline" size="sm" onClick={() => void localToolsStore.openGuide(id, kind === 'install' ? 'install' : meta.updateUrl ? 'update' : 'docs')}>
          打开官方说明
        </Button>
        {commands.length > 0 && (
          <Button variant="outline" size="sm" onClick={() => void localToolsStore.openTerminal('shell', 'open')}>
            打开终端
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={() => void localToolsStore.recheck(id)}>
          {kind === 'install' ? '安装后重新检测' : '更新后重新检测'}
        </Button>
      </div>
    </div>
  );
}

export function CliToolDetail({
  row,
  checks,
  update,
  meta,
  platform,
  terminalOpen,
  manualTerminal,
  busy,
  defaults,
  permissions,
  cliEnv,
  now,
  refreshToken,
  launch,
  onOpenSection,
  onTerminal,
}: {
  row: CliRowModel;
  checks: LocalToolChecks | null;
  update: CliUpdateCheck | null;
  meta: LocalCliMeta | null;
  platform: keyof typeof PLATFORM_LABELS | null;
  terminalOpen: CliTerminalAction | null;
  manualTerminal: CliTerminalAction | null;
  busy: boolean;
  defaults: DefaultAgents;
  permissions: AgentPermissionsModel;
  cliEnv: CliEnvSettings | null;
  now: number;
  refreshToken: number;
  launch: CliLaunchView;
  onOpenSection?: (section: SettingsSection) => void;
  onTerminal: (action: CliTerminalAction) => void;
}) {
  const { tool, install, version, auth, usage } = row;
  const [copied, copy] = useCopied();
  const actions = new Set(detailActions(tool, meta, checks?.auth));
  const shownPath = tool.path ?? tool.chosenPath;
  const disabled = defaults.prefs.disabledClis;
  const sessionDefault = canSetDefault(tool.id, 'session', defaults.agents.session, disabled);
  const orchestratorDefault = canSetDefault(tool.id, 'orchestrator', defaults.agents.orchestrator, disabled);
  const isSessionDefault = defaults.prefs.defaultSessionCli === tool.id;
  const isOrchestratorDefault = defaults.prefs.defaultOrchestratorCli === tool.id;
  const orchestratorPossible = defaults.agents.orchestrator.some((agent) => agent.id === tool.id);
  const authAt = checks?.auth?.checkedAt ?? null;
  const terminalButtons = (['login', 'switch-account', 'logout', 'usage'] as const).filter((action) => actions.has(action));
  const upd = updateView(tool, checks?.version, update);
  const hasPermConfig = isPermissionAgentId(tool.id) && Boolean(window.vibeMeet?.agentPermissions);
  const hasEnvConfig = Boolean(tool.path && window.vibeMeet?.cliEnv);

  return (
    <div className="cli-mgr-detail-body">
      <dl className="cli-mgr-facts">
        <Fact label="路径">
          {shownPath ? (
            <span className="cli-mgr-path-line">
              <span className="cli-mgr-path" title={shownPath}>{shownPath}</span>
              {actions.has('copy-path') && (
                <button type="button" className="settings-inline-link" onClick={() => copy('path', () => localToolsStore.copy({ id: tool.id, what: 'path' }))}>
                  {copied === 'path' ? '已复制' : '复制路径'}
                </button>
              )}
            </span>
          ) : `未找到（命令：${tool.command}）`}
        </Fact>
        <Fact label="来源">{sourceText(tool)}</Fact>
        <Fact label="版本">
          <span className="cli-mgr-path-line">
            <span>{version.label}{version.detail && version.tone === 'warn' ? ` · ${version.detail}` : ''}</span>
            {tool.path && window.vibeMeet?.localTools?.checkUpdates && (
              <button
                type="button"
                className="settings-inline-link"
                disabled={upd.status === 'checking'}
                onClick={() => void localToolsStore.checkUpdates([tool.id], true)}
              >
                {upd.status === 'checking' ? '检查中…' : '检查更新'}
              </button>
            )}
          </span>
        </Fact>
        {tool.path && upd.status !== 'idle' && (
          <Fact label="最新版本">
            <span className="cli-mgr-auth" data-tone={upd.tone}>{upd.label}</span>
            {upd.source && <span className="cli-mgr-muted">（来源：{upd.source}{upd.checkedAt ? ` · ${formatCheckedAt(upd.checkedAt, now)}` : ''}）</span>}
          </Fact>
        )}
        <Fact label="检测时间">{formatCheckedAt(checks?.version.checkedAt ?? tool.checkedAt, now)}</Fact>
        <Fact label="登录状态">
          <span className="cli-mgr-auth" data-tone={auth.tone}>{auth.label}</span>
          {authAt && <span className="cli-mgr-muted">（{formatCheckedAt(authAt, now)}）</span>}
        </Fact>
        {auth.method && <Fact label="认证方式">{auth.method}</Fact>}
        {auth.account && <Fact label="账号">{auth.account}</Fact>}
        {auth.plan && <Fact label="套餐">{auth.plan}</Fact>}
        {auth.providers && (
          <Fact label="供应商">
            {auth.providers.length ? auth.providers.map((provider) => `${provider.name}（${provider.via}）`).join('、') : '还没有配置任何供应商'}
          </Fact>
        )}
      </dl>

      {install.detail && (
        <div className="cli-mgr-section is-problem" data-section="problem">
          <h5>需要修复</h5>
          <p className="cli-mgr-problem">{install.detail}</p>
          <p className="cli-mgr-note">
            {tool.problem === 'chosen-missing'
              ? 'AhaStudio 不会改用其他位置的同名程序。请重新选择程序，或恢复自动查找。'
              : tool.problem === 'node-missing'
                ? '安装 Node.js 后点「重新检测」；也可以在「运行环境」中选择 Node.js 程序。'
                : '可以选择其他程序，或按官方说明重新安装。'}
          </p>
          {tool.problem === 'node-missing' && onOpenSection && (
            <div className="cli-mgr-actions">
              <Button variant="outline" size="sm" onClick={() => onOpenSection('environment')}>打开运行环境</Button>
            </div>
          )}
        </div>
      )}

      {meta && actions.has('install-guide') && <GuideSection row={row} meta={meta} platform={platform} kind="install" />}

      {tool.path && (
        <div className="cli-mgr-section" data-section="auth">
          <div className="cli-mgr-section-head">
            <h5>登录与账号</h5>
            {actions.has('check-auth') && (
              <Button
                variant="outline"
                size="sm"
                disabled={auth.state === 'checking'}
                onClick={() => void localToolsStore.recheck(tool.id, ['auth'])}
              >
                {auth.state === 'checking' ? '正在检查…' : '检查登录状态'}
              </Button>
            )}
          </div>
          {auth.detail && <p className="cli-mgr-note">{auth.detail}</p>}
          {auth.manualNote && auth.state !== 'unchecked' && <p className="cli-mgr-note">{auth.manualNote}</p>}
          {meta?.accountModel === 'providers' && (
            <p className="cli-mgr-note">{tool.label} 按模型供应商分别保存凭据，没有单一账号。</p>
          )}
          {meta?.loginHint && <p className="cli-mgr-note">{meta.loginHint}</p>}
          {terminalOpen && (
            <p className="cli-mgr-note is-live" role="status">
              终端窗口已打开（{TERMINAL_ACTION_LABELS[terminalOpen]}）。{checks?.auth?.auto ? '关闭窗口后会自动重新检查。' : '完成后请按上方说明确认认证状态。'}
            </p>
          )}
          {manualTerminal && (
            <div className="cli-mgr-actions">
              <span className="cli-mgr-note" role="status">无法自动检测终端关闭。完成「{TERMINAL_ACTION_LABELS[manualTerminal]}」后请返回此处。</span>
              <Button variant="outline" size="sm" onClick={() => void localToolsStore.recheck(tool.id, checks?.auth?.supported ? ['auth'] : undefined)}>
                {checks?.auth?.supported && !checks.auth.auto ? '我已完成，联网检查' : '我已完成，重新检测'}
              </Button>
            </div>
          )}
          {(terminalButtons.length > 0 || (meta?.loginHint && actions.has('open-terminal'))) && (
            <div className="cli-mgr-actions">
              {terminalButtons.map((action) => (
                <Button key={action} variant="outline" size="sm" onClick={() => onTerminal(action)}>
                  {TERMINAL_ACTION_LABELS[action]}
                </Button>
              ))}
              {meta?.loginHint && actions.has('open-terminal') && !terminalButtons.includes('login') && (
                <Button variant="outline" size="sm" onClick={() => onTerminal('open')}>在终端中登录</Button>
              )}
            </div>
          )}
          {terminalButtons.length > 0 && (
            <p className="cli-mgr-note">登录、切换和退出都在独立终端中由你完成；AhaStudio 不读取、不保存任何凭据或命令输出。</p>
          )}
        </div>
      )}

      {(hasPermConfig || hasEnvConfig || launch.surface || launch.preview) && (
        <div className="cli-mgr-section" data-section="launch-config">
          <h5>启动配置</h5>
          {launch.preview && <code className="cli-mgr-cmd-preview" title="新开终端时运行的命令">{launch.preview}</code>}
          {launch.surface && (
            <div className="cli-mgr-line">
              <span>新对话默认在</span>
              <Segmented
                size="sm"
                aria-label={`${tool.label} 默认打开方式`}
                value={launch.surface}
                options={SURFACE_OPTIONS.map((option) => ({ ...option, disabled: !launch.enabled }))}
                onValueChange={launch.onSurfaceChange}
              />
              <span>打开</span>
            </div>
          )}
          {hasPermConfig && isPermissionAgentId(tool.id) && (
            <AgentPermissionRow agent={tool.id} model={permissions} platform={platform ?? undefined} />
          )}
          {hasEnvConfig && (
            <CliEnvEditor cliId={tool.id} label={tool.label} cliEnv={cliEnv} />
          )}
        </div>
      )}

      {((tool.path && (sessionDefault.ok || orchestratorPossible)) || isSessionDefault || isOrchestratorDefault) && (
        <div className="cli-mgr-section" data-section="defaults">
          <h5>默认 Agent</h5>
          <div className="cli-mgr-default-rows">
            <div className="cli-mgr-default-row">
              <span>单聊：{defaultText(isSessionDefault, defaults.statuses.session, tool.id)}</span>
              <Button
                variant="outline"
                size="sm"
                disabled={isSessionDefault || !sessionDefault.ok}
                onClick={() => launcherPrefs.update({ defaultSessionCli: tool.id })}
              >
                设为默认单聊 Agent
              </Button>
              {!sessionDefault.ok && <span className="cli-mgr-muted">{sessionDefault.reason}</span>}
            </div>
            {orchestratorPossible && (
              <div className="cli-mgr-default-row">
                <span>编排：{defaultText(isOrchestratorDefault, defaults.statuses.orchestrator, tool.id)}</span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isOrchestratorDefault || !orchestratorDefault.ok}
                  onClick={() => launcherPrefs.update({ defaultOrchestratorCli: tool.id })}
                >
                  设为默认编排 Agent
                </Button>
                {!orchestratorDefault.ok && <span className="cli-mgr-muted">{orchestratorDefault.reason}</span>}
              </div>
            )}
          </div>
        </div>
      )}

      {tool.path && (
        <div className="cli-mgr-section" data-section="usage">
          <h5>使用方式</h5>
          <ul className="cli-mgr-usage-reasons">
            {usage.map((mode) => (
              <li key={mode.id} data-state={mode.state}>
                <strong>{mode.label}</strong>：{USAGE_STATE_TEXT[mode.state]}{mode.reason ? ` · ${mode.reason}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {actions.has('codex-account') && (
        <CodexAccountSection key={JSON.stringify([tool.path, tool.launch, terminalOpen, manualTerminal, authAt, auth.state])} />
      )}
      {tool.id === 'codex' && tool.path && (
        <div className="cli-mgr-section" data-section="codex-runtime">
          <CodexRuntimePanel refreshToken={refreshToken} />
        </div>
      )}

      {meta && actions.has('update-guide') && <GuideSection row={row} meta={meta} platform={platform} kind="update" />}

      <details className="cli-mgr-diag">
        <summary>诊断信息</summary>
        <ul>
          <li>查找命令：{tool.command}</li>
          {tool.launch && <li>启动程序：{tool.launch.file}{tool.launch.args.length ? `（附带 ${tool.launch.args.length} 个启动参数）` : ''}</li>}
          {checks && (
            <li>
              版本检测：{checks.version.command}
              {checks.version.durationMs !== null ? `，耗时 ${checks.version.durationMs} ms` : ''}
              {checks.version.issue ? `，${ISSUE_TEXT[checks.version.issue]}` : ''}
            </li>
          )}
          {checks?.auth?.command && (
            <li>
              登录检查：{checks.auth.command}
              {checks.auth.durationMs !== null ? `，耗时 ${checks.auth.durationMs} ms` : ''}
              {checks.auth.finding?.issue ? `，${ISSUE_TEXT[checks.auth.finding.issue]}` : ''}
            </li>
          )}
          {checks?.auth && !checks.auth.supported && <li>登录检查：{checks.auth.unsupportedReason ?? '不支持'}</li>}
          <li>检测结果与更新检查结果仅缓存在内存中，不写入日志或数据库。</li>
        </ul>
      </details>

      <div className="cli-mgr-actions cli-mgr-footer">
        <Button variant="outline" size="sm" onClick={() => void localToolsStore.recheck(tool.id)}>重新检测</Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void localToolsStore.choose(tool.id)}>选择程序</Button>
        {actions.has('reset') && (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void localToolsStore.reset(tool.id)}>恢复自动查找</Button>
        )}
        {actions.has('open-terminal') && (
          <Button variant="outline" size="sm" onClick={() => onTerminal('open')}>在终端打开</Button>
        )}
        {actions.has('docs') && (
          <Button variant="outline" size="sm" onClick={() => void localToolsStore.openGuide(tool.id, 'docs')}>官方文档</Button>
        )}
      </div>
    </div>
  );
}
