import { existsSync } from 'node:fs';
import {
  driverIsolationFor,
  GitDeliveryEngine,
  GitDeliveryRefusal,
  reconcileActorPending,
  reconcileGitIntegration,
  resumeGitIntegration,
  type GitDeliveryActor,
  type GitDeliveryPorts,
  type GitDeliveryScope,
  type GitDeliverySource,
  type GitIntegrationRecord,
  type GitPendingAction,
} from '../agent-runtime/git-delivery-tools.js';
import {
  isGitDeliveryCeiling,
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
  /** A process of the agent may still write (runner fence or nested Swarm fence). */
  hasLiveWriter(agent: WorkstreamAgent): boolean;
  /** A turn runs, is being delivered, or messages are queued for the agent. */
  isAgentActive(agent: WorkstreamAgent): boolean;
  /** The calling agent is its worktree's current single writer (registered runtime, no lifecycle hold). */
  isCurrentWriter(agent: WorkstreamAgent): boolean;
  /** Verified isolation of a CLI; default `driverIsolationFor` (nothing verified yet). */
  isolationFor?(cliId: string): Partial<DriverIsolationCapability> | null;
  /** Person terminals open in a directory (unknown to the headless host: false). */
  terminalsAt?(path: string): boolean;
  now?(): string;
}

/** Engine refusals become Workstream errors (HTTP 403 / 400 / 404 / 409). */
export function workstreamGitError(error: unknown): unknown {
  if (error instanceof GitDeliveryRefusal) return new WorkstreamError(error.code, error.message, error.data);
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
 * `workstream.json` (and makes it durable) before the Git side effect.
 */
export class WorkstreamGitDelivery {
  constructor(private readonly host: WorkstreamGitHost) {}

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

  private isolation(cliId: string): Partial<DriverIsolationCapability> | null {
    return this.host.isolationFor ? this.host.isolationFor(cliId) : driverIsolationFor(cliId);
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
    return {
      role, label: agent.handle, agentId: agent.id, worktreePath: agent.worktreePath, branch: agent.branch, ownsBranch: agent.ownsBranch,
      baseCommit: agent.baseCommit, baseline: agent.gitBaseline ?? null, isolation: this.isolation(agent.cliId),
      integrationId: agent.integrationId ?? null, pendingAction: agent.gitPendingAction ?? null,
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
    return this.store.listAgents(ws.id, { includeArchived: true }).some((a) =>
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
    const patch: { gitDeliveryConfig?: GitDeliveryTargetConfig | null; gitDeliveryGoal?: GitDeliveryCeiling | null } = {};
    if (update.config !== undefined) patch.gitDeliveryConfig = update.config === null ? null : readGitDeliveryConfig({ ...(ws.gitDeliveryConfig ?? {}), ...update.config });
    if (update.goal !== undefined) {
      if (update.goal !== null && !isGitDeliveryCeiling(update.goal)) throw new WorkstreamError('invalid_argument', `未知的交付级别：${String(update.goal)}`);
      patch.gitDeliveryGoal = update.goal;
    }
    const next = this.store.updateWorkstreamGit(ws.id, patch);
    await this.store.flushWorkstreamDurable(ws.id);
    return next;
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
    const record = ws.gitIntegration;
    if (!record) throw new WorkstreamError('not_found', '这个 Workstream 没有进行中的整合。');
    const next: GitIntegrationRecord = { ...record, paused: true, takenOverByPerson: true, pauseReason: 'taken_over', updatedAt: this.now() };
    this.store.updateWorkstreamGit(ws.id, { gitIntegration: next });
    await this.store.flushWorkstreamDurable(ws.id);
    for (const agent of this.store.listAgents(ws.id, { includeArchived: true })) {
      if (agent.integrationId === record.id) await stopAgent(agent);
    }
    return next;
  }

  /** The person hands the integration back; refused while an integration agent may still write. */
  async resume(workstreamId: string): Promise<GitIntegrationRecord> {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    const record = ws.gitIntegration;
    if (!record) throw new WorkstreamError('not_found', '这个 Workstream 没有进行中的整合。');
    if (this.integrationWritersLive(ws.id, record.id)) {
      throw new WorkstreamError('operation_rejected', '临时整合 Agent 仍在运行；先让它停下再恢复。', { reason: 'writer_still_running' });
    }
    const next = await resumeGitIntegration(record, this.now());
    if (!next) throw new WorkstreamError('operation_rejected', '无法读取整合工作树的状态，暂时不能恢复。', { reason: 'unknown_outcome' });
    this.store.updateWorkstreamGit(ws.id, { gitIntegration: next });
    await this.store.flushWorkstreamDurable(ws.id);
    return next;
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
        let changed = false;
        if (ws.gitIntegration?.pendingAction) {
          const reconciled = await reconcileGitIntegration(ws.gitIntegration, this.now());
          if (reconciled.changed) {
            this.store.updateWorkstreamGit(ws.id, { gitIntegration: reconciled.record });
            changed = true;
          }
          report.push({ workstreamId: ws.id, outcome: reconciled.outcome });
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
      } catch (error) {
        console.warn(`[workstream] Git delivery recovery of ${ws.id} failed:`, error);
      }
    }
    return report;
  }
}
