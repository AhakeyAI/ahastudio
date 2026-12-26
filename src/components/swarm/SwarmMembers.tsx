import { useRemoteTasks } from '../../hooks/useStageWindows';
import { finished, HistoryActions, historyKey, RemoteLocation, RemoteRow, useAgentHistory } from '../RemoteTaskList';
import { useMemo, useState } from 'react';
import { useOffscreenAnimationRef } from '../../hooks/useOffscreenAnimationRef';
import { BRAIN_LOCAL_NOTICE, isBrainBoardMessage } from '../../lib/composer-slash-commands';
import { effortLabel } from '../../lib/composer-tokens';
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  ListTodo,
  MoreHorizontal,
  PanelRightOpen,
  Pause,
  Pencil,
  Play,
  Repeat2,
  RotateCcw,
  Search,
  ShieldAlert,
  Skull,
  Square,
  X,
} from 'lucide-react';
import { swarmClient, type SwarmDetail } from '../../lib/swarm-client';
import { getSwarmTransport } from '../../lib/swarm-transport';
import {
  ACTIVITY_LABELS, COORDINATOR, latestPostBy, memberActivity, memberTierBadge, postHeadline, teamMembers,
} from '../../lib/swarm-view-model';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import {
  agentPauseNotice,
  AGENT_TIME_RANGES,
  AGENT_TIME_RANGE_LABELS,
  filterEntriesByTimeRange,
  formatCompactRelativeTime,
  groupUnifiedMembers,
  handoffChoices,
  type AgentTimeRange,
  type UnifiedMemberEntry,
} from '../../lib/workstream-panel-model';
import type { SwarmMemberView, WorkstreamAgentView } from '../../types';
import { SwarmAvatar } from './SwarmAvatar';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, SelectBox } from '../ui';

export interface WorkstreamMembersContext {
  workstreamId: string;
  agents: readonly WorkstreamAgentView[];
  readOnly: boolean;
  /** Installed sub-agent CLIs, the targets of 「切换 CLI 接力」. */
  availableClis?: readonly string[];
  onOpenWorkstreamAgent: (agent: WorkstreamAgentView) => void;
  onOpenTask?: (taskId: string) => void;
}

function WorkstreamAgentDot({ tier, pending = false }: { tier: string; pending?: boolean }) {
  const pulseRef = useOffscreenAnimationRef<HTMLSpanElement>(tier === 'working');
  return <span ref={pulseRef} className={`ws-agent-dot is-${tier}${pending ? ' is-pending' : ''}`} aria-hidden="true" />;
}

function folder(path: string | null): string {
  if (!path) return '';
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts.at(-1) ?? path;
}

const ROLE_LABELS: Record<WorkstreamAgentView['role'], string> = {
  orchestrator: '总控协调者',
  'task-agent': '独立任务 Agent',
  'swarm-member': '嵌套 Swarm 成员',
  listener: '常驻监听器',
};

function workspaceSummary(member: SwarmMemberView): string {
  if (member.readOnly) return `只读 · ${folder(member.cwd)}`;
  return member.branch ? `worktree · ${member.branch}` : `worktree · ${folder(member.worktreePath)}`;
}

function agentWorkspaceSummary(agent: WorkstreamAgentView): string {
  if (agent.role === 'orchestrator') return `主对话 · ${folder(agent.cwd)}`;
  if (agent.readOnly) return `只读 · ${folder(agent.cwd)}`;
  return agent.branch ? `worktree · ${agent.branch}` : agent.worktreePath ? `worktree · ${folder(agent.worktreePath)}` : folder(agent.cwd);
}

function WorkstreamUnifiedMembers({
  ws,
  detail,
  onOpenMember,
  onNotify,
}: {
  ws: WorkstreamMembersContext;
  detail?: SwarmDetail | null;
  onOpenMember?: (memberId: string) => void;
  onNotify?: (message: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [idleRange, setIdleRange] = useState<AgentTimeRange>('all');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmKill, setConfirmKill] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [revivingId, setRevivingId] = useState<string | null>(null);
  const [reviveText, setReviveText] = useState('');
  const [handoffId, setHandoffId] = useState<string | null>(null);
  const [handoffCli, setHandoffCli] = useState('');
  const [handoffReason, setHandoffReason] = useState('');

  const history = useAgentHistory();
  const tasks = useRemoteTasks();
  const agents = ws.agents.filter(agent => agent.workstreamId === ws.workstreamId);
  const remote = (agent: WorkstreamAgentView) => tasks.find(t => t.taskId === agent.remoteTaskId);
  const record = (agent: WorkstreamAgentView) => {
    if (agent.role === 'orchestrator' || agent.pendingPermissions.length || agent.pendingMessageCount) return;
    const task = remote(agent);
    if (agent.remoteTaskId) return !task || finished(task) ? historyKey(agent.remoteTaskId) : undefined;
    if (agent.archived && agent.archived !== 'computer-kept' && agent.status === 'idle' && !agent.lastOutcomeUnknown) return JSON.stringify([ws.workstreamId, agent.id]);
  };
  const groups = groupUnifiedMembers(agents.filter(agent => {
    const key = record(agent);
    if (agent.remoteTaskId && !remote(agent)) return history.state(historyKey(agent.remoteTaskId)) !== 'deleted';
    return !key || history.visible(key);
  }), detail?.members ?? [], query);
  const readOnly = ws.readOnly;

  const refreshWs = () => {
    void workstreamClient.refreshSpace(ws.workstreamId);
    void workstreamClient.refresh();
  };

  const handlePermission = async (agent: WorkstreamAgentView, requestId: string, allow: boolean) => {
    if (readOnly) return;
    setBusy(`perm:${requestId}`);
    try {
      const res = await getWorkstreamTransport().respondAgentPermission({
        workstreamId: ws.workstreamId,
        agentId: agent.id,
        requestId,
        allow,
      });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.(allow ? `已批准 @${agent.handle} 的权限请求` : `已拒绝 @${agent.handle} 的权限请求`);
        refreshWs();
      }
    } finally {
      setBusy(null);
    }
  };

  const handleAckUnknown = async (agent: WorkstreamAgentView) => {
    if (readOnly) return;
    setBusy(`ack:${agent.id}`);
    try {
      const res = await getWorkstreamTransport().acknowledgeUnknownOutcome({ workstreamId: ws.workstreamId, agentId: agent.id });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.(`已确认 @${agent.handle} 的未知结果，可继续派发`);
        refreshWs();
      }
    } finally {
      setBusy(null);
    }
  };

  const handleInterrupt = async (agent: WorkstreamAgentView) => {
    if (readOnly) return;
    setBusy(`int:${agent.id}`);
    try {
      const res = await getWorkstreamTransport().interruptAgent({ workstreamId: ws.workstreamId, agentId: agent.id });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.(res.interrupted ? `已软中断 @${agent.handle}，会话与 worktree 已保留` : `@${agent.handle} 当前没有运行中的回合`);
        refreshWs();
      }
    } finally {
      setBusy(null);
    }
  };

  const handlePause = async (agent: WorkstreamAgentView, pause: boolean) => {
    if (readOnly) return;
    setBusy(`pause:${agent.id}`);
    try {
      const target = { workstreamId: ws.workstreamId, agentId: agent.id };
      if (pause) {
        const res = await getWorkstreamTransport().pauseAgent(target);
        onNotify?.(res.ok ? agentPauseNotice(agent.handle, res) : res.error);
      } else {
        const res = await getWorkstreamTransport().resumeAgent(target);
        onNotify?.(res.ok ? `@${agent.handle} 继续工作` : res.error);
      }
      refreshWs();
    } finally {
      setBusy(null);
    }
  };

  const handleRenameSubmit = async (agent: WorkstreamAgentView) => {
    const title = renameText.trim();
    if (!title || readOnly) return;
    setBusy(`rename:${agent.id}`);
    try {
      const res = await getWorkstreamTransport().renameAgent({ workstreamId: ws.workstreamId, agentId: agent.id, title });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.(`已重命名 @${agent.handle} 为「${title}」`);
        setRenamingId(null);
        setRenameText('');
        refreshWs();
      }
    } finally {
      setBusy(null);
    }
  };

  const handleReviveSubmit = async (agent: WorkstreamAgentView) => {
    const text = reviveText.trim();
    if (!text || readOnly) return;
    if (isBrainBoardMessage(text)) return onNotify?.(BRAIN_LOCAL_NOTICE);
    setBusy(`revive:${agent.id}`);
    try {
      const res = await getWorkstreamTransport().sendToAgent({ workstreamId: ws.workstreamId, agentId: agent.id, text });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.(`已向已归档的 @${agent.handle} 发送复活指令`);
        setRevivingId(null);
        setReviveText('');
        refreshWs();
      }
    } finally {
      setBusy(null);
    }
  };

  const handleHandoffSubmit = async (agent: WorkstreamAgentView) => {
    if (readOnly || !handoffCli) return;
    setBusy(`handoff:${agent.id}`);
    try {
      const reason = handoffReason.trim();
      const res = await getWorkstreamTransport().handoffAgent({
        workstreamId: ws.workstreamId, agentId: agent.id, targetCli: handoffCli, ...(reason ? { reason } : {}),
      });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.(`@${agent.handle} 已从 ${res.fromCli} 切换到 ${res.toCli}，在同一 worktree 接力`);
        setHandoffId(null);
        setHandoffReason('');
        refreshWs();
      }
    } finally {
      setBusy(null);
    }
  };

  const actSwarm = async (member: SwarmMemberView, action: 'kill') => {
    if (!detail || readOnly || detail.readOnly) return;
    const key = `${member.id}:${action}`;
    setBusy(key);
    try {
      const res = await getSwarmTransport().memberAction({ swarmId: detail.session.id, name: member.name, action });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      onNotify?.(`@${member.name} 已结束`);
    } finally {
      setBusy(null);
      setConfirmKill(null);
    }
  };

  const openEntry = (entry: UnifiedMemberEntry) => {
    if (entry.swarmMember && onOpenMember) {
      onOpenMember(entry.swarmMember.id);
      return;
    }
    ws.onOpenWorkstreamAgent(entry.agent);
  };

  const now = Date.now();
  const busyOrReadOnly = readOnly || busy !== null;

  const renderRow = (entry: UnifiedMemberEntry) => {
    const { agent, swarmMember, tier } = entry;
    const archived = Boolean(agent.archived);
    const task = remote(agent);
    const key = record(agent);
    const isRenaming = renamingId === agent.id;
    const isReviving = revivingId === agent.id;
    const isHandingOff = handoffId === agent.id;
    const handoff = entry.canHandoff ? handoffChoices(agent, ws.availableClis ?? [], readOnly) : null;
    const [firstPerm, ...morePerms] = archived ? [] : agent.pendingPermissions;
    const killArmed = Boolean(swarmMember && confirmKill === swarmMember.id);
    const statusText = archived
      ? (agent.archived === 'computer-kept' ? '已归档 · 可以恢复' : '已归档 · 工作区已删除')
      : tier === 'waiting_on_you'
        ? (firstPerm ? '等你授权' : agent.lastOutcomeUnknown ? '结果未知，需要你确认' : '等你处理')
        : tier === 'working'
          ? (agent.status === 'pending' ? '排队中' : '运行中')
          : tier === 'paused' ? (agent.pausedWithObjective ? '已和目标一起暂停' : '已暂停')
          : '空闲';
    const time = formatCompactRelativeTime(agent.updatedAt, now);

    return (
      <li key={agent.id} className={`ws-agent-row is-${tier}${archived ? ' is-archived' : ''}`}>
        <div className="ws-agent-line" onClick={() => openEntry(entry)}>
          <WorkstreamAgentDot tier={tier} pending={agent.status === 'pending' && tier === 'working'} />
          <button
            type="button"
            className="ws-agent-title"
            title={`${agent.title} (@${agent.handle}) · ${statusText}\n${agent.cliId}${agent.model ? ` · ${agent.model}` : ''}${agent.effort ? ` · ${effortLabel(agent.effort)}` : ''}`}
            onClick={(event) => { event.stopPropagation(); openEntry(entry); }}
          >
            {agent.title || `@${agent.handle}`}
          </button>
          {(agent.role === 'swarm-member' || agent.role === 'orchestrator') && (
            <span className="ws-agent-handle">@{agent.handle}</span>
          )}
          {tier === 'working' && agent.taskId && (
            <button
              type="button"
              className="ws-agent-task"
              title={`Open ${agent.taskId}`}
              onClick={(event) => { event.stopPropagation(); ws.onOpenTask?.(agent.taskId!); }}
            >
              {agent.taskId}
            </button>
          )}
          {agent.readOnly && <span className="ws-agent-flag">read-only</span>}
          {agent.pendingMessageCount > 0 && <span className="ws-agent-flag" title="等待送达的消息">{agent.pendingMessageCount} queued</span>}
          <span className="swarm-spacer" />
          {firstPerm && (
            <span className="ws-agent-actions" onClick={(event) => event.stopPropagation()}>
              <button type="button" className="ws-act-btn is-approve" disabled={busyOrReadOnly} title={`${firstPerm.summary} · ${firstPerm.reason}`} onClick={() => void handlePermission(agent, firstPerm.id, true)}>
                <Check size={11} /> Approve
              </button>
              <button type="button" className="ws-act-btn is-deny" disabled={busyOrReadOnly} title={`Deny: ${firstPerm.summary}`} onClick={() => void handlePermission(agent, firstPerm.id, false)}>
                <X size={11} /> Deny
              </button>
            </span>
          )}
          {!firstPerm && agent.lastOutcomeUnknown && (
            <span className="ws-agent-actions" onClick={(event) => event.stopPropagation()}>
              <button type="button" className="ws-act-btn" disabled={busyOrReadOnly} title={agent.lastError ?? 'The last turn ended without a confirmed outcome'} onClick={() => void handleAckUnknown(agent)}>
                Acknowledge
              </button>
            </span>
          )}
          {entry.canResume && tier === 'paused' && (
            <span className="ws-agent-actions" onClick={(event) => event.stopPropagation()}>
              <button type="button" className="ws-act-btn" disabled={busyOrReadOnly} title={`${statusText}；从停下的地方继续`} onClick={() => void handlePause(agent, false)}>
                <Play size={11} /> 继续
              </button>
            </span>
          )}
          <span className="ws-agent-menu" onClick={(event) => event.stopPropagation()}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="ws-agent-more" aria-label={`Actions for @${agent.handle}`} title="操作">
                  <MoreHorizontal size={14} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="ws-row-menu">
                <DropdownMenuItem onSelect={() => openEntry(entry)}>
                  <PanelRightOpen size={13} /> Open session
                </DropdownMenuItem>
                {key && (!agent.remoteTaskId || task) && <HistoryActions id={key} history={history} />}
                {agent.taskId && ws.onOpenTask && (
                  <DropdownMenuItem onSelect={() => ws.onOpenTask?.(agent.taskId!)}>
                    <ListTodo size={13} /> Open {agent.taskId}
                  </DropdownMenuItem>
                )}
                {entry.canRename && (
                  <DropdownMenuItem disabled={busyOrReadOnly} onSelect={() => { setRenamingId(agent.id); setRenameText(agent.title); }}>
                    <Pencil size={13} /> Rename
                  </DropdownMenuItem>
                )}
                {!agent.remoteDeviceId && !agent.remoteTaskId && (entry.canPause || entry.canResume) && (
                  <DropdownMenuItem disabled={busyOrReadOnly} onSelect={() => void handlePause(agent, entry.canPause)}>
                    {entry.canPause ? <><Pause size={12} /> 暂停</> : <><Play size={12} /> 继续</>}
                  </DropdownMenuItem>
                )}
                {!agent.remoteTaskId && entry.canInterrupt && (
                  <DropdownMenuItem disabled={busyOrReadOnly} onSelect={() => void handleInterrupt(agent)}>
                    <Square size={12} /> Interrupt turn
                  </DropdownMenuItem>
                )}
                {!agent.remoteTaskId && handoff && handoff.targets.length > 0 && (
                  <DropdownMenuItem
                    disabled={busy !== null || handoff.disabledReason !== null}
                    title={handoff.disabledReason ?? `在同一 worktree 换用其他 CLI 继续（当前 ${agent.cliId}）`}
                    onSelect={() => { setHandoffId(agent.id); setHandoffCli(handoff.targets[0]!); setHandoffReason(''); }}
                  >
                    <Repeat2 size={13} /> 切换 CLI 接力
                  </DropdownMenuItem>
                )}
                {!agent.remoteTaskId && entry.canRevive && (
                  <DropdownMenuItem disabled={busyOrReadOnly || agent.lastOutcomeUnknown} onSelect={() => { setRevivingId(agent.id); setReviveText(''); }}>
                    <RotateCcw size={13} /> Message to revive
                  </DropdownMenuItem>
                )}
                {!agent.remoteTaskId && entry.canSyncLandKill && swarmMember && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" disabled={busyOrReadOnly || Boolean(detail?.readOnly)} onSelect={() => setConfirmKill(swarmMember.id)}>
                      <Skull size={13} /> Kill Swarm member
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
          <span className="ws-agent-time" title={new Date(agent.updatedAt).toLocaleString()}>{time}</span>
        </div>

        {task ? <RemoteRow inline task={task} onNotify={onNotify} /> :
          <RemoteLocation id={agent.remoteTaskId ?? swarmMember?.remoteTaskId} />}
        {firstPerm && (
          <div className="ws-agent-sub">
            <ShieldAlert size={12} />
            <span><b>{firstPerm.summary}</b> · {firstPerm.reason}</span>
          </div>
        )}
        {morePerms.map((req) => (
          <div key={req.id} className="ws-agent-sub">
            <ShieldAlert size={12} />
            <span><b>{req.summary}</b> · {req.reason}</span>
            <span className="swarm-spacer" />
            <button type="button" className="ws-act-btn is-approve" disabled={busyOrReadOnly} onClick={() => void handlePermission(agent, req.id, true)}><Check size={11} /> 允许</button>
            <button type="button" className="ws-act-btn is-deny" disabled={busyOrReadOnly} onClick={() => void handlePermission(agent, req.id, false)}><X size={11} /> 拒绝</button>
          </div>
        ))}
        {!firstPerm && agent.lastOutcomeUnknown && (
          <div className="ws-agent-sub is-warn">
            <ShieldAlert size={12} />
            <span>Outcome unknown: {agent.lastError ?? 'the process ended unexpectedly'}. Check its worktree, then acknowledge.</span>
          </div>
        )}

        {isRenaming && (
          <div className="ws-agent-form">
            <input
              autoFocus
              value={renameText}
              placeholder="新名称"
              aria-label={`Rename @${agent.handle}`}
              onChange={(e) => setRenameText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRenameSubmit(agent);
                if (e.key === 'Escape') setRenamingId(null);
              }}
            />
            <button type="button" className="ws-act-btn is-primary" disabled={readOnly || !renameText.trim() || busy !== null} onClick={() => void handleRenameSubmit(agent)}>保存</button>
            <button type="button" className="ws-act-btn" onClick={() => setRenamingId(null)}>取消</button>
          </div>
        )}
        {isReviving && (
          <div className="ws-agent-form">
            <input
              autoFocus
              value={reviveText}
              placeholder={`Message @${agent.handle} to revive it…`}
              aria-label={`Revive @${agent.handle}`}
              onChange={(e) => setReviveText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleReviveSubmit(agent);
                if (e.key === 'Escape') setRevivingId(null);
              }}
            />
            <button type="button" className="ws-act-btn is-primary" disabled={readOnly || !reviveText.trim() || busy !== null} onClick={() => void handleReviveSubmit(agent)}>发送</button>
            <button type="button" className="ws-act-btn" onClick={() => setRevivingId(null)}>取消</button>
          </div>
        )}
        {isHandingOff && handoff && (
          <div className="ws-agent-form is-handoff">
            <span className="ws-handoff-from" title="当前 CLI">{agent.cliId} →</span>
            <SelectBox
              autoFocus
              value={handoffCli}
              aria-label={`@${agent.handle} 的目标 CLI`}
              onChange={(e) => setHandoffCli(e.target.value)}
            >
              {handoff.targets.map((cli) => <option key={cli} value={cli}>{cli}</option>)}
            </SelectBox>
            <input
              value={handoffReason}
              maxLength={4000}
              placeholder="接力说明（可选）"
              aria-label={`@${agent.handle} 的接力说明`}
              onChange={(e) => setHandoffReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleHandoffSubmit(agent);
                if (e.key === 'Escape') setHandoffId(null);
              }}
            />
            <button
              type="button"
              className="ws-act-btn is-primary"
              disabled={readOnly || !handoffCli || busy !== null || handoff.disabledReason !== null}
              title={handoff.disabledReason ?? '停止旧 CLI 并在同一 worktree 启动新 CLI'}
              onClick={() => void handleHandoffSubmit(agent)}
            >
              {busy === `handoff:${agent.id}` ? '切换中…' : '确认切换'}
            </button>
            <button type="button" className="ws-act-btn" onClick={() => setHandoffId(null)}>取消</button>
          </div>
        )}
        {killArmed && swarmMember && (
          <div className="ws-agent-form is-danger">
            <span>Kill @{swarmMember.name}? A worktree with uncommitted changes is kept.</span>
            <span className="swarm-spacer" />
            <button type="button" className="ws-act-btn is-deny" disabled={busy !== null || readOnly || Boolean(detail?.readOnly)} onClick={() => void actSwarm(swarmMember, 'kill')}>
              <Skull size={11} /> Kill
            </button>
            <button type="button" className="ws-act-btn" onClick={() => setConfirmKill(null)}>取消</button>
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="ws-agents">
      <label className="ws-search is-wide">
        <Search size={14} />
        <input value={query} aria-label="搜索代理" placeholder="搜索代理…" onChange={(e) => setQuery(e.target.value)} />
        {query && <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={12} /></button>}
      </label>

      {agents.some(record) && history.toggle}
      {groups.length === 0 && (
        <div className="ws-empty">
          <p>{query ? '没有匹配的代理' : '还没有代理'}</p>
          {!query && <small>Agents appear here when the orchestrator delegates a task.</small>}
        </div>
      )}

      {groups.map((group) => {
        const isCollapsed = collapsed[group.tier] ?? group.defaultCollapsed;
        const entries = group.tier === 'idle' ? filterEntriesByTimeRange(group.entries, idleRange, now) : group.entries;
        return (
          <section key={group.tier} className={`ws-agent-group is-${group.tier}`}>
            <div className="ws-group-head is-agents">
              <button
                type="button"
                className="ws-group-toggle"
                aria-expanded={!isCollapsed}
                onClick={() => setCollapsed((prev) => ({ ...prev, [group.tier]: !isCollapsed }))}
              >
                {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                {group.tier === 'working' && <WorkstreamAgentDot tier="working" />}
                <span className="ws-group-label">{group.label}</span>
                <span className="ws-group-count">{entries.length}</span>
              </button>
              {group.tier === 'idle' && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button type="button" className="ws-range-btn" aria-label={`Idle agents updated within: ${AGENT_TIME_RANGE_LABELS[idleRange]}`}>
                      <Clock size={13} />
                      <span>{AGENT_TIME_RANGE_LABELS[idleRange]}</span>
                      <ChevronDown size={12} />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="ws-row-menu">
                    {AGENT_TIME_RANGES.map((range) => (
                      <DropdownMenuItem key={range} onSelect={() => setIdleRange(range)}>
                        <span className="ws-menu-check">{range === idleRange ? <Check size={13} /> : null}</span>
                        {range === 'all' ? '全部时间' : `Last ${AGENT_TIME_RANGE_LABELS[range]}`}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
            {!isCollapsed && (
              entries.length > 0
                ? <ul className="ws-agent-list">{entries.map(renderRow)}</ul>
                : <div className="ws-group-empty">No idle agents in the last {AGENT_TIME_RANGE_LABELS[idleRange]}</div>
            )}
          </section>
        );
      })}
    </div>
  );
}
export function SwarmMembers({
  detail,
  onOpenMember,
  onNotify,
  workstreamContext,
}: {
  detail?: SwarmDetail | null;
  onOpenMember?: (memberId: string) => void;
  onNotify?: (message: string) => void;
  workstreamContext?: WorkstreamMembersContext | null;
}) {
  if (workstreamContext) {
    return <WorkstreamUnifiedMembers ws={workstreamContext} detail={detail} onOpenMember={onOpenMember} onNotify={onNotify} />;
  }
  if (!detail) return <div className="swarm-empty">正在加载成员…</div>;
  return <S2SwarmMembers detail={detail} onOpenMember={onOpenMember} onNotify={onNotify} />;
}

function S2SwarmMembers({
  detail,
  onOpenMember,
  onNotify,
}: {
  detail: SwarmDetail;
  onOpenMember?: (memberId: string) => void;
  onNotify?: (message: string) => void;
}) {
  const { session, members, posts } = detail;
  const [query, setQuery] = useState('');
  const [retiredOpen, setRetiredOpen] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmKill, setConfirmKill] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  const team = useMemo(() => teamMembers(members).filter((m) => !q || m.name.includes(q) || m.cliId.includes(q)), [members, q]);
  const tasks = useRemoteTasks();
  const history = useAgentHistory();
  const remote = (m: SwarmMemberView) => tasks.find(task => task.taskId === m.remoteTaskId);
  const record = (m: SwarmMemberView) => {
    const task = remote(m);
    if (m.remoteTaskId) return !task || finished(task) ? historyKey(m.remoteTaskId) : undefined;
    if (m.state === 'killed' && !m.worktreePath) return JSON.stringify([session.id, m.id]);
  };
  const live = team.filter(m => {
    const key = record(m);
    if (m.remoteTaskId && !remote(m)) return history.state(historyKey(m.remoteTaskId)) !== 'deleted';
    return !key || history.state(key) === 'shown';
  });
  const retired = team.filter(m => {
    const key = record(m);
    return key && (!m.remoteTaskId || remote(m)) && history.state(key) !== 'shown' && history.visible(key);
  });
  const coordinatorPost = latestPostBy(posts, COORDINATOR);
  const showCoordinator = !q || COORDINATOR.includes(q);

  const act = async (member: SwarmMemberView, action: 'kill') => {
    const key = `${member.id}:${action}`;
    setBusy(key);
    try {
      const res = await getSwarmTransport().memberAction({ swarmId: session.id, name: member.name, action });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      onNotify?.(`@${member.name} 已结束`);
    } finally {
      setBusy(null);
      setConfirmKill(null);
    }
  };

  const respondGrant = async (member: SwarmMemberView, requestId: string, allow: boolean) => {
    if (detail.readOnly) return;
    setBusy(`grant:${requestId}`);
    try {
      const res = await getSwarmTransport().respondGrant({ swarmId: session.id, memberId: member.id, requestId, allow });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      onNotify?.(allow ? `已批准 @${member.name} 的权限请求` : `已拒绝 @${member.name} 的权限请求`);
      void swarmClient.refresh(session.id);
    } finally {
      setBusy(null);
    }
  };

  const row = (member: SwarmMemberView) => {
    const activity = memberActivity(member);
    const task = remote(member);
    const key = record(member);
    const latest = latestPostBy(posts, member.name);
    const retiredRow = member.state === 'killed';
    const memberBadge = memberTierBadge(member);
    const grants = retiredRow ? [] : (member.grantRequests ?? []);
    return (
      <li key={member.id} className={`swarm-member${retiredRow ? ' is-retired' : ''}`}>
        <button type="button" className="swarm-member-open" onClick={() => onOpenMember?.(member.id)} title={`打开 @${member.name} 的会话`}>
          <SwarmAvatar name={member.name} size={36} activity={activity} retired={retiredRow} />
        </button>
        <div className="swarm-member-main">
          <div className="swarm-member-head">
            <button type="button" className="swarm-member-name" onClick={() => onOpenMember?.(member.id)}>@{member.name}</button>
            <span className="swarm-member-role" title={member.cwd}>{workspaceSummary(member)}</span>
            <span className="swarm-spacer" />
            <span className="swarm-member-model swarm-tnum">{member.cliId}{member.model ? ` · ${member.model}` : ''}{latest ? ` · #${latest.seq}` : ''}</span>
          </div>
          {task ? <RemoteRow inline task={task} onNotify={onNotify} /> : <RemoteLocation id={member.remoteTaskId} />}
          {key && (!member.remoteTaskId || task) && <DropdownMenu>
            <DropdownMenuTrigger asChild><button type="button" aria-label="历史操作"><MoreHorizontal size={14} /></button></DropdownMenuTrigger>
            <DropdownMenuContent><HistoryActions id={key} history={history} /></DropdownMenuContent>
          </DropdownMenu>}
          <p className="swarm-member-last">{latest ? postHeadline(latest.text) : postHeadline(member.brief)}</p>
          {!retiredRow && !member.remoteTaskId && (
            <div className="swarm-member-foot">
              <span className={`swarm-state is-${activity}`}><i />{ACTIVITY_LABELS[activity]}</span>
              {memberBadge && (
                <span className={`swarm-chip${memberBadge.autonomous ? ' is-auto' : ''}`} title={memberBadge.title} data-tier={memberBadge.tier}>
                  {memberBadge.label}
                </span>
              )}
              {member.lastOutcomeUnknown && <span className="swarm-chip is-warn" title={member.lastError ?? ''}>结果未知</span>}
              {member.pendingWakes > 0 && <span className="swarm-chip">待投递 {member.pendingWakes}</span>}
              <span className="swarm-spacer" />
              <button type="button" className="swarm-mini-btn" onClick={() => onOpenMember?.(member.id)} title="右侧打开会话"><PanelRightOpen size={12} /></button>
              <button
                type="button"
                className={`swarm-mini-btn is-danger${confirmKill === member.id ? ' is-armed' : ''}`}
                disabled={busy !== null || detail.readOnly}
                onClick={() => (confirmKill === member.id ? void act(member, 'kill') : setConfirmKill(member.id))}
                onBlur={() => setConfirmKill((c) => (c === member.id ? null : c))}
                title="结束成员；有未合并改动时保留其分支"
              >
                <Skull size={12} /> {confirmKill === member.id ? '确认 kill' : 'kill'}
              </button>
            </div>
          )}
          {grants.length > 0 && (
            <div className="ws-mem-perm-box">
              {grants.map((req) => (
                <div key={req.id} className="ws-mem-perm-item">
                  <div className="ws-mem-perm-text">
                    <ShieldAlert size={12} />
                    <span><b>{req.summary}</b> · {req.reason}</span>
                  </div>
                  <div className="ws-mem-perm-actions">
                    <button type="button" className="swarm-mini-btn is-approve" disabled={busy !== null || detail.readOnly} onClick={() => void respondGrant(member, req.id, true)}>
                      <Check size={11} /> 批准
                    </button>
                    <button type="button" className="swarm-mini-btn is-danger" disabled={busy !== null || detail.readOnly} onClick={() => void respondGrant(member, req.id, false)}>
                      <X size={11} /> 拒绝
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </li>
    );
  };

  return (
    <div className="swarm-members">
      <label className="swarm-search">
        <Search size={13} />
        <input value={query} placeholder="搜索成员" onChange={(e) => setQuery(e.target.value)} />
      </label>
      {team.some(record) && history.toggle}
      <ul className="swarm-member-list">
        {showCoordinator && (
          <li className="swarm-member is-coordinator">
            <SwarmAvatar name={COORDINATOR} size={36} />
            <div className="swarm-member-main">
              <div className="swarm-member-head">
                <span className="swarm-member-name">@coordinator</span>
                <span className="swarm-member-role">协调者 · 主对话</span>
                <span className="swarm-spacer" />
                {coordinatorPost && <span className="swarm-member-model swarm-tnum">#{coordinatorPost.seq}</span>}
              </div>
              <p className="swarm-member-last">{coordinatorPost ? postHeadline(coordinatorPost.text) : '在中间主对话里与你协作'}</p>
            </div>
          </li>
        )}
        {live.map(row)}
      </ul>
      {retired.length > 0 && (
        <section className="swarm-retired">
          <button type="button" className="swarm-retired-head" aria-expanded={retiredOpen} onClick={() => setRetiredOpen((v) => !v)}>
            <span>已退场 · RETIRED</span><span className="swarm-muted">{retired.length}</span>
            <span className="swarm-spacer" />
            {retiredOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          {retiredOpen && <ul className="swarm-member-list">{retired.map(row)}</ul>}
        </section>
      )}
      {live.length === 0 && retired.length === 0 && !showCoordinator && <div className="swarm-empty">没有匹配的成员。</div>}
    </div>
  );
}
