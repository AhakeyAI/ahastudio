import { existsSync } from 'node:fs';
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
  type GitDeliveryRunOptions,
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
import { cleanupAgentWorktree, type SafeCleanupResult } from '../agent-runtime/worktree.js';
import { captureWorktreeBaseline, type WorktreeBaseline } from '../git/git-controlled-commit.js';
import type { WorkstreamCaller } from './workstream-permissions.js';
import type { WorkstreamStore } from './workstream-store.js';
import { WorkstreamError, type Workstream, type WorkstreamAgent } from './workstream-types.js';

/** What the Workstream Git plane needs from the service and runner (identity and liveness live there). */
export interface WorkstreamGitHost {
  store: WorkstreamStore;
  resolveAgent(workstreamId: string, ref: unknown): WorkstreamAgent;
  assertMergeSource?(caller: WorkstreamCaller, source: GitDeliverySource, oid: string): void;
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
  /** The Workstream's approval queue or trust changed: nested Swarms that show it refresh too. */
  approvalsChanged?(workstreamId: string): void;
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

/** The person's update of a Workstream's delivery settings (validated here, never from an agent). */
export interface WorkstreamGitConfigUpdate {
  config?: Partial<GitDeliveryTargetConfig> | null;
  goal?: GitDeliveryCeiling | null;
}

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

  constructor(private readonly host: WorkstreamGitHost) {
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
  private busyAt(ws: Workstream, path: string, dispatcher?: string): boolean {
    if (this.host.terminalsAt?.(path)) return true;
    return this.store.listAgents(ws.id, { includeArchived: true }).some((a) =>
      (samePath(a.cwd, path) || samePath(a.worktreePath, path)) && (this.host.hasLiveWriter(a) ||
        (!(a.role === 'orchestrator' && a.id === dispatcher) && this.host.isAgentActive(a))));
  }

  integrationWritersLive(workstreamId: string, integrationId: string): boolean {
    return this.store.listAgents(workstreamId, { includeArchived: true })
      .some((a) => a.integrationId === integrationId && (this.host.hasLiveWriter(a) || this.host.isAgentActive(a)));
  }

  private ports(workstreamId: string, caller: WorkstreamCaller, dispatcher?: string): GitDeliveryPorts {
    return {
      scope: () => this.scopeFor(this.requireWorkstream(workstreamId), caller),
      actor: () => this.actorFor(this.requireWorkstream(workstreamId), caller),
      resolveSource: (ref) => this.source(this.requireWorkstream(workstreamId), ref),
      assertMergeSource: (source, oid) => this.host.assertMergeSource?.(caller, source, oid),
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
      isWorktreeBusy: async (path) => this.busyAt(this.requireWorkstream(workstreamId), path, dispatcher),
      cleanupAgent: (ref) => this.cleanupByCoordinator(workstreamId, ref),
      scopeKey: () => gitScopeKey('workstream', workstreamId),
      now: () => this.now(),
      ...this.issueSink(workstreamId),
      approvals: {
        trusted: () => this.approvals.isTrusted(gitScopeKey('workstream', workstreamId)),
        request: (input) => this.approvals.request(gitScopeKey('workstream', workstreamId), {
          view: { ...input.view, plane: 'workstream', swarmId: null, sourceTask: caller.taskId },
          execute: async () => {
            const ws = this.requireWorkstream(workstreamId);
            if (ws.status === 'archived') throw new GitDeliveryRefusal('operation_rejected', 'Workstream 已归档，不再执行托管 Git 操作。');
            if (caller.agentId && this.store.getAgent(workstreamId, caller.agentId)?.taskId !== caller.taskId)
              throw new GitDeliveryRefusal('operation_rejected', '任务已改派，请重新申请。');
            return input.execute();
          },
          notify: (text) => {
            if (caller.agentId && this.store.getAgent(workstreamId, caller.agentId)?.taskId === caller.taskId)
              this.host.notifyAgent?.(workstreamId, caller.agentId, text);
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
  async run(caller: WorkstreamCaller, tool: string, args: Record<string, unknown>, options?: GitDeliveryRunOptions): Promise<Record<string, unknown>> {
    const ws = this.requireWorkstream(caller.workstreamId);
    const agent = caller.agentId ? this.store.getAgent(ws.id, caller.agentId) : null;
    const repo = ws.repos.find(item => item.repoId === (agent?.repoId ?? ws.primaryRepoId));
    if (repo && (repo.kind === 'folder' || repo.gitState !== 'ready')) {
      throw new WorkstreamError('git_capability_unavailable', '当前工作区未使用带提交的 Git，变更由 AhaStudio 版本快照自动保护。', { reason: 'git_capability_unavailable' });
    }
    try {
      // The confirmed room dispatcher's own native sandbox is read-only.
      // Other active sessions, actual writers and terminals still veto checkout.
      const dispatcher = options?.localCheckoutConsent && caller.role === 'orchestrator' ? caller.agentId ?? undefined : undefined;
      return await new GitDeliveryEngine(this.ports(caller.workstreamId, caller, dispatcher)).run(tool, args, options);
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
