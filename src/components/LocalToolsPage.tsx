import { ChevronRight, Info, RotateCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useSharedNow } from '../hooks/useSharedNow';
import type { CliEnvSettings, CliTerminalAction, CliUpdateCheck, LocalToolSummary, SettingsSection } from '../types';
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
} from '../lib/cli-management-model';
import { useAgentPermissionsSettings, type AgentPermissionsModel } from './AgentPermissionsSettingsSection';
import { BackendAvatar } from './BackendAvatar';
import { CliToolDetail, type CliLaunchView } from './CliToolDetail';
import { SettingsGroup, SettingsPage } from './settings/SettingsLayout';
import { Badge, Button, Collapse, SpinnerFrame, Switch } from './ui';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/Dialog';
import './local-tools.css';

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
  return useSharedNow(intervalMs) || Date.now();
}

export function TonePill({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return <span className="cli-mgr-pill" data-tone={tone}>{children}</span>;
}

interface PendingConfirm {
  id: string;
  label: string;
  action: CliTerminalAction;
}

/** What starting this CLI would run, and where its conversations open. */
function launchView(
  tool: LocalToolSummary,
  defaults: DefaultAgents,
  permissions: AgentPermissionsModel,
  cliEnv: CliEnvSettings | null,
): CliLaunchView {
  const agentId = isPermissionAgentId(tool.id) ? tool.id : null;
  const settings = permissions.settings;
  const customArgs = agentId ? settings?.customArgs[agentId] ?? '' : '';
  let permissionFlags: string[] = [];
  if (agentId && settings && !agentArgsSetPermission(agentId, customArgs)) {
    const supportsAuto = agentPermissionSupport(agentId).permissionModes.includes('auto');
    const resolved = resolveAgentPermission(agentId, settings, supportsAuto);
    permissionFlags = terminalPermissionArgs(agentId, { permissionMode: resolved.choice, readOnly: false });
  }
  const envKeys = cliEnvKeyNames(cliEnv?.[tool.id]);
  const agent = defaults.agents.session.find((entry) => entry.id === tool.id);
  return {
    preview: tool.path ? commandPreview(tool, { permissionFlags, customArgs, envKeys }) : '',
    surface: agent?.desktop && agent.terminal && agent.driverId ? resolveSessionSurface(agent, defaults.prefs) : null,
    enabled: isCliEnabled(tool.id, defaults.prefs),
    onSurfaceChange: (next) => launcherPrefs.update(withDefaultSurface(defaults.prefs, tool.id, next)),
  };
}

function UpdateBadge({ update }: { update: CliUpdateCheck }) {
  if (update.phase === 'checking') return <Badge tone="info">检查更新中…</Badge>;
  if (update.status === 'outdated') return <Badge tone="info">{update.latestVersion ? `可更新到 ${update.latestVersion}` : '可更新'}</Badge>;
  if (update.status === 'latest') return null;
  if (update.error) return <Badge tone="warning">更新检查失败</Badge>;
  return <Badge>{update.latestVersion ? `最新 ${update.latestVersion}` : '更新未知'}</Badge>;
}

function CliRow({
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
  const badges = defaultBadges(tool.id, defaults.statuses);
  const busy = Boolean(localToolsStore.getSnapshot().busy[tool.id]);
  const enabled = isCliEnabled(tool.id, defaults.prefs);
  const detailId = `cli-mgr-detail-${tool.id}`;
  const override = isPermissionAgentId(tool.id) ? permissions.settings?.overrides[tool.id] : undefined;
  const envCount = cliEnvKeyNames(cliEnv?.[tool.id]).length;
  const updateShown = tool.path && update && (update.phase === 'checking' || update.phase === 'done') && update.status !== 'idle';

  return (
    <li
      className="cli-mgr-row"
      data-tool-id={tool.id}
      data-group={row.group}
      data-expanded={expanded || undefined}
      data-disabled={!enabled || undefined}
    >
      <div className="settings-row">
        <div className="cli-mgr-row-main" onClick={onToggle}>
          <BackendAvatar iconId={tool.id} size={32} className="settings-row-icon" />
          <div className="settings-row-text">
            <div className="settings-row-title">
              {tool.label}
              {badges.map((badge) => (
                <Badge key={badge.mode} tone={badge.unavailable ? 'warning' : 'accent'}>{badge.label}</Badge>
              ))}
              {updateShown && <UpdateBadge update={update} />}
              {row.group === 'attention' && <Badge tone="danger">{install.label}</Badge>}
            </div>
            {tool.path ? (
              <div className="cli-mgr-row-meta">
                <span>{version.label}</span>
                <span className="cli-mgr-auth" data-tone={auth.tone}>{auth.label}</span>
                {!enabled && <span>已停用</span>}
                {override && <span>权限：{PERMISSION_CHOICE_LABELS[override]}</span>}
                {envCount > 0 && <span>{envCount} 个环境变量</span>}
              </div>
            ) : (
              <div className="cli-mgr-row-meta"><code>{tool.command}</code></div>
            )}
            {install.detail && <p className="settings-row-error">{install.detail}</p>}
          </div>
        </div>
        <div className="settings-row-control">
          {tool.problem === 'chosen-missing' && (
            <Button size="sm" disabled={busy} onClick={() => void localToolsStore.choose(tool.id)}>重新选择</Button>
          )}
          {(auth.state === 'signed-out' || auth.state === 'expired') && (
            <Button size="sm" onClick={() => onTerminal('login')}>登录</Button>
          )}
          {tool.path && (
            <Switch
              checked={enabled}
              aria-label={`在启动菜单中显示 ${tool.label}`}
              title={enabled ? '在启动菜单中隐藏（不影响已打开的会话）' : '在启动菜单中重新显示'}
              onCheckedChange={(checked) => launcherPrefs.update(withCliEnabled(defaults.prefs, tool.id, checked))}
            />
          )}
          <Button
            variant="ghost"
            size="icon"
            className="cli-mgr-expand"
            aria-label={`${tool.label} 详情`}
            aria-expanded={expanded}
            aria-controls={detailId}
            onClick={onToggle}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </Button>
        </div>
      </div>
      <Collapse open={expanded} id={detailId}>
        <div className="cli-mgr-detail">{children}</div>
      </Collapse>
    </li>
  );
}

/** 本机 CLI: every known CLI by state, with its sign-in, launch settings and defaults in the row's detail. */
export function LocalToolsPage({ focusTool, onOpenSection, onOpenQuickStart }: {
  /** Expands and scrolls to this CLI. */
  focusTool?: string;
  onOpenSection?: (section: SettingsSection) => void;
  /** Only inside the main window, where the quick start lives. */
  onOpenQuickStart?: () => void;
} = {}) {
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
    () => state.tools.filter((tool) => tool.kind === 'cli').map((tool) => cliRow(tool, state.checks[tool.id])),
    [state.tools, state.checks],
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
    const check = state.checks[row.tool.id] ?? null;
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
          launch={launchView(row.tool, defaults, permissions, cliEnv)}
          {...(onOpenSection ? { onOpenSection } : {})}
          onTerminal={(action) => runTerminal(row.tool, action)}
        />
      </CliRow>
    );
  };

  const listFor = (group: CliGroup) => <ul className="settings-list">{groups[group].map(renderRow)}</ul>;
  const defaultProblems = [
    defaults.statuses.session.problem && `单聊：${defaults.statuses.session.problem}`,
    defaults.statuses.orchestrator.problem && `编排：${defaults.statuses.orchestrator.problem}`,
  ].filter(Boolean);

  const confirmText = confirm ? confirmationText(confirm.label, confirm.action) : null;

  return (
    <SettingsPage
      title="本机 CLI"
      description="这台电脑上的编程 CLI。关闭开关只会把它从启动菜单中隐藏。"
      className="cli-mgr"
      actions={(
        <>
          {onOpenQuickStart && <Button variant="ghost" size="sm" onClick={onOpenQuickStart}>快速开始</Button>}
          {window.vibeMeet?.localTools?.checkUpdates && groups.ready.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              title="只读检查，不会自动下载，也不会修改 PATH"
              disabled={state.checkingUpdates}
              onClick={() => void localToolsStore.checkUpdates(undefined, true)}
            >
              {state.checkingUpdates ? '检查中…' : '检查更新'}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={state.refreshing}
            onClick={() => void localToolsStore.refresh().then(() => setRefreshToken((n) => n + 1))}
          >
            <SpinnerFrame spinning={state.refreshing}><RotateCw size={13} aria-hidden="true" /></SpinnerFrame>
            重新检测
          </Button>
        </>
      )}
    >
      {state.error && (
        <div className="settings-notice" data-tone="danger" role="alert">
          <span>{state.error}</span>
          <button type="button" className="settings-inline-link" onClick={() => localToolsStore.clearError()}>知道了</button>
        </div>
      )}
      {defaultProblems.length > 0 && (
        <div className="settings-notice" data-tone="warning" role="status">
          <Info size={14} aria-hidden="true" />
          <span>{defaultProblems.join(' ')}</span>
        </div>
      )}

      <div data-setting-id="cli-list" className="cli-mgr-groups">
        {!state.loaded && rows.length === 0 && <p className="settings-empty" role="status">正在查找本机 CLI…</p>}
        {groups.attention.length > 0 && (
          <SettingsGroup title={GROUP_LABELS.attention}>{listFor('attention')}</SettingsGroup>
        )}
        {groups.ready.length > 0 && (
          <SettingsGroup title={GROUP_LABELS.ready}>{listFor('ready')}</SettingsGroup>
        )}
        {groups.missing.length > 0 && (
          <SettingsGroup title={GROUP_LABELS.missing}>
            <button
              type="button"
              className="cli-mgr-group-toggle"
              aria-expanded={showMissing}
              aria-controls="cli-mgr-missing"
              onClick={() => setShowMissing((open) => !open)}
            >
              <ChevronRight size={15} aria-hidden="true" />
              <span>
                {groups.missing.map((row) => row.tool.label).join('、')}
                <small>查看官方安装方式，或选择已安装的程序</small>
              </span>
            </button>
            <Collapse open={showMissing} id="cli-mgr-missing">{listFor('missing')}</Collapse>
          </SettingsGroup>
        )}
      </div>

      <Dialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        {confirm && confirmText && (
          <DialogContent size="sm">
            <DialogHeader>
              <DialogTitle>{confirmText.title}</DialogTitle>
              <DialogDescription>{confirmText.body}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirm(null)}>取消</Button>
              <Button
                onClick={() => {
                  const pending = confirm;
                  setConfirm(null);
                  void localToolsStore.openTerminal(pending.id, pending.action, true);
                }}
              >
                {confirmText.confirm}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </SettingsPage>
  );
}
