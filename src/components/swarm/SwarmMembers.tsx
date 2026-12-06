import { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  GitMerge,
  ListTodo,
  PanelRightOpen,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Skull,
  Square,
  X,
} from 'lucide-react';
import type { SwarmDetail } from '../../lib/swarm-client';
import { getSwarmTransport } from '../../lib/swarm-transport';
import { ACTIVITY_LABELS, COORDINATOR, latestPostBy, memberActivity, postHeadline, teamMembers } from '../../lib/swarm-view-model';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { groupUnifiedMembers, type UnifiedMemberEntry } from '../../lib/workstream-panel-model';
import type { SwarmMemberView, WorkstreamAgentView } from '../../types';
import { SwarmAvatar } from './SwarmAvatar';

export interface WorkstreamMembersContext {
  workstreamId: string;
  agents: readonly WorkstreamAgentView[];
  readOnly: boolean;
  onOpenWorkstreamAgent: (agent: WorkstreamAgentView) => void;
  onOpenTask?: (taskId: string) => void;
}

function folder(path: string | null): string {
  if (!path) return '';
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts.at(-1) ?? path;
}

const POLICY_LABELS = { 'read-only': '只读', 'workspace-write': '工作区可写', 'full-auto': '自动' } as const;
const ROLE_LABELS: Record<WorkstreamAgentView['role'], string> = {
  orchestrator: '总控协调者',
  'task-agent': '独立任务 Agent',
  'swarm-member': '嵌套 Swarm 成员',
  'blind-reviewer': '出口盲审',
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
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ archived: true });
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmKill, setConfirmKill] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [revivingId, setRevivingId] = useState<string | null>(null);
  const [reviveText, setReviveText] = useState('');

  const groups = useMemo(
    () => groupUnifiedMembers(ws.agents, detail?.members ?? [], query),
    [ws.agents, detail?.members, query],
  );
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

  const actSwarm = async (member: SwarmMemberView, action: 'sync' | 'land' | 'kill') => {
    if (!detail || readOnly || detail.readOnly) return;
    const key = `${member.id}:${action}`;
    setBusy(key);
    try {
      const res = await getSwarmTransport().memberAction({ swarmId: detail.session.id, name: member.name, action });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      const result = res.result as { status?: string; landed?: boolean; noChanges?: boolean; message?: string };
      if (action === 'sync') onNotify?.(result.status === 'conflict' ? `@${member.name} 同步有冲突，已交回作者处理` : `@${member.name} 已同步（${result.status ?? 'ok'}）`);
      else if (action === 'land') onNotify?.(result.landed ? `@${member.name} 已落盘到集成分支` : result.message ?? (result.noChanges ? '没有可落盘的改动' : '未落盘'));
      else onNotify?.(`@${member.name} 已结束`);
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

  const renderCard = (entry: UnifiedMemberEntry) => {
    const { agent, swarmMember, tier } = entry;
    const archived = Boolean(agent.archived);
    const activity = archived ? 'retired' : tier === 'waiting_on_you' ? 'attention' : tier === 'working' ? 'working' : 'waiting';
    const isRenaming = renamingId === agent.id;
    const isReviving = revivingId === agent.id;

    return (
      <li key={agent.id} className={`swarm-member${archived ? ' is-retired' : ''}${agent.role === 'orchestrator' ? ' is-coordinator' : ''}`}>
        <button type="button" className="swarm-member-open" onClick={() => openEntry(entry)} title={`打开 @${agent.handle} 的会话`}>
          <SwarmAvatar name={agent.role === 'orchestrator' ? COORDINATOR : agent.handle} size={36} activity={activity} retired={archived} />
        </button>
        <div className="swarm-member-main">
          <div className="swarm-member-head">
            <button type="button" className="swarm-member-name" onClick={() => openEntry(entry)}>@{agent.handle}</button>
            <span className="swarm-member-role" title={agent.title}>{agent.title} · {ROLE_LABELS[agent.role]}</span>
            <span className="swarm-spacer" />
            <span className="swarm-member-model swarm-tnum">{agent.cliId}{agent.model ? ` · ${agent.model}` : ''}</span>
          </div>

          <p className="swarm-member-last" title={agent.cwd}>
            {agent.lastTurnText ? postHeadline(agent.lastTurnText) : agentWorkspaceSummary(agent)}
          </p>

          {/* In-card permission approvals (waitingOn: 'permission') */}
          {!archived && agent.pendingPermissions.length > 0 && (
            <div className="ws-mem-perm-box">
              {agent.pendingPermissions.map((req) => (
                <div key={req.id} className="ws-mem-perm-item">
                  <div className="ws-mem-perm-text">
                    <ShieldAlert size={12} />
                    <span><b>{req.summary}</b> · {req.reason}</span>
                  </div>
                  <div className="ws-mem-perm-actions">
                    <button
                      type="button"
                      className="swarm-mini-btn is-approve"
                      disabled={readOnly || busy !== null}
                      onClick={() => void handlePermission(agent, req.id, true)}
                    >
                      <Check size={11} /> 批准
                    </button>
                    <button
                      type="button"
                      className="swarm-mini-btn is-danger"
                      disabled={readOnly || busy !== null}
                      onClick={() => void handlePermission(agent, req.id, false)}
                    >
                      <X size={11} /> 拒绝
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* I4 unknown outcome alert & person ack */}
          {agent.lastOutcomeUnknown && (
            <div className="ws-mem-unknown">
              <span>结果未知：{agent.lastError ?? '进程异常结束'}</span>
              <button
                type="button"
                className="swarm-mini-btn"
                disabled={readOnly || busy !== null}
                onClick={() => void handleAckUnknown(agent)}
              >
                确认并继续
              </button>
            </div>
          )}

          {/* Inline rename form */}
          {isRenaming && (
            <div className="ws-mem-inline-form">
              <input
                value={renameText}
                placeholder="输入新名称"
                onChange={(e) => setRenameText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleRenameSubmit(agent);
                  if (e.key === 'Escape') setRenamingId(null);
                }}
              />
              <button type="button" className="swarm-mini-btn" disabled={readOnly || !renameText.trim() || busy !== null} onClick={() => void handleRenameSubmit(agent)}>保存</button>
              <button type="button" className="swarm-mini-btn" onClick={() => setRenamingId(null)}>取消</button>
            </div>
          )}

          {/* Archived computer-kept revive form */}
          {isReviving && (
            <div className="ws-mem-inline-form">
              <input
                value={reviveText}
                placeholder={`发消息复活 @${agent.handle}…`}
                onChange={(e) => setReviveText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleReviveSubmit(agent);
                  if (e.key === 'Escape') setRevivingId(null);
                }}
              />
              <button type="button" className="swarm-mini-btn" disabled={readOnly || !reviveText.trim() || busy !== null} onClick={() => void handleReviveSubmit(agent)}>复活发送</button>
              <button type="button" className="swarm-mini-btn" onClick={() => setRevivingId(null)}>取消</button>
            </div>
          )}

          <div className="swarm-member-foot">
            <span className={`swarm-state is-${activity}`}>
              <i />
              {archived
                ? (agent.archived === 'computer-kept' ? '已归档（可复活）' : '已归档（工作区已删）')
                : tier === 'waiting_on_you'
                  ? '待你处理'
                  : tier === 'working'
                    ? (agent.status === 'pending' ? '排队中' : '运行中')
                    : '空闲'}
            </span>
            {agent.taskId && (
              <button type="button" className="swarm-chip ws-board-ref-btn" onClick={() => ws.onOpenTask?.(agent.taskId!)}>
                <ListTodo size={10} /> {agent.taskId}
              </button>
            )}
            {swarmMember?.policy && (
              <span className={`swarm-chip${swarmMember.policy === 'full-auto' ? ' is-auto' : ''}`}>{POLICY_LABELS[swarmMember.policy]}</span>
            )}
            {agent.readOnly && <span className="swarm-chip">只读</span>}
            {swarmMember && swarmMember.pendingConflicts.length > 0 && (
              <span className="swarm-chip is-warn" title={swarmMember.pendingConflicts.join('\n')}>冲突 {swarmMember.pendingConflicts.length}</span>
            )}
            {agent.pendingMessageCount > 0 && <span className="swarm-chip">待投递 {agent.pendingMessageCount}</span>}
            <span className="swarm-spacer" />

            <button type="button" className="swarm-mini-btn" onClick={() => openEntry(entry)} title="右侧打开会话">
              <PanelRightOpen size={12} />
            </button>

            {entry.canRename && (
              <button
                type="button"
                className="swarm-mini-btn"
                disabled={readOnly || busy !== null}
                title="重命名（设置 renamedByUser，Orchestrator 不可覆盖）"
                onClick={() => {
                  setRenamingId(isRenaming ? null : agent.id);
                  setRenameText(agent.title);
                }}
              >
                <Pencil size={11} />
              </button>
            )}

            {entry.canInterrupt && (
              <button
                type="button"
                className="swarm-mini-btn is-danger"
                disabled={readOnly || busy !== null}
                title="软中断当前回合（保留会话与 worktree）"
                onClick={() => void handleInterrupt(agent)}
              >
                <Square size={10} /> 中断
              </button>
            )}

            {entry.canRevive && (
              <button
                type="button"
                className="swarm-mini-btn"
                disabled={readOnly || busy !== null || agent.lastOutcomeUnknown}
                title={agent.lastOutcomeUnknown ? '请先确认未知结果后再复活' : '发送消息原地复活该独立 Agent'}
                onClick={() => {
                  setRevivingId(isReviving ? null : agent.id);
                  setReviveText('');
                }}
              >
                <RotateCcw size={11} /> 发消息复活
              </button>
            )}

            {entry.canSyncLandKill && swarmMember && (
              <>
                {!swarmMember.readOnly && (
                  <>
                    <button type="button" className="swarm-mini-btn" disabled={busy !== null || swarmMember.state === 'working' || readOnly || Boolean(detail?.readOnly)} onClick={() => void actSwarm(swarmMember, 'sync')} title="同步到最新集成头">
                      <RefreshCw size={11} className={busy === `${swarmMember.id}:sync` ? 'swarm-spin' : ''} /> sync
                    </button>
                    <button type="button" className="swarm-mini-btn" disabled={busy !== null || swarmMember.state === 'working' || readOnly || Boolean(detail?.readOnly)} onClick={() => void actSwarm(swarmMember, 'land')} title="落盘到集成分支">
                      <GitMerge size={11} /> land
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className={`swarm-mini-btn is-danger${confirmKill === swarmMember.id ? ' is-armed' : ''}`}
                  disabled={busy !== null || readOnly || Boolean(detail?.readOnly)}
                  onClick={() => (confirmKill === swarmMember.id ? void actSwarm(swarmMember, 'kill') : setConfirmKill(swarmMember.id))}
                  onBlur={() => setConfirmKill((c) => (c === swarmMember.id ? null : c))}
                  title="结束 Swarm 成员"
                >
                  <Skull size={11} /> {confirmKill === swarmMember.id ? '确认 kill' : 'kill'}
                </button>
              </>
            )}
          </div>
        </div>
      </li>
    );
  };

  return (
    <div className="swarm-members">
      <label className="swarm-search">
        <Search size={13} />
        <input value={query} placeholder="搜索成员 / 标题 / CLI / TASK-N" onChange={(e) => setQuery(e.target.value)} />
        {query && <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={12} /></button>}
      </label>

      {groups.length === 0 && <div className="swarm-empty">没有匹配的成员。</div>}

      {groups.map((group) => {
        const isCollapsed = collapsed[group.tier] ?? group.defaultCollapsed;
        return (
          <section key={group.tier} className={`ws-mem-tier is-${group.tier}`}>
            <button
              type="button"
              className="swarm-retired-head"
              aria-expanded={!isCollapsed}
              onClick={() => setCollapsed((prev) => ({ ...prev, [group.tier]: !isCollapsed }))}
            >
              <span className={`ws-ov-group-dot is-tier-${group.tier}`} aria-hidden="true" />
              <span>{group.label}</span>
              <span className="swarm-muted swarm-tnum">{group.entries.length}</span>
              <span className="swarm-spacer" />
              {isCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
            </button>
            {!isCollapsed && <ul className="swarm-member-list">{group.entries.map(renderCard)}</ul>}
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
  const live = team.filter((m) => m.state !== 'killed');
  const retired = team.filter((m) => m.state === 'killed');
  const coordinatorPost = latestPostBy(posts, COORDINATOR);
  const showCoordinator = !q || COORDINATOR.includes(q);

  const act = async (member: SwarmMemberView, action: 'sync' | 'land' | 'kill') => {
    const key = `${member.id}:${action}`;
    setBusy(key);
    try {
      const res = await getSwarmTransport().memberAction({ swarmId: session.id, name: member.name, action });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      const result = res.result as { status?: string; landed?: boolean; noChanges?: boolean; message?: string };
      if (action === 'sync') onNotify?.(result.status === 'conflict' ? `@${member.name} 同步有冲突，已交回作者处理` : `@${member.name} 已同步（${result.status ?? 'ok'}）`);
      else if (action === 'land') onNotify?.(result.landed ? `@${member.name} 已落盘到集成分支` : result.message ?? (result.noChanges ? '没有可落盘的改动' : '未落盘'));
      else onNotify?.(`@${member.name} 已结束`);
    } finally {
      setBusy(null);
      setConfirmKill(null);
    }
  };

  const row = (member: SwarmMemberView) => {
    const activity = memberActivity(member);
    const latest = latestPostBy(posts, member.name);
    const retiredRow = member.state === 'killed';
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
          <p className="swarm-member-last">{latest ? postHeadline(latest.text) : postHeadline(member.brief)}</p>
          {!retiredRow && (
            <div className="swarm-member-foot">
              <span className={`swarm-state is-${activity}`}><i />{ACTIVITY_LABELS[activity]}</span>
              {member.policy && (
                <span className={`swarm-chip${member.policy === 'full-auto' ? ' is-auto' : ''}`} title={member.policy === 'full-auto' ? '在自己的 worktree 内自动执行，无需审批；越界写、宿主负责的 Git 操作会被拒绝' : '继承自主对话的权限档位'}>
                  {POLICY_LABELS[member.policy]}
                </span>
              )}
              {member.pendingConflicts.length > 0 && <span className="swarm-chip is-warn" title={member.pendingConflicts.join('\n')}>冲突 {member.pendingConflicts.length}</span>}
              {member.lastOutcomeUnknown && <span className="swarm-chip is-warn" title={member.lastError ?? ''}>结果未知</span>}
              {member.pendingWakes > 0 && <span className="swarm-chip">待投递 {member.pendingWakes}</span>}
              <span className="swarm-spacer" />
              <button type="button" className="swarm-mini-btn" onClick={() => onOpenMember?.(member.id)} title="右侧打开会话"><PanelRightOpen size={12} /></button>
              {!member.readOnly && (
                <>
                  <button type="button" className="swarm-mini-btn" disabled={busy !== null || member.state === 'working' || detail.readOnly} onClick={() => void act(member, 'sync')} title="同步到最新集成头（内存 merge-tree 预检）">
                    <RefreshCw size={12} className={busy === `${member.id}:sync` ? 'swarm-spin' : ''} /> sync
                  </button>
                  <button type="button" className="swarm-mini-btn" disabled={busy !== null || member.state === 'working' || detail.readOnly} onClick={() => void act(member, 'land')} title="把成员快照落盘到集成分支">
                    <GitMerge size={12} /> land
                  </button>
                </>
              )}
              <button
                type="button"
                className={`swarm-mini-btn is-danger${confirmKill === member.id ? ' is-armed' : ''}`}
                disabled={busy !== null || detail.readOnly}
                onClick={() => (confirmKill === member.id ? void act(member, 'kill') : setConfirmKill(member.id))}
                onBlur={() => setConfirmKill((c) => (c === member.id ? null : c))}
                title="结束成员；有未落盘改动时保留其分支"
              >
                <Skull size={12} /> {confirmKill === member.id ? '确认 kill' : 'kill'}
              </button>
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
