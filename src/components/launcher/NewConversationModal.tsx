// NewConversationModal — one dialog for both ways to start work: a Workstream with its resident
// Orchestrator, or a single agent conversation. Two-step composer layout (sources, agent, details)
// adapted from Orca src/renderer/src/components/new-workspace/composer/NewWorkspaceComposerModal.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { WorkspaceDiagnostic } from '../WorkspaceDiagnostic';
import { inspectProjectDirectory } from '../../hooks/useWorkspaceInspect';
import { workspaceLabel, type QuickStartProject } from '../../lib/quick-start-model';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronRight, FolderOpen, FolderPlus, Search } from 'lucide-react';
import {
  AGENT_PERMISSION_CHOICES, PERMISSION_CHOICE_LABELS, READ_ONLY_DESCRIPTION, READ_ONLY_LABEL, isUnsandboxedChoice,
  permissionChoiceDescription, sessionPermissionSupport,
} from '../../lib/agent-permissions';
import { agentPermissionsClient } from '../../lib/agent-permissions-client';
import {
  canLaunchAgent,
  launcherAgents,
  launcherCatalog,
  launcherPrefs,
  resolveDefaultAgent,
  resolveLaunchPermission,
} from '../../lib/launcher-catalog';
import { composerFocusRequests, launchDesktopSession, launchShell, launchTerminalAgent } from '../../lib/launch-actions';
import {
  filterFolders,
  repoConflicts,
  resolveSessionSurface,
  uniqueFolders,
  workstreamTitle,
  type NewConversationRequest,
  type NewConversationTab,
  type SessionSurfaceChoice,
} from '../../lib/new-conversation-model';
import { isSamePath } from '../../lib/git-panel-model';
import { folderName } from '../../lib/session-title';
import { localToolsStore } from '../../lib/local-tools-store';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import type { AgentPermissionState, Workstream } from '../../types';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  ShortcutChip,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  isMacPlatform,
} from '../ui';
import { AgentLaunchPicker } from './AgentLaunchPicker';
import './launcher.css';

export interface NewConversationModalProps {
  request: NewConversationRequest | null;
  onClose: () => void;
  /** Project folders the sidebar knows (in sidebar order). */
  knownFolders: readonly string[];
  /** Folder a single-agent conversation starts in when the request names none. */
  defaultCwd?: string;
  pickFolder: (initialPath?: string) => Promise<string | null | undefined>;
  /** Opens (or focuses) the Orchestrator tab; `cliId` is the driver it was created with, when known. */
  onOpenOrchestrator: (sessionId: string, cwd: string, cliId?: string, workstreamId?: string) => void;
  /** A single-agent conversation, terminal or shell opened in `cwd`. */
  onLaunched?: (cwd: string | undefined) => void;
  /** A Workstream was created from this request. */
  onWorkstreamCreated?: (request: NewConversationRequest) => void;
  onNotify?: (message: string) => void;
}

let lastTab: NewConversationTab = 'workstream';

/** The tab Ctrl/Cmd+N opens on: whichever the person used last. */
export function lastNewConversationTab(): NewConversationTab {
  return lastTab;
}

export function NewConversationModal(props: NewConversationModalProps) {
  const { request, onClose } = props;
  return (
    <Dialog open={Boolean(request)} onOpenChange={(open) => { if (!open) onClose(); }}>
      {request && <NewConversationBody key={request.nonce} {...props} request={request} />}
    </Dialog>
  );
}

const SURFACES: Array<{ value: SessionSurfaceChoice; label: string }> = [
  { value: 'desktop', label: '桌面对话' },
  { value: 'terminal', label: '终端 CLI' },
  { value: 'shell', label: '本地 Shell' },
];

function NewConversationBody({
  request,
  onClose,
  knownFolders,
  defaultCwd,
  pickFolder,
  onOpenOrchestrator,
  onLaunched,
  onWorkstreamCreated,
  onNotify,
}: NewConversationModalProps & { request: NewConversationRequest }) {
  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const wsState = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const snapshot = wsState.available ? wsState.snapshot : null;
  const workstreams = snapshot?.workstreams ?? [];
  const readOnly = Boolean(snapshot?.readOnly);

  const [tab, setTabState] = useState<NewConversationTab>(
    // Before the first Workstream snapshot arrives keep the requested tab; fall back only once it is known to be off.
    wsState.loaded && !snapshot ? 'session' : request.tab,
  );
  const tabChosen = useRef(false);
  useEffect(() => {
    // The snapshot may arrive after the dialog opened: fall back once Workstreams turn out to be off.
    if (wsState.loaded && !snapshot && !tabChosen.current) setTabState('session');
  }, [wsState.loaded, snapshot]);
  const setTab = (next: NewConversationTab) => {
    tabChosen.current = true;
    lastTab = next;
    setTabState(next);
    setError(null);
  };
  const [busy, setBusy] = useState<'workstream' | 'session' | 'existing' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [extraFolders, setExtraFolders] = useState<string[]>([]);
  const folders = useMemo(
    () => uniqueFolders(request.repos ?? [], request.cwd ? [request.cwd] : [], knownFolders, extraFolders),
    [request.repos, request.cwd, knownFolders, extraFolders],
  );

  // Workstream tab
  const [repos, setRepos] = useState<string[]>(() => uniqueFolders(request.repos ?? []));
  const [repoQuery, setRepoQuery] = useState('');
  const [title, setTitle] = useState('');
  const [goalOpen, setGoalOpen] = useState(false);
  const [goal, setGoal] = useState('');
  const local = useSyncExternalStore(localToolsStore.subscribe, localToolsStore.getSnapshot);
  const needsLogin = useMemo(() => Object.keys(local.checks).filter(id => {
    const state = local.checks[id]?.auth?.finding?.state;
    return state === 'signed-out' || state === 'expired';
  }), [local.checks]);
  const orchestratorAgents = launcherAgents(catalog, 'orchestrator').filter(agent => !needsLogin.includes(agent.id));
  const [created, setCreated] = useState<Pick<Workstream, 'id' | 'title' | 'orchestratorCwd'> | null>(null);
  const creating = useRef(false);
  const [orchestratorPick, setOrchestratorPick] = useState<string | null>(request.orchestratorCli ?? null);
  const orchestratorCli = orchestratorPick ?? resolveDefaultAgent(prefs.defaultOrchestratorCli, orchestratorAgents, 'orchestrator');
  const conflicts = repoConflicts(repos, workstreams);
  const finalTitle = workstreamTitle(title, repos);
  const [checkedProjects, setCheckedProjects] = useState<QuickStartProject[]>([]);
  useEffect(() => {
    let current = true;
    setCheckedProjects([]);
    for (const path of repos) void inspectProjectDirectory(path).then(project => {
      if (current) setCheckedProjects(previous => [...previous, project]);
    });
    return () => { current = false; };
  }, [repos]);
  const inspected = repos.every(path => checkedProjects.some(p => p.path === path && (p.kind === 'folder' || p.kind === 'git')));
  const canCreate = inspected && Boolean(snapshot) && !readOnly && repos.length > 0 && Boolean(finalTitle)
    && orchestratorAgents.some((agent) => agent.id === orchestratorCli && canLaunchAgent(agent, 'orchestrator'));

  // Single-agent tab
  const [cwd, setCwd] = useState<string | undefined>(request.cwd ?? defaultCwd ?? knownFolders[0]);
  const sessionAgents = launcherAgents(catalog, 'session');
  const [sessionPick, setSessionPick] = useState<string | null>(null);
  const sessionCli = sessionPick ?? resolveDefaultAgent(prefs.defaultSessionCli, sessionAgents, 'session');
  const sessionAgent = sessionAgents.find((agent) => agent.id === sessionCli) ?? null;
  const [wantedSurface, setWantedSurface] = useState<SessionSurfaceChoice>(prefs.defaultSessionSurface);
  const surface = resolveSessionSurface(sessionAgent, wantedSurface);
  // Null until the person picks: the conversation then starts on the stored default for the agent.
  const [wantedPermission, setWantedPermission] = useState<AgentPermissionState | null>(null);
  const permissionSettings = useSyncExternalStore(agentPermissionsClient.subscribe, agentPermissionsClient.getSnapshot);
  const driverId = sessionAgent?.desktop ? sessionAgent.driverId : null;
  const permissionSupport = driverId ? sessionPermissionSupport({ provider: driverId, capabilities: sessionAgent?.capabilities ?? null }) : null;
  const launchPermission = driverId
    ? resolveLaunchPermission(driverId, sessionAgent?.capabilities, permissionSettings, wantedPermission).permission
    : null;
  const permissionModes = permissionSupport
    ? AGENT_PERMISSION_CHOICES.filter((choice) => permissionSupport.permissionModes.includes(choice))
    : [];
  const canLaunch = surface === 'shell' || Boolean(sessionAgent?.installed && (surface === 'desktop' ? sessionAgent.desktop : sessionAgent.terminal));

  const toggleRepo = (path: string, on: boolean) =>
    setRepos((list) => (on ? uniqueFolders(list, [path]) : list.filter((item) => !isSamePath(item, path))));

  const addFolder = async (target: 'repos' | 'cwd') => {
    const picked = await pickFolder(target === 'cwd' ? cwd : repos[0]);
    if (!picked) return;
    setExtraFolders((list) => uniqueFolders(list, [picked]));
    if (target === 'repos') toggleRepo(picked, true);
    else setCwd(picked);
  };

  const createWorkstream = async () => {
    if (!canCreate || busy || creating.current) return;
    creating.current = true;
    setBusy('workstream');
    setError(null);
    try {
      const transport = getWorkstreamTransport();
      let workspace = created;
      if (!workspace) {
        const res = await transport.createWorkstream({ title: finalTitle, goal: goal.trim(), repoPaths: repos, cliId: orchestratorCli });
        if (!res.ok) return setError(res.error);
        workspace = res.workstream;
        setCreated(workspace);
        setOrchestratorPick(orchestratorCli);
        void workstreamClient.refresh();
      }
      const activeError = await workstreamClient.setActive(workspace.id);
      if (activeError) return setError(activeError);
      const orchestrator = await transport.ensureOrchestrator({ workstreamId: workspace.id });
      if (!orchestrator.ok) return setError(`编排对话未启动：${orchestrator.error}`);
      composerFocusRequests.request(orchestrator.sessionId);
      onOpenOrchestrator(orchestrator.sessionId, workspace.orchestratorCwd, orchestratorCli, workspace.id);
      onNotify?.(`已创建 Workstream「${workspace.title}」`);
      onWorkstreamCreated?.(request);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      creating.current = false;
      setBusy(null);
    }
  };

  const openExisting = async (workstream: Workstream) => {
    if (busy) return;
    setBusy('existing');
    setError(null);
    try {
      const activeError = await workstreamClient.setActive(workstream.id);
      if (activeError) return setError(activeError);
      const orchestrator = await getWorkstreamTransport().ensureOrchestrator({ workstreamId: workstream.id });
      if (!orchestrator.ok) return setError(orchestrator.error);
      composerFocusRequests.request(orchestrator.sessionId);
      onOpenOrchestrator(orchestrator.sessionId, workstream.orchestratorCwd, undefined, workstream.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const launchSession = async () => {
    if (!canLaunch || busy) return;
    setBusy('session');
    setError(null);
    try {
      if (surface === 'shell') {
        await launchShell({ id: 'default', label: '终端' }, cwd);
      } else if (surface === 'terminal' && sessionAgent) {
        await launchTerminalAgent(sessionAgent, cwd);
      } else if (driverId) {
        const res = await launchDesktopSession({ provider: driverId, ...(cwd ? { cwd } : {}), ...(launchPermission ? { permission: launchPermission } : {}) });
        if (!res.ok) return setError(res.error);
      }
      if (surface !== 'shell' && surface !== prefs.defaultSessionSurface) launcherPrefs.update({ defaultSessionSurface: surface });
      onLaunched?.(cwd);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const submit = () => void (tab === 'workstream' ? createWorkstream() : launchSession());
  // Mod+Enter from a picker first commits its highlighted row; submit once that render landed.
  const [submitPending, setSubmitPending] = useState(false);
  useEffect(() => {
    if (!submitPending) return;
    setSubmitPending(false);
    submit();
  });
  const mac = isMacPlatform();
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.key !== 'Enter') return;
    if (mac ? event.metaKey : event.ctrlKey) {
      event.preventDefault();
      submit();
    }
  };

  const shownRepos = filterFolders(folders, repoQuery);

  return (
    <DialogContent size="lg" className="ncm" busy={busy !== null} onKeyDown={onKeyDown}>
      <DialogHeader>
        <DialogTitle>新建对话</DialogTitle>
        <DialogDescription>Workstream 编排管一摊长期的事，把多个任务派给不同的子 Agent；单 Agent 对话只做眼前这件事，需要几个 Agent 一起讨论着做时，在里面输入 /swarm。</DialogDescription>
      </DialogHeader>
      <Tabs value={tab} onValueChange={(value) => setTab(value as NewConversationTab)} className="ncm-tabs">
        <TabsList aria-label="对话类型">
          <TabsTrigger value="workstream">Workstream 编排</TabsTrigger>
          <TabsTrigger value="session" disabled={Boolean(created) || busy !== null || request.source === 'quick-start'}>单 Agent 对话</TabsTrigger>
        </TabsList>

        <TabsContent value="workstream" className="ncm-panel" tabIndex={-1}>
          {!snapshot ? (
            <p className="ncm-note">{wsState.loaded ? 'Workstream 当前未启用，可以先开一个单 Agent 对话。' : '正在读取 Workstream…'}</p>
          ) : created ? (
            <p className="ncm-note" role="status">已创建 Workstream「{created.title}」。重试只会打开编排对话，不会重复创建。</p>
          ) : (
            <>
              {readOnly && <p className="ncm-note is-warning" role="status">Workstream 数据来自更新版本，当前只读，不能新建。</p>}
              <section className="ncm-field" aria-labelledby="ncm-repos-label">
                <div className="ncm-field-head">
                  <span id="ncm-repos-label" className="ncm-label">项目目录</span>
                  <span className="ncm-meta">{repos.length ? `已选 ${repos.length} 个，第一个是主目录` : '至少选 1 个目录（普通文件夹与 Git 仓库均支持）'}</span>
                </div>
                <div className="ncm-repos">
                  <label className="ncm-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                      aria-label="搜索项目目录"
                      placeholder="搜索目录…"
                      value={repoQuery}
                      onChange={(event) => setRepoQuery(event.target.value)}
                    />
                  </label>
                  <div className="ncm-repo-list" role="group" aria-label="选择项目目录">
                    {!shownRepos.length && (
                      <p className="ncm-empty">{repoQuery ? '没有匹配的目录' : '还没有已知目录，点「添加目录」选择项目目录。'}</p>
                    )}
                    {shownRepos.map((path) => {
                      const checked = repos.some((item) => isSamePath(item, path));
                      const project = checkedProjects.find(p => p.path === path);
                      const primary = checked && isSamePath(repos[0], path);
                      return (
                        <label key={path} className="ncm-repo" data-checked={checked || undefined}>
                          <input type="checkbox" checked={checked} onChange={(event) => toggleRepo(path, event.target.checked)} />
                          <FolderOpen size={14} aria-hidden="true" />
                          <span className="ncm-repo-name">{folderName(path)}</span>
                          <span className="ncm-repo-path">{path}</span>
                          {checked && <Badge>{project ? workspaceLabel(project) : '正在检查…'}</Badge>}
                          {primary && <Badge tone="accent">主目录</Badge>}
                        </label>
                      );
                    })}
                  </div>
                  <Button variant="ghost" size="sm" className="ncm-add" onClick={() => void addFolder('repos')}>
                    <FolderPlus size={14} aria-hidden="true" /> 添加目录
                  </Button>
                </div>
                {checkedProjects.map(p => p.kind === 'inaccessible' && <div key={p.path} role="alert"><WorkspaceDiagnostic project={p} /></div>)}
                {checkedProjects.some(p => p.kind === 'folder' || p.gitState === 'unborn') &&
                  <div className="ncm-conflict" role="status">普通文件夹模式：启用 AhaStudio 自动版本快照与目录单写者串行保护，不会自动写入 .git。</div>}
                {conflicts.map(({ path, workstream }) => (
                  <div key={path} className="ncm-conflict" role="status">
                    <span>「{folderName(path)}」已经在 Workstream「{workstream.title}」里。</span>
                    <Button variant="outline" size="sm" disabled={busy !== null || readOnly} onClick={() => void openExisting(workstream)}>
                      {busy === 'existing' ? '正在打开…' : '打开它的编排对话'}
                    </Button>
                  </div>
                ))}
              </section>

              <section className="ncm-field" aria-labelledby="ncm-orch-label">
                <div className="ncm-field-head">
                  <span id="ncm-orch-label" className="ncm-label">编排 Agent</span>
                  <span className="ncm-meta">只列出能担任 Orchestrator 的 Agent</span>
                </div>
                <AgentLaunchPicker
                  mode="orchestrator"
                  exclude={needsLogin}
                  value={orchestratorCli}
                  showSearch={false}
                  onSelect={(agent) => setOrchestratorPick(agent.id)}
                  onCommit={(agent) => {
                    setOrchestratorPick(agent.id);
                    setSubmitPending(true);
                  }}
                  className="ncm-picker is-compact"
                />
              </section>

              <section className="ncm-field">
                <label className="ncm-label" htmlFor="ncm-title">标题</label>
                <Input
                  id="ncm-title"
                  value={title}
                  placeholder={repos[0] ? folderName(repos[0]) : '例如：文档站重写'}
                  onChange={(event) => setTitle(event.target.value)}
                />
                <button type="button" className="ncm-disclosure" aria-expanded={goalOpen} onClick={() => setGoalOpen((open) => !open)}>
                  {goalOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                  长期目标（可选）
                </button>
                {goalOpen && (
                  <textarea
                    className="ncm-textarea"
                    aria-label="长期目标"
                    placeholder="写给 Orchestrator 的长期目标，之后也可以在对话里补充"
                    value={goal}
                    autoFocus
                    onChange={(event) => setGoal(event.target.value)}
                  />
                )}
              </section>
            </>
          )}
        </TabsContent>

        <TabsContent value="session" className="ncm-panel" tabIndex={-1}>
          <section className="ncm-field">
            <span className="ncm-label">工作目录</span>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="ncm-folder" aria-label="选择工作目录">
                  <FolderOpen size={14} aria-hidden="true" />
                  <span className="ncm-repo-name">{cwd ? folderName(cwd) : '默认目录'}</span>
                  <span className="ncm-repo-path">{cwd ?? '主目录'}</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="ncm-folder-menu">
                <DropdownMenuRadioGroup value={cwd ?? ''} onValueChange={(value) => setCwd(value)}>
                  {folders.map((path) => (
                    <DropdownMenuRadioItem key={path} value={path} title={path}>{folderName(path)}</DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                {folders.length > 0 && <DropdownMenuSeparator />}
                <DropdownMenuItem onSelect={() => void addFolder('cwd')}>
                  <FolderPlus size={14} aria-hidden="true" /> 选择其他目录…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </section>

          <section className="ncm-field" aria-labelledby="ncm-agent-label">
            <span id="ncm-agent-label" className="ncm-label">Agent</span>
            <AgentLaunchPicker
              mode="session"
              value={sessionCli}
              autoFocus={request.tab === 'session'}
              onSelect={(agent) => setSessionPick(agent.id)}
              onCommit={(agent) => {
                setSessionPick(agent.id);
                setSubmitPending(true);
              }}
              onLaunchTerminal={(agent) => {
                setSessionPick(agent.id);
                setWantedSurface('terminal');
              }}
              className="ncm-picker"
            />
          </section>

          <section className="ncm-field">
            <span className="ncm-label" id="ncm-surface-label">打开方式</span>
            <div className="ncm-pills" role="radiogroup" aria-labelledby="ncm-surface-label">
              {SURFACES.map((item) => {
                const disabled = item.value === 'desktop'
                  ? !sessionAgent?.desktop
                  : item.value === 'terminal' ? !sessionAgent?.terminal : false;
                return (
                  <button
                    key={item.value}
                    type="button"
                    role="radio"
                    aria-checked={surface === item.value}
                    disabled={disabled}
                    className="ncm-pill"
                    onClick={() => setWantedSurface(item.value)}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </section>

          {surface === 'desktop' && launchPermission && permissionSupport && (
            <section className="ncm-field">
              <span className="ncm-label" id="ncm-policy-label">权限</span>
              <div className="ncm-permission">
                {permissionSupport.asksNoApprovals ? (
                  <Badge tone="warning" title="这个 Agent 执行工具前不会询问，可以打开只读保护限制它">无审批提示</Badge>
                ) : (
                  <div className="ncm-pills" role="radiogroup" aria-labelledby="ncm-policy-label">
                    {permissionModes.map((value) => (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={launchPermission.permissionMode === value}
                        className={`ncm-pill${isUnsandboxedChoice(value, driverId) ? ' is-warning' : ''}`}
                        title={permissionChoiceDescription(value, driverId)}
                        onClick={() => setWantedPermission({ permissionMode: value, readOnly: launchPermission.readOnly })}
                      >
                        {PERMISSION_CHOICE_LABELS[value]}
                      </button>
                    ))}
                  </div>
                )}
                {permissionSupport.supportsReadOnly && (
                  <label className="ncm-readonly" title={READ_ONLY_DESCRIPTION}>
                    <Switch
                      size="sm"
                      checked={launchPermission.readOnly}
                      aria-label={READ_ONLY_LABEL}
                      onCheckedChange={(readOnly) => setWantedPermission({ ...launchPermission, readOnly })}
                    />
                    <span>{READ_ONLY_LABEL}</span>
                  </label>
                )}
              </div>
              <span className="ncm-permission-desc">
                {launchPermission.readOnly ? READ_ONLY_DESCRIPTION : permissionChoiceDescription(launchPermission.permissionMode, driverId)}
              </span>
            </section>
          )}
        </TabsContent>
      </Tabs>

      {error && <p className="ncm-error" role="alert">{error}</p>}

      <DialogFooter>
        <span className="ncm-foot-hint"><ShortcutChip keys={['Mod', 'Enter']} /> 确认</span>
        <Button variant="secondary" disabled={busy !== null} onClick={onClose}>取消</Button>
        {tab === 'workstream' ? (
          <Button disabled={!canCreate || busy !== null} onClick={() => void createWorkstream()}>
            {busy === 'workstream' ? '正在启动…' : created ? '重试进入编排对话' : '创建并进入编排对话'}
          </Button>
        ) : (
          <Button disabled={!canLaunch || busy !== null} onClick={() => void launchSession()}>
            {busy === 'session' ? '正在打开…' : surface === 'desktop' ? '开始对话' : surface === 'terminal' ? '在终端打开' : '打开 Shell'}
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  );
}
