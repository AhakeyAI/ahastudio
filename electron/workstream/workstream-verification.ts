import { randomUUID } from 'node:crypto';
import { isVerificationWorktreePath } from '../orchestration/cleanup-git-executor.js';
import type { OrchestrationVerificationRecord } from '../orchestration/orchestration-types.js';
import type { VerificationRepoConfig } from '../orchestration/verification-config.js';
import {
  formatVerificationFailures,
  OrchestrationVerificationService,
  type VerificationCreateInput,
  type VerificationStore,
  type VerificationUpdatePatch,
} from '../orchestration/verification-service.js';
import { captureWorkerSnapshotOid, removeDetachedReviewWorktree } from '../orchestration/worker-git-integration.js';
import { WorkstreamError, type Workstream, type WorkstreamAgent } from './workstream-types.js';

const MAX_RECORDS_PER_AGENT = 10;

function cloneRecord(record: OrchestrationVerificationRecord): OrchestrationVerificationRecord {
  return { ...record, results: record.results.map((r) => ({ ...r })) };
}

/**
 * In-memory records for standalone task-agent verifications. They are evidence for the agent and
 * the board; the snapshot each one is bound to stays in Git, so nothing needs to survive a restart.
 */
class MemoryVerificationStore implements VerificationStore {
  private readonly records = new Map<string, OrchestrationVerificationRecord>();

  constructor(private readonly now: () => number, private readonly readOnly: () => boolean) {}

  isReadOnly(): boolean {
    return this.readOnly();
  }

  listVerifications(filter: { runId?: string; dispatchId?: string; scope?: OrchestrationVerificationRecord['scope'] } = {}): OrchestrationVerificationRecord[] {
    return [...this.records.values()]
      .filter((v) => (!filter.runId || v.runId === filter.runId) && (!filter.dispatchId || v.dispatchId === filter.dispatchId) &&
        (!filter.scope || v.scope === filter.scope))
      .map(cloneRecord);
  }

  getVerification(id: string): OrchestrationVerificationRecord | undefined {
    const record = this.records.get(id);
    return record ? cloneRecord(record) : undefined;
  }

  createVerification(input: VerificationCreateInput): OrchestrationVerificationRecord {
    const record: OrchestrationVerificationRecord = {
      ...input, id: `wsver_${randomUUID().replace(/-/g, '').slice(0, 12)}`, status: 'queued', results: [],
      createdAt: new Date(this.now()).toISOString(), startedAt: null, endedAt: null, announcedAt: null, hostId: 'local',
    };
    this.records.set(record.id, record);
    const settled = [...this.records.values()]
      .filter((v) => v.dispatchId === record.dispatchId && v.status !== 'queued' && v.status !== 'running')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const old of settled.slice(0, Math.max(0, settled.length - MAX_RECORDS_PER_AGENT))) this.records.delete(old.id);
    return cloneRecord(record);
  }

  updateVerification(id: string, patch: VerificationUpdatePatch): OrchestrationVerificationRecord | undefined {
    const current = this.records.get(id);
    if (!current) return undefined;
    const next = { ...current } as OrchestrationVerificationRecord & Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (key === 'error' && value === null) delete next.error;
      else next[key] = key === 'results' ? (value as OrchestrationVerificationRecord['results']).map((r) => ({ ...r })) : value;
    }
    this.records.set(id, next);
    return cloneRecord(next);
  }

  runMutation<T>(fn: () => T): T {
    return fn();
  }

  async flushDurable(): Promise<void> {}
}

export interface WorkstreamAgentVerifierDeps {
  /** Person-confirmed verification settings for a repository root (settings UI only, I3). Never read from the repo. */
  getVerificationConfig: (repoRootPath: string) => VerificationRepoConfig | null;
  /** A verification of `agentId` settled (passed / failed / error / interrupted). */
  onSettled?: (input: { workstreamId: string; agentId: string; record: OrchestrationVerificationRecord; summary: string }) => void;
  now?: () => number;
}

/**
 * Host verification for standalone writable task-agents (`verify(scope="member")`, red line 12): the
 * app-configured commands run serially on an immutable snapshot of the agent's own worktree, in a
 * detached `_verify-*` worktree of its repository that is removed afterwards.
 */
export class WorkstreamAgentVerifier {
  readonly verification: OrchestrationVerificationService;
  private readonly store: MemoryVerificationStore;
  private disposed = false;

  constructor(private readonly deps: WorkstreamAgentVerifierDeps) {
    const now = deps.now ?? (() => Date.now());
    this.store = new MemoryVerificationStore(now, () => false);
    this.verification = new OrchestrationVerificationService({
      store: this.store,
      cleanup: {
        submit: async (intent) => {
          if (!isVerificationWorktreePath(intent.repoRootPath, intent.worktreePath)) return { removed: false, removedBranch: false };
          const removed = await removeDetachedReviewWorktree(intent.repoRootPath, intent.worktreePath);
          return { removed: removed.removed, removedBranch: false };
        },
      },
      getConfig: (repo) => this.deps.getVerificationConfig(repo),
      emitChanged: () => {},
      announceVerification: (record) => () => this.announce(record),
      retryHint: '修复后用 verify 重跑。',
      disposed: () => this.disposed,
      now,
    });
  }

  private announce(record: OrchestrationVerificationRecord): void {
    if (!record.dispatchId) return;
    const label = record.status === 'passed' ? '通过' : record.status === 'failed' ? '未通过' : record.status === 'error' ? '无法执行' : '被中断';
    const detail = record.status === 'passed'
      ? record.results.map((r) => `✓ ${r.name}`).join(' · ')
      : formatVerificationFailures(record, 600);
    try {
      this.deps.onSettled?.({
        workstreamId: record.runId, agentId: record.dispatchId, record,
        summary: `宿主验证${label}（快照 ${record.snapshotOid.slice(0, 10)}）${detail ? `：${detail}` : ''}`,
      });
    } catch (error) {
      console.warn('[workstream] verification listener failed:', error);
    }
  }

  /** Queues the configured checks on the agent's current worktree snapshot and returns at once. */
  async verifyAgent(workstream: Workstream, agent: WorkstreamAgent, actor: 'person' | 'orchestrator' = 'orchestrator'): Promise<Record<string, unknown>> {
    if (agent.workspaceMode !== 'worktree' || !agent.worktreePath) {
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 没有独立 worktree，无需宿主验证。`);
    }
    const repo = workstream.repos.find((r) => r.repoId === agent.repoId);
    if (!repo) throw new WorkstreamError('operation_rejected', `@${agent.handle} 没有绑定仓库，无法确定验证配置。`);
    if (!this.verification.configFor(repo.rootPath)) {
      throw new WorkstreamError('operation_rejected', '该仓库尚未配置宿主验证命令；请让人在设置 → 编排 → 宿主验证中配置并确认。', { reason: 'verification_unconfigured' });
    }
    const snap = await captureWorkerSnapshotOid(agent.worktreePath, { rejectStagedDivergence: true });
    if (snap.stagedDivergentFiles.length > 0) {
      throw new WorkstreamError('operation_rejected', `暂存区与工作区不一致：${snap.stagedDivergentFiles.join(', ')}。请统一后再 verify。`);
    }
    if (!snap.snapshotOid) throw new WorkstreamError('operation_rejected', `无法读取 ${agent.worktreePath} 的 Git 快照。`);
    const record = this.verification.enqueue({
      scope: 'worker', runId: workstream.id, dispatchId: agent.id, snapshotOid: snap.snapshotOid,
      repoRootPath: repo.rootPath, trigger: 'manual', actor, rerun: true,
    });
    return {
      verificationId: record.id, status: record.status, snapshotOid: record.snapshotOid,
      note: '已排队，在独立的只读快照工作树中运行设置页确认的命令；结果出来后会作为消息发给你，并记入看板。',
    };
  }

  latestFor(agentId: string): OrchestrationVerificationRecord | null {
    return this.store.listVerifications({ dispatchId: agentId }).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1) ?? null;
  }

  waitFor(id: string): Promise<OrchestrationVerificationRecord | undefined> {
    return this.verification.waitFor(id);
  }

  dispose(): void {
    this.disposed = true;
    this.verification.dispose();
  }
}
