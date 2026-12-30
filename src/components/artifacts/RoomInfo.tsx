import { useEffect, useMemo, useState, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { Maximize2, Minimize2, Plus, X, ChevronDown, ChevronUp } from 'lucide-react';
import { roomTools, roomToolDescriptions, type roomTabs, type RoomTool } from '../../lib/room-info-tabs-model';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui';
import { WorkstreamSettingsTab } from '../workstream/WorkstreamSettingsTab';
import { GitDeliveryChip, GitDeliverySettings } from '../GitDeliverySettings';
import { type GitViewTarget, gitViewTargetLabel } from '../../lib/git-view-target';
import type { StageAgentTarget } from '../../lib/workstream-stage-tabs-model';
import type { WorkstreamAgentView } from '../../types';
import { useGitStatus } from '../WorkspaceRightPanel';
import { WorkspaceFilesPanel } from '../WorkspaceFilesPanel';
import { SnapshotsPanel } from '../SnapshotsPanel';
import { MemoryPanel } from '../brain/MemoryPanel';
import { useMemoryOverview } from '../brain/useMemoryOverview';
import { PanelPreview, previewKey, type PanelPreviewTarget, type AgentPromptTarget } from '../PanelPreview';
import { GitChangesPanel } from '../GitChangesPanel';
import { GitWorktreesPanel } from '../GitWorktreesPanel';
import { SwarmPanel, type WorkstreamPanelRequest } from '../swarm/SwarmPanel';
import { WorkstreamTaskDetailTab } from '../workstream/WorkstreamTaskDetailTab';
import { workstreamClient } from '../../lib/workstream-client';
import { buildTreeDecorations } from '../../lib/git-panel-model';
import { deliveryScopeFor } from '../../lib/git-worktrees-outcome-model';
import type { ArtifactOpen, WorkspaceInspectResult, Workstream } from '../../types';
import { roomError, type RoomState } from './room-model';

type Tabs = ReturnType<typeof roomTabs>;
export function RoomInfoBar({
  tabs,
  select,
  close,
  wide,
  toggle,
  dismiss,
  centered, counts, cwd,
}: {
  counts: { waiting: number; running: number; tasks: number; asks: number };
  cwd?: string;
  tabs: Tabs;
  select: (id: RoomTool) => void;
  close: (id: RoomTool) => void;
  wide: boolean;
  toggle: () => void;
  dismiss: () => void;
  centered: boolean;
}) {
  const { status, refresh } = useGitStatus(cwd);
  useEffect(() => window.vibeMeet.git?.onChanged?.(() => void refresh({ silent: true })), [refresh]);
  const badge = (id: RoomTool) => {
    const warn = id === 'agents' ? counts.waiting : id === 'tasks' ? counts.asks : 0;
    const count = id === 'agents' ? counts.running : id === 'tasks' ? counts.tasks :
      id === 'changes' && status?.ok ? status.entries.length : 0;
    return <>{count > 0 && <b className="room-count">{count}</b>}
      {warn > 0 && <i className="room-dot" title={warn + (id === 'tasks' ? ' 个待回答' : ' 个待处理')} />}</>;
  };
  const active = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tabs.active]);
  return (
    <div className="room-nav">
      <div className="wrp-tabs">
        {tabs.opened.map((id) => (
          <span key={id} ref={id === tabs.active ? active : undefined}>
            <button aria-pressed={id === tabs.active} onClick={() => select(id)}>
              {roomTools[id]}{badge(id)}
            </button>
            {!tabs.fixed.includes(id) && (
              <button aria-label={'关闭' + roomTools[id]} onClick={() => close(id)}>
                <X size={12} />
              </button>
            )}
          </span>
        ))}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button aria-label="打开面板" title="打开面板">
            <Plus size={16} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="room-launcher">
          {tabs.available.map((id) => (
            <DropdownMenuItem key={id} onSelect={() => select(id)}>
              <span><span>{roomTools[id]}</span>{badge(id)}{tabs.opened.includes(id) && <em>已打开</em>}</span>
              <small>{roomToolDescriptions[id]}</small>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {!centered && (
        <button aria-label={wide ? '恢复面板宽度' : '宽屏展开'} aria-pressed={wide} onClick={toggle}>
          {wide ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>
      )}
      <button aria-label={centered ? '返回讨论室' : '关闭关联信息'} onClick={dismiss}>
        <X size={16} />
      </button>
    </div>
  );
}

export type RoomSummary = Pick<RoomState, 'reply' | 'dock' | 'unknown' | 'engine' | 'model' | 'coordination'>;
export function RoomFooter({
  summary,
  instanceId,
  cwd,
  move,
  settings,
  offline,
}: {
  summary?: RoomSummary;
  instanceId?: string;
  cwd: string;
  move: () => void;
  settings: () => void;
  offline: boolean;
}) {
  const [details, expand] = useState(false);
  const [error, fail] = useState('');
  const members = summary?.reply.members ?? [];
  const running = members.filter((m) => m.working);
  const names = running.map((m) => m.name + ' 处理中').join('、');
  const voice = summary?.dock.enabled
    ? summary.engine === 'cloud'
      ? '讯飞云端'
      : '本机普通话'
    : summary?.dock.dictation ? '本机模型待准备' : '语音未启用';
  async function action(op: string) {
    if (!instanceId) return;
    fail('');
    try {
      const result = await window.vibeMeet.artifacts.roomAction({ instanceId, op });
      if (!result.ok) fail(roomError(result.error));
    } catch (e) {
      fail(roomError(e));
    }
  }
  return (
    <footer id="infoFooter">
      {error && <div role="alert">{error}</div>}
      {(details || offline) && (
        <div className="room-device">
          <div>{cwd}</div>
          {offline && <button onClick={move}>重定位文件夹</button>}
          <span>麦克风 · {summary?.dock.recording ? '录音中' : voice}</span>
          <button onClick={settings}>语音设置</button>
        </div>
      )}
      <div className="room-status">
        <span title={names}>
          {names || (summary?.dock.busy ? '复核中' : offline ? '目录失效' : members.length + ' 人空闲')}
        </span>
        {(running.length > 0 || summary?.dock.busy) && (
          <button onClick={() => action('interrupt')}>一键停止</button>
        )}
        {!offline && summary?.unknown && (
          <button onClick={() => action('acknowledge')}>确认状态并解锁</button>
        )}
        <button
          title={cwd}
          aria-label="项目与语音"
          aria-expanded={details || offline}
          disabled={offline}
          onClick={() => expand(!details)}
        >
          <span>
            {cwd.split(/[\\/]/).at(-1)} · {voice}
          </span>
          {details ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
        </button>
      </div>
    </footer>
  );
}

export function RoomInfoBody({
  tool,
  project,
  inspection,
  inspectAgain,
  agentTargets,
  open,
  tools,
  select,
  screen,
  signal, enabled, runMode, setRunMode, taskRequest, view,
}: {
  enabled: boolean;
  runMode: 'confirm' | 'auto';
  setRunMode: (mode: string) => void;
  taskRequest?: { task: string };
  view: (target: StageAgentTarget) => void;
  tool: Exclude<RoomTool, 'archive'>;
  project: Workstream;
  inspection?: WorkspaceInspectResult;
  inspectAgain: () => void;
  agentTargets: readonly AgentPromptTarget[];
  open: (input: ArtifactOpen) => void;
  tools: () => void;
  select: (id: RoomTool) => void;
  screen: ReactNode;
  signal: string | undefined;
}) {
  const [gitTarget, setGitTarget] = useState<GitViewTarget | null>(null);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const targetMode = tool === 'changes' || tool === 'worktrees';
  const cwd = targetMode && gitTarget ? gitTarget.worktreePath : project.repos[0].rootPath;
  const ready = inspection?.ok && inspection.gitState === 'ready';
  const { status, refresh, token } = useGitStatus(ready ? cwd : undefined);
  const gitRoot = ready && status?.ok && status.isGitRepo ? status.rootPath : null;
  const decorations = useMemo(
    () => (ready && status?.ok && status.isGitRepo ? buildTreeDecorations(status.entries) : null),
    [ready, status],
  );
  const [fsSignal, bump] = useState(0);
  const [preview, setPreview] = useState<PanelPreviewTarget | null>(null);
  const [collapsed, collapse] = useState(false);
  const show = (next: PanelPreviewTarget | null) => {
    setPreview(next);
    collapse(false);
  };
  const [notice, notify] = useState('');
  const [task, detail] = useState('');
  const [request, requestDoc] = useState<WorkstreamPanelRequest | null>(null);
  const memory = useMemo(
    () => (inspection?.ok && tool === 'memory' ? { kind: 'workspace' as const, id: inspection.cwd } : null),
    [inspection, tool],
  );
  const state = useMemoryOverview(memory, !!memory);
  const ws = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  useEffect(() => workstreamClient.watchSpace(project.id), [project.id]);
  const delivery = useMemo(
    () =>
      deliveryScopeFor({
        coordinatedSwarmId: null,
        workstreams: [project],
        activeWorkstreamId: project.id,
        agents: ws.spaces[project.id]?.agents ?? ws.snapshot?.agents ?? [],
        swarms: [],
        swarmMembers: {},
        focus: null,
      }),
    [project, ws],
  );
  const update = async () => {
    bump((n) => n + 1);
    await refresh({ silent: true });
  };
  useEffect(() => {
    const changed = () => void update();
    const off = window.vibeMeet.git?.onChanged?.(changed);
    window.addEventListener('focus', changed);
    changed();
    return () => {
      off?.();
      window.removeEventListener('focus', changed);
    };
  }, [refresh, signal]);
  useEffect(() => {
    show(null);
    notify('');
    if (tool !== 'tasks') detail('');
  }, [tool]);
  useEffect(() => { if (!targetMode) setGitTarget(null); }, [targetMode]);
  useEffect(() => { if (taskRequest && tool === 'tasks') detail(taskRequest.task); }, [taskRequest]);
  const viewAgent = (workstreamId: string, agent: WorkstreamAgentView) => {
    if (workstreamId !== project.id) return;
    view(agent.swarmSessionId && agent.swarmMemberId
      ? { kind: 'swarm-member', workstreamId, swarmId: agent.swarmSessionId, memberId: agent.swarmMemberId }
      : { kind: 'workstream-agent', workstreamId, agentId: agent.id, handle: agent.handle });
  };
  const openGit = (next: GitViewTarget) => {
    if (next.workstreamId !== project.id || !next.worktreePath) return;
    setGitTarget(next);
    show(null);
    select(next.tab);
  };
  const selectedKey = previewKey(preview);
  const common = { selectedKey, onPreview: show };
  const id = project.id;
  let body: ReactNode;
  if (tool === 'screen') body = <div className="room-info-scroll">{screen}</div>;
  else if (!inspection?.ok)
    body = (
      <div className="wrp-hint">
        {inspection?.error ?? '正在检查项目目录…'}
        <button onClick={inspectAgain}>重新检查</button>
      </div>
    );
  else if (tool === 'files')
    body = (
      <WorkspaceFilesPanel
        projectRoom
        {...common}
        rootPath={cwd}
        refreshSignal={fsSignal}
        decorations={decorations}
        onOpenArtifact={open}
      />
    );
  else if (tool === 'snapshots')
    body = (
      <SnapshotsPanel
        cwd={inspection.rootPath}
        signal={fsSignal}
        canInit={enabled && inspection.kind === 'folder' && inspection.gitInstalled}
        onPreview={show}
        onOpenArtifact={open}
        refreshWorkspace={() => {
          inspectAgain();
          void update();
        }}
      />
    );
  else if (tool === 'memory')
    body = <MemoryPanel target={memory} state={state} focus={null} onConsumeFocus={() => {}} />;
  else if (!enabled && targetMode)
    body = <div className="wrp-hint">请切回有效工作区和可写引擎后管理 Git 变更。</div>;
  else if (tool === 'changes')
    body = (
      <GitChangesPanel
        {...common}
        cwd={cwd}
        status={status}
        refresh={update}
        onNotify={notify}
        agentTargets={agentTargets}
        onAgentPromptSent={() => {}}
        onOpenFile={(relativePath) => show({ kind: 'file', rootPath: gitRoot ?? cwd, relativePath })}
      />
    );
  else if (tool === 'worktrees')
    body = gitRoot ? (
      <GitWorktreesPanel
        {...common}
        cwd={cwd}
        rootPath={gitRoot}
        currentPath={cwd}
        refreshSignal={fsSignal}
        onNotify={notify}
        delivery={delivery}
        roomDelivery={enabled}
        onChanged={update}
        actions={{
          openTerminal: tools,
          selectProject: tools,
          pickDirectory: () => window.vibeMeet.pickCwd(),
        }}
      />
    ) : (
      <div className="wrp-hint">{status && !status.ok ? status.error : '正在读取 Git 状态…'}</div>
    );
  else if (tool === 'settings') {
    const scope = { kind: 'workstream' as const, id };
    body = <div className="room-info-scroll room-workflow">
      <h3>编排启动方式</h3>
      <select aria-label="编排启动方式" disabled={!enabled} value={runMode} onChange={e => setRunMode(e.target.value)}>
        <option value="confirm">先确认计划（默认）</option>
        <option value="auto">全自动直跑</option>
      </select>
      <p>简单需求由林夏直接处理。全自动仅跳过编排计划确认，仍遵守审批和交付策略。</p>
      <p>主助手引擎请在讨论室设置抽屉中切换。</p>
      {ready && enabled && <>
        <GitDeliveryChip scope={scope} open={deliveryOpen} onToggle={() => setDeliveryOpen(v => !v)} />
        {deliveryOpen && <GitDeliverySettings scope={scope} onClose={() => setDeliveryOpen(false)} onNotify={notify}/>}
      </>}
      <WorkstreamSettingsTab workersOnly workstreamId={id} locked={!enabled || !!ws.spaces[id]?.readOnly} onNotify={notify}/>
    </div>;
  }
  else if (tool === 'tasks' && task)
    body = (
      <WorkstreamTaskDetailTab
        readOnlyTasks={!enabled}
        onOpenGitTarget={openGit}
        workstreamId={id}
        taskId={task}
        onOpenAgent={viewAgent}
        onBackToWorkstream={() => detail('')}
        onClose={() => detail('')}
        onOpenSwarm={() => select('graph')}
        onOpenDoc={(_, path, heading) => {
          requestDoc({ workstreamId: id, docPath: path, docHeading: heading, nonce: Date.now() });
          select('docs');
        }}
        onNotify={notify}
      />
    );
  else
    body = (
      <SwarmPanel
        readOnlyTasks={!enabled}
        onOpenGitTarget={openGit}
        mode="workstream"
        workstreamId={id}
        cwd={cwd}
        activeTab={tool === 'tasks' ? 'overview' : tool === 'agents' ? 'members' : tool}
        onActiveTabChange={(tab) => {
          select(tab === 'overview' ? 'tasks' : tab === 'members' ? 'agents' : tab);
        }}
        workstreamRequest={request}
        onConsumeWorkstreamRequest={() => requestDoc(null)}
        onOpenTask={(wsId, taskId) => {
          if (wsId === id) {
            select('tasks');
            detail(taskId);
          }
        }}
        onOpenMember={(swarmId, memberId) => view({ kind: 'swarm-member', workstreamId: id, swarmId, memberId })}
        onOpenWorkstreamAgent={viewAgent}
        onNotify={notify}
      />
    );
  const target = ['files', 'snapshots', 'changes', 'worktrees'].includes(tool) ? preview : null;
  return (
    <>
      {targetMode && gitTarget && <div className="wrp-git-target-bar">
        <span className="wrp-git-target-label" title={gitTarget.worktreePath}>正在查看 {gitViewTargetLabel(gitTarget)}</span>
        <button className="wrp-git-target-back" onClick={() => { setGitTarget(null); show(null); }}>返回当前目录</button>
      </div>}
      {notice && (
        <div className="wrp-hint" role="status">
          {notice}
          <button onClick={() => notify('')}>关闭</button>
        </div>
      )}
      <div className={'wrp-body' + (target && !collapsed ? ' has-preview' : '')}>
        <div className="wrp-main">{body}</div>
        {target && collapsed && (
          <button className="wrp-btn" onClick={() => collapse(false)}>
            展开预览
          </button>
        )}
        {target && !collapsed && (
          <div className="wrp-preview-host">
            <PanelPreview
              key={selectedKey}
              target={target}
              headerExtra={
                <button className="wrp-icon-btn" aria-label="收起预览" onClick={() => collapse(true)}>
                  <ChevronDown size={14} />
                </button>
              }
              rootPath={
                target.kind === 'snapshot-diff'
                  ? target.cwd
                  : target.kind === 'file'
                    ? target.rootPath
                    : tool === 'worktrees'
                      ? target.cwd
                      : (gitRoot ?? cwd)
              }
              refreshToken={token + fsSignal}
              allowAgentPrompt={target.kind !== 'snapshot-diff'}
              agentTargets={target.kind === 'snapshot-diff' ? [] : agentTargets}
              onAgentPromptSent={() => {}}
              onClose={() => show(null)}
            />
          </div>
        )}
      </div>
    </>
  );
}
