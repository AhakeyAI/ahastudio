import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { ArrowUp, Check, ChevronDown, Folder, GitBranch, ListTodo, Network, Pause, Pencil, Play, RefreshCw, ShieldAlert, ShieldCheck, Square, X } from 'lucide-react';
import { useTimelineHistory } from '../../hooks/useTimelineHistory';
import { useTimelineScroll } from '../../hooks/useTimelineScroll';
import { BRAIN_LOCAL_NOTICE, isBrainBoardMessage, isBrainCommand } from '../../lib/composer-slash-commands';
import { useBrainReceipt } from '../agent-session/BrainReceipt';
import { swarmClient, type SwarmDetail } from '../../lib/swarm-client';
import { getSwarmTransport, type SwarmTransport } from '../../lib/swarm-transport';
import { ACTIVITY_LABELS, memberActivity, memberTierBadge, postHeadline } from '../../lib/swarm-view-model';
import { createReplyIndex } from '../../lib/session-turn-model';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import { createTimelinePatchRouter } from '../../lib/timeline-patch-router';
import { applyWorkerTimelinePatch, createTimelineReplay } from '../../lib/worker-timeline-model';
import { workstreamClient, WorkstreamScopeContext } from '../../lib/workstream-client';
import { getWorkstreamTransport, type WorkstreamTransport } from '../../lib/workstream-transport';
import { agentPauseNotice, isAgentWaitingOnYou } from '../../lib/workstream-panel-model';
import type {
  GitStatusResult,
  SwarmMemberView,
  WorkerTimelinePatch,
  WorkerTimelineSnapshot,
  WorkstreamAgentView,
} from '../../types';
import { TurnView } from '../agent-session/SessionTurnView';
import { AgentSessionContext } from '../agent-session/session-context';
import { TimelineHistoryContext, TimelineOlderSlot } from '../agent-session/timeline-history';
import {
  SessionDisclosureContext,
  SessionReplyRevealsContext,
  useSessionDisclosures,
  useSessionReplyReveals,
} from '../agent-session/session-disclosure-store';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import { composerButtons, subAgentControls, type SubAgentModelDraft } from '../../lib/sub-agent-composer';
import { cliLabel } from '../../lib/agent-model-settings';
import { RunsOnText, SubAgentModelPicker } from './SubAgentModelPicker';
import { SwarmAvatar } from './SwarmAvatar';
import '../agent-session-view.css';
import { LoadingSpinner, SpinnerFrame } from '../ui';
import { UnifiedDiffView } from '../diff/UnifiedDiffView';
import { countDiffStats } from '../../lib/git-panel-model';
import { diffDisplayRows } from '../../lib/unified-diff-model';

const onMemberPatch = createTimelinePatchRouter<SwarmTransport>((source, cb) => source.onMemberTimelinePatch(cb));
const onAgentPatch = createTimelinePatchRouter<WorkstreamTransport>((source, cb) => source.onAgentTimelinePatch(cb));

type MemberTimelineState = { timeline: WorkerTimelineSnapshot | null; loading: boolean; error: string | null };

function followTimeline(
  handle: string,
  subscribe: (receive: (patch: WorkerTimelinePatch) => void) => () => void,
  read: () => Promise<{ ok: true; timeline: WorkerTimelineSnapshot | null } | { ok: false; error: string }>,
  publish: (state: MemberTimelineState) => void,
) {
  let cancelled = false, loaded = false;
  let current: WorkerTimelineSnapshot | null = null;
  const buffered = createTimelineReplay();
  const off = subscribe(patch => {
    if (!loaded) {
      buffered.push(patch);
      return;
    }
    const next = applyWorkerTimelinePatch(current, patch);
    if (next === current) return;
    current = next;
    publish({ timeline: current, loading: false, error: null });
  });
  const release = window.vibeMeet?.agentSessions?.watchTimeline?.(handle);
  const load = async () => {
    while (!cancelled) {
      const res = await read();
      if (cancelled) return;
      if (!res.ok) {
        off();
        release?.();
        publish({ timeline: null, loading: false, error: res.error });
        return;
      }
      const patches = buffered.take(res.timeline?.seq ?? -1);
      if (!patches) continue;
      current = res.timeline;
      for (const patch of patches) current = applyWorkerTimelinePatch(current, patch);
      loaded = true;
      publish({ timeline: current, loading: false, error: null });
      return;
    }
  };
  void load();
  return () => {
    cancelled = true;
    off();
    release?.();
  };
}

/** Swarm and Workstream members share the same read/subscribe and overflow rules. */
function useMemberTimeline(swarmId: string | null, member: SwarmMemberView | null,
  workstreamId: string | null, agentId: string | null, reloadKey: number, visible: boolean) {
  const [state, setState] = useState<MemberTimelineState>({ timeline: null, loading: true, error: null });
  useEffect(() => {
    if (!visible) return;
    if (swarmId && member) {
      setState(prev => ({ ...prev, loading: true }));
      const transport = getSwarmTransport();
      return followTimeline(member.timelineHandle,
        cb => onMemberPatch(transport, member.timelineHandle, cb),
        () => transport.memberTimeline({ swarmId, memberId: member.id }), setState);
    }
    if (workstreamId && agentId) {
      setState(prev => ({ ...prev, loading: true }));
      const transport = getWorkstreamTransport();
      const handle = `workstream:${agentId}`;
      return followTimeline(handle, cb => onAgentPatch(transport, handle, cb),
        () => transport.agentTimeline({ workstreamId, agentId }), setState);
    }
  }, [swarmId, member?.id, member?.timelineHandle, workstreamId, agentId, reloadKey, visible]);
  return state;
}

/** Inline worktree diffs keep at most this many rows; the full review lives in Changes. */
const MAX_WORKTREE_DIFF_ROWS = 8000;

export function WorktreeDiff({ cwd, branch, readOnly, updatedAt }: { cwd: string; branch: string | null; readOnly: boolean; updatedAt: string }) {
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [diff, setDiff] = useState<{ text: string; error: string | null }>({ text: '', error: null });
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    const git = window.vibeMeet?.git;
    if (!git) return;
    setLoading(true);
    try {
      const [s, d] = await Promise.all([git.status({ cwd }), git.diff({ cwd, contextLines: 3 })]);
      setStatus(s);
      setDiff(d.ok ? { text: d.diff, error: null } : { text: '', error: d.error });
    } catch (error) {
      setDiff({ text: '', error: error instanceof Error ? error.message : String(error) });
    } finally {
      setLoading(false);
    }
  }, [cwd]);
  useEffect(() => {
    void load();
  }, [load, updatedAt]);
  const entries = status?.ok ? status.entries : [];
  const { rows, total } = useMemo(
    () => diffDisplayRows(diff.text, { headers: 'compact', maxRows: MAX_WORKTREE_DIFF_ROWS }),
    [diff.text],
  );
  const stats = useMemo(() => countDiffStats(rows), [rows]);
  const appearance = useSyncExternalStore(terminalSessionStore.subscribeAppearance, terminalSessionStore.getAppearance);
  return (
    <div className="swarm-diff">
      <div className="swarm-diff-head">
        <GitBranch size={12} />
        <span className="swarm-diff-branch" title={branch ?? undefined}>{branch ?? (readOnly ? '只读工作区' : 'worktree')}</span>
        <span className="swarm-muted">{entries.length} 个文件有改动</span>
        <span className="swarm-spacer" />
        <button type="button" className="swarm-mini-btn" onClick={() => void load()} disabled={loading}><SpinnerFrame spinning={loading}><RefreshCw size={11} /></SpinnerFrame> 刷新</button>
      </div>
      {entries.length > 0 && (
        <ul className="swarm-diff-files scrollbar-sidebar">
          {entries.map((e) => (
            <li key={e.path}><code className={`is-${(e.worktreeStatus + e.indexStatus).trim()[0] ?? 'M'}`}>{(e.indexStatus + e.worktreeStatus).trim() || 'M'}</code>{e.path}</li>
          ))}
        </ul>
      )}
      {diff.error ? <div className="swarm-empty is-error">{diff.error}</div> : rows.length > 0 ? (
        <UnifiedDiffView
          rows={rows}
          layout="fill"
          appearance={appearance}
          className="swarm-diff-body"
          ariaLabel="工作区差异"
          header={(
            <div className="udiff-stats">
              <span className="is-add">+{stats.added}</span>
              <span className="is-del">−{stats.removed}</span>
              {loading && <LoadingSpinner size={12} />}
            </div>
          )}
          footer={total > rows.length ? <p className="udiff-note">仅显示前 {rows.length} 行差异，共 {total} 行；完整内容请在「变更」中查看。</p> : null}
        />
      ) : <div className="swarm-empty">{entries.length > 0 ? '只有新文件，尚无已跟踪文件的差异。' : '工作区没有改动。'}</div>}
    </div>
  );
}

/**
 * Right-panel session view shared by nested Swarm members AND standalone Workstream task-agents.
 * For standalone task-agents, direct human messages and soft interrupts go through `WorkstreamTransport`
 * so the host automatically delivers the P1 direction-sync summary to the Orchestrator.
 */
export function SwarmMemberSessionView({
  detail,
  member,
  workstreamAgent,
  onNotify,
  onBackToSwarm,
  backLabel,
  onOpenTask,
}: {
  detail?: SwarmDetail;
  member?: SwarmMemberView;
  workstreamAgent?: { workstreamId: string; agent: WorkstreamAgentView; readOnly: boolean; availableClis?: readonly string[] };
  onNotify?: (message: string) => void;
  onBackToSwarm: () => void;
  /** Center-stage tabs go back to the Orchestrator / coordinator conversation instead of a panel. */
  backLabel?: { label: string; title: string };
  onOpenTask?: (taskId: string) => void;
}) {
  const isStandalone = Boolean(workstreamAgent && !member);
  const brain = useBrainReceipt(member && detail ? { kind: 'member', id: member.id, swarmId: detail.session.id }
    : workstreamAgent ? { kind: 'agent', id: workstreamAgent.agent.id, workstreamId: workstreamAgent.workstreamId } : null);
  const [view, setView] = useState<'timeline' | 'diff'>('timeline');
  const [reloadKey, setReloadKey] = useState(0);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [control, setControl] = useState<'pause' | 'resume' | 'model' | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');

  const { timeline: liveTimeline, loading, error } = useMemberTimeline(
    detail?.session.id ?? null, member ?? null,
    isStandalone ? workstreamAgent!.workstreamId : null,
    isStandalone ? workstreamAgent!.agent.id : null,
    reloadKey, view === 'timeline',
  );

  const appearance = useSyncExternalStore(terminalSessionStore.subscribeAppearance, terminalSessionStore.getAppearance);
  const disclosures = useSessionDisclosures();
  const scroll = useTimelineScroll({
    lastTurnKey: liveTimeline?.turns.filter((turn) => turn.stopReason !== 'model-changed').at(-1)?.key ?? null,
    composerInset: 12,
    hidden: view === 'diff',
    sessionKey: member?.id ?? workstreamAgent?.agent.id ?? null,
  });
  const history = useTimelineHistory(liveTimeline, scroll.scrollerRef);
  const { timeline } = history;

  const wsAgent = workstreamAgent?.agent ?? null;
  const readOnly = isStandalone ? Boolean(workstreamAgent?.readOnly) : Boolean(detail?.readOnly);
  const handle = isStandalone ? wsAgent!.handle : member!.name;
  const displayTitle = isStandalone ? `${wsAgent!.title} (@${wsAgent!.handle})` : `Swarm Worker (@${member!.name})`;
  const cliId = isStandalone ? wsAgent!.cliId : member!.cliId;
  const permission = memberTierBadge(isStandalone ? wsAgent! : member!);
  const cwd = isStandalone ? (wsAgent!.worktreePath ?? wsAgent!.cwd) : (member!.worktreePath ?? member!.cwd);
  const branch = isStandalone ? wsAgent!.branch : member!.branch;
  const isReadOnlyAgent = isStandalone ? wsAgent!.readOnly : member!.readOnly;
  const updatedAt = isStandalone ? wsAgent!.updatedAt : member!.updatedAt;
  const retired = isStandalone ? wsAgent!.archived === 'computer-deleted' : member!.state === 'killed';
  const lastOutcomeUnknown = isStandalone ? wsAgent!.lastOutcomeUnknown : member!.lastOutcomeUnknown;
  const lastError = isStandalone ? wsAgent!.lastError : member!.lastError;
  const controls = isStandalone ? subAgentControls(wsAgent!, readOnly) : null;
  const paused = Boolean(controls?.paused);
  const buttons = composerButtons(controls, Boolean(draft.trim()) || sending);
  const activity = isStandalone
    ? (wsAgent!.archived
      ? 'retired'
      : isAgentWaitingOnYou(wsAgent!)
        ? 'attention'
        : paused
          ? 'stopped'
        : wsAgent!.status === 'running' || wsAgent!.status === 'pending'
          ? 'working'
          : 'waiting')
    : memberActivity(member!);

  const [replyIndex] = useState(createReplyIndex);
  const { rowKeys, loadedIds, latestResponseKey } = useMemo(
    () => replyIndex(timeline?.turns), [replyIndex, timeline?.turns],
  );
  const reveals = useSessionReplyReveals(rowKeys, loadedIds, !loading && timeline !== null);
  const session = useMemo(() => ({ cwd, appearance, onNotify, scrollElementToTop: scroll.scrollElementToTop }), [cwd, appearance, onNotify, scroll.scrollElementToTop]);

  const refreshWs = () => {
    if (!workstreamAgent) return;
    void workstreamClient.refreshSpace(workstreamAgent.workstreamId);
    void workstreamClient.refresh();
  };

  const send = async () => {
    const text = draft.trim();
    if (!text || sending || readOnly || control) return;
    if (isBrainCommand(text)) {
      if (await brain.run(text)) setDraft(previous => previous.trim() === text ? '' : previous);
      return;
    }
    if (isBrainBoardMessage(text)) return onNotify?.(BRAIN_LOCAL_NOTICE);
    setSending(true);
    try {
      if (isStandalone && workstreamAgent) {
        const res = await getWorkstreamTransport().sendToAgent({
          workstreamId: workstreamAgent.workstreamId,
          agentId: workstreamAgent.agent.id,
          text,
        });
        if (!res.ok) onNotify?.(res.error);
        else {
          setDraft('');
          onNotify?.(
            workstreamAgent.agent.role === 'orchestrator'
              ? `已发送给 @${workstreamAgent.agent.handle}`
              : `已发给 @${workstreamAgent.agent.handle}（宿主已自动向 Orchestrator 同步方向摘要）`,
          );
          refreshWs();
        }
        return;
      }
      if (!detail || !member) return;
      const res = await getSwarmTransport().post({ swarmId: detail.session.id, text: text.startsWith(`@${member.name}`) ? text : `@${member.name} ${text}` });
      if (!res.ok) onNotify?.(res.error);
      else {
        setDraft('');
        onNotify?.(res.woke.includes(member.name) ? `已唤醒 @${member.name}` : `已发到看板 #${res.seq}`);
      }
    } finally {
      setSending(false);
    }
  };

  const handleInterrupt = async () => {
    if (!workstreamAgent || readOnly || busyAction) return;
    setBusyAction(true);
    try {
      const res = await getWorkstreamTransport().interruptAgent({
        workstreamId: workstreamAgent.workstreamId,
        agentId: workstreamAgent.agent.id,
      });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.(res.interrupted ? `已中断 @${workstreamAgent.agent.handle} 并同步给 Orchestrator` : '当前没有运行中的回合');
        refreshWs();
      }
    } finally {
      setBusyAction(false);
    }
  };

  /** Runs one person-only control; the snapshot that follows shows the new state. */
  const runControl = async (kind: 'pause' | 'resume' | 'model', act: (target: { workstreamId: string; agentId: string }) => Promise<string | null>): Promise<boolean> => {
    if (!workstreamAgent || readOnly || control) return false;
    setControl(kind);
    try {
      const failed = await act({ workstreamId: workstreamAgent.workstreamId, agentId: workstreamAgent.agent.id });
      if (failed) onNotify?.(failed);
      refreshWs();
      return !failed;
    } finally {
      setControl(null);
    }
  };

  const handlePause = () => runControl('pause', async (target) => {
    const res = await getWorkstreamTransport().pauseAgent(target);
    if (!res.ok) return res.error;
    onNotify?.(agentPauseNotice(handle, res));
    return null;
  });

  const handleResume = () => runControl('resume', async (target) => {
    const res = await getWorkstreamTransport().resumeAgent(target);
    if (!res.ok) return res.error;
    onNotify?.(`@${handle} 继续工作`);
    return null;
  });

  const handleModel = (next: SubAgentModelDraft) => runControl('model', async (target) => {
    const transport = getWorkstreamTransport();
    if (next.cliId === cliId) {
      const res = await transport.changeAgentModel({ ...target, model: next.model || null, effort: next.effort });
      if (!res.ok) return res.error;
      onNotify?.('已切换模型，下一轮开始生效');
      return null;
    }
    const res = await transport.handoffAgent({
      ...target, targetCli: next.cliId, autoStart: false,
      ...(next.model ? { model: next.model } : {}), ...(next.effort ? { effort: next.effort } : {}),
    });
    if (!res.ok) return res.error;
    onNotify?.(`已切换到 ${cliLabel(next.cliId)}，${paused ? '点「继续」' : '发送下一条指令'}后带交接摘要开始`);
    return null;
  });

  const handleRename = async () => {
    if (!workstreamAgent || readOnly || !renameDraft.trim() || busyAction) return;
    setBusyAction(true);
    try {
      const res = await getWorkstreamTransport().renameAgent({
        workstreamId: workstreamAgent.workstreamId,
        agentId: workstreamAgent.agent.id,
        title: renameDraft.trim(),
      });
      if (!res.ok) onNotify?.(res.error);
      else {
        setRenaming(false);
        onNotify?.(`已重命名为「${renameDraft.trim()}」`);
        refreshWs();
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handlePermission = async (requestId: string, allow: boolean, remember = false) => {
    if (readOnly || busyAction) return;
    setBusyAction(true);
    try {
      if (workstreamAgent) {
        const res = await getWorkstreamTransport().respondAgentPermission({
          workstreamId: workstreamAgent.workstreamId,
          agentId: workstreamAgent.agent.id,
          requestId,
          allow,
          ...(remember ? { remember } : {}),
        });
        if (!res.ok) onNotify?.(res.error);
        else {
          onNotify?.(allow ? '已批准权限请求' : '已拒绝权限请求');
          refreshWs();
          if (detail) void swarmClient.refresh(detail.session.id);
        }
        return;
      }
      if (!detail || !member) return;
      const res = await getSwarmTransport().respondGrant({
        swarmId: detail.session.id,
        memberId: member.id,
        requestId,
        allow,
      });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.(allow ? '已批准权限请求' : '已拒绝权限请求');
        void swarmClient.refresh(detail.session.id);
      }
    } finally {
      setBusyAction(false);
    }
  };

  const pendingPermissions = retired
    ? []
    : (wsAgent?.pendingPermissions?.length ? wsAgent.pendingPermissions : (member?.grantRequests ?? []));

  const handleAckUnknown = async () => {
    if (!workstreamAgent || readOnly || busyAction) return;
    setBusyAction(true);
    try {
      const res = await getWorkstreamTransport().acknowledgeUnknownOutcome({
        workstreamId: workstreamAgent.workstreamId,
        agentId: workstreamAgent.agent.id,
      });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.('已确认上一轮结果，可继续发送消息');
        refreshWs();
      }
    } finally {
      setBusyAction(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  const content = (
    <AgentSessionContext.Provider value={session}>
      <SessionDisclosureContext.Provider value={disclosures}>
        <SessionReplyRevealsContext.Provider value={reveals}>
        <TimelineHistoryContext.Provider value={history.controls}>
          <div className="swarm-member-session agent-session-view" data-running={activity === 'working' || undefined}>
            <header className="swarm-ms-head">
              <SwarmAvatar name={handle} size={26} activity={activity} retired={retired} />
              <div className="swarm-ms-title">
                <b title={displayTitle}>{displayTitle}</b>
                <span>
                  <TerminalProfileIcon id={cliId} size={11} /> {cliId}
                  <span className="swarm-ms-chip" title={cwd}><Folder size={10} /> {cwd.split(/[\\/]/).filter(Boolean).at(-1)}</span>
                </span>
              </div>
              <span className="swarm-spacer" />
              <span className={`swarm-state is-${activity}`}><i />{paused && activity === 'stopped' ? '已暂停' : ACTIVITY_LABELS[activity]}</span>
              {isStandalone && wsAgent && (wsAgent.role === 'task-agent' || wsAgent.role === 'listener') && !retired && (
                <>
                  <button
                    type="button"
                    className="swarm-mini-btn"
                    disabled={readOnly || busyAction}
                    title="重命名 Agent"
                    onClick={() => {
                      setRenaming((v) => !v);
                      setRenameDraft(wsAgent.title);
                    }}
                  >
                    <Pencil size={11} />
                  </button>
                  {!paused && (wsAgent.status === 'running' || wsAgent.status === 'pending') && (
                    <button
                      type="button"
                      className="swarm-mini-btn is-danger"
                      disabled={readOnly || busyAction}
                      title="停下当前回合并丢弃排队消息；协调者之后可以重新指派"
                      onClick={() => void handleInterrupt()}
                    >
                      <Square size={10} /> 中断
                    </button>
                  )}
                </>
              )}
              <button type="button" className="swarm-mini-btn" onClick={onBackToSwarm} title={backLabel?.title ?? (isStandalone ? '切回工作流面板' : '切回 Swarm 面板')}>
                <Network size={12} /> {backLabel?.label ?? (isStandalone ? '工作流' : 'Swarm')}
              </button>
            </header>

            {renaming && isStandalone && (
              <div className="ws-mem-inline-form ws-ms-rename">
                <input
                  value={renameDraft}
                  placeholder="输入新名称"
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleRename();
                    if (e.key === 'Escape') setRenaming(false);
                  }}
                />
                <button type="button" className="swarm-mini-btn" disabled={readOnly || !renameDraft.trim() || busyAction} onClick={() => void handleRename()}>保存</button>
                <button type="button" className="swarm-mini-btn" onClick={() => setRenaming(false)}>取消</button>
              </div>
            )}

            <div className="ws-ms-subbar">
              <div className="swarm-segmented swarm-ms-tabs" role="tablist">
                <button type="button" role="tab" aria-selected={view === 'timeline'} className={view === 'timeline' ? 'is-active' : ''} onClick={() => setView('timeline')}>执行过程</button>
                <button type="button" role="tab" aria-selected={view === 'diff'} className={view === 'diff' ? 'is-active' : ''} onClick={() => setView('diff')}>Worktree Diff</button>
              </div>
              {isStandalone && wsAgent?.taskId && (
                <button type="button" className="swarm-chip ws-board-ref-btn" onClick={() => onOpenTask?.(wsAgent.taskId!)}>
                  <ListTodo size={10} /> {wsAgent.taskId}
                </button>
              )}
            </div>

            {pendingPermissions.length > 0 && (
              <div className="ws-mem-perm-box ws-ms-perm-box">
                {pendingPermissions.map((req) => (
                  <div key={req.id} className="ws-mem-perm-item">
                    <div className="ws-mem-perm-text">
                      <ShieldAlert size={12} />
                      <span><b>{req.summary}</b> · {req.reason}</span>
                    </div>
                    <div className="ws-mem-perm-actions">
                      <button type="button" className="swarm-mini-btn is-approve" disabled={readOnly || busyAction} onClick={() => void handlePermission(req.id, true)}><Check size={11} /> 批准</button>
                      {workstreamAgent && req.rememberable && (
                        <button type="button" className="swarm-mini-btn" disabled={readOnly || busyAction} title="以后这个 Workstream 里的 Agent 运行完全相同的命令时不再询问，可以在 Workstream 设置里撤销" onClick={() => void handlePermission(req.id, true, true)}>不再询问</button>
                      )}
                      <button type="button" className="swarm-mini-btn is-danger" disabled={readOnly || busyAction} onClick={() => void handlePermission(req.id, false)}><X size={11} /> 拒绝</button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {paused && (
              <div className="swarm-ms-paused ws-ms-alert-row" role="status">
                <span>
                  {wsAgent!.pausedWithObjective ? '和目标一起暂停了，目标继续时会接着工作。' : '你暂停了它，协调者发来的消息会排队，等它继续后再处理。'}
                  {lastOutcomeUnknown ? '' : '直接发消息也会让它继续。'}
                </span>
              </div>
            )}

            {lastOutcomeUnknown && (
              <div className="swarm-ms-alert ws-ms-alert-row">
                <span>
                  {`上一轮结果未知：${lastError ?? '进程中途退出'}。宿主不会自动重发。`}
                </span>
                {isStandalone && lastOutcomeUnknown && (
                  <button type="button" className="swarm-mini-btn" disabled={readOnly || busyAction} onClick={() => void handleAckUnknown()}>
                    确认并继续
                  </button>
                )}
              </div>
            )}

            {view === 'diff' ? <WorktreeDiff cwd={cwd} branch={branch} readOnly={isReadOnlyAgent} updatedAt={updatedAt} /> : (
              <>
                <div
                  className="asv-scroll"
                  ref={scroll.scrollerRef}
                  data-scroll-follow-end={scroll.following ? 'true' : undefined}
                  onScroll={scroll.onScroll}
                  onClickCapture={scroll.onClickCapture}
                >
                  <div className="asv-content" ref={scroll.contentRef} style={{ paddingBottom: 24 }}>
                    {member && <div className="swarm-ms-brief"><b>任务简报</b><p>{postHeadline(member.brief, 600)}</p></div>}
                    {loading && !timeline && <div className="asv-empty">正在加载过程记录…</div>}
                    {error && <div className="asv-empty">{error}<button type="button" className="asv-btn" onClick={() => setReloadKey((k) => k + 1)}>重试</button></div>}
                    {!loading && !error && !timeline?.turns.length && (
                      <div className="asv-empty">{retired ? '这个 Agent 已归档且工作区已删除，没有保存的过程记录。' : '还没有回合记录。发送消息唤醒后，执行过程会实时出现在这里。'}</div>
                    )}
                    {timeline?.turns.length ? (
                      <TimelineOlderSlot
                        more={Boolean(timeline.olderHistory && history.controls)}
                        exhausted={history.exhausted}
                        loading={history.olderLoading}
                        error={history.olderError}
                        onLoad={history.loadOlder}
                      />
                    ) : null}
                    {timeline?.turns.map((turn) => (
                      <TurnView key={turn.key} turn={turn} minHeight={turn.key === scroll.anchoredTurnKey ? scroll.anchoredMinHeight : undefined} latestResponseKey={latestResponseKey?.startsWith(`${turn.key}:`) ? latestResponseKey : null} />
                    ))}
                  </div>
                </div>
                {!scroll.following && (
                  <button type="button" className="asv-to-bottom" style={{ bottom: 96 }} onClick={scroll.scrollToEnd} aria-label="回到底部" title="回到底部"><ChevronDown size={16} strokeWidth={1.75} /></button>
                )}
              </>
            )}

            {!retired && brain.card}
            {!retired && (
              <div className="swarm-ms-composer">
                <div className="asv-composer">
                <textarea
                  className="asv-composer-input"
                  rows={2}
                  value={draft}
                  disabled={readOnly || (isStandalone && lastOutcomeUnknown)}
                  placeholder={
                    readOnly
                      ? '当前快照只读'
                      : isStandalone
                        ? (lastOutcomeUnknown
                          ? '请先核对改动并点击上方「确认并继续」解除 I4 门禁'
                          : wsAgent?.role === 'orchestrator'
                            ? `直接给 @${handle} 发送消息（Enter 发送）`
                            : paused
                              ? `已暂停：发送新指令会让 @${handle} 继续，或点「继续」接着做`
                              : `直接给 @${handle} 发指令（Enter 发送；宿主会自动向 Orchestrator 同步方向摘要）`)
                        : `在看板上 @${handle} 插话纠偏（Enter 发送；正在工作时会排到本轮结束后）`
                  }
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={onKeyDown}
                />
                <div className="asv-composer-bar">
                  {permission && wsAgent?.role !== 'orchestrator' && (
                    <span className="asv-chip swarm-ms-info" title={`权限（${permission.title}）`}>
                      <ShieldCheck size={12} aria-hidden="true" /><span>{permission.label}</span>
                    </span>
                  )}
                  <span className="swarm-ms-composer-hint" role="status">{controls?.hint ?? (controls?.canPause ? controls.modelLock : null)}</span>
                  {wsAgent && controls && wsAgent.role !== 'orchestrator' ? (
                    <SubAgentModelPicker agent={wsAgent} availableClis={workstreamAgent?.availableClis ?? []} lock={controls.modelLock} busy={control !== null} onApply={handleModel} />
                  ) : (
                    <span className="sam-static" title={member ? 'Swarm 成员的模型由 Swarm 管理' : undefined}>
                      <RunsOnText value={member ?? wsAgent!} />
                    </span>
                  )}
                  <div className="asv-composer-submit">
                    {buttons.pause && (
                      <button
                        type="button"
                        className="asv-round-btn"
                        disabled={control !== null}
                        aria-label="暂停"
                        title="暂停：停下当前回合，排队的消息保留；可以切换模型后再继续"
                        // It takes the place of 发送 once a message went out: the second click of a double-click must not pause.
                        onClick={(event) => { if (event.detail <= 1) void handlePause(); }}
                      >
                        <Pause size={13} fill="currentColor" />
                      </button>
                    )}
                    {buttons.resume && (
                      <button
                        type="button"
                        className="asv-round-btn is-primary"
                        disabled={!controls?.canResume || control !== null}
                        aria-label="继续"
                        title={lastOutcomeUnknown ? '先确认上一轮结果，再继续' : '继续：接着做没有完成的工作，并处理排队的消息'}
                        onClick={(event) => { if (event.detail <= 1) void handleResume(); }}
                      >
                        <Play size={13} fill="currentColor" />
                      </button>
                    )}
                    {buttons.send && (
                      <button
                        type="button"
                        className="asv-round-btn is-primary"
                        disabled={!draft.trim() || sending || readOnly || control !== null || (isStandalone && lastOutcomeUnknown)}
                        aria-label="发送"
                        title="发送（Enter）· Shift+Enter 换行"
                        onClick={() => void send()}
                      >
                        <ArrowUp size={16} strokeWidth={2.25} />
                      </button>
                    )}
                  </div>
                </div>
                </div>
              </div>
            )}
          </div>
        </TimelineHistoryContext.Provider>
        </SessionReplyRevealsContext.Provider>
      </SessionDisclosureContext.Provider>
    </AgentSessionContext.Provider>
  );

  return isStandalone && workstreamAgent ? (
    <WorkstreamScopeContext.Provider value={workstreamAgent.workstreamId}>{content}</WorkstreamScopeContext.Provider>
  ) : content;
}
