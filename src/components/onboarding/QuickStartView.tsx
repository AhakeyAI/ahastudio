import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronRight, FolderOpen, FolderPlus, Layers, MessageSquare, RotateCw, Settings, SquareTerminal, X } from 'lucide-react';
import { requestHideBrowser } from '../../lib/browser-store';
import { agentPermissionsClient } from '../../lib/agent-permissions-client';
import { canSetDefault, TERMINAL_ACTION_LABELS } from '../../lib/cli-management-model';
import { launchDesktopSession, launchReadyTerminal } from '../../lib/launch-actions';
import { launcherAgents, launcherCatalog, launcherPrefs } from '../../lib/launcher-catalog';
import { localToolsStore } from '../../lib/local-tools-store';
import {
  PROJECT_KIND_LABELS,
  chatGate,
  costNote,
  createStartGuard,
  environmentHeadline,
  isStartable,
  permissionLine,
  projectFromInspect,
  projectName,
  quickStartAgents,
  quickStartDraft,
  recommendAgent,
  recommendationSettled,
  selectedAgentId,
  terminalGate,
  workstreamGate,
  workstreamOrchestrator,
  RECOMMENDATION_WAIT_MS,
  type QuickStartAgent,
  type QuickStartProject,
} from '../../lib/quick-start-model';
import { workstreamClient } from '../../lib/workstream-client';
import { BackendAvatar } from '../BackendAvatar';
import { GuideSection } from '../CliToolDetail';
import { TonePill } from '../LocalToolsPage';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SpinnerFrame,
} from '../ui';
import type { SettingsTarget } from '../settings/SettingsContent';
import './quick-start.css';

export type QuickStartSettingsFocus = Pick<SettingsTarget, 'section' | 'settingId' | 'toolId'>;

export interface QuickStartViewProps {
  /** The first-run guide (its outcome is recorded); otherwise the quick start reopened later. */
  firstRun: boolean;
  /** Settings are open on top: the view stays mounted but does not own keys or focus. */
  hidden: boolean;
  /** The workspace's selected project folder, when it is a real project. */
  selectedCwd: string | undefined;
  projectFolders: readonly string[];
  pickFolder: (initialPath?: string) => Promise<string | null | undefined>;
  onClose: (reason: 'skip' | 'dismiss') => void;
  /** A conversation or terminal opened; `cwd` is where. */
  onStarted: (outcome: 'chat' | 'terminal', cwd: string | undefined) => void;
  /** Opens the Workstream form on top of the guide, prefilled. */
  onOpenWorkstream: (input: { cwd: string; orchestratorCli: string | null }) => void;
  onOpenSettings: (focus: QuickStartSettingsFocus) => void;
}

type StartKind = 'chat' | 'workstream' | 'terminal';

let inspection = 0;
function inspectProject(path: string): void {
  const generation = ++inspection;
  quickStartDraft.update({ project: { path, name: projectName(path), kind: 'checking', root: null, error: null } });
  const inspect = window.vibeMeet?.git?.inspect;
  const apply = (project: QuickStartProject) => {
    // A newer pick replaced this one while the answer was on its way.
    if (generation !== inspection || quickStartDraft.getSnapshot().project?.path !== path) return;
    quickStartDraft.update({ project });
  };
  if (!inspect) {
    apply(projectFromInspect(path, null));
    return;
  }
  inspect({ cwd: path }).then(
    (result) => apply(projectFromInspect(path, result)),
    (error: unknown) => apply(projectFromInspect(path, { ok: false, error: error instanceof Error ? error.message : String(error) })),
  );
}

function AgentRow({
  agent,
  selected,
  recommended,
  isDefault,
  onSelect,
}: {
  agent: QuickStartAgent;
  selected: boolean;
  recommended: boolean;
  isDefault: boolean;
  onSelect: () => void;
}) {
  const surface = agent.surface === 'desktop' ? '桌面对话' : agent.surface === 'terminal' ? '仅终端' : null;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      className="qs-agent"
      data-readiness={agent.readiness}
      data-agent-id={agent.id}
      onClick={onSelect}
    >
      <BackendAvatar iconId={agent.id} size={24} className="qs-agent-avatar" />
      <span className="qs-agent-name">{agent.label}</span>
      {isDefault && <Badge tone="accent">默认</Badge>}
      {!isDefault && recommended && <Badge tone="accent" outline>推荐</Badge>}
      <span className="qs-agent-spacer" />
      {surface && agent.readiness !== 'missing' && <span className="qs-agent-surface">{surface}</span>}
      <TonePill tone={agent.status.tone}>{agent.status.label}</TonePill>
    </button>
  );
}

function AgentDetail({
  agent,
  isDefault,
  canBeDefault,
  onOpenSettings,
}: {
  agent: QuickStartAgent;
  isDefault: boolean;
  canBeDefault: boolean;
  onOpenSettings: (focus: QuickStartSettingsFocus) => void;
}) {
  const local = useSyncExternalStore(localToolsStore.subscribe, localToolsStore.getSnapshot);
  const [checking, setChecking] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const meta = local.meta?.clis.find((entry) => entry.id === agent.id) ?? null;
  const loginOpen = local.terminals[agent.id] === 'login';
  const manualOpen = local.manualTerminals[agent.id] ?? null;
  const busy = Boolean(local.busy[agent.id]);
  const loginAction = meta?.terminalActions.includes('login') ?? false;
  const canCheckAuth = Boolean(agent.row?.auth.canCheck);
  const recheck = (kinds?: ('version' | 'auth')[]) => {
    setChecking(true);
    void localToolsStore.recheck(agent.id, kinds).finally(() => { if (mounted.current) setChecking(false); });
  };

  return (
    <div className="qs-detail" data-agent-id={agent.id}>
      {agent.detail && <p className="qs-detail-text">{agent.detail}</p>}

      {agent.readiness === 'needs-login' && (
        <>
          {loginOpen && <p className="qs-detail-note" role="status">登录终端已打开。在终端里完成登录后关闭它，再点「我已完成，重新检测」。</p>}
          {manualOpen && <p className="qs-detail-note" role="status">登录在系统终端中进行，AhaStudio 无法看到它何时结束。完成后点「我已完成，重新检测」。</p>}
          <div className="qs-detail-actions">
            {loginAction && (
              <Button size="sm" onClick={() => void localToolsStore.openTerminal(agent.id, 'login')}>
                {loginOpen ? '登录终端已打开' : `${TERMINAL_ACTION_LABELS.login} ${agent.label}`}
              </Button>
            )}
            {canCheckAuth && (
              <Button size="sm" variant="secondary" disabled={checking} onClick={() => recheck(['auth'])}>
                <SpinnerFrame spinning={checking}><RotateCw size={13} aria-hidden /></SpinnerFrame>
                我已完成，重新检测
              </Button>
            )}
          </div>
        </>
      )}

      {agent.readiness === 'auth-unknown' && !agent.authPending && canCheckAuth && (
        <div className="qs-detail-actions">
          <Button size="sm" variant="secondary" disabled={checking} onClick={() => recheck(['auth'])}>
            <SpinnerFrame spinning={checking}><RotateCw size={13} aria-hidden /></SpinnerFrame>
            检查登录状态
          </Button>
          {loginAction && (
            <Button size="sm" variant="ghost" onClick={() => void localToolsStore.openTerminal(agent.id, 'login')}>
              {loginOpen ? '登录终端已打开' : '去登录'}
            </Button>
          )}
        </div>
      )}

      {agent.readiness === 'needs-repair' && (
        <div className="qs-detail-actions">
          {agent.tool?.problem === 'chosen-missing' && (
            <>
              <Button size="sm" disabled={busy} onClick={() => void localToolsStore.choose(agent.id)}>重新选择程序</Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void localToolsStore.reset(agent.id)}>恢复自动查找</Button>
            </>
          )}
          {agent.tool?.problem === 'node-missing' && (
            <Button size="sm" onClick={() => void localToolsStore.openGuide('node', 'install')}>打开 Node.js 下载页</Button>
          )}
          <Button size="sm" variant="secondary" disabled={checking} onClick={() => recheck()}>
            <SpinnerFrame spinning={checking}><RotateCw size={13} aria-hidden /></SpinnerFrame>
            我已完成，重新检测
          </Button>
        </div>
      )}

      {agent.readiness === 'missing' && agent.row && meta && (
        <div className="qs-guide">
          <GuideSection row={agent.row} meta={meta} platform={local.meta?.platform ?? null} kind="install" />
          <div className="qs-detail-actions">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void localToolsStore.choose(agent.id)}>已经安装？选择程序…</Button>
          </div>
        </div>
      )}

      <div className="qs-detail-foot">
        {isStartable(agent) && !isDefault && canBeDefault && (
          <button type="button" className="qs-link" onClick={() => launcherPrefs.update({ defaultSessionCli: agent.id })}>
            设为默认对话工具
          </button>
        )}
        {isDefault && <span className="qs-muted">新对话默认使用 {agent.label}</span>}
        <button type="button" className="qs-link" onClick={() => onOpenSettings({ section: 'cli-agents', toolId: agent.id })}>
          在设置中查看 {agent.label}
        </button>
      </div>
    </div>
  );
}

export function QuickStartView({
  firstRun,
  hidden,
  selectedCwd,
  projectFolders,
  pickFolder,
  onClose,
  onStarted,
  onOpenWorkstream,
  onOpenSettings,
}: QuickStartViewProps) {
  const local = useSyncExternalStore(localToolsStore.subscribe, localToolsStore.getSnapshot);
  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const permissions = useSyncExternalStore(agentPermissionsClient.subscribe, agentPermissionsClient.getSnapshot);
  const wsState = useSyncExternalStore(workstreamClient.subscribeIndex, workstreamClient.getSnapshot);
  const draft = useSyncExternalStore(quickStartDraft.subscribe, quickStartDraft.getSnapshot);
  const rootRef = useRef<HTMLDivElement>(null);
  const guard = useRef(createStartGuard());
  const mounted = useRef(true);
  const [busy, setBusy] = useState<StartKind | null>(null);
  const [error, setError] = useState<{ kind: StartKind; message: string } | null>(null);
  const [showMissing, setShowMissing] = useState(false);
  const [waited, setWaited] = useState(false);

  // Detection starts only when the guide is shown: existing workspaces that never open it pay nothing.
  useEffect(() => {
    mounted.current = true;
    localToolsStore.start();
    launcherCatalog.warm();
    void agentPermissionsClient.ready();
    const timer = window.setTimeout(() => setWaited(true), RECOMMENDATION_WAIT_MS);
    return () => {
      mounted.current = false;
      window.clearTimeout(timer);
    };
  }, []);

  // The native browser view paints above HTML; hide it while the guide covers the stage.
  useEffect(() => (hidden ? undefined : requestHideBrowser()), [hidden]);

  useEffect(() => {
    if (hidden) return;
    rootRef.current?.focus({ preventScroll: true });
  }, [hidden]);

  // Follow the workspace's project until the person picks one here.
  useEffect(() => {
    if (draft.projectChosen) return;
    if (!selectedCwd) {
      if (draft.project) quickStartDraft.update({ project: null });
      return;
    }
    if (draft.project?.path !== selectedCwd) inspectProject(selectedCwd);
  }, [selectedCwd, draft.projectChosen, draft.project]);

  const agents = useMemo(() => {
    const state = { ...catalog, tools: local.tools.length ? local.tools : catalog.tools };
    return quickStartAgents({
      tools: state.tools,
      checks: local.checks,
      checksLoaded: local.checksRevision >= 0,
      sessionAgents: launcherAgents(state, 'session'),
      orchestratorAgents: launcherAgents(state, 'orchestrator'),
    });
  }, [catalog, local.tools, local.checks, local.checksRevision]);

  const loaded = local.loaded && catalog.loaded;
  const recommendation = useMemo(() => recommendAgent(agents, prefs.defaultSessionCli), [agents, prefs.defaultSessionCli]);
  const settled = recommendationSettled({ loaded, agents, preferred: prefs.defaultSessionCli, waitedMs: waited ? RECOMMENDATION_WAIT_MS : 0 });
  useEffect(() => {
    if (settled) quickStartDraft.adoptRecommendation(recommendation.id);
  }, [settled, recommendation.id]);

  const selectedId = selectedAgentId({ draft, recommendation, settled });
  const selected = agents.find((agent) => agent.id === selectedId) ?? null;
  const headline = environmentHeadline({ loaded, agents, environment: local.environment });
  const project = draft.project;
  const workstreamsAvailable = wsState.available && Boolean(wsState.snapshot);
  const chat = chatGate(selected, project);
  const workstream = workstreamGate({
    available: workstreamsAvailable,
    readOnly: Boolean(wsState.snapshot?.readOnly),
    project,
    environment: local.environment,
    orchestrators: agents,
  });
  const terminal = terminalGate(local.environment, project);
  const permission = permissionLine(selected, permissions);
  const cost = costNote(isStartable(selected) || selected?.readiness === 'needs-login' ? selected : null);

  const shown = agents.filter((agent) => agent.readiness !== 'missing');
  const missing = agents.filter((agent) => agent.readiness === 'missing');
  const missingOpen = showMissing || (loaded && shown.length === 0) || selected?.readiness === 'missing';
  const recentProjects = projectFolders.filter((path) => path !== project?.path).slice(0, 6);
  const defaultAgents = useMemo(() => launcherAgents({ ...catalog, tools: local.tools.length ? local.tools : catalog.tools }, 'session'), [catalog, local.tools]);

  const pickProject = async () => {
    const picked = await pickFolder(project?.path ?? selectedCwd);
    // Cancelling the picker keeps the current project.
    if (!picked || !mounted.current) return;
    quickStartDraft.update({ projectChosen: true });
    inspectProject(picked);
  };
  const chooseProject = (path: string | null) => {
    quickStartDraft.update({ projectChosen: true });
    if (path) inspectProject(path);
    else quickStartDraft.update({ project: null });
  };

  const start = async (kind: StartKind) => {
    setError(null);
    const result = await guard.current.run(kind, async () => {
      setBusy(kind);
      try {
        if (kind === 'chat') {
          if (!selected || !chat.ok) return { ok: false as const, error: chat.reason ?? '暂时无法开始。' };
          const cwd = project?.path;
          if (selected.surface === 'desktop' && selected.launcher?.driverId) {
            // No permission passed: the conversation starts on the stored default for this agent.
            const res = await launchDesktopSession({ provider: selected.launcher.driverId, ...(cwd ? { cwd } : {}) });
            return res.ok ? { ok: true as const, cwd: res.cwd ?? cwd } : { ok: false as const, error: res.error };
          }
          await launchReadyTerminal({ id: selected.id, label: selected.label }, cwd);
          return { ok: true as const, cwd };
        }
        if (kind === 'terminal') {
          if (!terminal.ok) return { ok: false as const, error: terminal.reason ?? '暂时无法打开终端。' };
          await launchReadyTerminal(null, project?.path);
          return { ok: true as const, cwd: project?.path };
        }
        if (!workstream.ok || !project) return { ok: false as const, error: workstream.reason ?? '暂时无法新建 Workstream。' };
        onOpenWorkstream({ cwd: project.root ?? project.path, orchestratorCli: workstreamOrchestrator(selected) });
        return { ok: true as const, cwd: project.path };
      } catch (cause) {
        return { ok: false as const, error: cause instanceof Error ? cause.message : String(cause) };
      } finally {
        if (mounted.current) setBusy(null);
      }
    });
    if (!result.ran || !mounted.current) return;
    if (!result.value.ok) {
      setError({ kind, message: result.value.error });
      return;
    }
    if (kind !== 'workstream') onStarted(kind, result.value.cwd);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
    // Menus portal out of this view (React still bubbles their keys here); they close themselves.
    if (event.target instanceof Node && !rootRef.current?.contains(event.target)) return;
    event.preventDefault();
    if (showMissing) {
      setShowMissing(false);
      return;
    }
    if (!guard.current.running) onClose('dismiss');
  };

  const gitState = local.environment?.find(item => item.id === 'git')?.state;
  useEffect(() => {
    const current = quickStartDraft.getSnapshot().project;
    if (current && !hidden) inspectProject(current.path);
  }, [gitState, hidden]);

  const recheckAll = async () => {
    await localToolsStore.refresh();
    const current = quickStartDraft.getSnapshot().project;
    if (current && mounted.current) inspectProject(current.path);
  };
  const isDefaultAgent = (id: string) => prefs.defaultSessionCli === id;

  return (
    <div
      ref={rootRef}
      className="qs"
      role="region"
      aria-label="快速开始"
      tabIndex={-1}
      hidden={hidden}
      onKeyDown={onKeyDown}
    >
      <div className="qs-inner">
        <header className="qs-head">
          <span className="qs-mark" aria-hidden="true"><Layers size={18} /></span>
          <div className="qs-head-text">
            <h1 className="qs-title">{firstRun ? '欢迎使用 AhaStudio' : '快速开始'}</h1>
            <p className="qs-subtitle">选一个编程工具和项目文件夹即可开始。各工具沿用自己的登录和配置。</p>
          </div>
          <Button variant="ghost" size="icon" disabled={busy !== null} aria-label="关闭快速开始 (Esc)" title="关闭 (Esc)" onClick={() => onClose('dismiss')}>
            <X size={16} />
          </Button>
        </header>

        <section className="qs-status" aria-live="polite" data-tone={headline.tone}>
          <div className="qs-status-line">
            <span className="qs-dot" aria-hidden="true" />
            <span className="qs-status-title">{headline.title}</span>
            <Button variant="ghost" size="sm" disabled={local.refreshing} onClick={recheckAll}>
              <SpinnerFrame spinning={local.refreshing}><RotateCw size={13} aria-hidden /></SpinnerFrame>
              重新检测
            </Button>
          </div>
          {headline.notes.length > 0 && (
            <ul className="qs-notes">
              {headline.notes.map((note) => (
                <li key={note.id} data-env-id={note.id}>
                  <span>{note.text}</span>
                  {(note.id === 'node' || note.id === 'git') && (
                    <button type="button" className="qs-link" onClick={() => void localToolsStore.openGuide(note.id, 'install')}>
                      官方下载页
                    </button>
                  )}
                  {(note.id === 'shell' || note.id === 'mcp') && (
                    <button type="button" className="qs-link" onClick={() => onOpenSettings({ section: 'environment' })}>查看</button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {local.error && <p role="alert" className="qs-error">{local.error} <button type="button" className="qs-link" onClick={() => localToolsStore.clearError()}>关闭提示</button></p>}
        <section className="qs-section" aria-labelledby="qs-agents-title">
          <div className="qs-section-head">
            <h2 id="qs-agents-title">编程工具</h2>
            {!settled && loaded && <span className="qs-muted">正在确认登录状态…</span>}
          </div>
          {!loaded && <p className="qs-muted qs-loading">正在查找本机编程工具…</p>}
          {loaded && (
            <div className="qs-agents" role="radiogroup" aria-labelledby="qs-agents-title">
              {shown.map((agent) => (
                <div key={agent.id} className="qs-agent-wrap" data-selected={agent.id === selectedId || undefined}>
                  <AgentRow
                    agent={agent}
                    selected={agent.id === selectedId}
                    recommended={recommendation.id === agent.id}
                    isDefault={isDefaultAgent(agent.id)}
                    onSelect={() => quickStartDraft.pick(agent.id)}
                  />
                  {agent.id === selectedId && (
                    <AgentDetail
                      agent={agent}
                      isDefault={isDefaultAgent(agent.id)}
                      canBeDefault={canSetDefault(agent.id, 'session', defaultAgents).ok}
                      onOpenSettings={onOpenSettings}
                    />
                  )}
                </div>
              ))}
              {missing.length > 0 && (
                <div className="qs-missing">
                  <button
                    type="button"
                    className="qs-missing-toggle"
                    aria-expanded={missingOpen}
                    onClick={() => setShowMissing((open) => !open)}
                  >
                    {missingOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                    未安装的工具
                    <span className="qs-count">{missing.length}</span>
                  </button>
                  {!missingOpen && <p className="qs-muted qs-missing-names">{missing.map((agent) => agent.label).join('、')}</p>}
                  {missingOpen && missing.map((agent) => (
                    <div key={agent.id} className="qs-agent-wrap" data-selected={agent.id === selectedId || undefined}>
                      <AgentRow
                        agent={agent}
                        selected={agent.id === selectedId}
                        recommended={false}
                        isDefault={isDefaultAgent(agent.id)}
                        onSelect={() => quickStartDraft.pick(agent.id)}
                      />
                      {agent.id === selectedId && (
                        <AgentDetail agent={agent} isDefault={false} canBeDefault={false} onOpenSettings={onOpenSettings} />
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        <section className="qs-section" aria-labelledby="qs-project-title">
          <div className="qs-section-head">
            <h2 id="qs-project-title">项目文件夹</h2>
            <span className="qs-muted">AhaStudio 不会在其中初始化 Git、安装依赖或运行脚本</span>
          </div>
          <div className="qs-project">
            <FolderOpen size={16} aria-hidden="true" className="qs-project-icon" />
            {project ? (
              <span className="qs-project-text">
                <span className="qs-project-name">{project.name}</span>
                <span className="qs-project-path" title={project.path}>{project.path}</span>
              </span>
            ) : (
              <span className="qs-project-text">
                <span className="qs-project-name">未选择</span>
                <span className="qs-project-path">桌面对话需要选择项目，终端可在主目录中打开</span>
              </span>
            )}
            {project && (
              <span className="qs-project-kind" data-kind={project.kind}>{PROJECT_KIND_LABELS[project.kind]}</span>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary" size="sm">
                  {project ? '更换' : '选择'}
                  <ChevronDown size={13} aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="qs-project-menu">
                {recentProjects.map((path) => (
                  <DropdownMenuItem key={path} title={path} onSelect={() => chooseProject(path)}>
                    <FolderOpen size={14} aria-hidden /> {projectName(path)}
                  </DropdownMenuItem>
                ))}
                {recentProjects.length > 0 && <DropdownMenuSeparator />}
                <DropdownMenuItem onSelect={() => void pickProject()}>
                  <FolderPlus size={14} aria-hidden /> 选择文件夹…
                </DropdownMenuItem>
                {project && (
                  <DropdownMenuItem onSelect={() => chooseProject(null)}>不选择项目</DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {project?.kind === 'inaccessible' && <p className="qs-warn" role="status">无法访问这个文件夹：{project.error}</p>}
          {project?.kind === 'folder' && <p className="qs-muted">{project.error ? '文件夹可用，Git 暂不可用，仍可对话或打开终端。' : '普通文件夹可以直接对话；Workstream 编排需要 Git 仓库。'}</p>}
        </section>

        {selected && (permission || cost) && (
          <section className="qs-facts" aria-label="权限与额度">
            {permission && (
              <p>
                当前权限：<strong>{permission.label}</strong>
                {selected.surface === 'terminal' && <span className="qs-muted">（终端）</span>}
                <button type="button" className="qs-link" onClick={() => onOpenSettings({ section: 'agent-defaults', settingId: 'default-permission' })}>查看权限</button>
              </p>
            )}
            {cost && <p className="qs-muted">{cost}</p>}
          </section>
        )}

        <section className="qs-start" aria-label="开始">
          <Button
            className="qs-primary"
            disabled={!chat.ok || busy !== null}
            onClick={() => void start('chat')}
          >
            <MessageSquare size={15} aria-hidden />
            {busy === 'chat' ? '正在打开…' : selected?.surface === 'terminal' ? `在终端中开始 ${selected.label}` : '开始对话'}
          </Button>
          {!chat.ok && chat.reason && <p className="qs-reason">{chat.reason}</p>}
          {error?.kind === 'chat' && (
            <p className="qs-error" role="alert">
              没能开始对话：{error.message}
              <button type="button" className="qs-link" onClick={() => void start('chat')}>重试</button>
            </p>
          )}

          <div className="qs-secondary">
            <div className="qs-secondary-item">
              <Button variant="outline" disabled={!workstream.ok || busy !== null} onClick={() => void start('workstream')}>
                <Layers size={15} aria-hidden /> 新建 Workstream
              </Button>
              <p className="qs-muted">让一个主 Agent 拆分任务，并协调多个 Agent 一起工作。</p>
              {!workstream.ok && workstream.reason && <p className="qs-reason">{workstream.reason}</p>}
              {error?.kind === 'workstream' && <p className="qs-error" role="alert">{error.message}</p>}
            </div>
            <div className="qs-secondary-item">
              <Button variant="outline" disabled={!terminal.ok || busy !== null} onClick={() => void start('terminal')}>
                <SquareTerminal size={15} aria-hidden /> {busy === 'terminal' ? '正在打开…' : '打开本地终端'}
              </Button>
              <p className="qs-muted">不需要编程工具或登录，在{project ? `「${project.name}」` : '主目录'}中打开。</p>
              {!terminal.ok && terminal.reason && <p className="qs-reason">{terminal.reason}</p>}
              {error?.kind === 'terminal' && (
                <p className="qs-error" role="alert">
                  {error.message}
                  <button type="button" className="qs-link" onClick={() => void start('terminal')}>重试</button>
                </p>
              )}
            </div>
          </div>
        </section>

        <footer className="qs-foot">
          <button type="button" className="qs-link" onClick={() => onOpenSettings({ section: 'cli-agents' })}>
            <Settings size={13} aria-hidden /> 在设置中管理本机工具
          </button>
          {firstRun && (
            <button type="button" className="qs-link" disabled={busy !== null} onClick={() => onClose('skip')}>跳过引导</button>
          )}
        </footer>
      </div>
    </div>
  );
}
