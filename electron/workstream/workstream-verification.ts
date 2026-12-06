import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js';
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
/** Explicit total timeout when draining verifications on app quit (never hang on queued jobs). */
export const DEFAULT_VERIFY_DRAIN_TIMEOUT_MS = 10_000;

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
  /**
   * A verification of `agentId` settled. `taskId` and `snapshotOid` are the ones captured when it
   * was started (the agent may have been given another task since).
   */
  onSettled?: (input: { workstreamId: string; agentId: string; taskId: string | null; snapshotOid: string; record: OrchestrationVerificationRecord; summary: string }) => void;
  /** Fires on queued / running / progress / settled transitions so the UI snapshot refreshes live. */
  onChanged?: (workstreamId: string, reason: string) => void;
  /** Durable outbox of `_verify-*` worktree cleanups (ownership recorded before removal, retried on start). */
  outboxFile?: () => string;
  now?: () => number;
}

/**
 * Host verification for standalone writable task-agents (`verify(scope="member")`, red line 12): the
 * app-configured commands run serially on an immutable snapshot of the agent's own worktree, in a
 * detached `_verify-*` worktree of its repository that is removed afterwards.
 */
interface CleanupIntentRecord {
  repoRootPath: string;
  worktreePath: string;
  recordedAt: string;
}

export class WorkstreamAgentVerifier {
  readonly verification: OrchestrationVerificationService;
  private readonly store: MemoryVerificationStore;
  private readonly started = new Map<string, { taskId: string | null; snapshotOid: string }>();
  private draining = false;
  private disposed = false;

  constructor(private readonly deps: WorkstreamAgentVerifierDeps) {
    const now = deps.now ?? (() => Date.now());
    this.store = new MemoryVerificationStore(now, () => false);
    this.verification = new OrchestrationVerificationService({
      store: this.store,
      cleanup: {
        submit: async (intent) => {
          if (!isVerificationWorktreePath(intent.repoRootPath, intent.worktreePath)) return { removed: false, removedBranch: false };
          return this.cleanup(intent.repoRootPath, intent.worktreePath);
        },
      },
      getConfig: (repo) => this.deps.getVerificationConfig(repo),
      emitChanged: (reason, runId) => {
        if (runId) this.deps.onChanged?.(runId, reason);
      },
      announceVerification: (record) => () => this.announce(record),
      retryHint: '修复后用 verify 重跑。',
      disposed: () => this.disposed,
      now,
    });
  }

  // Cleanup outbox --------------------------------------------------------------------------------

  private readOutbox(): CleanupIntentRecord[] {
    const file = this.deps.outboxFile?.();
    if (!file || !existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { intents?: CleanupIntentRecord[] };
      return Array.isArray(parsed.intents) ? parsed.intents.filter((i) => typeof i?.worktreePath === 'string' && typeof i?.repoRootPath === 'string') : [];
    } catch {
      return [];
    }
  }

  private writeOutbox(intents: CleanupIntentRecord[]): void {
    const file = this.deps.outboxFile?.();
    if (!file) return;
    writeFileDurableSync(durableWriteTempPath(file), file, JSON.stringify({ version: 1, intents }, null, 2));
  }

  /** Records ownership first, removes the detached worktree, and drops the intent only once it is gone. */
  private async cleanup(repoRootPath: string, worktreePath: string): Promise<{ removed: boolean; removedBranch: boolean }> {
    const intents = this.readOutbox().filter((i) => i.worktreePath !== worktreePath);
    this.writeOutbox([...intents, { repoRootPath, worktreePath, recordedAt: new Date().toISOString() }]);
    const removed = await removeDetachedReviewWorktree(repoRootPath, worktreePath).catch(() => ({ removed: false }));
    if (removed.removed || !existsSync(worktreePath)) this.writeOutbox(this.readOutbox().filter((i) => i.worktreePath !== worktreePath));
    return { removed: removed.removed, removedBranch: false };
  }

  /** Start-up reconciliation: retries cleanups a crash or failed removal left behind. Returns the paths still pending. */
  async recover(): Promise<string[]> {
    for (const intent of this.readOutbox()) {
      if (!isVerificationWorktreePath(intent.repoRootPath, intent.worktreePath)) {
        this.writeOutbox(this.readOutbox().filter((i) => i.worktreePath !== intent.worktreePath));
        continue;
      }
      if (!existsSync(intent.worktreePath)) {
        this.writeOutbox(this.readOutbox().filter((i) => i.worktreePath !== intent.worktreePath));
        continue;
      }
      await this.cleanup(intent.repoRootPath, intent.worktreePath);
    }
    return this.readOutbox().map((i) => i.worktreePath);
  }

  private announce(record: OrchestrationVerificationRecord): void {
    if (!record.dispatchId) return;
    const origin = this.started.get(record.id) ?? { taskId: null, snapshotOid: record.snapshotOid };
    this.started.delete(record.id);
    const label = record.status === 'passed' ? '通过' : record.status === 'failed' ? '未通过' : record.status === 'error' ? '无法执行' : '被中断';
    const detail = record.status === 'passed'
      ? record.results.map((r) => `✓ ${r.name}`).join(' · ')
      : formatVerificationFailures(record, 600);
    try {
      this.deps.onSettled?.({
        workstreamId: record.runId, agentId: record.dispatchId, taskId: origin.taskId, snapshotOid: origin.snapshotOid, record,
        summary: `宿主验证${label}（快照 ${record.snapshotOid.slice(0, 10)}）${detail ? `：${detail}` : ''}`,
      });
    } catch (error) {
      console.warn('[workstream] verification listener failed:', error);
    }
  }

  /** Queues the configured checks on the agent's current worktree snapshot and returns at once. */
  async verifyAgent(
    workstream: Workstream,
    agent: WorkstreamAgent,
    actor: 'person' | 'orchestrator' = 'orchestrator',
    opts: { taskId?: string | null } = {},
  ): Promise<Record<string, unknown>> {
    if (this.draining || this.disposed) {
      throw new WorkstreamError('operation_rejected', '宿主验证服务正在关闭，无法排队新的验证任务。');
    }
    if (agent.archived === 'computer-deleted') {
      throw new WorkstreamError('agent_deleted', `@${agent.handle} 已归档且工作区已删除，无法运行宿主验证。`);
    }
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
    const boundTaskId = opts.taskId !== undefined ? opts.taskId : agent.taskId;
    if (!this.started.has(record.id)) this.started.set(record.id, { taskId: boundTaskId, snapshotOid: snap.snapshotOid });
    return {
      verificationId: record.id, status: record.status, snapshotOid: record.snapshotOid,
      note: '已排队，在独立的只读快照工作树中运行设置页确认的命令；结果出来后会作为消息发给你，并记入看板。',
    };
  }

  latestFor(agentId: string): OrchestrationVerificationRecord | null {
    return this.store.listVerifications({ dispatchId: agentId }).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1) ?? null;
  }

  /** All in-memory standalone verification records for a Workstream, sorted oldest to newest. */
  listForWorkstream(workstreamId: string): OrchestrationVerificationRecord[] {
    return this.store.listVerifications({ runId: workstreamId }).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  waitFor(id: string): Promise<OrchestrationVerificationRecord | undefined> {
    return this.verification.waitFor(id);
  }

  /**
   * Cancels queued (unstarted) verifications so a backlog never stalls exit, waits with an explicit
   * total timeout for any currently running verification to settle, records any leftover `_verify-*`
   * worktree in the durable outbox if the timeout expires, and always disposes.
   */
  async drainAndDispose(timeoutMs = DEFAULT_VERIFY_DRAIN_TIMEOUT_MS): Promise<{ drained: boolean; timedOut: boolean; cancelledQueued: number }> {
    this.draining = true;
    const nowIso = new Date((this.deps.now ?? (() => Date.now()))()).toISOString();
    const records = this.store.listVerifications();
    let cancelledQueued = 0;
    const running: OrchestrationVerificationRecord[] = [];
    for (const record of records) {
      if (record.status === 'queued') {
        this.store.updateVerification(record.id, {
          status: 'interrupted',
          error: '应用正在退出，排队中的宿主验证已取消。',
          endedAt: nowIso,
        });
        cancelledQueued += 1;
      } else if (record.status === 'running') {
        running.push(record);
      }
    }
    const boundedTimeout = Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_VERIFY_DRAIN_TIMEOUT_MS);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (running.length > 0) {
        if (boundedTimeout === 0) {
          timedOut = true;
        } else {
          const outcome = await Promise.race([
            Promise.all(running.map((r) => this.verification.waitFor(r.id))).then(() => 'drained' as const),
            new Promise<'timeout'>((resolve) => {
              timer = setTimeout(() => resolve('timeout'), boundedTimeout);
            }),
          ]);
          timedOut = outcome === 'timeout';
        }
      }
      if (timedOut) {
        // Persist any still-running `_verify-*` worktree to the outbox before dispose aborts cleanup.
        const intents = this.readOutbox();
        let added = false;
        for (const r of this.store.listVerifications()) {
          if (r.status !== 'running' || !r.worktreeName) continue;
          const worktreePath = join(dirname(r.repoRootPath), `${basename(r.repoRootPath)}.aha-worktrees`, r.worktreeName);
          if (!isVerificationWorktreePath(r.repoRootPath, worktreePath)) continue;
          if (!intents.some((i) => i.worktreePath === worktreePath)) {
            intents.push({ repoRootPath: r.repoRootPath, worktreePath, recordedAt: nowIso });
            added = true;
          }
        }
        if (added) this.writeOutbox(intents);
      }
    } finally {
      if (timer) clearTimeout(timer);
      this.dispose();
    }
    return { drained: !timedOut, timedOut, cancelledQueued };
  }

  dispose(): void {
    this.disposed = true;
    this.verification.dispose();
  }
}
