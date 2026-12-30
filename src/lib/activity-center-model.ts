import type {
  AgentPaneStatus,
  AgentSessionInfo,
  AgentSessionQuestion,
  AskUserQueueItem,
  ForgeAlert,
  ForgeLinks,
  GitDeliveryApprovalView,
  GitDeliverySnapshot,
  WorkerTimelineItem,
  WorkerTimelineSnapshot,
  WorkerTimelineTurn,
  WorkstreamAgentView,
  WorkstreamAttention,
  WorkstreamSnapshot,
} from '../types';
import { approvalCardModel } from './agent-permissions';
import { agentDisplayName, agentStatusLabel } from './agent-status-view';
import { STOPPING_STUCK_MS, gitApprovalTitle, integrationControls, pendingKindLabel, pendingSteps } from './git-delivery-ui-model';

/**
 * The global activity center: every desktop conversation, terminal agent pane and Workstream
 * sub-agent across projects, reduced to one row each and sorted into what needs the person, what
 * failed, what runs and what finished.
 */

export type ActivityGroup = 'needs' | 'error' | 'running' | 'done';
export type ActivityFilter = 'all' | 'pending' | 'running' | 'done';

export const ACTIVITY_GROUPS: readonly ActivityGroup[] = ['needs', 'error', 'running', 'done'];
export const ACTIVITY_GROUP_LABELS: Record<ActivityGroup, string> = {
  needs: '需要你处理',
  error: '运行异常',
  running: '运行中',
  done: '已完成',
};
export const ACTIVITY_FILTERS: ReadonlyArray<{ id: ActivityFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'pending', label: '待处理' },
  { id: 'running', label: '运行中' },
  { id: 'done', label: '已完成' },
];
const FILTER_GROUPS: Record<ActivityFilter, readonly ActivityGroup[]> = {
  all: ACTIVITY_GROUPS,
  pending: ['needs', 'error'],
  running: ['running'],
  done: ['done'],
};
export const filterShows = (filter: ActivityFilter, group: ActivityGroup) => FILTER_GROUPS[filter].includes(group);
/** Finished rows older than this drop out of the list. */
export const DONE_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
export const DONE_LIMIT = 30;
export const ALL_PROJECTS = '*';

type ApprovalItem = Extract<WorkerTimelineItem, { kind: 'approval' }>;
type AgentPermissionRequest = WorkstreamAgentView['pendingPermissions'][number];

export type ActivityTarget =
  | {
      kind: 'session';
      sessionId: string;
      cwd: string;
      provider: string;
      title: string;
      workstreamId: string | null;
      orchestrator: boolean;
    }
  | { kind: 'pane'; ptyId: string }
  | { kind: 'pull-request'; repo: string; number: number }
  | { kind: 'workstream-agent'; workstreamId: string; agentId: string }
  | { kind: 'orchestrator'; workstreamId: string }
  | { kind: 'git-delivery'; workstreamId: string | null; swarmId: string | null; repoRootPath: string | null };

export type ActivityDetail =
  | { kind: 'approval'; sessionId: string; approval: ApprovalItem; more: number; queue: ApprovalItem[] }
  | {
      kind: 'agent-permission'; workstreamId: string; agentId: string; request: AgentPermissionRequest;
      more: number; queue: AgentPermissionRequest[]; readOnly: boolean;
    }
  | { kind: 'auto-review'; sessionId: string; denial: NonNullable<AgentSessionInfo['autoReviewDenial']> }
  | { kind: 'question'; sessionId: string; requestId: string; questions: AgentSessionQuestion[]; more: number }
  | { kind: 'ask-user'; ask: AskUserQueueItem; readOnly: boolean; askedByHandle?: string | null }
  /** A decision of the whole Workstream: its objective, a team blueprint, or a finished result to merge. */
  | { kind: 'attention'; attention: WorkstreamAttention; workstreamId: string; readOnly: boolean }
  | { kind: 'terminal'; status: AgentPaneStatus }
  | { kind: 'pull-request'; repo: string; number: number; alert: ForgeAlert }
  | { kind: 'outcome-unknown' }
  | { kind: 'queue-paused'; queued: number }
  | { kind: 'error'; message: string | null }
  | { kind: 'running'; current: string | null }
  | { kind: 'done'; summary: string | null; interrupted: boolean }
  | { kind: 'git-delivery'; issue: GitDeliveryIssueKind; message: string; operationId: string | null; conflictFiles: string[]; scopeLabel: string }
  | {
      kind: 'git-approval'; approval: GitDeliveryApprovalView; scopeLabel: string; readOnly: boolean;
      /** Where the person's answer goes (a nested Swarm's request is answered in its Workstream's queue either way). */
      scope: { kind: 'workstream' | 'swarm'; id: string };
    };

export interface ActivityItem {
  /** Stable for the agent / pane / question, whatever state it moves through. */
  id: string;
  group: ActivityGroup;
  statusLabel: string;
  title: string;
  projectKey: string;
  projectLabel: string;
  agentLabel: string;
  /** CLI id for the row icon. */
  cliId: string | null;
  /** When the current state began (epoch ms). */
  at: number;
  cwd: string | null;
  branch: string | null;
  /** The Workstream the row belongs to; its project filter also lists the row. */
  workstreamId: string | null;
  workstreamTitle: string | null;
  detail: ActivityDetail;
  target: ActivityTarget;
  /** Changes whenever the state changes; a dismissal only hides the signature it saw. */
  signature: string;
}

export interface ActivityTerminalInput {
  ptyId: string;
  title: string;
  cliId: string | null;
  cwd: string | null;
  status: AgentPaneStatus;
}

export interface ActivityInputs {
  sessions: readonly AgentSessionInfo[];
  timeline: (sessionId: string) => WorkerTimelineSnapshot | null;
  terminals: readonly ActivityTerminalInput[];
  /** Workstream snapshots whose details (agents, asks) are loaded, one per Workstream. */
  workstreams: readonly WorkstreamSnapshot[];
  /** The main snapshot: every Workstream and its summary counts. */
  index: WorkstreamSnapshot | null;
  /** Renderer-observed run boundaries for sessions without a loaded timeline. */
  sessionMarks?: (sessionId: string) => { startedAt?: number; finishedAt?: number } | undefined;
  /** Project folder that owns a working directory (worktrees map to their project). */
  projectOf?: (cwd: string) => string;
  /** Managed Git delivery snapshots of Workstreams and stand-alone Swarms. */
  gitDelivery?: readonly GitDeliveryActivityInput[];
  /** Pull requests linked to conversations and Workstreams. */
  pullRequests?: ForgeLinks;
  now: number;
}

export interface ActivityBuild {
  items: ActivityItem[];
  /** Things waiting on the person in Workstreams whose details are not loaded yet. */
  unloadedNeeds: number;
}

export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const projectKeyOf = (path: string) => path.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const parseTime = (iso: string | null | undefined, fallback: number) => {
  const value = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(value) ? value : fallback;
};

function pendingSessionApprovals(timeline: WorkerTimelineSnapshot | null): ApprovalItem[] {
  const pending: ApprovalItem[] = [];
  for (const turn of timeline?.turns ?? []) {
    for (const item of turn.items) {
      if (item.kind === 'approval' && item.status === 'pending') pending.push(item);
    }
  }
  return pending;
}

function lastAssistantText(turn: WorkerTimelineTurn): string | null {
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const item = turn.items[i];
    if (item.kind === 'message' && item.role === 'assistant' && item.text.trim()) return clip(item.text, 240);
  }
  return null;
}

/** One line for what a running turn does right now. */
export function describeTimelineItem(item: WorkerTimelineItem): string | null {
  switch (item.kind) {
    case 'command': return `执行命令 ${clip(item.command, 60)}`;
    case 'file_change': return `修改 ${item.activityFileCount ?? item.files.length} 个文件`;
    case 'tool_call': return `调用工具 ${item.tool}`;
    case 'approval': return `请求授权 ${clip(item.input || item.tool, 60)}`;
    case 'reasoning': return '思考中';
    case 'plan': return '更新计划';
    case 'message': return item.role === 'assistant' ? '正在回复' : null;
    default: return null;
  }
}

function currentActivity(turn: WorkerTimelineTurn | null): string | null {
  if (!turn) return null;
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const line = describeTimelineItem(turn.items[i]);
    if (line) return line;
  }
  return turn.prompt ? `开始处理：${clip(turn.prompt, 60)}` : null;
}

function resolveProject(cwd: string | null, inputs: ActivityInputs): { key: string; label: string } {
  if (!cwd) return { key: 'unknown', label: '未知项目' };
  const root = inputs.projectOf?.(cwd) ?? cwd;
  return { key: projectKeyOf(root), label: folderName(root) };
}

function sessionItem(session: AgentSessionInfo, inputs: ActivityInputs): ActivityItem | null {
  if (session.status === 'closed' || session.handoff) return null;
  const timeline = inputs.timeline(session.id);
  const turns = timeline?.turns ?? [];
  const lastTurn = turns.at(-1) ?? null;
  const activeTurn = lastTurn?.status === 'running' ? lastTurn : null;
  const orchestrator = session.sessionRole === 'orchestrator' && Boolean(session.workstreamId);
  const ws = session.workstreamId ? inputs.index?.workstreams.find((item) => item.id === session.workstreamId) ?? null : null;
  const project = orchestrator
    ? { key: `ws:${session.workstreamId}`, label: ws?.title ?? 'Workstream' }
    : resolveProject(session.cwd, inputs);
  const agentLabel = agentDisplayName(session.provider);
  const marks = inputs.sessionMarks?.(session.id);
  const base = {
    id: `session:${session.id}`,
    title: orchestrator ? 'Orchestrator' : session.title || folderName(session.cwd),
    projectKey: project.key,
    projectLabel: project.label,
    agentLabel,
    cliId: session.provider,
    cwd: session.cwd,
    branch: null,
    workstreamId: session.workstreamId ?? null,
    workstreamTitle: ws?.title ?? null,
    target: {
      kind: 'session' as const,
      sessionId: session.id,
      cwd: session.cwd,
      provider: session.provider,
      title: session.title,
      workstreamId: session.workstreamId ?? null,
      orchestrator,
    },
  };
  const fallbackAt = activeTurn?.startedAt ?? lastTurn?.startedAt ?? marks?.startedAt ?? session.createdAt;

  const approvals = pendingSessionApprovals(timeline);
  if (approvals.length) {
    const approval = approvals[0];
    return {
      ...base, group: 'needs', statusLabel: '等待授权', at: approval.startedAt ?? fallbackAt,
      detail: { kind: 'approval', sessionId: session.id, approval, more: approvals.length - 1, queue: approvals },
      signature: `approval:${approval.approvalId}`,
    };
  }
  if (session.pendingQuestions.length) {
    const [entry] = session.pendingQuestions;
    return {
      ...base, group: 'needs', statusLabel: '等待回答', at: fallbackAt,
      detail: { kind: 'question', sessionId: session.id, requestId: entry.requestId, questions: entry.questions, more: session.pendingQuestions.length - 1 },
      signature: `question:${session.pendingQuestions.map((entry) => entry.requestId).join(',')}`,
    };
  }
  if (session.autoReviewDenial?.approvable) {
    return {
      ...base, group: 'needs', statusLabel: '代审拒绝', at: fallbackAt,
      detail: { kind: 'auto-review', sessionId: session.id, denial: session.autoReviewDenial },
      signature: `auto-review:${session.autoReviewDenial.id}`,
    };
  }
  if (session.queuePaused && session.queued?.length) {
    return {
      ...base, group: 'needs', statusLabel: '队列已暂停', at: lastTurn?.completedAt ?? fallbackAt,
      detail: { kind: 'queue-paused', queued: session.queued.length },
      signature: `queue-paused:${session.queued[0].id}`,
    };
  }
  if (session.status === 'failed') {
    const at = lastTurn?.completedAt ?? marks?.finishedAt ?? fallbackAt;
    return {
      ...base, group: 'error', statusLabel: '运行失败', at,
      detail: { kind: 'error', message: session.error ?? lastTurn?.error ?? null },
      signature: `failed:${at}:${session.error ?? ''}`,
    };
  }
  if (session.status === 'running' || session.status === 'starting' || activeTurn) {
    return {
      ...base, group: 'running', statusLabel: session.status === 'starting' && !activeTurn ? '启动中' : '运行中',
      at: activeTurn?.startedAt ?? marks?.startedAt ?? inputs.now,
      detail: { kind: 'running', current: currentActivity(activeTurn) },
      signature: `running:${activeTurn?.key ?? ''}`,
    };
  }
  if (lastTurn?.status === 'failed') {
    const at = lastTurn.completedAt ?? lastTurn.startedAt;
    return {
      ...base, group: 'error', statusLabel: '本轮失败', at,
      detail: { kind: 'error', message: lastTurn.error },
      signature: `turn-failed:${lastTurn.key}`,
    };
  }
  if (lastTurn) {
    const interrupted = lastTurn.status === 'interrupted';
    return {
      ...base, group: 'done', statusLabel: interrupted ? '已中断' : '已完成', at: lastTurn.completedAt ?? lastTurn.startedAt,
      detail: { kind: 'done', summary: lastAssistantText(lastTurn), interrupted },
      signature: `done:${lastTurn.key}`,
    };
  }
  if (!timeline && marks?.finishedAt) {
    return {
      ...base, group: 'done', statusLabel: '已完成', at: marks.finishedAt,
      detail: { kind: 'done', summary: null, interrupted: false },
      signature: `done:${marks.finishedAt}`,
    };
  }
  return null;
}

function terminalItem(input: ActivityTerminalInput, inputs: ActivityInputs): ActivityItem | null {
  const { status } = input;
  if (status.state === 'idle') return null;
  const group: ActivityGroup = status.state === 'waiting' ? 'needs'
    : status.state === 'error' ? 'error'
      : status.state === 'working' ? 'running' : 'done';
  const project = resolveProject(input.cwd, inputs);
  const message = [status.toolName, status.message].filter(Boolean).join(' · ') || null;
  return {
    id: `pane:${input.ptyId}`,
    group,
    statusLabel: agentStatusLabel(status),
    title: input.title,
    projectKey: project.key,
    projectLabel: project.label,
    agentLabel: `${agentDisplayName(status.agentId ?? input.cliId)} · 终端`,
    cliId: status.agentId ?? input.cliId,
    at: status.stateStartedAt,
    cwd: input.cwd,
    branch: null,
    workstreamId: null,
    workstreamTitle: null,
    detail: group === 'done' ? { kind: 'done', summary: status.message ?? null, interrupted: false }
      : group === 'error' ? { kind: 'error', message }
        : { kind: 'terminal', status },
    target: { kind: 'pane', ptyId: input.ptyId },
    signature: `${status.state}:${status.waitKind ?? ''}:${status.stateStartedAt}`,
  };
}

function workstreamItems(snapshot: WorkstreamSnapshot, inputs: ActivityInputs): ActivityItem[] {
  const wsId = snapshot.activeWorkstreamId;
  const ws = snapshot.workstreams.find((item) => item.id === wsId);
  if (!wsId || !ws || ws.status === 'archived') return [];
  const readOnly = snapshot.readOnly;
  const items: ActivityItem[] = [];
  const agentsById = new Map(snapshot.agents.map((agent) => [agent.id, agent]));
  for (const agent of snapshot.agents) {
    if (agent.workstreamId !== wsId || agent.archived || agent.role === 'orchestrator') continue;
    const repo = ws.repos.find((item) => item.repoId === agent.repoId);
    const root = repo?.rootPath ?? agent.cwd;
    const project = root ? resolveProject(root, inputs) : { key: `ws:${wsId}`, label: ws.title };
    const updatedAt = parseTime(agent.updatedAt, inputs.now);
    const base = {
      id: `ws-agent:${wsId}:${agent.id}`,
      title: agent.title || `@${agent.handle}`,
      projectKey: project.key,
      projectLabel: project.label,
      agentLabel: `${agentDisplayName(agent.cliId)} · @${agent.handle}`,
      cliId: agent.cliId,
      cwd: agent.worktreePath ?? agent.cwd,
      branch: agent.branch,
      workstreamId: wsId,
      workstreamTitle: ws.title,
      target: { kind: 'workstream-agent' as const, workstreamId: wsId, agentId: agent.id },
    };
    if (agent.pendingPermissions.length) {
      const request = agent.pendingPermissions[0];
      items.push({
        ...base, group: 'needs', statusLabel: '等待授权', at: parseTime(request.at, updatedAt),
        detail: { kind: 'agent-permission', workstreamId: wsId, agentId: agent.id, request, more: agent.pendingPermissions.length - 1, queue: agent.pendingPermissions, readOnly },
        signature: `permission:${request.id}`,
      });
    } else if (agent.lastOutcomeUnknown) {
      items.push({
        ...base, group: 'needs', statusLabel: '结果未知', at: updatedAt,
        detail: { kind: 'outcome-unknown' }, signature: `unknown:${agent.updatedAt}`,
      });
    } else if (agent.pausedByPerson || agent.status === 'running' || agent.status === 'pending') {
      items.push({
        ...base, group: 'running', statusLabel: agent.pausedByPerson ? '已暂停' : agent.status === 'pending' ? '排队中' : '运行中', at: updatedAt,
        detail: { kind: 'running', current: agent.lastTurnText ? clip(agent.lastTurnText, 120) : null },
        signature: `running:${agent.turnCount}`,
      });
    } else if (agent.lastError) {
      items.push({
        ...base, group: 'error', statusLabel: '运行失败', at: updatedAt,
        detail: { kind: 'error', message: agent.lastError }, signature: `error:${agent.updatedAt}`,
      });
    } else if (agent.turnCount > 0) {
      items.push({
        ...base, group: 'done', statusLabel: '已完成', at: updatedAt,
        detail: { kind: 'done', summary: agent.lastTurnText ? clip(agent.lastTurnText, 240) : null, interrupted: false },
        signature: `done:${agent.turnCount}:${agent.updatedAt}`,
      });
    }
  }
  for (const ask of snapshot.askUserQueue) {
    if (ask.workstreamId !== wsId || ask.status !== 'pending') continue;
    const first = ask.questions[0];
    const asker = agentsById.get(ask.askedByAgentId);
    items.push({
      id: `ws-ask:${wsId}:${ask.id}`,
      group: 'needs',
      statusLabel: '等待拍板',
      title: first ? clip(first.header || first.question, 60) : '待你拍板的问题',
      projectKey: `ws:${wsId}`,
      projectLabel: ws.title,
      agentLabel: asker ? `${agentDisplayName(asker.cliId)} · @${asker.handle}` : 'Orchestrator',
      cliId: asker?.cliId ?? null,
      at: parseTime(ask.createdAt, inputs.now),
      cwd: null,
      branch: null,
      workstreamId: wsId,
      workstreamTitle: ws.title,
      detail: { kind: 'ask-user', ask, readOnly, askedByHandle: asker && asker.role !== 'orchestrator' ? asker.handle : null },
      target: { kind: 'orchestrator', workstreamId: wsId },
      signature: `ask:${ask.id}`,
    });
  }
  return items;
}

export const ATTENTION_LABELS: Record<WorkstreamAttention['kind'], string> = {
  'objective-draft': '等你同意目标', 'objective-review': '等你验收', 'objective-paused': '目标已暂停', plan: '等你批准蓝图', deliver: '可以合入',
};

/** From the index summaries, so a Workstream need not be loaded for its decisions to show. */
function attentionItems(inputs: ActivityInputs): ActivityItem[] {
  return (inputs.index?.workstreams ?? []).flatMap((ws) => (ws.status === 'archived' ? [] : (inputs.index?.summaries[ws.id]?.attention ?? []).map((attention): ActivityItem => ({
    id: `ws-attention:${ws.id}:${attention.kind}${attention.swarmId ? `:${attention.swarmId}` : ''}`,
    group: 'needs', statusLabel: ATTENTION_LABELS[attention.kind], title: clip(attention.text, 60) || ws.title,
    projectKey: `ws:${ws.id}`, projectLabel: ws.title, agentLabel: 'Orchestrator', cliId: null,
    at: parseTime(attention.at, inputs.now), cwd: null, branch: null, workstreamId: ws.id, workstreamTitle: ws.title,
    detail: { kind: 'attention', attention, workstreamId: ws.id, readOnly: inputs.index?.summaries[ws.id]?.readOnly ?? false },
    target: { kind: 'orchestrator', workstreamId: ws.id }, signature: attention.id,
  }))));
}

/** Linked pull requests with news the person has not dealt with; one row each, however many conversations share it. */
function pullRequestItems(inputs: ActivityInputs): ActivityItem[] {
  const rows = new Map<string, ActivityItem>();
  for (const [owner, link] of Object.entries(inputs.pullRequests ?? {})) {
    const { repo, number, alert, pullRequest } = link;
    const id = `pull-request:${repo.toLowerCase()}#${number}`;
    if (!alert || rows.has(id)) continue;
    const ownerId = owner.slice(owner.indexOf(':') + 1);
    const session = owner.startsWith('session:') ? inputs.sessions.find((item) => item.id === ownerId) : undefined;
    const workstreamId = owner.startsWith('workstream:') ? ownerId : session?.workstreamId ?? null;
    const ws = inputs.index?.workstreams.find((item) => item.id === workstreamId) ?? null;
    const project = session ? resolveProject(session.cwd, inputs) : { key: `ws:${ownerId}`, label: ws?.title ?? repo };
    rows.set(id, {
      id, group: 'needs', statusLabel: alert.checks.length ? '检查失败' : '有新的评审意见', title: pullRequest?.title ?? `${repo}#${number}`,
      projectKey: project.key, projectLabel: project.label, agentLabel: `PR #${number}`, cliId: null, at: alert.at,
      cwd: session?.cwd ?? null, branch: pullRequest?.headBranch ?? null, workstreamId, workstreamTitle: ws?.title ?? null,
      detail: { kind: 'pull-request', repo, number, alert }, target: { kind: 'pull-request', repo, number }, signature: `alert:${alert.at}`,
    });
  }
  return [...rows.values()];
}

export function buildActivityItems(inputs: ActivityInputs): ActivityBuild {
  const items: ActivityItem[] = [];
  for (const session of inputs.sessions) {
    const item = sessionItem(session, inputs);
    if (item) items.push(item);
  }
  for (const terminal of inputs.terminals) {
    const item = terminalItem(terminal, inputs);
    if (item) items.push(item);
  }
  const loaded = new Set<string>();
  for (const snapshot of inputs.workstreams) {
    if (!snapshot.activeWorkstreamId || loaded.has(snapshot.activeWorkstreamId)) continue;
    loaded.add(snapshot.activeWorkstreamId);
    items.push(...workstreamItems(snapshot, inputs));
  }
  items.push(...attentionItems(inputs));
  items.push(...pullRequestItems(inputs));
  const gitIds = new Set<string>();
  for (const delivery of inputs.gitDelivery ?? []) {
    for (const item of gitDeliveryItems(delivery, inputs.now, inputs.projectOf)) {
      // A nested Swarm shares its Workstream's record: the same operation is listed once.
      if (gitIds.has(item.id)) continue;
      gitIds.add(item.id);
      items.push(item);
    }
  }
  let unloadedNeeds = 0;
  for (const ws of inputs.index?.workstreams ?? []) {
    if (ws.status === 'archived' || loaded.has(ws.id)) continue;
    const summary = inputs.index?.summaries[ws.id];
    if (summary) unloadedNeeds += summary.waitingOnYou + summary.pendingAsks;
  }
  const doneCutoff = inputs.now - DONE_MAX_AGE_MS;
  return { items: items.filter((item) => item.group !== 'done' || item.at >= doneCutoff), unloadedNeeds };
}

// ---- Managed Git delivery (ADR D7.1) ----

export type GitDeliveryScopeRef =
  | { kind: 'workstream'; workstreamId: string; title: string }
  | { kind: 'swarm'; swarmId: string; title: string; workstreamId: string | null };

export interface GitDeliveryActivityInput {
  scope: GitDeliveryScopeRef;
  snapshot: GitDeliverySnapshot;
  /** Repository the delivery works in, for the project filter and the jump target. */
  repoRootPath: string | null;
}

export type GitDeliveryIssueKind =
  | 'conflict'
  | 'integrating'
  | 'stopping'
  | 'stop_unconfirmed'
  | 'unknown_outcome'
  | 'stuck_pending'
  | 'auth_failed'
  | 'setup_trust'
  | 'recovery_failed'
  | 'committed'
  | 'pushed'
  | 'other';

const GIT_ISSUE_LABELS: Record<GitDeliveryIssueKind, string> = {
  conflict: '解决冲突中',
  integrating: '整合进行中',
  stopping: '正在停止',
  stop_unconfirmed: '停止未确认',
  unknown_outcome: '结果未知',
  stuck_pending: '待定操作卡住',
  auth_failed: '认证失效',
  setup_trust: '缺少初始化信任',
  recovery_failed: '恢复失败',
  committed: '已提交',
  pushed: '已推送',
  other: 'Git 交付异常',
};

const gitIssueKind = (kind: string): GitDeliveryIssueKind =>
  kind === 'auth_failed' || kind === 'setup_trust' || kind === 'recovery_failed' ? kind : 'other';

/**
 * Rows for managed Git delivery. Normal commits and pushes stay quiet; a conflict being resolved or a
 * live integration writer runs; only what needs the person (unconfirmed stop, unknown outcome, a stuck
 * write-ahead step, auth / trust / recovery problems) waits. Rows are keyed by operation ID (else
 * scope + issue) so refreshes never duplicate them and a resolved issue disappears with its cause.
 */
export function gitDeliveryItems(input: GitDeliveryActivityInput, now: number, projectOf?: (cwd: string) => string): ActivityItem[] {
  const { scope, snapshot } = input;
  const record = snapshot.integration;
  const scopeId = scope.kind === 'workstream' ? `ws:${scope.workstreamId}` : `swarm:${scope.swarmId}`;
  const scopeKey = record ? `integration:${record.id}` : scopeId;
  const workstreamId = scope.workstreamId;
  const project = input.repoRootPath
    ? (() => { const root = projectOf?.(input.repoRootPath) ?? input.repoRootPath; return { key: projectKeyOf(root), label: folderName(root) }; })()
    : { key: workstreamId ? `ws:${workstreamId}` : scopeId, label: scope.title };
  const target: ActivityTarget = {
    kind: 'git-delivery', workstreamId, swarmId: scope.kind === 'swarm' ? scope.swarmId : null, repoRootPath: input.repoRootPath,
  };
  const byId = new Map<string, ActivityItem>();
  const add = (o: { id: string; group: ActivityGroup; issue: GitDeliveryIssueKind; title: string; message: string; operationId: string | null; at: number; branch?: string | null; conflictFiles?: string[] }) => {
    if (byId.has(o.id)) return;
    byId.set(o.id, {
      id: o.id,
      group: o.group,
      statusLabel: GIT_ISSUE_LABELS[o.issue],
      title: o.title,
      projectKey: project.key,
      projectLabel: project.label,
      agentLabel: `Git 交付 · ${scope.title}`,
      cliId: null,
      at: o.at,
      cwd: input.repoRootPath,
      branch: o.branch ?? null,
      workstreamId,
      workstreamTitle: scope.kind === 'workstream' ? scope.title : null,
      detail: { kind: 'git-delivery', issue: o.issue, message: o.message, operationId: o.operationId, conflictFiles: o.conflictFiles ?? [], scopeLabel: scope.title },
      target,
      signature: `${o.issue}:${o.operationId ?? ''}`,
    });
  };

  // ASK approvals: one row per request id, so a nested Swarm's request listed by both scopes shows once.
  for (const approval of snapshot.approvals ?? []) {
    const id = `git-approval:${approval.id}`;
    if (byId.has(id)) continue;
    byId.set(id, {
      id,
      group: 'needs',
      statusLabel: '等待 Git 审批',
      title: gitApprovalTitle(approval),
      projectKey: project.key,
      projectLabel: project.label,
      agentLabel: `@${approval.actorLabel} · ${approval.tool}`,
      cliId: approval.driver?.cliId ?? null,
      at: parseTime(approval.requestedAt, now),
      cwd: approval.worktreePath ?? input.repoRootPath,
      branch: approval.branch,
      workstreamId,
      workstreamTitle: scope.kind === 'workstream' ? scope.title : null,
      detail: {
        kind: 'git-approval', approval, scopeLabel: scope.title, readOnly: snapshot.readOnly,
        scope: scope.kind === 'workstream' ? { kind: 'workstream', id: scope.workstreamId } : { kind: 'swarm', id: scope.swarmId },
      },
      target,
      signature: `git-approval:${approval.id}`,
    });
  }

  // Host-reported problems first: for the same operation they say more than a generic paused / stuck row.
  for (const issue of snapshot.issues ?? []) {
    const kind = gitIssueKind(issue.kind);
    const op = issue.operationId ?? null;
    add({
      id: op ? `git-op:${op}` : `git:${scopeKey}:${kind}:${issue.agentId ?? issue.memberId ?? ''}`,
      group: kind === 'other' ? 'error' : 'needs', issue: kind, operationId: op, at: parseTime(issue.at, now),
      title: GIT_ISSUE_LABELS[kind], message: issue.message,
    });
  }

  if (record) {
    const controls = integrationControls(snapshot);
    const title = `整合 ${record.integrationBranch} → ${record.targetRef.replace(/^refs\/heads\//, '')}`;
    const updated = parseTime(record.updatedAt, now);
    const op = record.pendingAction?.operationId ?? null;
    if (controls?.state === 'stop_unconfirmed') {
      const stuck = snapshot.integrationWritersLive || now - updated >= STOPPING_STUCK_MS;
      add({
        id: `git:${scopeKey}:stopping`, group: stuck ? 'needs' : 'running', issue: stuck ? 'stop_unconfirmed' : 'stopping', title, operationId: null, at: updated,
        branch: record.integrationBranch,
        message: stuck ? '接管已暂停整合，但仍有写入者没有确认退出。确认残留进程已结束后在 Worktrees 里重试停止。' : '正在等待写入者和 Git 进程确认退出。',
      });
    } else if (controls?.state === 'unknown_outcome') {
      add({
        id: op ? `git-op:${op}` : `git:${scopeKey}:unknown`, group: 'needs', issue: 'unknown_outcome', title, operationId: op, at: updated,
        branch: record.integrationBranch,
        message: '上一步 Git 操作的结果无法确认，整合已暂停。请在 Worktrees 里重新核对或人工丢弃后再恢复。',
      });
    } else if (!record.paused && !record.takenOverByPerson && record.conflictFiles.length) {
      add({
        id: `git:${scopeKey}:active`, group: 'running', issue: 'conflict', title, operationId: op, at: updated, branch: record.integrationBranch,
        conflictFiles: record.conflictFiles, message: `正在整合树中解决 ${record.conflictFiles.length} 个冲突文件。`,
      });
    } else if (!record.paused && snapshot.integrationWritersLive) {
      add({
        id: `git:${scopeKey}:active`, group: 'running', issue: 'integrating', title, operationId: op, at: updated, branch: record.integrationBranch,
        message: '临时整合 Agent 正在整合树中工作。',
      });
    }
  }

  for (const step of pendingSteps(snapshot, now)) {
    if (!step.stuck) continue;
    const at = now - step.ageMs;
    add({
      id: `git-op:${step.action.operationId}`, group: 'needs', issue: 'stuck_pending', operationId: step.action.operationId, at,
      branch: step.action.branch ?? null,
      title: `${step.actorLabel} 的${pendingKindLabel(step.action.kind)}未完成`,
      message: `${pendingKindLabel(step.action.kind)}已等待 ${formatDuration(step.ageMs)} 仍未核实。请在 Worktrees 里「重新核对」，确认无误后再「人工丢弃」。`,
    });
  }

  // Finished managed steps are quiet records: never a needs / error row.
  for (const entry of snapshot.recentActivity ?? []) {
    const actor = entry.agentId ?? entry.memberId ?? '';
    const kind = entry.kind === 'push' ? 'pushed' : 'committed';
    const where = entry.kind === 'push' ? (entry.destinationRef ?? entry.branch ?? '').replace(/^refs\/heads\//, '') : entry.branch ?? '';
    add({
      id: `git-done:${scopeId}:${entry.kind}:${actor}:${entry.oid}`, group: 'done', issue: kind, operationId: null, at: parseTime(entry.at, now),
      branch: entry.branch, title: `@${entry.label} ${GIT_ISSUE_LABELS[kind]} ${entry.oid.slice(0, 7)}`,
      message: `受管${entry.kind === 'push' ? '推送' : '提交'}已完成${where ? `（${where}）` : ''}。`,
    });
  }
  return [...byId.values()];
}
// ---- Dismissal, filters, grouping ----

export const dismissKey = (item: Pick<ActivityItem, 'id' | 'signature'>) => `${item.id}|${item.signature}`;
/** Only settled rows can be cleared, and what nothing waits for: a result the person does not want to merge now, news about a pull request. */
export const isDismissible = (item: Pick<ActivityItem, 'group'> & { detail?: ActivityDetail }) => item.group === 'error' || item.group === 'done'
  || item.detail?.kind === 'pull-request' || (item.detail?.kind === 'attention' && item.detail.attention.kind === 'deliver');

export interface ActivityView {
  filter: ActivityFilter;
  project: string;
  dismissed: ReadonlySet<string>;
}

export function visibleItems(items: readonly ActivityItem[], dismissed: ReadonlySet<string>): ActivityItem[] {
  return items.filter((item) => !(isDismissible(item) && dismissed.has(dismissKey(item))));
}

export interface ActivityCounts { all: number; pending: number; needs: number; error: number; running: number; done: number }

export function activityCounts(items: readonly ActivityItem[]): ActivityCounts {
  const counts: ActivityCounts = { all: 0, pending: 0, needs: 0, error: 0, running: 0, done: 0 };
  for (const item of items) {
    if (item.group === 'done' && counts.done >= DONE_LIMIT) continue;
    counts[item.group]++;
    counts.all++;
  }
  counts.pending = counts.needs + counts.error;
  return counts;
}

export interface ActivityProjectOption { key: string; label: string; count: number }

const WS_PREFIX = 'ws:';

/** A project option shows its folder's rows; a Workstream option also shows its sub-agents in their repos. */
export function matchesProject(item: ActivityItem, project: string): boolean {
  if (project === ALL_PROJECTS || item.projectKey === project) return true;
  return project.startsWith(WS_PREFIX) && item.workstreamId === project.slice(WS_PREFIX.length);
}

export function projectOptions(items: readonly ActivityItem[]): ActivityProjectOption[] {
  const byKey = new Map<string, ActivityProjectOption>();
  const add = (key: string, label: string) => {
    const option = byKey.get(key);
    if (option) option.count++;
    else byKey.set(key, { key, label, count: 1 });
  };
  for (const item of items) {
    add(item.projectKey, item.projectLabel);
    const wsKey = item.workstreamId ? WS_PREFIX + item.workstreamId : null;
    if (wsKey && wsKey !== item.projectKey) add(wsKey, item.workstreamTitle ?? 'Workstream');
  }
  const options = [...byKey.values()];
  // Same folder name in two places: show enough of the key to tell them apart.
  const labels = new Map<string, number>();
  for (const option of options) labels.set(option.label, (labels.get(option.label) ?? 0) + 1);
  for (const option of options) {
    if ((labels.get(option.label) ?? 0) > 1 && !option.key.startsWith(WS_PREFIX)) {
      const parts = option.key.split('/').filter(Boolean);
      option.label = parts.slice(-2).join('/') || option.label;
    }
  }
  return options.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'));
}

export interface ActivitySection { group: ActivityGroup; label: string; items: ActivityItem[]; total: number }

/** The sections a filter shows, newest first in each; the finished list keeps its most recent rows. */
export function groupActivity(items: readonly ActivityItem[], view: Pick<ActivityView, 'filter' | 'project'>): ActivitySection[] {
  const shown = items.filter((item) => matchesProject(item, view.project));
  return FILTER_GROUPS[view.filter].map((group) => {
    const all = shown.filter((item) => item.group === group).sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
    const capped = group === 'done' ? all.slice(0, DONE_LIMIT) : all;
    return { group, label: ACTIVITY_GROUP_LABELS[group], items: capped, total: capped.length };
  });
}

/** Row ids in display order, skipping collapsed sections. */
export function displayOrder(sections: readonly ActivitySection[], collapsed: ReadonlySet<ActivityGroup>): string[] {
  return sections.flatMap((section) => (collapsed.has(section.group) ? [] : section.items.map((item) => item.id)));
}

/** Keyboard move through the visible rows; stops at either end. */
export function moveSelection(order: readonly string[], current: string | null, step: number): string | null {
  if (!order.length) return null;
  const index = current ? order.indexOf(current) : -1;
  if (index < 0) return step >= 0 ? order[0] : order[order.length - 1];
  return order[Math.max(0, Math.min(order.length - 1, index + step))];
}

/**
 * Keeps the selection on the same row as the list changes. When the row leaves, the selection
 * moves to the row that followed it (or the one before, at the end), so the person keeps their place.
 */
export function reconcileSelection(prevOrder: readonly string[], nextOrder: readonly string[], current: string | null): string | null {
  if (!nextOrder.length) return null;
  if (current && nextOrder.includes(current)) return current;
  const index = current ? prevOrder.indexOf(current) : -1;
  if (index >= 0) {
    const next = new Set(nextOrder);
    for (let i = index + 1; i < prevOrder.length; i++) if (next.has(prevOrder[i])) return prevOrder[i];
    for (let i = index - 1; i >= 0; i--) if (next.has(prevOrder[i])) return prevOrder[i];
  }
  return nextOrder[0];
}

/**
 * After the person answered a request: stay while the same row still waits on them (another
 * approval of the same agent), otherwise go to the next row that needs them.
 */
export function selectionAfterResolve(
  items: readonly ActivityItem[],
  order: readonly string[],
  resolved: { id: string; signature: string },
): { id: string | null; settled: boolean } {
  const byId = new Map(items.map((item) => [item.id, item]));
  const current = byId.get(resolved.id);
  if (current && current.signature === resolved.signature) return { id: resolved.id, settled: false };
  if (current?.group === 'needs') return { id: resolved.id, settled: true };
  const start = order.indexOf(resolved.id);
  const needs = (id: string) => byId.get(id)?.group === 'needs' && id !== resolved.id;
  for (let i = start + 1; i < order.length; i++) if (needs(order[i])) return { id: order[i], settled: true };
  const first = order.find(needs);
  return { id: first ?? (current ? resolved.id : null), settled: true };
}

// ---- Time and activity log ----

export function formatRelativeTime(at: number, now: number): string {
  const diff = now - at;
  if (!Number.isFinite(diff) || diff < 60_000) return '刚刚';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  const date = new Date(at);
  return `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, '0')}`;
}

export function formatClock(at: number, now: number): string {
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  return sameDay ? time : `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, '0')} ${time}`;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${String(s % 60).padStart(2, '0')} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

export type ActivityEventTone = 'info' | 'ok' | 'wait' | 'error';
export interface ActivityEvent { at: number; text: string; tone: ActivityEventTone }

const APPROVAL_EVENT: Record<ApprovalItem['status'], { text: string; tone: ActivityEventTone }> = {
  pending: { text: '请求授权', tone: 'wait' },
  approved: { text: '授权已允许', tone: 'ok' },
  denied: { text: '授权已拒绝', tone: 'error' },
  expired: { text: '授权已过期', tone: 'info' },
};

/** The latest things a conversation did, newest first. */
export function timelineEvents(timeline: WorkerTimelineSnapshot | null, limit = 8): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  for (const turn of (timeline?.turns ?? []).slice(-2)) {
    events.push({
      at: turn.startedAt,
      text: turn.origin === 'system' ? '系统唤醒，开始新一轮' : turn.prompt ? `开始处理：${clip(turn.prompt, 36)}` : '开始新一轮',
      tone: 'info',
    });
    for (const item of turn.items) {
      const at = item.completedAt ?? item.startedAt ?? turn.startedAt;
      if (item.kind === 'command') {
        events.push({ at: item.startedAt ?? at, text: `执行命令 ${clip(item.command, 40)}`, tone: item.status === 'failed' ? 'error' : 'info' });
      } else if (item.kind === 'file_change') {
        events.push({ at, text: `修改 ${item.activityFileCount ?? item.files.length} 个文件`, tone: 'info' });
      } else if (item.kind === 'approval') {
        const event = APPROVAL_EVENT[item.status];
        events.push({ at: item.status === 'pending' ? item.startedAt ?? at : at, text: `${event.text}：${clip(item.input || item.tool, 32)}`, tone: event.tone });
      } else if (item.kind === 'tool_call') {
        events.push({ at, text: `调用工具 ${item.tool}`, tone: item.status === 'failed' ? 'error' : 'info' });
      } else if (item.kind === 'notice' && item.level === 'error') {
        events.push({ at, text: clip(item.text, 48), tone: 'error' });
      }
    }
    if (turn.completedAt !== null) {
      const tone: ActivityEventTone = turn.status === 'failed' ? 'error' : turn.status === 'completed' ? 'ok' : 'info';
      const text = turn.status === 'failed' ? `本轮失败${turn.error ? `：${clip(turn.error, 40)}` : ''}`
        : turn.status === 'interrupted' ? '本轮已中断' : '本轮已完成';
      events.push({ at: turn.completedAt, text, tone });
    }
  }
  return events.sort((a, b) => b.at - a.at).slice(0, limit);
}

export function workstreamAgentEvents(agent: WorkstreamAgentView, now: number, limit = 8): ActivityEvent[] {
  const events: ActivityEvent[] = agent.pendingPermissions.map((request) => ({
    at: parseTime(request.at, now), text: `请求授权：${clip(request.summary, 32)}`, tone: 'wait' as const,
  }));
  if (agent.lastError) events.push({ at: parseTime(agent.updatedAt, now), text: `出错：${clip(agent.lastError, 40)}`, tone: 'error' });
  else events.push({ at: parseTime(agent.updatedAt, now), text: agent.turnCount ? `已完成 ${agent.turnCount} 轮` : '最近更新', tone: 'info' });
  events.push({ at: parseTime(agent.createdAt, now), text: agent.worktreePath ? '已创建工作树' : '已创建', tone: 'info' });
  return events.sort((a, b) => b.at - a.at).slice(0, limit);
}

export interface TerminalStateEntry { at: number; state: AgentPaneStatus['state']; label: string }

/** Appends a pane's state change to its short history; unchanged states are ignored. */
export function recordTerminalState(history: readonly TerminalStateEntry[], status: AgentPaneStatus, limit = 12): readonly TerminalStateEntry[] {
  const last = history.at(-1);
  const label = agentStatusLabel(status);
  if (last && last.state === status.state && last.label === label) return history;
  return [...history, { at: status.stateStartedAt, state: status.state, label }].slice(-limit);
}

export function terminalEvents(history: readonly TerminalStateEntry[], limit = 8): ActivityEvent[] {
  return history
    .map((entry): ActivityEvent => ({
      at: entry.at,
      text: entry.label,
      tone: entry.state === 'error' ? 'error' : entry.state === 'waiting' ? 'wait' : entry.state === 'done' ? 'ok' : 'info',
    }))
    .sort((a, b) => b.at - a.at)
    .slice(0, limit);
}

export interface ActivityBadge {
  /** What waits on the person (the number shown); failures are a dot, not part of the count. */
  count: number;
  tone: 'needs' | 'error' | 'running' | 'idle';
  errors: number;
}

/** Sidebar badge: the number counts only what waits on the person, Workstreams not loaded yet included. */
export function activityBadge(counts: ActivityCounts, unloadedNeeds: number): ActivityBadge {
  const needs = counts.needs + unloadedNeeds;
  if (needs > 0) return { count: needs, tone: 'needs', errors: counts.error };
  if (counts.error > 0) return { count: 0, tone: 'error', errors: counts.error };
  if (counts.running > 0) return { count: 0, tone: 'running', errors: 0 };
  return { count: 0, tone: 'idle', errors: 0 };
}

// ---- Search, "new" markers, risk, notifications ----

/** Case-insensitive match on what a row shows; every space-separated word must match. */
export function matchesQuery(item: ActivityItem, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [item.title, item.projectLabel, item.agentLabel, item.statusLabel, item.branch, item.workstreamTitle, item.cwd]
    .filter(Boolean).join('\n').toLowerCase();
  return words.every((word) => hay.includes(word));
}

/** A row changed after the person last looked at the center (running rows only start, they are not news). */
export function isNewSince(item: Pick<ActivityItem, 'group' | 'at'>, seenAt: number): boolean {
  return item.group !== 'running' && item.at > seenAt;
}

/** Allowing this request needs a second, deliberate confirmation. */
export function isHighRiskApproval(item: ActivityItem): boolean {
  if (item.detail.kind !== 'approval') return false;
  const card = approvalCardModel(item.detail.approval);
  return card.sandboxBypass || card.personOnly;
}

/** Requests the center can allow or deny in place. */
export const isDecidable = (item: ActivityItem): boolean =>
  item.detail.kind === 'approval'
  || (item.detail.kind === 'agent-permission' && !item.detail.readOnly)
  || (item.detail.kind === 'git-approval' && !item.detail.readOnly);

/** Rows worth a system notification: new requests the center can act on (terminal panes notify on their own). */
export function attentionKeys(items: readonly ActivityItem[]): Map<string, ActivityItem> {
  const keys = new Map<string, ActivityItem>();
  for (const item of items) {
    if (item.group === 'needs' && item.detail.kind !== 'terminal') keys.set(dismissKey(item), item);
  }
  return keys;
}

/** One notification for the requests that just arrived. */
export function attentionNotice(fresh: readonly ActivityItem[]): { title: string; body: string; itemId: string } | null {
  const [first] = fresh;
  if (!first) return null;
  if (fresh.length === 1) {
    return { title: `${first.agentLabel} ${first.statusLabel}`, body: `${first.title} · ${first.projectLabel}`, itemId: first.id };
  }
  const names = fresh.slice(0, 3).map((item) => item.title).join('、');
  return { title: `${fresh.length} 项新的待处理`, body: fresh.length > 3 ? `${names} 等` : names, itemId: first.id };
}
