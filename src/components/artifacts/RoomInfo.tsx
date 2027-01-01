import { createContext, useContext, useLayoutEffect, useEffect, useMemo, useState, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Ellipsis, GripVertical, Maximize2, Minimize2, Check, X, ChevronDown, ChevronUp } from 'lucide-react';
import {
  entries, roomBadge, moreAlert, slotLabel, type Primary,
  type roomTabs, type RoomTabs, type RoomCounts, type RoomEntry, type RoomTool,
} from '../../lib/room-info-tabs-model';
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
type Drag = { source: HTMLButtonElement; id: Primary; pointer: number; x: number; y: number };
const shortcuts = '拖动或 Alt+1–4 换位 · Alt+退格撤销 · Alt+0 恢复默认';

function useSlotDrag(tabs: Tabs, update: (next: RoomTabs) => void) {
  const drag = useRef<Drag>();
  const suppressClick = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLElement>(null);
  const [floating, float] = useState<{ x: number; y: number; target?: HTMLElement }>();
  const dismiss = (next: RoomTabs) => {
    if (popup.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
    update(next);
  };
  function finish(aborted: boolean) {
    const current = drag.current;
    if (current && aborted) suppressClick.current = true;
    drag.current = undefined;
    if (current?.source.hasPointerCapture(current.pointer)) current.source.releasePointerCapture(current.pointer);
    float(undefined);
  }
  // Keep the flyout inside the panel, including when a native stage view abuts it.
  useLayoutEffect(() => {
    const anchor = trigger.current;
    const menu = popup.current;
    if (!anchor || !menu) return;
    const bar = anchor.parentElement!;
    const panel = bar.parentElement!;
    const align = () => {
      const top = bar.offsetTop + bar.offsetHeight + 3;
      menu.style.top = top + 'px';
      menu.style.maxHeight = Math.max(0, panel.clientHeight - top - 6) + 'px';
      const right = panel.clientWidth - anchor.offsetLeft - anchor.offsetWidth;
      menu.style.right = Math.max(6, Math.min(right, panel.clientWidth - menu.offsetWidth - 6)) + 'px';
    };
    const observer = new ResizeObserver(align);
    observer.observe(panel);
    observer.observe(bar);
    align();
    return () => observer.disconnect();
  }, [tabs.more]);
  useEffect(() => {
    const cancel = () => {
      finish(true);
      if (tabs.more) dismiss(tabs.close());
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || (!drag.current && !tabs.more)) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    // Keep actual slot buttons available as drag sources. Empty bar space is outside.
    const outside = (event: Event) => {
      const el = event.target;
      if (!tabs.more || drag.current || !(el instanceof Element) || popup.current?.contains(el) ||
          trigger.current?.contains(el) || el.closest('#info .room-slots button')) return;
      update(tabs.close());
    };
    window.addEventListener('keydown', escape, true);
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('focusin', outside, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('focusin', outside, true);
      window.removeEventListener('blur', cancel);
    };
  });
  useLayoutEffect(() => { finish(true); }, [tabs.active, tabs.more, tabs.ctx.offline]);
  const at = (x: number, y: number) =>
    document.elementFromPoint(x, y)?.closest<HTMLElement>('#info [data-slot]') ?? undefined;
  function shortcut(event: React.KeyboardEvent, id?: Primary) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || drag.current) return;
    const index = Number(event.code.match(/^Digit([1-4])$/)?.[1]) - 1;
    const next = event.code === 'Backspace' ? tabs.undoLayout()
      : event.code === 'Digit0' ? tabs.restoreDefault()
      : id && index >= 0 ? tabs.placeSlot(id, index) : undefined;
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) dismiss(next);
  }
  function source(id: Primary, index: number, menu = false) {
    const sourceButton = drag.current?.source;
    const matches = (button?: HTMLElement) =>
      button?.dataset.entry === id && !!button.closest('.room-catalog') === menu;
    return {
      'data-entry': id,
      'data-slot': index < 4 ? index : undefined,
      title: entries[id] + ' · ' + shortcuts,
      'aria-label': entries[id],
      'aria-pressed': tabs.active === id,
      'aria-keyshortcuts': 'Alt+1 Alt+2 Alt+3 Alt+4 Alt+Backspace Alt+0',
      className: [floating && matches(sourceButton) && 'from', matches(floating?.target) && 'drop'].filter(Boolean).join(' '),
      onKeyDown: (event: React.KeyboardEvent) => shortcut(event, id),
      onClick(event: React.MouseEvent) {
        if (!suppressClick.current || !event.detail) dismiss(tabs.pick(id));
      },
      onPointerDown(event: React.PointerEvent<HTMLButtonElement>) {
        if (event.button !== 0 || !event.isPrimary || drag.current) return;
        event.preventDefault();
        suppressClick.current = false;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { source: event.currentTarget, id, pointer: event.pointerId, x: event.clientX, y: event.clientY };
      },
      onPointerMove(event: React.PointerEvent) {
        const d = drag.current;
        const { clientX: x, clientY: y } = event;
        if (!d || d.pointer !== event.pointerId) return;
        if (!suppressClick.current && Math.hypot(x - d.x, y - d.y) <= 6) return;
        suppressClick.current = true;
        float({ x, y, target: at(x, y) });
      },
      onPointerUp(event: React.PointerEvent) {
        if (drag.current?.pointer !== event.pointerId) return;
        const target = at(event.clientX, event.clientY);
        finish(false);
        if (suppressClick.current) dismiss(target ? tabs.placeSlot(id, Number(target.dataset.slot)) : tabs.close());
      },
      onPointerCancel(event: React.PointerEvent) {
        if (drag.current?.pointer === event.pointerId) finish(true);
      },
      onLostPointerCapture(event: React.PointerEvent) {
        if (drag.current?.pointer === event.pointerId) finish(true);
      },
    };
  }
  const ghost = floating && drag.current && createPortal(
    <div aria-hidden className="room-nav-float" style={{ left: floating.x, top: floating.y }}>
      {entries[drag.current.id]}
    </div>, document.body);
  return { source, ghost, trigger, popup, shortcut };
}

// The root view and both badges consume the same response, even when the body stays mounted.
const RoomGitContext = createContext<ReturnType<typeof useGitStatus> | null>(null);

export function RoomInfoPanel({ cwd, centered, children }: {
  cwd?: string;
  centered: boolean;
  children: ReactNode;
}) {
  const git = useGitStatus(cwd);
  const { refresh } = git;
  useEffect(() => window.vibeMeet.git?.onChanged?.(() => void refresh({ silent: true })), [refresh]);
  return (
    <RoomGitContext.Provider value={git}>
      <div id="info" className="workspace-right-panel" aria-label={centered ? '关联信息栏' : undefined}>
        {children}
      </div>
    </RoomGitContext.Provider>
  );
}

function useRefreshOnCatalogClose(more: boolean, refresh?: ReturnType<typeof useGitStatus>['refresh']) {
  const wasOpen = useRef(false);
  useEffect(() => {
    // A background file change need not emit a Git event or refocus the window.
    if (wasOpen.current && !more) void refresh?.({ silent: true });
    wasOpen.current = more;
  }, [more, refresh]);
}

export function RoomInfoBar({ tabs, update, wide, toggle, dismiss, centered, counts }: {
  counts: RoomCounts;
  tabs: Tabs;
  update: (next: RoomTabs) => void;
  wide: boolean;
  toggle: () => void;
  dismiss: () => void;
  centered: boolean;
}) {
  const { status, refresh } = useContext(RoomGitContext)!;
  const { ctx, slots, active, more, visibleTool, secondary, temporary, catalog } = tabs;
  const { source, ghost, trigger, popup, shortcut } = useSlotDrag(tabs, update);
  useRefreshOnCatalogClose(more, refresh);
  const badge = (id: RoomEntry) => {
    const { count, warn } = roomBadge(id, counts, ctx.gitReady && status?.ok ? status.entries.length : 0);
    return <>{count > 0 && <b className="room-count">{count}</b>}
      {warn > 0 && <i className="room-dot" title={warn + (id === 'list' ? ' 个待回答' : ' 个待处理')} />}</>;
  };
  return (
    <>
      <div className="room-nav">
        {ctx.offline ? <strong>目录归档</strong> : <>
          <div className="room-slots">
            {slots.map((id, i) => (
              <button key={i} {...source(id, i)}>
                <span>{slotLabel(id)}</span>{badge(id)}
              </button>
            ))}
          </div>
          <button ref={trigger} aria-label="更多栏目" title={'更多栏目 · ' + shortcuts}
            aria-pressed={temporary} aria-expanded={more} aria-controls={more ? 'room-columns' : undefined}
            onPointerDown={e => e.preventDefault()} onKeyDown={e => shortcut(e)}
            onClick={e => {
              update(tabs.toggleMore());
              if (!more && !e.detail) requestAnimationFrame(() => popup.current?.querySelector('button')?.focus());
            }}>
            <Ellipsis size={18} />
            {moreAlert(slots, counts) && <i className="room-dot" title="有进行中任务或待处理事项" />}
          </button>
        </>}
        <button className="room-widen" aria-label={wide ? '恢复面板宽度' : '宽屏展开'}
          title={wide ? '恢复面板宽度' : '宽屏展开'} aria-pressed={wide} onClick={toggle}>
          {wide ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>
        <button aria-label={centered ? '返回讨论室' : '关闭关联信息'} onClick={dismiss}>
          <X size={16} />
        </button>
      </div>
      {more && (
        <section id="room-columns" ref={popup} className="room-catalog" aria-label="全部栏目">
          {catalog.map((id, i) => (
            <button key={id} {...source(id, i, true)} data-pinned={i < 4}>
              <GripVertical size={13} aria-hidden />
              <span>{slotLabel(id)}</span>{badge(id)}
              {active === id && <Check size={14} aria-hidden />}
            </button>
          ))}
        </section>
      )}
      {secondary.length > 0 && (
        <div className="room-secondary">
          {secondary.map(id => <button key={id} data-entry={id} onClick={() => update(tabs.pick(id))}
            aria-label={entries[id]} aria-pressed={visibleTool === (id === 'list' ? 'tasks' : id)}>
            {entries[id]}{badge(id)}
          </button>)}
        </div>
      )}
      {ghost}
    </>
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
  more,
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
  more: boolean;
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
  // A task's worktree has its own status and must never supply the project badges.
  const rootGit = useContext(RoomGitContext)!;
  const inWorktree = cwd !== project.repos[0].rootPath;
  const worktreeGit = useGitStatus(ready && inWorktree ? cwd : undefined);
  useRefreshOnCatalogClose(more, ready && inWorktree ? worktreeGit.refresh : undefined);
  const { status, refresh, token } = inWorktree ? worktreeGit : rootGit;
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
    // RoomInfoPanel already refreshes the root on Git events.
    const off = window.vibeMeet.git?.onChanged?.(inWorktree ? changed : () => bump(n => n + 1));
    window.addEventListener('focus', changed);
    changed();
    return () => {
      off?.();
      window.removeEventListener('focus', changed);
    };
  }, [refresh, inWorktree, signal]);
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
      <p>主助手模型与权限请在讨论室输入框底部切换。</p>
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
