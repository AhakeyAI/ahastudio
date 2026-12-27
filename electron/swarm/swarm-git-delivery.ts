import { existsSync } from 'node:fs';
import {
  driverIsolationFor,
  GitDeliveryBoard,
  gitDeliveryIssuesFor,
  GitDeliveryEngine,
  GitDeliveryRefusal,
  persistedGitDeliveryConfig,
  readGitIntegrationRecord,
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
  type GitDeliveryIssueFilter,
  type GitDeliveryIssueSink,
  type GitPersonPorts,
  type GitSettleMode,
  type GitDeliveryPorts,
  type GitDeliveryScope,
  type GitDeliverySource,
  type GitIntegrationRecord,
} from '../agent-runtime/git-delivery-tools.js';
import { GitDeliveryApprovals, type GitApprovalDecision, type GitApprovalOutcome } from '../agent-runtime/git-delivery-approvals.js';
import {
  gitDeliveryRank,
  isGitDeliveryCeiling,
  LEGACY_GIT_DELIVERY_CEILING,
  lowerGitDelivery,
  readGitDeliveryConfig,
  shortBranchName,
  expectsAgentCommits,
  type DriverIsolationCapability,
  type GitDeliveryCeiling,
  type GitDeliveryRole,
  type GitDeliveryTargetConfig,
} from '../agent-runtime/git-delivery-policy.js';
import { cleanupAgentWorktree, type SafeCleanupResult } from '../agent-runtime/worktree.js';
import { captureWorktreeBaseline, type WorktreeBaseline } from '../git/git-controlled-commit.js';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import type { SwarmRepository } from './swarm-store.js';
import type { SwarmCaller, SwarmMember, SwarmSession } from './swarm-types.js';

/** Delivery settings a Swarm inherits from its owner (a nested Swarm follows its Workstream's person settings). */
export interface SwarmGitOwnerSettings {
  config: GitDeliveryTargetConfig | null;
  goal: GitDeliveryCeiling | null;
  deliveryTarget: string | null;
  /** Serialization scope of the owner (the Workstream id key), shared with the Orchestrator's Git steps. */
  scopeKey?: string;
  /** The owner's issue view: a nested Swarm's auth / recovery problems show on its Workstream. */
  issues?: GitDeliveryIssueSink;
  /** The owner's approval queue and session trust (keyed by `scopeKey`): nested members ask the same person queue. */
  approvals?: GitDeliveryApprovals;
}

/** What the Swarm Git plane needs from `SwarmService` (identity, liveness and the single-writer fence). */
export interface SwarmGitHost {
  store: SwarmRepository;
  /** A process of this member may still write (registered or stopping, I1). */
  hasLiveWriter(memberId: string): boolean;
  isMemberBusy(member: SwarmMember): boolean;
  /** The member's process is its worktree's current single writer (registered, not stopping, no host hold). */
  isCurrentWriter(memberId: string): boolean;
  /** Owner settings of a nested Swarm; null for a plain Swarm (its own session settings apply). */
  ownerSettings?(swarmId: string): SwarmGitOwnerSettings | null;
  isolationFor?(cliId: string, mode?: string | null): Partial<DriverIsolationCapability> | null;
  /** The launch mode a member's driver runs in (e.g. its effective sandbox policy); keys verified isolation. */
  launchModeFor?(member: SwarmMember): string | null;
  terminalsAt?(path: string): boolean;
  /** Something the person sees changed without a store write (runtime issues, recent activity). */
  changed?(swarmId: string, reason: string): void;
  /** Delivers a host notice to a member (the outcome of its Git approval request). */
  notifyMember?(memberId: string, text: string): void;
  /** Same for a plain Swarm's coordinator. */
  notifyCoordinator?(swarmId: string, text: string): void;
  now(): string;
}

const SWARM_SCOPE_PREFIX = 'swarm:';

/** Engine refusals become Swarm errors (permission → HTTP 403 through `data.reason`). */
export function swarmGitError(error: unknown): unknown {
  if (error instanceof GitDeliveryRefusal) {
    const code = error.code === 'permission_denied' || error.code === 'state_read_only' ? 'operation_rejected' : error.code;
    return new OrchestrationError(code, error.message, error.data);
  }
  return error;
}

function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => {
    const v = p.replace(/[\\/]+$/, '').replace(/\\/g, '/');
    return process.platform === 'win32' ? v.toLowerCase() : v;
  };
  return norm(a) === norm(b);
}

/** Captures a member's worktree baseline at creation; null (GitCommit refused later) when unreadable. */
export async function captureMemberBaseline(worktreePath: string | null | undefined): Promise<WorktreeBaseline | null> {
  if (!worktreePath) return null;
  const captured = await captureWorktreeBaseline({ worktreePath }).catch(() => null);
  return captured && captured.ok ? captured.baseline : null;
}

/**
 * The Swarm side of the D7.1 managed Git tools. A plain Swarm's coordinator integrates; a nested
 * Swarm's members commit and push under their Workstream's settings, while integration of a nested
 * Swarm happens on the Workstream plane (the Orchestrator's `GitMerge`), never twice.
 */
export class SwarmGitDelivery {
  /** Runtime issues and recent managed steps of standalone Swarms (nested ones report to their Workstream). */
  private readonly board: GitDeliveryBoard;
  /** Approvals of standalone Swarms; a nested Swarm uses its Workstream's (`ownerSettings().approvals`). */
  private readonly ownApprovals: GitDeliveryApprovals;

  constructor(private readonly host: SwarmGitHost) {
    this.board = new GitDeliveryBoard((swarmId) => this.host.changed?.(swarmId, 'swarm:git-delivery'));
    this.ownApprovals = new GitDeliveryApprovals((scope) => {
      if (scope.startsWith(SWARM_SCOPE_PREFIX)) this.host.changed?.(scope.slice(SWARM_SCOPE_PREFIX.length), 'swarm:git-approval');
    });
  }

  /** The approval queue a Swarm's requests go to (its Workstream's when nested). */
  approvalsFor(swarmId: string): GitDeliveryApprovals {
    return this.owner(swarmId)?.approvals ?? this.ownApprovals;
  }

  /** Where a Swarm's issues go: its owning Workstream when nested, else its own board. */
  private issueSink(swarmId: string): GitDeliveryIssueSink {
    return this.owner(swarmId)?.issues ?? this.board.sink(swarmId);
  }

  private clearIssues(swarmId: string, filter: GitDeliveryIssueFilter): void {
    this.issueSink(swarmId).clearIssues(filter);
  }

  private get store(): SwarmRepository {
    return this.host.store;
  }

  private requireSession(swarmId: string): SwarmSession {
    const session = this.store.getSession(swarmId);
    if (!session) throw new OrchestrationError('not_found', `Swarm ${swarmId} 不存在。`);
    return session;
  }

  private owner(swarmId: string): SwarmGitOwnerSettings | null {
    return this.host.ownerSettings?.(swarmId) ?? null;
  }

  config(session: SwarmSession): GitDeliveryTargetConfig | null {
    const owner = this.owner(session.id);
    return owner ? owner.config : persistedGitDeliveryConfig(session.gitDeliveryConfig);
  }

  expectsCommits(session: SwarmSession): boolean {
    const owner = this.owner(session.id);
    return expectsAgentCommits(this.config(session), owner ? owner.goal : session.gitDeliveryGoal);
  }

  integration(session: SwarmSession): GitIntegrationRecord | null {
    return readGitIntegrationRecord(session.gitIntegration);
  }

  deliveryTarget(session: SwarmSession): string | null {
    const owner = this.owner(session.id);
    if (owner) return owner.deliveryTarget;
    return shortBranchName(this.integration(session)?.targetRef ?? this.config(session)?.allowedTargetBranches[0] ?? session.targetBranch);
  }

  private isolation(cliId: string, mode: string | null): Partial<DriverIsolationCapability> | null {
    return this.host.isolationFor ? this.host.isolationFor(cliId, mode) : driverIsolationFor(cliId, process.platform, mode);
  }

  /** A nested Swarm serializes on its Workstream's scope; a standalone Swarm on its own. */
  scopeKey(swarmId: string): string {
    return this.owner(swarmId)?.scopeKey ?? gitScopeKey('swarm', swarmId);
  }

  private actorFor(session: SwarmSession, caller: SwarmCaller): GitDeliveryActor {
    if (caller.role === 'coordinator') {
      return {
        role: 'coordinator', label: 'coordinator', agentId: null, worktreePath: null, branch: null, ownsBranch: false,
        baseCommit: null, baseline: null, isolation: null, integrationId: null, pendingAction: null,
      };
    }
    const member = caller.role === 'member' && caller.memberId ? this.store.getMember(caller.memberId) : undefined;
    if (!member || member.swarmId !== session.id || member.state === 'killed') {
      throw new OrchestrationError('operation_rejected', `${caller.role} 不能调用托管 Git 工具。`, { reason: 'permission_denied' });
    }
    let role: GitDeliveryRole = 'swarm-member';
    if (member.readOnly) role = 'read-only';
    else if (member.workspaceMode !== 'worktree' || !member.worktreePath) role = 'inherited-workspace';
    const mode = this.host.launchModeFor?.(member) ?? null;
    return {
      role, label: member.name, agentId: member.id, worktreePath: member.worktreePath, branch: member.branch, ownsBranch: member.ownsBranch,
      baseCommit: member.baseCommit, baseline: member.gitBaseline ?? null, isolation: this.isolation(member.cliId, mode),
      integrationId: member.integrationId ?? null, pendingAction: member.gitPendingAction ?? null,
      driver: { cliId: member.cliId, platform: process.platform, mode },
    };
  }

  private scopeFor(session: SwarmSession): GitDeliveryScope {
    const owner = this.owner(session.id);
    return {
      readOnly: this.store.isSessionReadOnly(session.id),
      repoRootPath: session.repoRootPath,
      config: this.config(session),
      goal: owner ? owner.goal : (isGitDeliveryCeiling(session.gitDeliveryGoal) ? session.gitDeliveryGoal : null),
      parentCeiling: session.memberCeiling,
      deliveryTarget: this.deliveryTarget(session),
      integration: this.integration(session),
    };
  }

  private findByName(session: SwarmSession, ref: string): SwarmMember | null {
    const name = ref.trim().replace(/^@/, '').toLowerCase();
    const all = this.store.listMembers(session.id).filter((m) => m.name === name || m.id === ref.trim());
    return all.find((m) => m.state !== 'killed') ?? all.at(-1) ?? null;
  }

  private source(session: SwarmSession, ref: string): GitDeliverySource | null {
    const member = this.findByName(session, ref);
    if (!member || !member.branch || member.integrationId || member.roleKind !== 'member') return null;
    return { agentId: member.id, label: member.name, branch: member.branch, worktreePath: member.worktreePath && existsSync(member.worktreePath) ? member.worktreePath : null };
  }

  /** A host Git hold (kill itself) does not count: only a process or a running turn does. */
  private memberActive(member: SwarmMember): boolean {
    return this.host.hasLiveWriter(member.id) || member.state === 'working';
  }

  private busyAt(session: SwarmSession, path: string): boolean {
    if (this.host.terminalsAt?.(path)) return true;
    return this.store.listMembers(session.id).some((m) =>
      (samePath(m.cwd, path) || samePath(m.worktreePath, path)) && (m.state !== 'killed' || this.host.hasLiveWriter(m.id)));
  }

  /** A temporary integration member whose integration is paused or taken over by the person: no turn, steer or relaunch. */
  integrationHalt(session: SwarmSession, member: Pick<SwarmMember, 'integrationId'>): string | null {
    if (!member.integrationId) return null;
    const record = this.integration(session);
    if (!record || record.id !== member.integrationId) return null;
    if (record.takenOverByPerson) return '整合已由人接管';
    return record.paused ? '整合已暂停' : null;
  }

  /** A temporary integration member that is not killed (or whose process has not confirmed its exit). */
  integrationWritersLive(swarmId: string, integrationId: string): boolean {
    return this.store.listMembers(swarmId).some((m) => m.integrationId === integrationId && (m.state !== 'killed' || this.host.hasLiveWriter(m.id)));
  }

  private async persist(swarmId: string, edit: (session: SwarmSession) => void): Promise<void> {
    if (this.store.isSessionReadOnly(swarmId)) throw new Error('Swarm 快照只读');
    const session = this.requireSession(swarmId);
    this.store.runMutation(() => {
      edit(session);
      session.updatedAt = this.host.now();
    });
    await this.store.flushDurable();
  }

  private ports(swarmId: string, caller: SwarmCaller): GitDeliveryPorts {
    return {
      scope: () => this.scopeFor(this.requireSession(swarmId)),
      actor: () => this.actorFor(this.requireSession(swarmId), caller),
      resolveSource: (ref) => this.source(this.requireSession(swarmId), ref),
      saveIntegration: (next) => this.persist(swarmId, (session) => { session.gitIntegration = next; }),
      saveActorPending: async (next) => {
        const member = caller.memberId ? this.store.getMember(caller.memberId) : undefined;
        if (!member) throw new Error('no member');
        if (this.store.isSessionReadOnly(swarmId)) throw new Error('Swarm 快照只读');
        this.store.runMutation(() => {
          member.gitPendingAction = next;
          member.updatedAt = this.host.now();
        });
        await this.store.flushDurable();
      },
      assertWriter: () => {
        const member = caller.memberId ? this.store.getMember(caller.memberId) : undefined;
        return Boolean(member && member.state !== 'killed' && this.host.isCurrentWriter(member.id));
      },
      integrationWritersLive: (id) => this.integrationWritersLive(swarmId, id),
      isWorktreeBusy: async (path) => this.busyAt(this.requireSession(swarmId), path),
      cleanupAgent: (ref) => this.cleanupByCoordinator(swarmId, ref),
      scopeKey: () => this.scopeKey(swarmId),
      now: () => this.host.now(),
      ...this.issueSink(swarmId),
      approvals: {
        trusted: () => this.approvalsFor(swarmId).isTrusted(this.scopeKey(swarmId)),
        request: (input) => this.approvalsFor(swarmId).request(this.scopeKey(swarmId), {
          view: { ...input.view, plane: 'swarm', swarmId },
          execute: async () => {
            this.requireSession(swarmId);
            try {
              return await input.execute();
            } finally {
              this.host.changed?.(swarmId, 'swarm:git-approval');
            }
          },
          ...(input.remember ? { remember: input.remember } : {}),
          notify: (text) => {
            if (caller.memberId) this.host.notifyMember?.(caller.memberId, text);
            else if (caller.role === 'coordinator') this.host.notifyCoordinator?.(swarmId, text);
          },
        }),
      },
    };
  }

  private personPorts(swarmId: string): GitPersonPorts {
    return {
      scopeKey: this.scopeKey(swarmId),
      read: () => this.integration(this.requireSession(swarmId)),
      save: (next) => this.persist(swarmId, (s) => { s.gitIntegration = next; }),
      writersLive: () => {
        const record = this.integration(this.requireSession(swarmId));
        return record ? this.integrationWritersLive(swarmId, record.id) : false;
      },
      now: () => this.host.now(),
    };
  }

  /** Runs one managed Git tool for an authenticated Swarm caller. */
  async run(caller: SwarmCaller, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requireSession(caller.swarmId);
    if (caller.role === 'coordinator' && this.owner(caller.swarmId)) {
      throw new OrchestrationError('operation_rejected', '这个 Swarm 属于 Workstream：整合、合并预览和清理由 Orchestrator 在 Workstream 上调用 GitMergePreview / GitMerge / GitCleanup。', { reason: 'permission_denied' });
    }
    try {
      return await new GitDeliveryEngine(this.ports(caller.swarmId, caller)).run(tool, args);
    } catch (error) {
      throw swarmGitError(error);
    }
  }

  /**
   * Non-force cleanup of a member's own worktree through the unified proof (`cleanupAgentWorktree`):
   * kill / auto-cleanup / GitCleanup all use it. Integration members never own the integration worktree.
   */
  async cleanupMember(
    session: SwarmSession,
    member: SwarmMember,
    opts: { ignoreOtherMembers?: boolean; deliveryTarget?: string | null } = {},
  ): Promise<SafeCleanupResult | { ok: false; error: string } | null> {
    if (!member.worktreePath || member.integrationId || member.workspaceMode !== 'worktree') return null;
    if (!existsSync(member.worktreePath)) return null;
    const others = opts.ignoreOtherMembers
      ? false
      : this.store.listMembers(session.id).some((m) => m.id !== member.id && m.state !== 'killed'
        && (samePath(m.cwd, member.worktreePath) || samePath(m.worktreePath, member.worktreePath)));
    const target = opts.deliveryTarget !== undefined ? opts.deliveryTarget : this.deliveryTarget(session);
    return cleanupAgentWorktree({
      repoPath: session.repoRootPath,
      expectedRepoIdentity: member.gitBaseline?.repoIdentity ?? null,
      worktreePath: member.worktreePath,
      branch: member.branch,
      ownsWorktree: true,
      ownsBranch: member.ownsBranch,
      baseCommit: member.baseCommit,
      deliveryTarget: target ? { ref: target } : null,
      activity: {
        users: this.memberActive(member) || others,
        terminals: this.host.terminalsAt?.(member.worktreePath) ?? false,
        setup: false,
        gitWrite: Boolean(member.gitPendingAction),
        paused: false,
      },
    });
  }

  /** GitCleanup(agent) on the Swarm plane: killed members only (kill already ran the same proof once). */
  private async cleanupByCoordinator(swarmId: string, ref: string): Promise<Record<string, unknown>> {
    const session = this.requireSession(swarmId);
    const member = this.findByName(session, ref);
    if (!member) throw new GitDeliveryRefusal('not_found', `找不到成员：${ref}`);
    if (member.integrationId) throw new GitDeliveryRefusal('operation_rejected', `@${member.name} 是临时整合成员，它没有自己的工作树；整合工作树用 GitCleanup(target="integration") 清理。`);
    if (member.state !== 'killed') throw new GitDeliveryRefusal('operation_rejected', `@${member.name} 还在 Swarm 里：先 swarm(action="kill") 结束它，干净的工作树会按同一规则清理。`, { reason: 'agent_not_archived' });
    const result = await this.cleanupMember(session, member);
    if (!result) return { ok: true, agent: member.name, worktreeRemoved: false, branchDeleted: false, kept: [], note: '没有需要清理的独立工作树。' };
    if (!result.ok) return { ok: false, agent: member.name, error: result.error };
    return { ok: true, agent: member.name, worktreeRemoved: result.worktreeRemoved, branchDeleted: result.branchDeleted, kept: result.kept };
  }

  // Person-only operations (IPC) -----------------------------------------------------------------------

  /** The person sets a plain Swarm's delivery ceiling / targets and requested level. */
  async updateConfig(swarmId: string, update: { config?: Partial<GitDeliveryTargetConfig> | null; goal?: GitDeliveryCeiling | null }): Promise<SwarmSession> {
    const session = this.requireSession(swarmId);
    if (this.store.isSessionReadOnly(swarmId)) throw new OrchestrationError('operation_rejected', 'Swarm 快照只读。', { reason: 'state_read_only' });
    if (this.owner(swarmId)) throw new OrchestrationError('operation_rejected', '这个 Swarm 属于 Workstream：请在 Workstream 上修改 Git 交付设置。');
    if (update.goal !== undefined && update.goal !== null && !isGitDeliveryCeiling(update.goal)) {
      throw new OrchestrationError('invalid_argument', `未知的交付级别：${String(update.goal)}`);
    }
    const current = persistedGitDeliveryConfig(session.gitDeliveryConfig);
    await this.persist(swarmId, (s) => {
      if (update.config !== undefined) s.gitDeliveryConfig = update.config === null ? null : readGitDeliveryConfig({ ...(current ?? {}), ...update.config });
      if (update.goal !== undefined) s.gitDeliveryGoal = update.goal;
    });
    const next = this.requireSession(swarmId);
    const after = persistedGitDeliveryConfig(next.gitDeliveryConfig);
    const scope = this.scopeKey(swarmId);
    const center = this.approvalsFor(swarmId);
    // A lowered ceiling, or a ceiling / goal that leaves only keep-changes, ends session trust;
    // requests the new ceiling / goal no longer allow are withdrawn.
    const goal = isGitDeliveryCeiling(next.gitDeliveryGoal) ? next.gitDeliveryGoal : null;
    const cap = lowerGitDelivery(after?.ceiling ?? LEGACY_GIT_DELIVERY_CEILING, goal ?? 'local-commit');
    if (gitDeliveryRank(after?.ceiling ?? LEGACY_GIT_DELIVERY_CEILING) < gitDeliveryRank(current?.ceiling ?? LEGACY_GIT_DELIVERY_CEILING) || cap === 'keep-changes') center.revokeTrust(scope);
    center.pruneAbove(scope, cap, '人降低了交付级别');
    return next;
  }

  /** The person answers one pending Git approval (IPC only); a nested Swarm answers in its Workstream's queue. */
  async respondApproval(swarmId: string, approvalId: string, decision: GitApprovalDecision): Promise<GitApprovalOutcome> {
    this.requireSession(swarmId);
    if (this.store.isSessionReadOnly(swarmId)) throw new OrchestrationError('operation_rejected', 'Swarm 快照只读。', { reason: 'state_read_only' });
    const outcome = await this.approvalsFor(swarmId).respond(this.scopeKey(swarmId), approvalId, decision);
    if (!outcome) throw new OrchestrationError('not_found', `没有编号为 ${approvalId} 的 Git 审批请求（可能已处理或已撤回）。`);
    this.host.changed?.(swarmId, 'swarm:git-approval');
    return outcome;
  }

  /** The person ends session trust (IPC only); for a nested Swarm this is its Workstream's trust. */
  revokeSessionTrust(swarmId: string): { revoked: boolean } {
    this.requireSession(swarmId);
    const revoked = this.approvalsFor(swarmId).revokeTrust(this.scopeKey(swarmId));
    this.host.changed?.(swarmId, 'swarm:git-approval');
    return { revoked };
  }

  /** A killed member's pending requests are withdrawn (it can no longer act on the outcome). */
  pruneMemberApprovals(swarmId: string, memberId: string, why: string): number {
    return this.approvalsFor(swarmId).pruneActor(this.scopeKey(swarmId), { actorId: memberId, plane: 'swarm' }, why);
  }

  /**
   * A Swarm ends: a standalone Swarm's requests and trust disappear without running; a nested Swarm's
   * requests leave its Workstream's queue (the Workstream's trust is not the Swarm's to end).
   */
  clearApprovals(swarmId: string): void {
    const owner = this.owner(swarmId);
    if (!owner) {
      this.ownApprovals.clear(this.scopeKey(swarmId));
      return;
    }
    (owner.approvals ?? this.ownApprovals).pruneSwarm(this.scopeKey(swarmId), swarmId, '这个 Swarm 已移除');
  }

  snapshot(swarmId: string): Record<string, unknown> {
    const session = this.requireSession(swarmId);
    const integration = this.integration(session);
    return {
      swarmId: session.id,
      readOnly: this.store.isSessionReadOnly(session.id),
      ownedByWorkstream: Boolean(this.owner(session.id)),
      config: this.config(session),
      legacy: this.config(session) === null,
      goal: this.scopeFor(session).goal,
      integration,
      integrationWritersLive: integration ? this.integrationWritersLive(session.id, integration.id) : false,
      // A nested Swarm's issues live on its Workstream's snapshot.
      issues: this.owner(session.id) ? [] : gitDeliveryIssuesFor(this.board, session.id, integration).map(({ actorId, ...issue }) => ({ ...issue, memberId: actorId })),
      recentActivity: this.owner(session.id) ? [] : this.board.recent(session.id).map(({ actorId, ...entry }) => ({ ...entry, memberId: actorId })),
      ...this.approvalsFor(session.id).snapshot(this.scopeKey(session.id)),
      members: this.store.listMembers(session.id)
        .filter((m) => m.gitPendingAction || m.integrationId)
        .map((m) => ({ memberId: m.id, name: m.name, pendingAction: m.gitPendingAction ?? null, integrationId: m.integrationId ?? null })),
    };
  }

  /** The person takes the integration over: durable pause first, then every integration member is retired behind its OS exit. */
  async takeover(swarmId: string, retire: (member: SwarmMember) => Promise<void>): Promise<GitIntegrationRecord> {
    const session = this.requireSession(swarmId);
    // Taking over always ends session trust, even when the takeover itself cannot finish.
    this.approvalsFor(swarmId).revokeTrust(this.scopeKey(swarmId));
    const record = this.integration(session);
    if (!record) throw new OrchestrationError('not_found', '这个 Swarm 没有进行中的整合。');
    if (this.store.isSessionReadOnly(swarmId)) throw new OrchestrationError('operation_rejected', 'Swarm 快照只读。', { reason: 'state_read_only' });
    const integrationMembers = () => this.store.listMembers(swarmId).filter((m) => m.integrationId === record.id);
    try {
      return await takeoverGitIntegration({
        ...this.personPorts(swarmId),
        writersLive: () => this.integrationWritersLive(swarmId, record.id),
        stopWriters: async () => {
          for (const member of integrationMembers()) {
            if (member.state !== 'killed' || this.host.hasLiveWriter(member.id)) await retire(member);
          }
        },
      });
    } catch (error) {
      throw swarmGitError(error);
    }
  }

  async resume(swarmId: string): Promise<GitIntegrationRecord> {
    const session = this.requireSession(swarmId);
    if (!this.integration(session)) throw new OrchestrationError('not_found', '这个 Swarm 没有进行中的整合。');
    if (this.store.isSessionReadOnly(swarmId)) throw new OrchestrationError('operation_rejected', 'Swarm 快照只读。', { reason: 'state_read_only' });
    try {
      const next = await resumeGitIntegrationByPerson(this.personPorts(swarmId));
      this.clearIssues(swarmId, { kind: 'recovery_failed' });
      this.clearIssues(swarmId, { kind: 'auth_failed', integration: true });
      return next;
    } catch (error) {
      throw swarmGitError(error);
    }
  }

  /** The person re-checks or drops a stuck pending step: one member's (`memberId`) or the integration's own. */
  async settlePending(swarmId: string, input: { memberId?: string | null; mode: GitSettleMode }): Promise<Record<string, unknown>> {
    const session = this.requireSession(swarmId);
    if (this.store.isSessionReadOnly(swarmId)) throw new OrchestrationError('operation_rejected', 'Swarm 快照只读。', { reason: 'state_read_only' });
    try {
      if (!input.memberId) {
        if (!this.integration(session)) throw new OrchestrationError('not_found', '这个 Swarm 没有进行中的整合。');
        const settled = await settleIntegrationPendingByPerson(this.personPorts(swarmId), input.mode);
        this.clearIssues(swarmId, { kind: 'recovery_failed' });
        this.clearIssues(swarmId, { kind: 'auth_failed', integration: true });
        return { outcome: settled.outcome, integration: settled.integration };
      }
      const member = this.store.getMember(input.memberId);
      if (!member || member.swarmId !== swarmId) throw new OrchestrationError('not_found', `成员不存在：${input.memberId}`);
      const settled = await settleActorPendingByPerson(this.scopeKey(swarmId), {
        read: () => this.store.getMember(member.id)?.gitPendingAction ?? null,
        repoRootPath: member.worktreePath && existsSync(member.worktreePath) ? member.worktreePath : session.repoRootPath,
        save: async (next) => {
          this.store.runMutation(() => {
            member.gitPendingAction = next;
            member.updatedAt = this.host.now();
          });
          await this.store.flushDurable();
        },
      }, input.mode);
      this.clearIssues(swarmId, { kind: 'recovery_failed' });
      this.clearIssues(swarmId, { kind: 'auth_failed', actorId: member.id });
      return { memberId: member.id, name: member.name, ...settled };
    } catch (error) {
      throw swarmGitError(error);
    }
  }

  /** Restart reconciliation of every writable Swarm; read-only snapshots get zero side effects. */
  async recover(): Promise<Array<{ swarmId: string; outcome: string }>> {
    const report: Array<{ swarmId: string; outcome: string }> = [];
    for (const session of this.store.listSessions()) {
      if (this.store.isSessionReadOnly(session.id)) continue;
      try {
        await withGitScopeLock(this.scopeKey(session.id), () => this.recoverOne(session, report));
      } catch (error) {
        console.warn(`[swarm] Git delivery recovery of ${session.id} failed:`, error);
        await this.noteRecoveryFailure(session.id, error);
        report.push({ swarmId: session.id, outcome: 'failed' });
      }
    }
    return report;
  }

  /** A throwing recovery becomes a person-facing issue, also kept on the integration record across restarts. */
  private async noteRecoveryFailure(swarmId: string, error: unknown): Promise<void> {
    const session = this.store.getSession(swarmId);
    const record = session ? this.integration(session) : null;
    const message = `重启后核对 Git 交付记录失败：${error instanceof Error ? error.message : String(error)}`;
    let memberOperation: string | null = null;
    try {
      memberOperation = session ? this.store.listMembers(swarmId).find((m) => m.gitPendingAction)?.gitPendingAction?.operationId ?? null : null;
    } catch {
      // The member records may be exactly what failed to read.
    }
    const operationId = record?.pendingAction?.operationId ?? memberOperation;
    const at = this.host.now();
    this.issueSink(swarmId).reportIssue({ kind: 'recovery_failed', message, operationId, actorId: null, integrationId: record?.id ?? null, at });
    if (!record) return;
    try {
      await this.persist(swarmId, (s) => { s.gitIntegration = { ...record, recoveryError: { message, operationId, at } }; });
    } catch (persistError) {
      console.warn(`[swarm] could not keep the recovery failure of ${swarmId}:`, persistError);
    }
  }

  private async recoverOne(session: SwarmSession, report: Array<{ swarmId: string; outcome: string }>): Promise<void> {
    const record = this.integration(session);
    if (record?.pendingAction) {
      const reconciled = await reconcileGitIntegration(record, this.host.now());
      if (reconciled.changed) await this.persist(session.id, (s) => { s.gitIntegration = reconciled.record; });
      report.push({ swarmId: session.id, outcome: reconciled.outcome });
    }
    for (const member of this.store.listMembers(session.id)) {
      const pending = member.gitPendingAction;
      if (!pending) continue;
      const root = member.worktreePath && existsSync(member.worktreePath) ? member.worktreePath : session.repoRootPath;
      if ((await reconcileActorPending(pending, root)) === null) {
        this.store.runMutation(() => { member.gitPendingAction = null; });
        await this.store.flushDurable();
      }
    }
    // Getting here means this recovery ran to the end, so an earlier failure is settled.
    const latest = this.integration(this.requireSession(session.id));
    if (latest?.recoveryError) await this.persist(session.id, (s) => { s.gitIntegration = withoutRecoveryError(latest); });
    this.clearIssues(session.id, { kind: 'recovery_failed' });
  }
}
