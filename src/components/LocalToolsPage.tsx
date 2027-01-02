import { Check, ChevronDown, ChevronRight, Minus, RotateCw, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { CliEnvSettings, CliTerminalAction, CliUpdateCheck, EnvironmentItem, LocalCliMeta, LocalToolSummary } from '../types';
import {
  PERMISSION_CHOICE_LABELS,
  agentArgsSetPermission,
  agentPermissionSupport,
  isPermissionAgentId,
  resolveAgentPermission,
  terminalPermissionArgs,
} from '../lib/agent-permissions';
import { cliEnvKeyNames } from '../lib/cli-env';
import { cliEnvClient } from '../lib/cli-env-client';
import { localToolsStore } from '../lib/local-tools-store';
import {
  isCliEnabled,
  launcherAgents,
  launcherCatalog,
  launcherPrefs,
  resolveSessionSurface,
  withCliEnabled,
  withDefaultSurface,
  type SessionSurface,
} from '../lib/launcher-catalog';
import {
  GROUP_LABELS,
  cliGroup,
  cliRow,
  commandPreview,
  confirmationText,
  defaultBadges,
  defaultStatuses,
  needsConfirmation,
  updateView,
  type CliGroup,
  type CliRowModel,
  type Tone,
  type UsageMode,
} from '../lib/cli-management-model';
import {
  AgentPermissionsSettingsSection,
  useAgentPermissionsSettings,
  type AgentPermissionsModel,
} from './AgentPermissionsSettingsSection';
import { BackendAvatar } from './BackendAvatar';
import { CliToolDetail } from './CliToolDetail';
import { Badge, SpinnerFrame, Switch } from './ui';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/Dialog';

export function useLocalTools() {
  useEffect(() => localToolsStore.start(), []);
  return useSyncExternalStore(localToolsStore.subscribe, localToolsStore.getSnapshot);
}

/** The launch menus' agents and saved defaults, computed the same way the menus do. */
export function useDefaultAgents(tools: readonly LocalToolSummary[]) {
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  useEffect(() => launcherCatalog.warm(), []);
  return useMemo(() => {
    // This page's tool list is the freshest; the catalog adds drivers and terminal-only CLIs.
    const state = { ...catalog, tools: tools.length ? [...tools] : catalog.tools };
    const agents = { session: launcherAgents(state, 'session'), orchestrator: launcherAgents(state, 'orchestrator') };
    return { prefs, agents, statuses: defaultStatuses(prefs, agents, state.tools) };
  }, [catalog, prefs, tools]);
}

export type DefaultAgents = ReturnType<typeof useDefaultAgents>;

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function TonePill({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return <span className="cli-mgr-pill" data-tone={tone}>{children}</span>;
}

const USAGE_STATE_TEXT: Record<UsageMode['state'], string> = { ok: '可用', blocked: '暂不可用', unsupported: '不支持' };

function UsageChips({ usage }: { usage: UsageMode[] }) {
  return (
    <ul className="cli-mgr-usage" aria-label="使用方式">
      {usage.map((mode) => (
        <li key={mode.id} className="cli-mgr-chip" data-state={mode.state} title={mode.reason ?? undefined}>
          {mode.state === 'ok' ? <Check size={11} aria-hidden /> : mode.state === 'unsupported' ? <Minus size={11} aria-hidden /> : <X size={11} aria-hidden />}
          <span>{mode.label}</span>
          <span className="cli-mgr-visually-hidden">：{USAGE_STATE_TEXT[mode.state]}</span>
        </li>
      ))}
    </ul>
  );
}

const ENV_STATE: Record<EnvironmentItem['state'], { label: string; tone: Tone }> = {
  ok: { label: '可用', tone: 'ok' },
  missing: { label: '未找到', tone: 'bad' },
  problem: { label: '需要处理', tone: 'warn' },
};

function EnvironmentSection({
  items,
  refreshing,
  busy,
}: {
  items: EnvironmentItem[] | null;
  refreshing: boolean;
  busy: Record<string, true>;
}) {
  return (
    <section className="settings-card cli-mgr-env" aria-labelledby="cli-mgr-env-title">
      <div className="settings-card-title settings-heading-with-action">
        <div>
          <h3 id="cli-mgr-env-title">运行环境</h3>
          <p>缺少某一项只会影响依赖它的功能，其他功能照常可用。</p>
        </div>
        <button type="button" className="settings-button" disabled={refreshing} onClick={() => void localToolsStore.refreshEnvironment()}>
          重新检测
        </button>
      </div>
      {!items && <p className="settings-muted">正在检查运行环境…</p>}
      {items && (
        <ul className="cli-mgr-env-list">
          {items.map((item) => {
            const state = ENV_STATE[item.state];
            const version = item.version ?? (item.versionPhase === 'checking' ? '正在检测版本…' : null);
            return (
              <li key={item.id} className="cli-mgr-env-item" data-env-id={item.id} data-state={item.state}>
                <div className="cli-mgr-env-head">
                  <strong>{item.label}</strong>
                  <TonePill tone={state.tone}>{state.label}</TonePill>
                  {version && <span className="cli-mgr-version">{version}</span>}
                  {item.source === 'chosen' && <span className="settings-tool-source">你选择的</span>}
                </div>
                {item.path && <div className="settings-path" title={item.path}>{item.path}</div>}
                {item.problem && <p className="cli-mgr-problem">{item.problem}</p>}
                {item.state !== 'ok' && item.affects && <p className="cli-mgr-note">影响：{item.affects}</p>}
                {item.state !== 'ok' && item.fix && <p className="cli-mgr-note">处理：{item.fix}</p>}
                {(item.choosable || item.guideUrl || item.id === 'shell') && (
                  <div className="cli-mgr-actions">
                    {item.choosable && (
                      <button type="button" className="settings-button" disabled={Boolean(busy[item.id])} onClick={() => void localToolsStore.choose(item.id)}>
                        选择程序
                      </button>
                    )}
                    {item.choosable && item.source === 'chosen' && (
                      <button type="button" className="settings-button" disabled={Boolean(busy[item.id])} onClick={() => void localToolsStore.reset(item.id)}>
                        恢复自动查找
                      </button>
                    )}
                    {item.guideUrl && (item.id === 'git' || item.id === 'node') && (
                      <button type="button" className="settings-button" onClick={() => void localToolsStore.openGuide(item.id, 'install')}>
                        官方下载页
                      </button>
                    )}
                    {item.id === 'shell' && item.state === 'ok' && (
                      <button type="button" className="settings-button" onClick={() => void localToolsStore.openTerminal('shell', 'open')}>
                        打开终端
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

interface PendingConfirm {
  id: string;
  label: string;
  action: CliTerminalAction;
}

function SurfaceToggle({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: SessionSurface;
  disabled?: boolean;
  onChange: (next: SessionSurface) => void;
}) {
  return (
    <div className="cli-mgr-surface" role="group" aria-label={`${label} 默认打开方式`} data-disabled={disabled || undefined}>
      <button
        type="button"
        className={value === 'desktop' ? 'is-active' : undefined}
        aria-pressed={value === 'desktop'}
        disabled={disabled}
        onClick={() => onChange('desktop')}
      >
        桌面
      </button>
      <button
        type="button"
        className={value === 'terminal' ? 'is-active' : undefined}
        aria-pressed={value === 'terminal'}
        disabled={disabled}
        onClick={() => onChange('terminal')}
      >
        终端
      </button>
    </div>
  );
}

function CliRow({
  meta,
  row,
  update,
  defaults,
  permissions,
  cliEnv,
  expanded,
  onToggle,
  onTerminal,
  children,
}: {
  meta?: LocalCliMeta;
  row: CliRowModel;
  update: CliUpdateCheck | null;
  defaults: DefaultAgents;
  permissions: AgentPermissionsModel;
  cliEnv: CliEnvSettings | null;
  expanded: boolean;
  onToggle: () => void;
  onTerminal: (action: CliTerminalAction) => void;
  children?: React.ReactNode;
}) {
  const { tool, install, version, auth } = row;
  const connected = auth.state === 'signed-in' || auth.state === 'other-auth';
  const terminalOnly = row.usage.every(u => u.id === 'terminal' || u.state === 'unsupported');
  const summary = connected ? [auth.account, auth.plan, auth.method, auth.providers?.map(p => p.name).join('、')].filter(Boolean).join(' · ') : '';
  const command = meta?.terminalActions.includes('login') ? 'login' : meta?.loginHint ? 'open' : null;
  const badges = defaultBadges(tool.id, defaults.statuses);
  const busy = Boolean(localToolsStore.getSnapshot().busy[tool.id]);
  const enabled = isCliEnabled(tool.id, defaults.prefs);
  const detailId = `cli-mgr-detail-${tool.id}`;
  const permSettings = permissions.settings;
  const permAgentId = isPermissionAgentId(tool.id) ? tool.id : null;
  const overrideChoice = permAgentId ? permSettings?.overrides[permAgentId] : undefined;
  const customArgs = permAgentId ? permSettings?.customArgs[permAgentId] ?? '' : '';
  const permFlags = useMemo(() => {
    if (!permAgentId || !permSettings || agentArgsSetPermission(permAgentId, customArgs)) return [];
    const supportsAuto = agentPermissionSupport(permAgentId).permissionModes.includes('auto');
    const resolved = resolveAgentPermission(permAgentId, permSettings, supportsAuto);
    return terminalPermissionArgs(permAgentId, { permissionMode: resolved.choice, readOnly: false });
  }, [permAgentId, permSettings, customArgs]);
  const envKeys = cliEnvKeyNames(cliEnv?.[tool.id]);
  const preview = tool.path ? commandPreview(tool, { permissionFlags: permFlags, customArgs, envKeys }) : '';
  const updateShown = Boolean(tool.path && update && (update.phase === 'checking' || update.phase === 'done'));
  const sessionAgent = defaults.agents.session.find((agent) => agent.id === tool.id);
  const canSwitchSurface = Boolean(sessionAgent?.desktop && sessionAgent?.terminal && sessionAgent?.driverId);
  const currentSurface = sessionAgent ? resolveSessionSurface(sessionAgent, defaults.prefs) : 'terminal';

  return (
    <li
      className="cli-mgr-row"
      data-tool-id={tool.id}
      data-group={row.group}
      data-expanded={expanded || undefined}
      data-disabled={!enabled || undefined}
    >
      <div className="cli-mgr-row-head">
        <BackendAvatar iconId={tool.id} size={30} className="cli-mgr-avatar" />
        <div className="cli-mgr-row-info">
          <div className="cli-mgr-row-title">
            <strong>{tool.label}</strong>
            <TonePill tone={install.tone}>{row.group === 'missing' ? '未安装' : install.label}</TonePill>
            {!enabled && <TonePill tone="muted">已停用</TonePill>}
            {updateShown && update && update.status !== 'idle' && (
              <TonePill tone={update.status === 'checking' ? 'info' : update.status === 'outdated' ? 'warn' : update.status === 'latest' ? 'ok' : 'warn'}>
                {update.phase === 'checking'
                  ? '检查更新中…'
                  : update.status === 'outdated' && update.latestVersion
                    ? `有新版本 ${update.latestVersion}`
                    : update.status === 'latest'
                      ? '已是最新'
                      : update.error
                        ? `更新检查失败`
                        : update.latestVersion
                          ? `最新 ${update.latestVersion}`
                          : '更新未知'}
              </TonePill>
            )}
            {badges.map((badge) => (
              <span key={badge.mode} className="cli-mgr-default" data-unavailable={badge.unavailable || undefined}>{badge.label}</span>
            ))}
            {overrideChoice && (
              <Badge tone="accent">{PERMISSION_CHOICE_LABELS[overrideChoice]}</Badge>
            )}
          </div>
          {tool.path && (
            <div className="cli-mgr-row-meta">
              <span>版本 {version.label}</span>
              <span aria-hidden>·</span>
              <span className="cli-mgr-auth" data-tone={auth.tone}>{auth.state === 'signed-out' ? '未登录' : auth.label}</span>
              {terminalOnly && <span>仅终端</span>}
            </div>
          )}
          {summary && <div className="cli-mgr-row-meta">{summary}</div>}
          {preview && (
            <div className="cli-mgr-cmd-preview" title={preview}>
              <code>{preview}</code>
              {envKeys.length > 0 && <span className="cli-mgr-env-badge" title={`已配置变量：${envKeys.join('、')}`}>{envKeys.length} 个环境变量</span>}
            </div>
          )}
          {install.detail && <p className="cli-mgr-problem">{install.detail}</p>}
          {tool.path && <UsageChips usage={row.usage} />}
        </div>
        <div className="cli-mgr-row-actions">
          {tool.source === 'chosen' && install.detail && (
            <button type="button" className="settings-button is-primary" disabled={busy} onClick={() => void localToolsStore.choose(tool.id)}>
              重新选择
            </button>
          )}
          {tool.path && auth.manualNote && auth.canCheck && (
            <button type="button" className="settings-button" disabled={busy || auth.state === 'checking'}
              onClick={() => void localToolsStore.recheck(tool.id, ['auth'])}>检查登录</button>
          )}
          {tool.path && connected && meta?.terminalActions.includes('switch-account') && (
            <button type="button" className="settings-button" onClick={() => onTerminal('switch-account')}>切换账号</button>
          )}
          {tool.path && !connected && auth.state !== 'checking' && command && (
            <button type="button" className="settings-button is-primary" disabled={busy} onClick={() => onTerminal(command)}>
              {tool.id === 'dsh' ? '在终端中打开配置' : '登录'}
            </button>
          )}
          {canSwitchSurface && (
            <SurfaceToggle
              label={tool.label}
              value={currentSurface}
              disabled={!enabled}
              onChange={(next) => launcherPrefs.update(withDefaultSurface(defaults.prefs, tool.id, next))}
            />
          )}
          {tool.path && (
            <Switch
              size="sm"
              checked={enabled}
              aria-label={`在启动菜单中启用 ${tool.label}`}
              title={enabled ? '点击在启动菜单中隐藏（不影响已打开会话）' : '点击在启动菜单中重新显示'}
              onCheckedChange={(checked) => launcherPrefs.update(withCliEnabled(defaults.prefs, tool.id, checked))}
            />
          )}
          <button type="button" className="settings-button" aria-expanded={expanded} aria-controls={detailId} onClick={onToggle}>
            详情
            {expanded ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          </button>
        </div>
      </div>
      {expanded && <div id={detailId} className="cli-mgr-detail">{children}</div>}
    </li>
  );
}

export function LocalToolsPage({ focusTool }: { focusTool?: string } = {}) {
  const state = useLocalTools();
  const permissions = useAgentPermissionsSettings();
  const cliEnv = useSyncExternalStore(cliEnvClient.subscribe, cliEnvClient.getSnapshot);
  const [refreshToken, setRefreshToken] = useState(0);
  const defaults = useDefaultAgents(state.tools);
  const now = useNow(30_000);
  const [expanded, setExpanded] = useState<string | null>(focusTool ?? null);
  const [showMissing, setShowMissing] = useState(false);
  const focusedRef = useRef(false);
  useEffect(() => {
    // Once the list arrived: open the missing group if needed, then bring the row into view.
    if (!focusTool || focusedRef.current || !state.loaded) return;
    const tool = state.tools.find((entry) => entry.id === focusTool);
    if (!tool) return;
    focusedRef.current = true;
    if (cliGroup(tool) === 'missing') setShowMissing(true);
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`.cli-mgr-row[data-tool-id="${CSS.escape(focusTool)}"]`)?.scrollIntoView({ block: 'start' });
    });
  }, [focusTool, state.loaded, state.tools]);
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);

  const rows = useMemo(
    () => state.tools.filter((tool) => tool.kind === 'cli').map((tool) => cliRow(tool, state.checks[tool.id], defaults.prefs.disabledClis)),
    [state.tools, state.checks, defaults.prefs.disabledClis],
  );
  const groups = useMemo(() => {
    const out: Record<CliGroup, CliRowModel[]> = { ready: [], attention: [], missing: [] };
    for (const row of rows) out[row.group].push(row);
    return out;
  }, [rows]);
  const metaById = useMemo(() => new Map((state.meta?.clis ?? []).map((meta) => [meta.id, meta])), [state.meta]);

  const runTerminal = (tool: LocalToolSummary, action: CliTerminalAction) => {
    if (needsConfirmation(action)) setConfirm({ id: tool.id, label: tool.label, action });
    else void localToolsStore.openTerminal(tool.id, action);
  };

  const renderRow = (row: CliRowModel) => {
    const current = state.checks[row.tool.id];
    const check = row.tool.programId && current?.programId !== row.tool.programId ? null : current ?? null;
    const rawUpdate = state.updates[row.tool.id] ?? null;
    // Re-evaluate status against the latest locally detected version so an upgrade clears outdated immediately.
    const liveUpdate: CliUpdateCheck | null = rawUpdate
      ? {
          ...rawUpdate,
          status: updateView(row.tool, check?.version, rawUpdate).status,
        }
      : null;
    return (
      <CliRow
        key={row.tool.id}
        meta={metaById.get(row.tool.id)}
        row={row}
        update={liveUpdate}
        defaults={defaults}
        permissions={permissions}
        cliEnv={cliEnv}
        expanded={expanded === row.tool.id}
        onToggle={() => setExpanded((current) => (current === row.tool.id ? null : row.tool.id))}
        onTerminal={(action) => runTerminal(row.tool, action)}
      >
        <CliToolDetail
          row={row}
          checks={check}
          update={liveUpdate}
          meta={metaById.get(row.tool.id) ?? null}
          platform={state.meta?.platform ?? null}
          terminalOpen={state.terminals[row.tool.id] ?? null}
          manualTerminal={state.manualTerminals[row.tool.id] ?? null}
          busy={Boolean(state.busy[row.tool.id])}
          defaults={defaults}
          permissions={permissions}
          cliEnv={cliEnv}
          now={now}
          refreshToken={refreshToken}
          onTerminal={(action) => runTerminal(row.tool, action)}
        />
      </CliRow>
    );
  };

  const confirmText = confirm ? confirmationText(confirm.label, confirm.action) : null;

  return (
    <div className="cli-mgr">
      {state.error && (
        <div className="settings-error" role="alert">
          {state.error}
          <button type="button" className="settings-link-button" onClick={() => localToolsStore.clearError()}>知道了</button>
        </div>
      )}

      <EnvironmentSection items={state.environment} refreshing={state.refreshing} busy={state.busy} />

      <AgentPermissionsSettingsSection model={permissions} />

      <section className="settings-card cli-mgr-list-card" aria-labelledby="cli-mgr-cli-title">
        <div className="settings-card-title settings-heading-with-action">
          <div>
            <h3 id="cli-mgr-cli-title">本机 CLI</h3>
            <p>
              {state.loaded
                ? `已检测到 ${groups.ready.length} 个 · 需要处理 ${groups.attention.length} 个 · 未检测到 ${groups.missing.length} 个。只读检查更新不会自动下载或修改 PATH。`
                : '正在查找本机 CLI…'}
            </p>
          </div>
          <div className="cli-mgr-head-actions">
            {window.vibeMeet?.localTools?.checkUpdates && groups.ready.length > 0 && (
              <button
                type="button"
                className="settings-button"
                disabled={state.checkingUpdates}
                onClick={() => void localToolsStore.checkUpdates(undefined, true)}
              >
                <SpinnerFrame spinning={state.checkingUpdates}><RotateCw size={14} aria-hidden /></SpinnerFrame>
                {state.checkingUpdates ? '检查中…' : '检查更新'}
              </button>
            )}
            <button
              type="button"
              className="settings-button"
              disabled={state.refreshing}
              onClick={() => void localToolsStore.refresh().then(() => setRefreshToken((n) => n + 1))}
            >
              <SpinnerFrame spinning={state.refreshing}><RotateCw size={14} aria-hidden /></SpinnerFrame>
              重新检测
            </button>
          </div>
        </div>
        {(defaults.statuses.session.problem || defaults.statuses.orchestrator.problem) && (
          <div className="settings-warning cli-mgr-default-warning" role="status">
            {defaults.statuses.session.problem && <p>单聊：{defaults.statuses.session.problem}</p>}
            {defaults.statuses.orchestrator.problem && <p>编排：{defaults.statuses.orchestrator.problem}</p>}
          </div>
        )}

        {groups.ready.length > 0 && (
          <div className="cli-mgr-group" data-group="ready">
            <h4>{GROUP_LABELS.ready}<span>{groups.ready.length}</span></h4>
            <ul className="cli-mgr-rows">{groups.ready.map(renderRow)}</ul>
          </div>
        )}
        {groups.attention.length > 0 && (
          <div className="cli-mgr-group" data-group="attention">
            <h4>{GROUP_LABELS.attention}<span>{groups.attention.length}</span></h4>
            <ul className="cli-mgr-rows">{groups.attention.map(renderRow)}</ul>
          </div>
        )}
        {groups.missing.length > 0 && (
          <div className="cli-mgr-group" data-group="missing">
            <h4>
              <button
                type="button"
                className="cli-mgr-group-toggle"
                aria-expanded={showMissing}
                aria-controls="cli-mgr-missing"
                onClick={() => setShowMissing((open) => !open)}
              >
                {showMissing ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                {GROUP_LABELS.missing}
                <span>{groups.missing.length}</span>
              </button>
            </h4>
            {!showMissing && (
              <p className="cli-mgr-note">{groups.missing.map((row) => row.tool.label).join('、')}。展开可查看官方安装方式，或选择已安装的程序。</p>
            )}
            {showMissing && <ul id="cli-mgr-missing" className="cli-mgr-rows">{groups.missing.map(renderRow)}</ul>}
          </div>
        )}
      </section>

      <Dialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        {confirm && confirmText && (
          <DialogContent size="sm" className="cli-mgr-confirm">
            <DialogHeader>
              <DialogTitle>{confirmText.title}</DialogTitle>
              <DialogDescription>{confirmText.body}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <button type="button" className="settings-button" onClick={() => setConfirm(null)}>取消</button>
              <button
                type="button"
                className="settings-button is-primary"
                onClick={() => {
                  const pending = confirm;
                  setConfirm(null);
                  void localToolsStore.openTerminal(pending.id, pending.action, true);
                }}
              >
                {confirmText.confirm}
              </button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
