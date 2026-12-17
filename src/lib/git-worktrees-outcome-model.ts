import type { GitDeliverySnapshot, GitIntegrationRecord, GitPendingAction, GitWorktreeEntry } from '../types';
import { isPathInside } from './git-panel-model';
import { integrationControls, shortRef, type IntegrationControls } from './git-delivery-ui-model';

/**
 * The Worktrees panel as an outcome view (git-workflow-2 §2.5): one row per worktree or surviving
 * branch with its unique commits, working-tree state, integration status and the agents using it,
 * plus the integration's verified-merged progress. Pure; the panel feeds Git reads in.
 */

export type SourceStatus = GitIntegrationRecord['sources'][number]['status'];

export const SOURCE_STATUS_LABELS: Record<SourceStatus, string> = {
  pending: '待整合',
  in_integration: '已进入整合树',
  merged_target: '已合入最终目标',
  pushed: '已推送',
};
export const SOURCE_STATUS_TONES: Record<SourceStatus, 'muted' | 'accent' | 'ok'> = {
  pending: 'muted',
  in_integration: 'accent',
  merged_target: 'ok',
  pushed: 'ok',
};

export const REMOVED_WORKTREE_NOTE = '工作树已移除 · 保留分支';

export interface OutcomeAgentRef {
  id: string;
  /** e.g. `@dev`. */
  label: string;
  worktreePath: string | null;
  cwd: string | null;
  branch: string | null;
}

export interface BranchCompareInfo {
  uniqueCommits: number | null;
  truncated?: boolean;
  error?: string;
}

export interface OutcomeInputs {
  worktrees: readonly GitWorktreeEntry[];
  /** Local branch names; null when unknown (then only integration sources survive without a worktree). */
  localBranches: readonly string[] | null;
  snapshot: GitDeliverySnapshot | null;
  agents: readonly OutcomeAgentRef[];
  /** Keyed by branch name. */
  compare: Readonly<Record<string, BranchCompareInfo | undefined>>;
  /** Keyed by `outcomePathKey(worktree path)`; null while unknown. */
  dirty: Readonly<Record<string, boolean | null | undefined>>;
  /** Branch unique commits are counted against (integration target, else the main worktree's branch). */
  targetBranch: string | null;
}

export interface OutcomeRow {
  key: string;
  kind: 'worktree' | 'branch';
  path: string | null;
  branch: string | null;
  head: string | null;
  isMain: boolean;
  isIntegration: boolean;
  locked: boolean;
  prunable: boolean;
  uniqueCommits: number | null;
  uniqueTruncated: boolean;
  dirty: boolean | null;
  status: SourceStatus | null;
  statusLabel: string | null;
  statusTone: 'muted' | 'accent' | 'ok' | 'warn' | null;
  /** Deduplicated agent labels using this worktree / branch. */
  agents: string[];
  removedNote: string | null;
  conflictFiles: string[];
  /** Can open a branch outcome diff (`merge-base..branch`). */
  hasOutcome: boolean;
}

export interface IntegrationProgress {
  merged: number;
  total: number;
  ratio: number;
  label: string;
  targetBranch: string;
  integrationBranch: string;
  counts: Record<SourceStatus, number>;
  conflictFiles: string[];
  controls: IntegrationControls;
}

export interface OutcomeView {
  progress: IntegrationProgress | null;
  rows: OutcomeRow[];
}

export const outcomePathKey = (path: string) => {
  const p = path.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  return /^[a-zA-Z]:/.test(path) || path.includes('\\') ? p.toLowerCase() : p;
};

/**
 * The snapshot narrowed to one repository's stuck steps: an agent / member step counts when its
 * worktree is one of this repository's worktrees, or (a push without a path) its branch is local here.
 * The integration record is narrowed by the caller (it carries its own repository root).
 */
export function pendingSnapshotForRepo(
  snapshot: GitDeliverySnapshot,
  repo: { worktreePaths: readonly string[]; localBranches: readonly string[] | null },
): GitDeliverySnapshot {
  const roots = repo.worktreePaths.map(outcomePathKey);
  const here = (action: GitPendingAction | null) => {
    if (!action) return false;
    if (action.worktreePath) {
      const key = outcomePathKey(action.worktreePath);
      return roots.some((root) => key === root || key.startsWith(`${root}/`));
    }
    return Boolean(action.branch && repo.localBranches?.includes(action.branch));
  };
  return {
    ...snapshot,
    ...(snapshot.agents ? { agents: snapshot.agents.filter((a) => here(a.pendingAction)) } : {}),
    ...(snapshot.members ? { members: snapshot.members.filter((m) => here(m.pendingAction)) } : {}),
  };
}

export function integrationProgress(snapshot: GitDeliverySnapshot | null, opts: { takeoverInFlight?: boolean } = {}): IntegrationProgress | null {
  const record = snapshot?.integration;
  if (!snapshot || !record) return null;
  const controls = integrationControls(snapshot, opts);
  if (!controls) return null;
  const counts: Record<SourceStatus, number> = { pending: 0, in_integration: 0, merged_target: 0, pushed: 0 };
  for (const source of record.sources) counts[source.status] = (counts[source.status] ?? 0) + 1;
  const total = record.sources.length;
  // Every non-pending status is written only after the engine verified it against Git.
  const merged = total - counts.pending;
  return {
    merged,
    total,
    ratio: total ? merged / total : 0,
    label: `已核实合入 ${merged} / ${total} 个源分支`,
    targetBranch: shortRef(record.targetRef),
    integrationBranch: record.integrationBranch,
    counts,
    conflictFiles: [...record.conflictFiles],
    controls,
  };
}

function agentsFor(path: string, worktrees: readonly GitWorktreeEntry[], agents: readonly OutcomeAgentRef[]): string[] {
  const labels = new Set<string>();
  for (const agent of agents) {
    const dir = agent.worktreePath ?? agent.cwd;
    if (!dir || !isPathInside(path, dir)) continue;
    // A nested worktree owns its own agents.
    const deeper = worktrees.some((w) => w.path.length > path.length && isPathInside(path, w.path) && isPathInside(w.path, dir));
    if (!deeper) labels.add(agent.label);
  }
  return [...labels];
}

export function buildOutcomeView(inputs: OutcomeInputs, opts: { takeoverInFlight?: boolean } = {}): OutcomeView {
  const record = inputs.snapshot?.integration ?? null;
  const sources = new Map((record?.sources ?? []).map((s) => [s.branch, s]));
  const rows: OutcomeRow[] = [];
  const shownBranches = new Set<string>();
  const sourceInfo = (branch: string | null) => {
    const source = branch ? sources.get(branch) : undefined;
    return source
      ? { status: source.status, statusLabel: SOURCE_STATUS_LABELS[source.status], statusTone: SOURCE_STATUS_TONES[source.status] }
      : { status: null, statusLabel: null, statusTone: null };
  };
  const compareOf = (branch: string | null, isMain: boolean) => {
    const info = branch && !isMain && branch !== inputs.targetBranch ? inputs.compare[branch] : undefined;
    return { uniqueCommits: info?.uniqueCommits ?? null, uniqueTruncated: Boolean(info?.truncated) };
  };

  for (const w of inputs.worktrees) {
    const branch = w.isBare || w.detached ? null : w.branch;
    const isIntegration = Boolean(record && branch === record.integrationBranch);
    if (branch) shownBranches.add(branch);
    const info = isIntegration
      ? { status: null, statusLabel: record!.conflictFiles.length ? '整合树 · 冲突中' : '整合树', statusTone: record!.conflictFiles.length ? 'warn' as const : 'accent' as const }
      : sourceInfo(branch);
    const agents = agentsFor(w.path, inputs.worktrees, inputs.agents);
    if (!w.prunable) {
      rows.push({
        key: `wt:${outcomePathKey(w.path)}`,
        kind: 'worktree',
        path: w.path,
        branch,
        head: w.head || null,
        isMain: w.isMainWorktree,
        isIntegration,
        locked: w.locked,
        prunable: false,
        ...compareOf(branch, w.isMainWorktree),
        dirty: inputs.dirty[outcomePathKey(w.path)] ?? null,
        ...info,
        agents,
        removedNote: null,
        conflictFiles: isIntegration ? [...record!.conflictFiles] : [],
        hasOutcome: Boolean(branch) && !w.isMainWorktree && branch !== inputs.targetBranch,
      });
      continue;
    }
    // The directory is gone; its branch outcome still matters.
    if (!branch) continue;
    rows.push(branchRow(branch, w.head || null, agents.length ? agents : branchAgents(branch, inputs.agents)));
  }

  function branchAgents(branch: string, agents: readonly OutcomeAgentRef[]): string[] {
    const labels = new Set<string>();
    for (const agent of agents) if (agent.branch === branch) labels.add(agent.label);
    const source = sources.get(branch);
    if (source && !labels.size && source.label) labels.add(source.label.startsWith('@') ? source.label : `@${source.label}`);
    return [...labels];
  }

  function branchRow(branch: string, head: string | null, agents: string[]): OutcomeRow {
    shownBranches.add(branch);
    return {
      key: `br:${branch}`,
      kind: 'branch',
      path: null,
      branch,
      head: head ?? sources.get(branch)?.expectedCommitOid ?? null,
      isMain: false,
      isIntegration: false,
      locked: false,
      prunable: true,
      ...compareOf(branch, false),
      dirty: null,
      ...sourceInfo(branch),
      agents,
      removedNote: REMOVED_WORKTREE_NOTE,
      conflictFiles: [],
      hasOutcome: true,
    };
  }

  const local = inputs.localBranches ? new Set(inputs.localBranches) : null;
  const candidates = [
    ...(record?.sources.map((s) => s.branch) ?? []),
    ...inputs.agents.map((a) => a.branch).filter((b): b is string => Boolean(b)),
  ];
  for (const branch of candidates) {
    if (shownBranches.has(branch)) continue;
    const isSource = sources.has(branch);
    // A scope agent's branch survives only when Git still has it; a source is always listed.
    if (!isSource && (!local || !local.has(branch))) continue;
    rows.push(branchRow(branch, null, branchAgents(branch, inputs.agents)));
  }

  return { progress: integrationProgress(inputs.snapshot, opts), rows };
}

/** Row text for unique commits: `3 个独有提交`, `无独有提交`, or null while unknown. */
export function uniqueCommitsLabel(row: Pick<OutcomeRow, 'uniqueCommits' | 'uniqueTruncated'>): string | null {
  if (row.uniqueCommits === null) return null;
  if (row.uniqueCommits === 0) return '无独有提交';
  return `${row.uniqueCommits}${row.uniqueTruncated ? '+' : ''} 个独有提交`;
}

export function dirtyLabel(row: Pick<OutcomeRow, 'dirty' | 'kind'>): string | null {
  if (row.kind === 'branch') return null;
  return row.dirty === null ? null : row.dirty ? '有未提交修改' : '工作区干净';
}

// ---- Which Workstream / Swarm the Worktrees panel shows delivery for ----

export interface DeliveryScopeView {
  scope: { kind: 'workstream'; id: string } | { kind: 'swarm'; id: string };
  label: string;
  agents: OutcomeAgentRef[];
}

interface ScopeAgentInput {
  id: string;
  workstreamId: string;
  role: string;
  handle: string;
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  archived?: string;
}
interface ScopeMemberInput { id: string; name: string; cwd: string; worktreePath: string | null; branch: string | null; state: string }

/**
 * An Activity Center jump (`focus`) wins; otherwise the active Workstream when Workstreams are on, or the
 * Swarm the middle conversation coordinates when they are off. Null when nothing manages delivery here.
 */
export function deliveryScopeFor(input: {
  workstreamsEnabled: boolean;
  workstreams: ReadonlyArray<{ id: string; title: string }>;
  activeWorkstreamId: string | null;
  agents: readonly ScopeAgentInput[];
  swarms: ReadonlyArray<{ id: string; title: string; coordinatorSessionId: string | null; phase: string }>;
  swarmMembers: Readonly<Record<string, readonly ScopeMemberInput[] | undefined>>;
  activeSessionId: string | null;
  focus: DeliveryScopeView['scope'] | null;
}): DeliveryScopeView | null {
  const forWorkstream = (id: string): DeliveryScopeView | null => {
    const ws = input.workstreams.find((w) => w.id === id);
    if (!ws) return null;
    const agents = input.agents
      .filter((a) => a.workstreamId === id && a.role !== 'orchestrator' && !a.archived)
      .map((a) => ({ id: a.id, label: `@${a.handle}`, worktreePath: a.worktreePath, cwd: a.cwd, branch: a.branch }));
    return { scope: { kind: 'workstream', id }, label: ws.title, agents };
  };
  const forSwarm = (id: string): DeliveryScopeView | null => {
    const swarm = input.swarms.find((s) => s.id === id);
    if (!swarm) return null;
    const agents = (input.swarmMembers[id] ?? [])
      .filter((m) => m.state !== 'killed')
      .map((m) => ({ id: m.id, label: `@${m.name}`, worktreePath: m.worktreePath, cwd: m.cwd, branch: m.branch }));
    return { scope: { kind: 'swarm', id }, label: swarm.title, agents };
  };
  if (input.focus) {
    const focused = input.focus.kind === 'workstream' ? forWorkstream(input.focus.id) : forSwarm(input.focus.id);
    if (focused) return focused;
  }
  if (input.workstreamsEnabled) return input.activeWorkstreamId ? forWorkstream(input.activeWorkstreamId) : null;
  if (!input.activeSessionId) return null;
  const swarm = input.swarms.find((s) => s.coordinatorSessionId === input.activeSessionId && s.phase !== 'completed');
  return swarm ? forSwarm(swarm.id) : null;
}
