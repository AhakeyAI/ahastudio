import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { ORCHESTRATOR_HANDLE } from './workstream-store.js';
import { WorkstreamDeliveries, type WorkstreamDelivery } from './workstream-deliveries.js';
import { compareBranches } from '../git/git-compare.js';
import { undoIntegrationTarget } from '../git/git-merge.js';
import {
  driverIsolationFor,
  GitDeliveryBoard,
  gitDeliveryIssuesFor,
  GitDeliveryEngine,
  GitDeliveryRefusal,
  gitScopeKey,
  reconcileActorPending,
  reconcileGitIntegration,
  resumeGitIntegrationByPerson,
  settleActorPendingByPerson,
  settleIntegrationPendingByPerson,
  takeoverGitIntegration,
  withGitScopeLock,
  withoutRecoveryError,
  type GitDeliveryActor,
  type GitDeliveryIssueSink,
  type GitPersonPorts,
  type GitSettleMode,
  type GitDeliveryPorts,
  type GitDeliveryScope,
  type GitDeliverySource,
  type GitIntegrationRecord,
  type GitPendingAction,
} from '../agent-runtime/git-delivery-tools.js';
import { GitDeliveryApprovals, type GitApprovalDecision, type GitApprovalOutcome } from '../agent-runtime/git-delivery-approvals.js';
import {
  gitDeliveryRank,
  isGitDeliveryCeiling,
  lowerGitDelivery,
  LEGACY_GIT_DELIVERY_CEILING,
  readGitDeliveryConfig,
  shortBranchName,
  type DriverIsolationCapability,
  type GitDeliveryCeiling,
  type GitDeliveryRole,
  type GitDeliveryTargetConfig,
} from '../agent-runtime/git-delivery-policy.js';
import { cleanupAgentWorktree, type MergedPullRequest, type SafeCleanupResult } from '../agent-runtime/worktree.js';
import { resolveBranchRefOid } from '../git/git-exec.js';
import { captureWorktreeBaseline, type WorktreeBaseline } from '../git/git-controlled-commit.js';
import type { WorkstreamCaller } from './workstream-permissions.js';
import type { WorkstreamStore } from './workstream-store.js';
import { WorkstreamError, type Workstream, type WorkstreamAgent } from './workstream-types.js';

/** What the Workstream Git plane needs from the service and runner (identity and liveness live there). */
export interface WorkstreamGitHost {
  store: WorkstreamStore;
  resolveAgent(workstreamId: string, ref: unknown): WorkstreamAgent;
  /** A process of the agent may still write (runner fence or nested Swarm fence). */
  hasLiveWriter(agent: WorkstreamAgent): boolean;
  /** A turn runs, is being delivered, or messages are queued for the agent. */
  isAgentActive(agent: WorkstreamAgent): boolean;
  /** The calling agent is its worktree's current single writer (registered runtime, no lifecycle hold). */
  isCurrentWriter(agent: WorkstreamAgent): boolean;
  /** Verified isolation of a CLI in the agent's launch mode; default `driverIsolationFor`. */
  isolationFor?(cliId: string, mode?: string | null): Partial<DriverIsolationCapability> | null;
  /** The launch mode an agent's driver runs in (e.g. its effective sandbox policy); keys verified isolation. */
  launchModeFor?(agent: WorkstreamAgent): string | null;
  /** Person terminals open in a directory (unknown to the headless host: false). */
  terminalsAt?(path: string): boolean;
  /** Something the person sees changed without a store write (runtime issues, recent activity). */
  changed?(workstreamId: string, reason: string): void;
  /** Delivers a host message to a sub-agent (the outcome of its Git approval request). */
  notifyAgent?(workstreamId: string, agentId: string, text: string): void;
  /** Wakes the Orchestrator with the outcome of its own Git approval request. */
  notifyOrchestrator?(workstreamId: string, text: string): void;
  /** The Workstream's approval queue or trust changed: nested Swarms that show it refresh too. */
  approvalsChanged?(workstreamId: string): void;
  /** The merged pull request linked to the Workstream, read from its host right now; null when there is none or it cannot be told. */
  mergedPullRequest?(workstreamId: string, repoRootPath: string): Promise<MergedPullRequest | null>;
  now?(): string;
}

const WORKSTREAM_SCOPE_PREFIX = 'workstream:';

/** The highest delivery level a config and goal allow (what pending approvals may still need). */
export function gitDeliveryCap(config: GitDeliveryTargetConfig | null | undefined, goal: GitDeliveryCeiling | null | undefined): GitDeliveryCeiling {
  return lowerGitDelivery(config?.ceiling ?? LEGACY_GIT_DELIVERY_CEILING, goal ?? 'local-commit');
}

/** Engine refusals become Workstream errors (HTTP 403 / 400 / 404 / 409). */
export function workstreamGitError(error: unknown): Error {
  if (error instanceof GitDeliveryRefusal) return new WorkstreamError(error.code, error.message, error.data);
  return error instanceof Error ? error : new Error(String(error));
}

function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => {
    const v = p.replace(/[\\/]+$/, '').replace(/\\/g, '/');
    return process.platform === 'win32' ? v.toLowerCase() : v;
  };
  return norm(a) === norm(b);
}

/** Repository root of an agent (its bound repo, else the primary repo). */
export function workstreamRepoRoot(ws: Workstream, repoId: string | null | undefined): string | null {
  const repo = ws.repos.find((r) => r.repoId === (repoId ?? ws.primaryRepoId)) ?? ws.repos.find((r) => r.repoId === ws.primaryRepoId);
  return repo?.rootPath ?? null;
}

/** The branch cleanup and previews compare against: the integration target, a configured target, else the repo default. */
export function workstreamDeliveryTarget(ws: Workstream, repoId: string | null | undefined): string | null {
  const repo = ws.repos.find((r) => r.repoId === (repoId ?? ws.primaryRepoId));
  return shortBranchName(ws.gitIntegration?.targetRef ?? ws.gitDeliveryConfig?.allowedTargetBranches[0] ?? repo?.defaultBranch ?? null);
}

/** Captures the worktree baseline at assignment; null (commit refused later) when it cannot be read. */
export async function captureAgentBaseline(worktreePath: string | null | undefined): Promise<WorktreeBaseline | null> {
  if (!worktreePath) return null;
  const captured = await captureWorktreeBaseline({ worktreePath }).catch(() => null);
  return captured && captured.ok ? captured.baseline : null;
}

/**
 * One cleanup rule for every Workstream entrypoint (ArchiveAgent, spawn rollback, GitCleanup): the
 * proof in `cleanupAgentWorktree` decides directory and branch separately and keeps anything unproven,
 * including a branch pushed to its own upstream but not contained by the delivery target. Never forces.
 */
export async function cleanupWorkstreamAgent(input: {
  ws: Workstream;
  agent: WorkstreamAgent;
  repoRootPath: string;
  activity: { users: boolean; terminals: boolean };
}): Promise<SafeCleanupResult | { ok: false; error: string }> {
  const { ws, agent } = input;
  const target = workstreamDeliveryTarget(ws, agent.repoId);
  return cleanupAgentWorktree({
    repoPath: input.repoRootPath,
    expectedRepoIdentity: agent.gitBaseline?.repoIdentity ?? null,
    worktreePath: agent.worktreePath!,
    branch: agent.branch,
    ownsWorktree: true,
    ownsBranch: agent.ownsBranch,
    baseCommit: agent.baseCommit,
    deliveryTarget: target ? { ref: target } : null,
    activity: {
      users: input.activity.users, terminals: input.activity.terminals, setup: false,
      gitWrite: Boolean(agent.gitPendingAction), paused: false,
    },
  });
}

/** What keeps the person from merging here. `protected` and `target_moved` still allow a pull request. */
export type DeliveryBlock = 'unreadable' | 'read_only' | 'paused' | 'unfinished' | 'protected' | 'mismatch' | 'target_moved';

/** What a pull request from the integration would be made of, or why there cannot be one now. */
export type PullRequestSource = { problem: string } | {
  cwd: string;
  /** Its name on the remote unless the Orchestrator names it; `fixed` once it was pushed under one. */
  branch: string;
  fixed: boolean;
  base: string;
  note: string | null;
  /** The remote it was pushed to before. */
  remote?: string;
  push(input: { sourceOid: string; remote: string; branch: string; defaultBranch?: string | null }): Promise<{ ok: true } | { ok: false; error: string }>;
};

export interface WorkstreamDeliveryReview {
  integrationId: string;
  branch: string;
  targetBranch: string;
  headOid: string;
  targetOid: string;
  sources: string[];
  commits: string[];
  commitCount: number;
  files: { status: string; path: string }[];
  fileCount: number;
  blocked: string | null;
  blockedCode: DeliveryBlock | null;
  /** Only the target's newer commits are in the way: the Orchestrator can bring them in. */
  needsUpdate: boolean;
}

/** The person's update of a Workstream's delivery settings (validated here, never from an agent). */
export interface WorkstreamGitConfigUpdate {
  config?: Partial<GitDeliveryTargetConfig> | null;
  goal?: GitDeliveryCeiling | null;
}

const pathsNote = (paths: unknown): string => {
  const list = Array.isArray(paths) ? paths.map(String) : [];
  return list.length ? `（${list.slice(0, 5).join('、')}${list.length > 5 ? ` 等 ${list.length} 个` : ''}）` : '';
};

/**
 * The Workstream side of the D7.1 managed Git tools: resolves identity from the caller's token and
 * the agent records, recomputes access on every call, and persists every write-ahead record into
 * `runtime.db` (and makes it durable) before the Git side effect.
 */
export class WorkstreamGitDelivery {
  /** Runtime issues and recent managed steps per Workstream (nested Swarms report here too). */
  private readonly board: GitDeliveryBoard;
  /** Person-only ASK approvals and session trust per Workstream (in memory; nested Swarms share it). */
  readonly approvals: GitDeliveryApprovals;

  constructor(private readonly host: WorkstreamGitHost, readonly deliveries: WorkstreamDeliveries = new WorkstreamDeliveries()) {
    this.board = new GitDeliveryBoard((workstreamId) => this.host.changed?.(workstreamId, 'workstream:git-delivery'));
    this.approvals = new GitDeliveryApprovals((scope) => {
      if (!scope.startsWith(WORKSTREAM_SCOPE_PREFIX)) return;
      const workstreamId = scope.slice(WORKSTREAM_SCOPE_PREFIX.length);
      this.host.changed?.(workstreamId, 'workstream:git-approval');
      // Nested Swarms show the same queue and trust; their views must not go stale.
      try {
        this.host.approvalsChanged?.(workstreamId);
      } catch (error) {
        console.warn('[workstream] nested Swarm approval refresh failed:', error);
      }
    });
  }

  /** Issue sink of one Workstream, shared with its nested Swarms. */
  issueSink(workstreamId: string): GitDeliveryIssueSink {
    return this.board.sink(workstreamId);
  }

  private get store(): WorkstreamStore {
    return this.host.store;
  }

  private now(): string {
    return this.host.now?.() ?? new Date().toISOString();
  }

  private requireWorkstream(workstreamId: string): Workstream {
    const ws = this.store.getWorkstream(workstreamId);
    if (!ws) throw new WorkstreamError('not_found', `Workstream 不存在：${workstreamId}`);
    return ws;
  }

  private isolation(cliId: string, mode: string | null): Partial<DriverIsolationCapability> | null {
    return this.host.isolationFor ? this.host.isolationFor(cliId, mode) : driverIsolationFor(cliId, process.platform, mode);
  }

  private actorFor(ws: Workstream, caller: WorkstreamCaller): GitDeliveryActor {
    const agent = caller.agentId ? this.store.getAgent(ws.id, caller.agentId) : undefined;
    if (caller.role === 'orchestrator') {
      return {
        role: 'orchestrator', label: caller.handle, agentId: caller.agentId, worktreePath: null, branch: null, ownsBranch: false,
        baseCommit: null, baseline: null, isolation: null, integrationId: null, pendingAction: null,
      };
    }
    if (!agent) throw new WorkstreamError('permission_denied', `${caller.role} 不能调用托管 Git 工具。`, { reason: 'permission_denied' });
    let role: GitDeliveryRole = 'task-agent';
    if (agent.role === 'swarm-member') role = 'swarm-member';
    if (agent.readOnly || agent.role === 'listener') role = 'read-only';
    else if (agent.workspaceMode !== 'worktree' || !agent.worktreePath) role = 'inherited-workspace';
    const mode = this.host.launchModeFor?.(agent) ?? null;
    return {
      role, label: agent.handle, agentId: agent.id, worktreePath: agent.worktreePath, branch: agent.branch, ownsBranch: agent.ownsBranch,
      baseCommit: agent.baseCommit, baseline: agent.gitBaseline ?? null, isolation: this.isolation(agent.cliId, mode),
      integrationId: agent.integrationId ?? null, pendingAction: agent.gitPendingAction ?? null,
      driver: { cliId: agent.cliId, platform: process.platform, mode },
    };
  }

  private scopeFor(ws: Workstream, caller: WorkstreamCaller): GitDeliveryScope {
    const agent = caller.agentId && caller.role !== 'orchestrator' ? this.store.getAgent(ws.id, caller.agentId) : undefined;
    return {
      readOnly: this.store.isWorkstreamReadOnly(ws.id),
      repoRootPath: workstreamRepoRoot(ws, agent?.repoId ?? null),
      config: ws.gitDeliveryConfig ?? null,
      goal: ws.gitDeliveryGoal ?? null,
      parentCeiling: ws.autonomy.memberCeiling,
      deliveryTarget: workstreamDeliveryTarget(ws, agent?.repoId ?? null),
      integration: ws.gitIntegration ?? null,
    };
  }

  private source(ws: Workstream, ref: string): GitDeliverySource | null {
    let agent: WorkstreamAgent;
    try {
      agent = this.host.resolveAgent(ws.id, ref);
    } catch {
      return null;
    }
    if (!agent.branch || agent.role === 'orchestrator' || agent.integrationId) return null;
    return { agentId: agent.id, label: agent.handle, branch: agent.branch, worktreePath: agent.worktreePath && existsSync(agent.worktreePath) ? agent.worktreePath : null };
  }

  /** Agents whose directory is `path` and that may still be running there. */
  private busyAt(ws: Workstream, path: string): boolean {
    if (this.host.terminalsAt?.(path)) return true;
    // The Orchestrator sits in the main checkout and is the one asking (or is not asked at all when the person delivers).
    return this.store.listAgents(ws.id, { includeArchived: true }).some((a) => a.role !== 'orchestrator' &&
      (samePath(a.cwd, path) || samePath(a.worktreePath, path)) && (this.host.hasLiveWriter(a) || this.host.isAgentActive(a)));
  }

  integrationWritersLive(workstreamId: string, integrationId: string): boolean {
    return this.store.listAgents(workstreamId, { includeArchived: true })
      .some((a) => a.integrationId === integrationId && (this.host.hasLiveWriter(a) || this.host.isAgentActive(a)));
  }

  private ports(workstreamId: string, caller: WorkstreamCaller): GitDeliveryPorts {
    return {
      scope: () => this.scopeFor(this.requireWorkstream(workstreamId), caller),
      actor: () => this.actorFor(this.requireWorkstream(workstreamId), caller),
      resolveSource: (ref) => this.source(this.requireWorkstream(workstreamId), ref),
      saveIntegration: async (next) => {
        this.store.updateWorkstreamGit(workstreamId, { gitIntegration: next });
        await this.store.flushWorkstreamDurable(workstreamId);
      },
      saveActorPending: async (next) => {
        if (!caller.agentId) throw new Error('no agent');
        this.store.updateAgent(workstreamId, caller.agentId, { gitPendingAction: next });
        await this.store.flushWorkstreamDurable(workstreamId);
      },
      assertWriter: () => {
        const agent = caller.agentId ? this.store.getAgent(workstreamId, caller.agentId) : undefined;
        return Boolean(agent && !agent.archived && this.host.isCurrentWriter(agent));
      },
      integrationWritersLive: (id) => this.integrationWritersLive(workstreamId, id),
      isWorktreeBusy: async (path) => this.busyAt(this.requireWorkstream(workstreamId), path),
      cleanupAgent: (ref) => this.cleanupByCoordinator(workstreamId, ref),
      mergedPullRequest: async (repoRootPath) => await this.host.mergedPullRequest?.(workstreamId, repoRootPath) ?? null,
      scopeKey: () => gitScopeKey('workstream', workstreamId),
      now: () => this.now(),
      ...this.issueSink(workstreamId),
      approvals: {
        trusted: () => this.approvals.isTrusted(gitScopeKey('workstream', workstreamId)),
        request: (input) => this.approvals.request(gitScopeKey('workstream', workstreamId), {
          view: { ...input.view, plane: 'workstream', swarmId: null },
          execute: async () => {
            const ws = this.requireWorkstream(workstreamId);
            if (ws.status === 'archived') throw new GitDeliveryRefusal('operation_rejected', 'Workstream 已归档，不再执行托管 Git 操作。');
            return input.execute();
          },
          ...(input.remember ? { remember: input.remember } : {}),
          notify: (text) => {
            if (caller.role === 'orchestrator') this.host.notifyOrchestrator?.(workstreamId, text);
            else if (caller.agentId) this.host.notifyAgent?.(workstreamId, caller.agentId, text);
          },
        }),
      },
    };
  }

  /** Person-side access to the Workstream's integration record (same scope lock as the agents' steps). */
  private personPorts(workstreamId: string): GitPersonPorts {
    return {
      scopeKey: gitScopeKey('workstream', workstreamId),
      read: () => this.requireWorkstream(workstreamId).gitIntegration ?? null,
      save: async (next) => {
        this.store.updateWorkstreamGit(workstreamId, { gitIntegration: next });
        await this.store.flushWorkstreamDurable(workstreamId);
      },
      writersLive: () => {
        const record = this.requireWorkstream(workstreamId).gitIntegration;
        return record ? this.integrationWritersLive(workstreamId, record.id) : false;
      },
      now: () => this.now(),
    };
  }

  /** Runs one managed Git tool for an authenticated Workstream caller. */
  async run(caller: WorkstreamCaller, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requireWorkstream(caller.workstreamId);
    try {
      return await new GitDeliveryEngine(this.ports(caller.workstreamId, caller)).run(tool, args);
    } catch (error) {
      throw workstreamGitError(error);
    }
  }

  /** GitCleanup(agent): archived, stopped sub-agents only; directory and branch are proved separately. */
  private async cleanupByCoordinator(workstreamId: string, ref: string): Promise<Record<string, unknown>> {
    const ws = this.requireWorkstream(workstreamId);
    const agent = this.host.resolveAgent(ws.id, ref);
    if (agent.role === 'orchestrator' || agent.role === 'swarm-member') {
      throw new GitDeliveryRefusal('operation_rejected', agent.role === 'swarm-member'
        ? `@${agent.handle} 属于嵌套 Swarm：用 swarm(action="kill") 结束它，干净的工作树会按同一规则清理。`
        : 'Orchestrator 没有可清理的工作树。');
    }
    if (agent.integrationId) throw new GitDeliveryRefusal('operation_rejected', `@${agent.handle} 是临时整合 Agent，它没有自己的工作树；整合工作树用 GitCleanup(target="integration") 清理。`);
    if (agent.workspaceMode !== 'worktree' || !agent.worktreePath) return { ok: true, agent: agent.handle, worktreeRemoved: false, branchDeleted: false, kept: [], note: '没有独立工作树。' };
    if (!agent.archived) throw new GitDeliveryRefusal('operation_rejected', `@${agent.handle} 还没有归档：先 ArchiveAgent 让它停下，再清理。`, { reason: 'agent_not_archived' });
    const repoRoot = workstreamRepoRoot(ws, agent.repoId);
    if (!repoRoot) throw new GitDeliveryRefusal('operation_rejected', '没有绑定仓库。');
    const live = this.host.hasLiveWriter(agent) || this.host.isAgentActive(agent);
    const result = await cleanupWorkstreamAgent({
      ws, agent, repoRootPath: repoRoot,
      activity: { users: live || this.othersUse(ws, agent), terminals: this.host.terminalsAt?.(agent.worktreePath) ?? false },
    });
    if (!result.ok) return { ok: false, agent: agent.handle, error: result.error };
    if (result.worktreeRemoved && agent.archived !== 'computer-deleted') this.store.archiveAgent(ws.id, agent.id, { keepWorkspace: false, force: true });
    return {
      ok: true, agent: agent.handle, worktreeRemoved: result.worktreeRemoved, branchDeleted: result.branchDeleted, kept: result.kept,
    };
  }

  private othersUse(ws: Workstream, agent: WorkstreamAgent): boolean {
    return this.store.listAgents(ws.id).some((a) => a.id !== agent.id && !a.archived && (samePath(a.cwd, agent.worktreePath) || samePath(a.worktreePath, agent.worktreePath)));
  }

  // Person-only operations (IPC) -----------------------------------------------------------------------

  /** The person sets the delivery ceiling / targets and the delivery level they ask for. */
  async updateConfig(workstreamId: string, update: WorkstreamGitConfigUpdate): Promise<Workstream> {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    const before = ws.gitDeliveryConfig ?? null;
    const patch: { gitDeliveryConfig?: GitDeliveryTargetConfig | null; gitDeliveryGoal?: GitDeliveryCeiling | null } = {};
    if (update.config !== undefined) patch.gitDeliveryConfig = update.config === null ? null : readGitDeliveryConfig({ ...(ws.gitDeliveryConfig ?? {}), ...update.config });
    if (update.goal !== undefined) {
      if (update.goal !== null && !isGitDeliveryCeiling(update.goal)) throw new WorkstreamError('invalid_argument', `未知的交付级别：${String(update.goal)}`);
      patch.gitDeliveryGoal = update.goal;
    }
    const next = this.store.updateWorkstreamGit(ws.id, patch);
    await this.store.flushWorkstreamDurable(ws.id);
    this.afterPolicyChange(ws.id, before, next.gitDeliveryConfig ?? null, next.gitDeliveryGoal ?? null);
    return next;
  }

  /**
   * A lowered ceiling, or a ceiling / goal that leaves only `keep-changes`, ends session trust; requests
   * the new ceiling / goal no longer allow are withdrawn.
   */
  private afterPolicyChange(workstreamId: string, before: GitDeliveryTargetConfig | null, after: GitDeliveryTargetConfig | null, goal: GitDeliveryCeiling | null): void {
    const scope = gitScopeKey('workstream', workstreamId);
    const was = before?.ceiling ?? LEGACY_GIT_DELIVERY_CEILING;
    const now = after?.ceiling ?? LEGACY_GIT_DELIVERY_CEILING;
    const cap = gitDeliveryCap(after, goal);
    if (gitDeliveryRank(now) < gitDeliveryRank(was) || cap === 'keep-changes') this.approvals.revokeTrust(scope);
    this.approvals.pruneAbove(scope, cap, '人降低了交付级别');
  }

  /** The person answers one pending Git approval (IPC only). */
  async respondApproval(workstreamId: string, approvalId: string, decision: GitApprovalDecision): Promise<GitApprovalOutcome> {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    if (this.store.isWorkstreamReadOnly(ws.id)) throw new WorkstreamError('state_read_only', '这个 Workstream 的快照来自更新版本，只能查看。', { reason: 'state_read_only' });
    const outcome = await this.approvals.respond(gitScopeKey('workstream', ws.id), approvalId, decision);
    if (!outcome) throw new WorkstreamError('not_found', `没有编号为 ${approvalId} 的 Git 审批请求（可能已处理或已撤回）。`);
    return outcome;
  }

  /** The person ends session trust (IPC only). */
  revokeSessionTrust(workstreamId: string): { revoked: boolean } {
    const ws = this.requireWorkstream(workstreamId);
    return { revoked: this.approvals.revokeTrust(gitScopeKey('workstream', ws.id)) };
  }

  /** An archived agent's pending requests are withdrawn (nobody is left to act on the outcome). */
  pruneAgentApprovals(workstreamId: string, agentId: string, why: string): number {
    return this.approvals.pruneActor(gitScopeKey('workstream', workstreamId), { actorId: agentId, plane: 'workstream' }, why);
  }

  /** Archive / delete: pending approvals and trust of the Workstream disappear without running. */
  clearApprovals(workstreamId: string): void {
    this.approvals.clear(gitScopeKey('workstream', workstreamId));
  }

  /** The integration holds finished work that is not in the target yet and nothing is in its way (no Git read). */
  readyToDeliver(ws: Workstream): boolean {
    const record = ws.gitIntegration;
    return Boolean(record?.worktreePath && record.headOid && record.headOid !== record.targetOid && record.finalizedOid !== record.headOid && !record.deliveredByPr
      && !record.pendingAction && !record.paused && !record.takenOverByPerson && record.sources.some((s) => s.status === 'in_integration')
      && !this.integrationWritersLive(ws.id, record.id));
  }

  /** What the person would merge into the target now; `blocked` says why they cannot yet. */
  async deliveryReview(workstreamId: string): Promise<{
    review: WorkstreamDeliveryReview | null; deliveries: WorkstreamDelivery[]; mergedPullRequest?: { url: string; number: number; at: string; targetBranch: string };
  }> {
    const ws = this.requireWorkstream(workstreamId);
    const deliveries = this.deliveries.list(ws.id);
    const record = ws.gitIntegration;
    const target = shortBranchName(record?.targetRef);
    if (record?.deliveredByPr) {
      const { url, number, at } = record.deliveredByPr;
      return { review: null, deliveries, mergedPullRequest: { url, number, at, targetBranch: target ?? record.targetRef } };
    }
    if (!record?.worktreePath || !record.headOid || !target || record.finalizedOid === record.headOid) return { review: null, deliveries };
    const base = {
      integrationId: record.id, branch: record.integrationBranch, targetBranch: target, headOid: record.headOid,
      sources: record.sources.map((s) => s.label),
    };
    const compared = await compareBranches({ cwd: record.repoRootPath, sourceRef: record.integrationBranch, targetRef: target });
    if (!compared.ok) return { review: { ...base, targetOid: record.targetOid, commits: [], commitCount: 0, files: [], fileCount: 0, blocked: compared.error, blockedCode: 'unreadable', needsUpdate: false }, deliveries };
    if (!compared.uniqueCommits.length) return { review: null, deliveries };
    const needsUpdate = compared.mergeBase !== compared.targetOid;
    const blockedCode: DeliveryBlock | null = this.store.isWorkstreamReadOnly(ws.id) ? 'read_only'
      : record.paused || record.takenOverByPerson ? 'paused'
        : record.pendingAction || this.integrationWritersLive(ws.id, record.id) ? 'unfinished'
          : compared.sourceOid !== record.headOid ? 'mismatch'
            : ws.gitDeliveryConfig?.protectedBranches.includes(target) ? 'protected'
              : needsUpdate ? 'target_moved' : null;
    const blocked = blockedCode && {
      unreadable: '', read_only: '这个 Workstream 当前只读。', paused: '整合已暂停或由你接管，恢复后才能合入。', unfinished: '整合还没有结束，等它完成后再合入。',
      mismatch: '整合分支和记录不一致，请先让协调者重新核对。', protected: `${target} 是受保护分支，不能在这里合入。可以对协调者说「提交 PR」，或用你平时的流程。`,
      target_moved: `${target} 上有整合之后的新提交，需要先合进整合结果并重新检查。`,
    }[blockedCode];
    return {
      review: {
        ...base, targetOid: compared.targetOid, blocked, blockedCode, needsUpdate: needsUpdate && !record.paused && !record.takenOverByPerson,
        commits: compared.uniqueCommits.slice(0, 20).map((c) => c.subject), commitCount: compared.uniqueCommits.length,
        files: compared.outcomeFiles.slice(0, 100).map((f) => ({ status: f.status, path: f.path })), fileCount: compared.outcomeFiles.length,
      },
      deliveries,
    };
  }

  /** The integration as the source of a pull request into the delivery target; the caller checks that the person asked. */
  async pullRequestSource(workstreamId: string): Promise<PullRequestSource> {
    const ws = this.requireWorkstream(workstreamId);
    if (ws.status === 'archived') return { problem: 'Workstream 已归档。' };
    const { review, mergedPullRequest } = await this.deliveryReview(ws.id);
    if (mergedPullRequest) return { problem: `这次整合已通过 PR #${mergedPullRequest.number} 合入。新的工作先 GitMerge(action="prepare") 新建整合。` };
    const record = ws.gitIntegration;
    if (!review || !record?.worktreePath) return { problem: '没有等待交付的整合结果。先用 GitMerge 把要提交的分支合进整合工作树。' };
    if (review.blocked && review.blockedCode !== 'protected' && review.blockedCode !== 'target_moved') return { problem: review.blocked };
    const caller = { workstreamId: ws.id, role: 'orchestrator', handle: ORCHESTRATOR_HANDLE, agentId: ws.orchestratorAgentId, sessionId: null, swarmId: null } as WorkstreamCaller;
    return {
      cwd: record.worktreePath, branch: record.remoteBranch ?? record.integrationBranch, fixed: Boolean(record.remoteBranch), base: review.targetBranch,
      ...(record.remoteBranch && record.remoteIdentity ? { remote: record.remoteIdentity.name } : {}),
      note: review.needsUpdate ? `${review.targetBranch} has newer commits than the integration; the pull request may conflict.` : null,
      push: async (input) => {
        try {
          return await new GitDeliveryEngine(this.ports(ws.id, caller)).pushForPullRequest(input);
        } catch (error) {
          if (error instanceof GitDeliveryRefusal) return { ok: false, error: error.message };
          throw error;
        }
      },
    };
  }

  /**
   * Marks the integration as delivered once its linked pull request is merged with exactly what the branch holds.
   * The local target branch does not move and this is no licence to push it.
   */
  async settleMergedPullRequest(workstreamId: string): Promise<boolean> {
    const open = (): GitIntegrationRecord | null => {
      const ws = this.store.getWorkstream(workstreamId);
      const record = ws?.gitIntegration;
      return record?.headOid && !record.deliveredByPr && !record.pendingAction && record.finalizedOid !== record.headOid && !this.store.isWorkstreamReadOnly(workstreamId) ? record : null;
    };
    const record = open();
    const merged = record ? await this.host.mergedPullRequest?.(workstreamId, record.repoRootPath) : null;
    if (!record || !merged || merged.baseBranch !== shortBranchName(record.targetRef)) return false;
    return withGitScopeLock(gitScopeKey('workstream', workstreamId), async () => {
      const latest = open();
      const headOid = merged.headOid.toLowerCase();
      const tip = latest ? await resolveBranchRefOid(latest.repoRootPath, latest.integrationBranch) : null;
      if (latest?.id !== record.id || latest.headOid !== headOid || tip?.toLowerCase() !== headOid) return false;
      const at = this.now();
      this.store.updateWorkstreamGit(workstreamId, {
        gitIntegration: {
          ...latest, deliveredByPr: { url: merged.url, number: merged.number, headOid, at }, updatedAt: at,
          sources: latest.sources.map((s) => (s.status === 'in_integration' ? { ...s, status: 'merged_target' as const, updatedAt: at } : s)),
        },
      });
      await this.noteForBoard(workstreamId, `整合结果已通过 PR #${merged.number} 合入 ${merged.baseBranch}。本地 ${merged.baseBranch} 需要先拉取才包含它；新的工作先 GitCleanup(target="integration")，再新建整合。`);
      return true;
    });
  }

  /** The person merges exactly the reviewed integration result into the target (IPC only). Never pushes. */
  async deliverToTarget(workstreamId: string, input: { headOid: string; targetOid: string }): Promise<WorkstreamDelivery> {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    const { review } = await this.deliveryReview(ws.id);
    if (!review) throw new WorkstreamError('not_found', '没有等待合入的整合结果。');
    if (review.blocked) throw new WorkstreamError('operation_rejected', review.blocked, { reason: 'not_deliverable' });
    if (review.headOid !== input.headOid || review.targetOid !== input.targetOid) throw new WorkstreamError('operation_rejected', '内容在你审查期间变化了，请重新核对。', { reason: 'stale_review' });
    const repoRootPath = ws.gitIntegration!.repoRootPath;
    let result: Record<string, unknown>;
    try {
      const caller = { workstreamId: ws.id, role: 'orchestrator', handle: ORCHESTRATOR_HANDLE, agentId: ws.orchestratorAgentId, sessionId: null, swarmId: null } as WorkstreamCaller;
      result = await new GitDeliveryEngine(this.ports(ws.id, caller)).finalizeByPerson({ verifiedOid: review.headOid, expectedTargetOid: review.targetOid });
    } catch (error) {
      throw workstreamGitError(error);
    }
    if (!result.ok) {
      throw new WorkstreamError('operation_rejected', `没有合入：${String(result.error)}${pathsNote(result.paths)}`, { reason: result.status });
    }
    const delivery: WorkstreamDelivery = {
      id: randomUUID(), integrationId: review.integrationId, repoRootPath, targetBranch: review.targetBranch,
      beforeOid: review.targetOid, afterOid: review.headOid, commits: review.commitCount, at: this.now(), undoneAt: null,
    };
    // The merge is done either way; without the record only the undo button is missing.
    await this.deliveries.save(ws.id, delivery).catch((error: unknown) => console.warn('[workstream] could not record a delivery:', error));
    await this.noteForBoard(ws.id, `人把 ${review.commitCount} 个提交合入了 ${review.targetBranch}（${review.headOid.slice(0, 7)}），没有推送。`);
    return delivery;
  }

  /** The person takes one delivery back (IPC only); the integration result can be delivered again afterwards. */
  async undoDelivery(workstreamId: string, deliveryId: string): Promise<WorkstreamDelivery> {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    const delivery = this.deliveries.list(ws.id).find((one) => one.id === deliveryId);
    if (!delivery || delivery.undoneAt) throw new WorkstreamError('not_found', '找不到这次合入，或者已经撤销。');
    return withGitScopeLock(gitScopeKey('workstream', ws.id), async () => {
      const result = await undoIntegrationTarget({ cwd: delivery.repoRootPath, targetBranch: delivery.targetBranch, beforeOid: delivery.beforeOid, afterOid: delivery.afterOid,
        isWorktreeBusy: (path) => this.busyAt(this.requireWorkstream(ws.id), path) });
      if (!result.ok) throw new WorkstreamError('operation_rejected', `没有撤销：${result.error}${pathsNote(result.paths)}。`, { reason: result.status });
      const record = this.requireWorkstream(ws.id).gitIntegration;
      if (record?.id === delivery.integrationId && record.finalizedOid === delivery.afterOid) {
        this.store.updateWorkstreamGit(ws.id, {
          gitIntegration: {
            ...record, finalizedOid: null, targetOid: delivery.beforeOid, updatedAt: this.now(),
            sources: record.sources.map((s) => (s.status === 'merged_target' ? { ...s, status: 'in_integration' as const } : s)),
          },
        });
      }
      const undone = { ...delivery, undoneAt: this.now() };
      await this.deliveries.save(ws.id, undone).catch((error: unknown) => console.warn('[workstream] could not record an undone delivery:', error));
      await this.noteForBoard(ws.id, `人撤销了合入 ${delivery.targetBranch} 的 ${delivery.commits} 个提交，${delivery.targetBranch} 回到 ${delivery.beforeOid.slice(0, 7)}。`);
      return undone;
    });
  }

  private async noteForBoard(workstreamId: string, summary: string): Promise<void> {
    this.store.appendBoardEvent(workstreamId, { kind: 'agent-outcome', from: 'user', to: [ORCHESTRATOR_HANDLE], taskId: null, summary });
    await this.store.flushWorkstreamDurable(workstreamId);
    this.host.changed?.(workstreamId, 'workstream:git-delivery');
  }

  /** The person asks the Orchestrator to bring the target's newer commits into the integration. */
  requestTargetUpdate(workstreamId: string): void {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    const target = shortBranchName(ws.gitIntegration?.targetRef);
    if (!target) throw new WorkstreamError('not_found', '没有等待合入的整合结果。');
    this.host.notifyOrchestrator?.(ws.id, `[deliver] 人准备合入，但 ${target} 上有整合之后的新提交。请用 GitMerge(action="merge", source="${target}") 把它合进整合工作树，重新检查结果，再告诉人可以合入（有目标时重新 ReportObjective(status="achieved")）。`);
  }

  /** Read-only snapshot for the person: config, integration record and every agent's pending Git step. */
  snapshot(workstreamId: string): Record<string, unknown> {
    const ws = this.requireWorkstream(workstreamId);
    return {
      workstreamId: ws.id,
      readOnly: this.store.isWorkstreamReadOnly(ws.id),
      config: ws.gitDeliveryConfig ?? null,
      legacy: ws.gitDeliveryConfig === undefined || ws.gitDeliveryConfig === null,
      goal: ws.gitDeliveryGoal ?? null,
      integration: ws.gitIntegration ?? null,
      integrationWritersLive: ws.gitIntegration ? this.integrationWritersLive(ws.id, ws.gitIntegration.id) : false,
      issues: gitDeliveryIssuesFor(this.board, ws.id, ws.gitIntegration ?? null).map(({ actorId, ...issue }) => ({ ...issue, agentId: actorId })),
      recentActivity: this.board.recent(ws.id).map(({ actorId, ...entry }) => ({ ...entry, agentId: actorId })),
      ...this.approvals.snapshot(gitScopeKey('workstream', ws.id)),
      agents: this.store.listAgents(ws.id, { includeArchived: true })
        .filter((a) => a.gitPendingAction || a.integrationId)
        .map((a) => ({ agentId: a.id, handle: a.handle, pendingAction: a.gitPendingAction ?? null, integrationId: a.integrationId ?? null })),
    };
  }

  /**
   * The person takes the integration over: the pause is durable first, then every temporary
   * integration agent is stopped and its OS exit awaited (`stopAgent`). The host never reclaims it.
   */
  async takeover(workstreamId: string, stopAgent: (agent: WorkstreamAgent) => Promise<void>): Promise<GitIntegrationRecord> {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    // Taking over always ends session trust, even when the takeover itself cannot finish.
    this.approvals.revokeTrust(gitScopeKey('workstream', ws.id));
    const record = ws.gitIntegration;
    if (!record) throw new WorkstreamError('not_found', '这个 Workstream 没有进行中的整合。');
    const integrationAgents = () => this.store.listAgents(ws.id, { includeArchived: true }).filter((a) => a.integrationId === record.id);
    try {
      return await takeoverGitIntegration({
        ...this.personPorts(ws.id),
        // The snapshot's definition: a process without an OS-confirmed exit, a running turn or queued messages.
        writersLive: () => this.integrationWritersLive(ws.id, record.id),
        stopWriters: async () => {
          for (const agent of integrationAgents()) await stopAgent(agent);
        },
      });
    } catch (error) {
      throw workstreamGitError(error);
    }
  }

  /** The person hands the integration back: reconciled against Git first, refused while an integration agent may still write. */
  async resume(workstreamId: string): Promise<GitIntegrationRecord> {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    if (!ws.gitIntegration) throw new WorkstreamError('not_found', '这个 Workstream 没有进行中的整合。');
    try {
      const next = await resumeGitIntegrationByPerson(this.personPorts(ws.id));
      this.board.clear(ws.id, { kind: 'recovery_failed' });
      this.board.clear(ws.id, { kind: 'auth_failed', integration: true });
      return next;
    } catch (error) {
      throw workstreamGitError(error);
    }
  }

  /**
   * The person re-checks (`reconcile`) or drops (`discard`) a stuck pending managed Git step: one
   * agent's commit / push WAL (`agentId`), or the integration's own step (no `agentId`).
   */
  async settlePending(workstreamId: string, input: { agentId?: string | null; mode: GitSettleMode }): Promise<Record<string, unknown>> {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    try {
      if (!input.agentId) {
        if (!ws.gitIntegration) throw new WorkstreamError('not_found', '这个 Workstream 没有进行中的整合。');
        const settled = await settleIntegrationPendingByPerson(this.personPorts(ws.id), input.mode);
        this.board.clear(ws.id, { kind: 'recovery_failed' });
        this.board.clear(ws.id, { kind: 'auth_failed', integration: true });
        return { outcome: settled.outcome, integration: settled.integration };
      }
      const agent = this.store.getAgent(ws.id, input.agentId);
      if (!agent) throw new WorkstreamError('not_found', `Agent 不存在：${input.agentId}`);
      const settled = await settleActorPendingByPerson(gitScopeKey('workstream', ws.id), {
        read: () => this.store.getAgent(ws.id, agent.id)?.gitPendingAction ?? null,
        repoRootPath: agent.worktreePath && existsSync(agent.worktreePath) ? agent.worktreePath : workstreamRepoRoot(ws, agent.repoId),
        save: async (next) => {
          this.store.updateAgent(ws.id, agent.id, { gitPendingAction: next });
          await this.store.flushWorkstreamDurable(ws.id);
        },
      }, input.mode);
      this.board.clear(ws.id, { kind: 'recovery_failed' });
      this.board.clear(ws.id, { kind: 'auth_failed', actorId: agent.id });
      return { agentId: agent.id, handle: agent.handle, ...settled };
    } catch (error) {
      throw workstreamGitError(error);
    }
  }

  /**
   * Restart reconciliation of every writable Workstream: a completed step advances, a conflicted merge
   * stays addressable, an unknown outcome pauses the integration (`unknown_outcome`); a record the
   * person took over is left alone. Read-only snapshots are never touched.
   */
  async recover(): Promise<Array<{ workstreamId: string; outcome: string }>> {
    const report: Array<{ workstreamId: string; outcome: string }> = [];
    for (const ws of this.store.listWorkstreams()) {
      if (this.store.isWorkstreamReadOnly(ws.id)) continue;
      try {
        await withGitScopeLock(gitScopeKey('workstream', ws.id), () => this.recoverOne(ws, report));
      } catch (error) {
        console.warn(`[workstream] Git delivery recovery of ${ws.id} failed:`, error);
        await this.noteRecoveryFailure(ws.id, error);
        report.push({ workstreamId: ws.id, outcome: 'failed' });
      }
    }
    return report;
  }

  /** A throwing recovery becomes a person-facing issue, also kept on the integration record across restarts. */
  private async noteRecoveryFailure(workstreamId: string, error: unknown): Promise<void> {
    const record = this.store.getWorkstream(workstreamId)?.gitIntegration ?? null;
    const message = `重启后核对 Git 交付记录失败：${error instanceof Error ? error.message : String(error)}`;
    const operationId = record?.pendingAction?.operationId ?? null;
    const at = this.now();
    this.board.report(workstreamId, { kind: 'recovery_failed', message, operationId, actorId: null, integrationId: record?.id ?? null, at });
    if (!record) return;
    try {
      this.store.updateWorkstreamGit(workstreamId, { gitIntegration: { ...record, recoveryError: { message, operationId, at } } });
      await this.store.flushWorkstreamDurable(workstreamId);
    } catch (persistError) {
      console.warn(`[workstream] could not keep the recovery failure of ${workstreamId}:`, persistError);
    }
  }

  private async recoverOne(ws: Workstream, report: Array<{ workstreamId: string; outcome: string }>): Promise<void> {
    let changed = false;
    if (ws.gitIntegration?.pendingAction) {
      const reconciled = await reconcileGitIntegration(ws.gitIntegration, this.now());
      if (reconciled.changed) {
        this.store.updateWorkstreamGit(ws.id, { gitIntegration: reconciled.record });
        changed = true;
      }
      report.push({ workstreamId: ws.id, outcome: reconciled.outcome });
    }
    const current = this.store.getWorkstream(ws.id)?.gitIntegration;
    // Getting here means this recovery ran to the end, so an earlier failure is settled.
    if (current?.recoveryError) {
      this.store.updateWorkstreamGit(ws.id, { gitIntegration: withoutRecoveryError(current) });
      changed = true;
    }
    for (const agent of this.store.listAgents(ws.id, { includeArchived: true })) {
      const pending: GitPendingAction | null | undefined = agent.gitPendingAction;
      if (!pending) continue;
      const repoRoot = agent.worktreePath && existsSync(agent.worktreePath) ? agent.worktreePath : workstreamRepoRoot(ws, agent.repoId);
      if (!repoRoot) continue;
      const settled = await reconcileActorPending(pending, repoRoot);
      if (settled === null) {
        this.store.updateAgent(ws.id, agent.id, { gitPendingAction: null });
        changed = true;
      }
    }
    if (changed) await this.store.flushWorkstreamDurable(ws.id);
    this.board.clear(ws.id, { kind: 'recovery_failed' });
  }
}
