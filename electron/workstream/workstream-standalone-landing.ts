import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildRunAdversarialReviewTask,
  evaluateAdversarialVerdict,
  summarizeVerificationForReview,
} from '../orchestration/adversarial-review.js';
import { headlessWorkerSupportError } from '../orchestration/headless-workers.js';
import type {
  OrchestrationReviewFinding,
  OrchestrationReviewVerdict,
  OrchestrationVerificationRecord,
} from '../orchestration/orchestration-types.js';
import { resolveReviewPolicy, type ReviewPolicySetting } from '../orchestration/review-policy.js';
import {
  captureWorkerSnapshotOid,
  createDetachedReviewWorktree,
  detectReviewWorktreeMutation,
  inspectCommitRangeDiff,
  integrateWorkerChanges,
  isGitCommitAncestor,
  removeDetachedReviewWorktree,
  resolveBranchRefOid,
} from '../orchestration/worker-git-integration.js';
import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js';
import { BLIND_REVIEW_REPORT_INSTRUCTION } from '../swarm/swarm-prompts.js';
import type { SwarmLandingGate } from '../swarm/swarm-types.js';
import type { WorkstreamAgentRunner } from './workstream-agent-runner.js';
import type { WorkstreamCaller } from './workstream-permissions.js';
import type { WorkstreamStore } from './workstream-store.js';
import type { WorkstreamTaskStore } from './workstream-tasks.js';
import {
  WorkstreamError,
  type Workstream,
  type WorkstreamAgent,
  type WorkstreamPublishIntent,
  type WorkstreamRepoBinding,
  type WorkstreamTask,
} from './workstream-types.js';
import type { WorkstreamAgentVerifier } from './workstream-verification.js';
import type { WorkstreamWakeEvent } from './workstream-wake-queue.js';

const STATUS_LABELS: Record<string, string> = { passed: '通过', failed: '未通过', error: '无法执行', interrupted: '被中断' };
/** Verdictless turns a standalone blind reviewer may retry with host feedback before failing closed (I5). */
const MAX_BLIND_REVIEW_NUDGES = 2;

export const STANDALONE_BLIND_REVIEWER_PREAMBLE = [
  'You are an independent, read-only exit blind reviewer for one AhaStudio Workstream task.',
  'Review ONLY the detached read-only snapshot worktree and diff given in your brief. Do NOT modify files, create commits, or assume context outside the snapshot.',
  'Prefer read-only file/search tools and simple read-only git commands (`git diff`, `git log`, `git show`; no chaining, pipes or redirection).',
  'When your review is complete, call `post_message` exactly once with `verdict` ("pass" | "reject"), `findings` (each with severity P0|P1|P2, location, title, evidence, fix), and a concise `text` summary.',
].join('\n');

interface ActiveBlindReviewer {
  workstreamId: string;
  taskId: string;
  repoRootPath: string;
  worktreePath: string;
  headCommit: string;
  brief: string;
}

interface ReviewCleanupIntent {
  repoRootPath: string;
  worktreePath: string;
  recordedAt: string;
}

export interface WorkstreamStandaloneLandingHost {
  store: WorkstreamStore;
  tasks: WorkstreamTaskStore;
  runner: WorkstreamAgentRunner;
  verifier: WorkstreamAgentVerifier | null;
  availableClis: () => readonly string[];
  getReviewPolicy: () => ReviewPolicySetting;
  requirePersonTurnConfirmation: (sessionId: string | null, sinceIso: string, label: string) => void;
  notifyOrchestrator: (workstreamId: string, event: WorkstreamWakeEvent) => void;
  revokeAgentCredentials: (agentId: string) => void;
  outcomeRefusal: (agent: WorkstreamAgent, message: string, reason: string) => Promise<WorkstreamError>;
  now: () => number;
  isClosed: () => boolean;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function createFreshGate(input: {
  headCommit: string | null;
  blindReviewRequired: boolean;
  publishSummary?: string | null;
  skipBlindReviewReason?: string | null;
}): SwarmLandingGate {
  return {
    status: 'idle',
    headCommit: input.headCommit,
    verificationId: null,
    blindReviewRequired: input.blindReviewRequired,
    blindReviewMemberId: null,
    blindReviewStatus: 'none',
    blindReviewCliId: null,
    blindReviewSingleCli: false,
    blindReviewFindings: [],
    blindReviewSummary: null,
    blindReviewNudges: 0,
    skipBlindReviewReason: input.skipBlindReviewReason ?? null,
    awaitingSince: null,
    publishSummary: input.publishSummary ?? null,
    publishedCommit: null,
    publishedAt: null,
  };
}

/**
 * Full Git exit gate for standalone writable task-agents (`deliveryTarget === 'local-main'`):
 * snapshot capture → persisted host verification (I6) → isolated cross-CLI blind review governed by
 * app-side `reviewPolicy` (I5/D2) → `awaiting_confirmation` → durable `beforePublish` intent +
 * `integrateWorkerChanges` + startup reconciliation (I4) → clean owned-branch post-publish cleanup.
 */
export class WorkstreamStandaloneLanding {
  private readonly advancing = new Set<string>();
  private readonly activeReviewers = new Map<string, ActiveBlindReviewer>();

  constructor(private readonly host: WorkstreamStandaloneLandingHost) {}

  private nowIso(): string {
    return new Date(this.host.now()).toISOString();
  }

  private reviewOutboxPath(): string {
    return join(this.host.store.rootDir(), 'review-cleanup-outbox.json');
  }

  private readReviewOutbox(): ReviewCleanupIntent[] {
    const file = this.reviewOutboxPath();
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { intents?: ReviewCleanupIntent[] };
      return Array.isArray(parsed.intents)
        ? parsed.intents.filter((i) => typeof i?.repoRootPath === 'string' && typeof i?.worktreePath === 'string')
        : [];
    } catch {
      return [];
    }
  }

  private writeReviewOutbox(intents: ReviewCleanupIntent[]): void {
    const file = this.reviewOutboxPath();
    writeFileDurableSync(durableWriteTempPath(file), file, JSON.stringify({ version: 1, intents }, null, 2));
  }

  private recordReviewWorktreeCleanup(repoRootPath: string, worktreePath: string): void {
    const existing = this.readReviewOutbox().filter((i) => i.worktreePath !== worktreePath);
    this.writeReviewOutbox([...existing, { repoRootPath, worktreePath, recordedAt: this.nowIso() }]);
  }

  private async cleanupReviewWorktree(repoRootPath: string, worktreePath: string): Promise<void> {
    this.recordReviewWorktreeCleanup(repoRootPath, worktreePath);
    const removed = await removeDetachedReviewWorktree(repoRootPath, worktreePath).catch(() => ({ removed: false }));
    if (removed.removed || !existsSync(worktreePath)) {
      this.writeReviewOutbox(this.readReviewOutbox().filter((i) => i.worktreePath !== worktreePath));
    }
  }

  private resolveStandaloneAgent(workstreamId: string, task: WorkstreamTask): WorkstreamAgent | null {
    const assigned = task.assigneeAgentId ? this.host.store.getAgent(workstreamId, task.assigneeAgentId) : undefined;
    if (assigned && !assigned.readOnly && assigned.archived !== 'computer-deleted' && Boolean(assigned.worktreePath)) {
      return assigned;
    }
    const byTask = this.host.store.listAgents(workstreamId, { includeArchived: true }).find(
      (a) => a.taskId === task.id && !a.readOnly && a.archived !== 'computer-deleted' && Boolean(a.worktreePath),
    );
    return byTask ?? assigned ?? null;
  }

  private resolveRepo(ws: Workstream, task: WorkstreamTask, agent: WorkstreamAgent | null): WorkstreamRepoBinding | null {
    const repoId = agent?.repoId ?? task.repoId;
    return repoId ? ws.repos.find((r) => r.repoId === repoId) ?? null : null;
  }

  private effectivePolicyFor(repoRootPath: string): {
    configured: ReturnType<WorkstreamAgentVerifier['verification']['configFor']>;
    hasRequiredVerification: boolean;
    effectivePolicy: 'strict' | 'coordinator';
  } {
    const configured = this.host.verifier?.verification.configFor(repoRootPath) ?? null;
    const hasRequiredVerification = Boolean(
      configured &&
      configured.config.policy === 'required' &&
      configured.config.commands.some((c) => c.required),
    );
    const effectivePolicy = resolveReviewPolicy(this.host.getReviewPolicy(), hasRequiredVerification);
    return { configured, hasRequiredVerification, effectivePolicy };
  }

  // Entry point: MCP `publish_to_main` for standalone `local-main` tasks (P1-01) ----------------

  async publishToMain(
    caller: WorkstreamCaller,
    taskId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const workstreamId = caller.workstreamId;
    this.host.store.assertWritable(workstreamId);
    const ws = this.host.store.getWorkstream(workstreamId);
    if (!ws) throw new WorkstreamError('not_found', `Workstream 不存在：${workstreamId}`);
    const task = this.host.tasks.readTask(ws.id, taskId);
    if (!task) throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    if (task.deliveryTarget !== 'local-main') {
      throw new WorkstreamError('operation_rejected', `${task.id} 的交付目标不是 local-main，不能发布到本地主线。`);
    }
    if (task.swarmSessionId) {
      throw new WorkstreamError('operation_rejected', `${task.id} 绑定了嵌套 Swarm，请走 Swarm 出口闸门。`);
    }

    // Chat confirmation path: `publish_to_main(taskId, confirmHead)` (S2.5 parity).
    const confirmHead = str(args.confirmHead);
    if (confirmHead) {
      const gate = task.landingGate;
      if (!gate || gate.status !== 'awaiting_confirmation' || !gate.awaitingSince || !gate.headCommit) {
        throw new WorkstreamError('operation_rejected', `${task.id} 的出口闸门还没有等待人确认，不能转达合入确认。`);
      }
      if (gate.headCommit !== confirmHead) {
        throw new WorkstreamError('operation_rejected', `提交已变化（期望 ${confirmHead.slice(0, 10)}，当前 ${gate.headCommit.slice(0, 10)}），请重新核对后再确认。`);
      }
      if (caller.role === 'orchestrator') {
        this.host.requirePersonTurnConfirmation(caller.sessionId, gate.awaitingSince, '合入主线');
      }
      const published = await this.confirmLanding(ws.id, task.id, confirmHead);
      return {
        taskId: task.id,
        landingGate: published,
        note: `已合入本地目标分支（${(published.publishedCommit ?? confirmHead).slice(0, 10)}，未推送远端）。`,
      };
    }

    const summary = str(args.summary);
    if (!summary) {
      throw new WorkstreamError('invalid_argument', 'publish_to_main 需要 summary（四段验收简报）。');
    }
    const agent = this.resolveStandaloneAgent(ws.id, task);
    if (!agent || agent.readOnly || !agent.worktreePath || agent.archived === 'computer-deleted') {
      throw new WorkstreamError('operation_rejected', `${task.id} 没有可发布的可写独立 worktree。`);
    }
    if (agent.lastOutcomeUnknown) {
      throw await this.host.outcomeRefusal(agent, `@${agent.handle} 上一轮结果未知（I4 门禁），请先核对并确认结果后再 publish_to_main。`, 'outcome_unknown_requires_ack');
    }
    if (this.host.runner.isRunning(agent.id) || agent.status === 'running') {
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 仍在执行回合，请等其完成后再 publish_to_main。`);
    }
    const repo = this.resolveRepo(ws, task, agent);
    if (!repo) {
      throw new WorkstreamError('operation_rejected', `找不到 ${task.id} 绑定的目标仓库，无法发起发布。`);
    }
    const snap = await captureWorkerSnapshotOid(agent.worktreePath, { rejectStagedDivergence: true });
    if (snap.stagedDivergentFiles.length > 0) {
      throw new WorkstreamError('operation_rejected', `暂存区与工作区不一致：${snap.stagedDivergentFiles.join(', ')}。请统一后再 publish_to_main。`);
    }
    if (!snap.snapshotOid) {
      throw new WorkstreamError('operation_rejected', `无法读取 ${agent.worktreePath} 的 Git 快照。`);
    }
    const head = snap.snapshotOid;
    const { effectivePolicy } = this.effectivePolicyFor(repo.rootPath);
    const skip = str(args.skipBlindReviewReason) ?? null;
    if (skip && effectivePolicy === 'strict') {
      throw new WorkstreamError(
        'operation_rejected',
        '当前审查策略为 strict（或该仓库未配置必需宿主验证），不能跳过出口盲审（I5/D2）。',
        { reason: 'blind_review_required' },
      );
    }
    const existing = task.landingGate;
    const sameHead = Boolean(existing && existing.headCommit === head && existing.status !== 'published');
    if (skip && sameHead && existing?.blindReviewStatus === 'rejected') {
      throw new WorkstreamError('operation_rejected', '出口盲审已对当前快照给出 REJECT，不能跳过；修复后再发布（I5）。');
    }

    const blindReviewRequired = effectivePolicy === 'strict' ? true : ws.autonomy.defaultBlindReview !== false;
    let nextGate: SwarmLandingGate;
    if (sameHead && existing) {
      const resetSkipped = existing.blindReviewStatus === 'skipped' && !skip;
      nextGate = {
        ...existing,
        blindReviewRequired,
        blindReviewStatus: resetSkipped ? 'none' : existing.blindReviewStatus,
        publishSummary: summary.slice(0, 8_000),
        skipBlindReviewReason: skip,
      };
    } else {
      nextGate = createFreshGate({
        headCommit: head,
        blindReviewRequired,
        publishSummary: summary.slice(0, 8_000),
        skipBlindReviewReason: skip,
      });
    }

    const statusPatch = task.status === 'todo' || task.status === 'in_progress'
      ? { status: 'in_review' as const }
      : {};
    this.host.tasks.updateTask(ws.id, task.id, { ...statusPatch, landingGate: nextGate });
    await this.advanceGate(ws.id, task.id);
    const updated = this.host.tasks.readTask(ws.id, task.id)!;
    return {
      taskId: task.id,
      landingGate: updated.landingGate,
    };
  }

  // Gate state machine: verification → blind review → awaiting_confirmation ---------------------

  async advanceGate(workstreamId: string, taskId: string): Promise<void> {
    const key = `${workstreamId}:${taskId}`;
    if (this.advancing.has(key) || this.host.isClosed()) return;
    this.advancing.add(key);
    try {
      await this.advanceGateOnce(workstreamId, taskId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!this.host.isClosed() && !this.host.store.isWorkstreamReadOnly(workstreamId)) {
        this.host.store.appendBoardEvent(workstreamId, {
          kind: 'landing',
          from: 'host',
          taskId,
          summary: `[gate] ${taskId} 出口闸门推进失败：${msg}`,
          refs: [{ type: 'task', value: taskId }],
        });
        this.host.notifyOrchestrator(workstreamId, {
          priority: 'P1',
          kind: 'notice',
          text: `${taskId} 出口闸门推进失败：${msg}`,
        });
      }
    } finally {
      this.advancing.delete(key);
    }
  }

  private async advanceGateOnce(workstreamId: string, taskId: string): Promise<void> {
    if (this.host.isClosed() || this.host.store.isWorkstreamReadOnly(workstreamId)) return;
    const ws = this.host.store.getWorkstream(workstreamId);
    const task = ws ? this.host.tasks.readTask(workstreamId, taskId) : null;
    if (!ws || !task || task.deliveryTarget !== 'local-main' || task.swarmSessionId) return;
    let gate = task.landingGate;
    if (!gate || gate.publishSummary === null || gate.status === 'published' || !gate.headCommit) return;

    const agent = this.resolveStandaloneAgent(workstreamId, task);
    const repo = this.resolveRepo(ws, task, agent);
    if (!agent || !agent.worktreePath || !repo) return;

    // Ensure the worktree snapshot has not drifted since the request was created (I5/I6).
    const snap = await captureWorkerSnapshotOid(agent.worktreePath, { rejectStagedDivergence: false }).catch(() => null);
    if (snap?.snapshotOid && snap.snapshotOid !== gate.headCommit) {
      const { effectivePolicy } = this.effectivePolicyFor(repo.rootPath);
      const reset = createFreshGate({
        headCommit: snap.snapshotOid,
        blindReviewRequired: effectivePolicy === 'strict' ? true : ws.autonomy.defaultBlindReview !== false,
      });
      this.host.tasks.updateTask(workstreamId, task.id, { landingGate: reset });
      this.host.store.appendBoardEvent(workstreamId, {
        kind: 'landing',
        from: 'host',
        taskId: task.id,
        summary: `[gate] ${task.id} 的快照已变为 ${snap.snapshotOid.slice(0, 10)}，之前的 publish_to_main 请求作废；请重新调用。`,
        refs: [{ type: 'task', value: task.id }],
      });
      this.host.notifyOrchestrator(workstreamId, {
        priority: 'P1',
        kind: 'notice',
        text: `${task.id} 的快照已变为 ${snap.snapshotOid.slice(0, 10)}，之前的 publish_to_main 请求作废；确认后请重新调用 publish_to_main(taskId="${task.id}")。`,
      });
      return;
    }

    const head = gate.headCommit;
    const { configured, effectivePolicy } = this.effectivePolicyFor(repo.rootPath);

    // Stage 1: Persisted host verification (I6).
    if (this.host.verifier && configured && configured.config.policy !== 'off') {
      const passed = this.host.verifier.findMatchingPassed({
        workstreamId,
        taskId: task.id,
        agentId: agent.id,
        repoRootPath: repo.rootPath,
        snapshotOid: head,
        configHash: configured.configHash,
      });
      if (passed) {
        if (gate.verificationId !== passed.id) {
          gate = { ...gate, verificationId: passed.id };
          this.host.tasks.updateTask(workstreamId, task.id, { landingGate: gate });
        }
      } else {
        const matching = this.host.verifier.listMatching({
          workstreamId,
          taskId: task.id,
          agentId: agent.id,
          repoRootPath: repo.rootPath,
          snapshotOid: head,
        }).filter((v) => v.configHash === configured.configHash);
        const latest = matching.at(-1) ?? null;
        const settledBad = latest && (latest.status === 'failed' || latest.status === 'error');
        if (settledBad && configured.config.policy === 'required') {
          gate = { ...gate, status: 'idle', verificationId: latest.id, awaitingSince: null };
          this.host.tasks.updateTask(workstreamId, task.id, { landingGate: gate });
          const label = STATUS_LABELS[latest.status] ?? latest.status;
          this.host.store.appendBoardEvent(workstreamId, {
            kind: 'landing',
            from: 'host',
            taskId: task.id,
            summary: `[gate] ${task.id} 快照 ${head.slice(0, 10)} 宿主验证${label}，不能发布到 ${repo.defaultBranch}（I6）。`,
            refs: [{ type: 'task', value: task.id }],
          });
          this.host.notifyOrchestrator(workstreamId, {
            priority: 'P1',
            kind: 'notice',
            text: `${task.id} 快照 ${head.slice(0, 10)} 宿主验证${label}，不能发布到 ${repo.defaultBranch}（I6）。修复后请重新验证再 publish_to_main(taskId="${task.id}")。`,
          });
          return;
        }
        if (!settledBad) {
          if (latest && (latest.status === 'queued' || latest.status === 'running')) {
            gate = { ...gate, status: 'verifying', verificationId: latest.id, awaitingSince: null };
            this.host.tasks.updateTask(workstreamId, task.id, { landingGate: gate });
            return;
          }
          const queued = await this.host.verifier.verifyAgent(ws, agent, 'orchestrator', {
            taskId: task.id,
            expectedSnapshotOid: head,
            rerun: true,
          });
          const verificationId = typeof queued.verificationId === 'string' ? queued.verificationId : null;
          const queuedStatus = typeof queued.status === 'string' ? queued.status : 'queued';
          if (queuedStatus === 'queued' || queuedStatus === 'running') {
            gate = { ...gate, status: 'verifying', verificationId, awaitingSince: null };
            this.host.tasks.updateTask(workstreamId, task.id, { landingGate: gate });
            return;
          }
          if (verificationId) {
            gate = { ...gate, verificationId };
            this.host.tasks.updateTask(workstreamId, task.id, { landingGate: gate });
          }
        }
      }
    }

    // Stage 2: Cross-CLI exit blind review (I5 / D2).
    const blindReviewRequired = effectivePolicy === 'strict' ? true : gate.blindReviewRequired;
    const canSkip =
      effectivePolicy === 'coordinator' &&
      Boolean(gate.skipBlindReviewReason?.trim()) &&
      gate.blindReviewStatus !== 'rejected';
    const needsReview = effectivePolicy === 'strict' ? true : (blindReviewRequired && !canSkip);

    if (gate.blindReviewRequired !== blindReviewRequired) {
      gate = { ...gate, blindReviewRequired };
      this.host.tasks.updateTask(workstreamId, task.id, { landingGate: gate });
    }

    if (needsReview) {
      if (gate.blindReviewStatus === 'running') return;
      if (gate.blindReviewStatus === 'rejected') {
        if (gate.status !== 'idle' || gate.awaitingSince) {
          gate = { ...gate, status: 'idle', awaitingSince: null };
          this.host.tasks.updateTask(workstreamId, task.id, { landingGate: gate });
        }
        return;
      }
      if (gate.blindReviewStatus !== 'passed') {
        await this.startBlindReview(ws, task, agent, repo, head, gate);
        return;
      }
    } else if (gate.blindReviewStatus !== 'skipped' && gate.blindReviewStatus !== 'passed') {
      gate = { ...gate, blindReviewStatus: 'skipped' };
      this.host.tasks.updateTask(workstreamId, task.id, { landingGate: gate });
    }

    // Stage 3: All gates green → awaiting human confirmation.
    if (gate.status !== 'awaiting_confirmation') {
      const awaitingSince = this.nowIso();
      gate = { ...gate, status: 'awaiting_confirmation', awaitingSince };
      const statusPatch = task.status === 'todo' || task.status === 'in_progress'
        ? { status: 'in_review' as const }
        : {};
      this.host.tasks.updateTask(workstreamId, task.id, { ...statusPatch, landingGate: gate });
      const skipNote = gate.skipBlindReviewReason ? `（盲审已跳过：${gate.skipBlindReviewReason}）` : '';
      this.host.store.appendBoardEvent(workstreamId, {
        kind: 'landing',
        from: 'host',
        taskId: task.id,
        summary: `[gate] ${task.id} 快照 ${head.slice(0, 10)} 已通过出口检查${skipNote}，等待人确认合入本地 ${repo.defaultBranch}。`,
        refs: [{ type: 'task', value: task.id }],
      });
      this.host.notifyOrchestrator(workstreamId, {
        priority: 'P1',
        kind: 'notice',
        text: `${task.id} 快照 ${head.slice(0, 10)} 已全部绿灯${skipNote}，等待人工确认合入本地 ${repo.defaultBranch}：人可以点「确认合入主线」，也可以在主对话里回复确认，你再在那一轮调用 publish_to_main(taskId="${task.id}", confirmHead="${head}")。`,
      });
    }
  }

  /** Called by WorkstreamService when a standalone task-agent verification settles. */
  onVerificationSettled(
    workstreamId: string,
    agentId: string,
    taskId: string | null,
    snapshotOid: string,
    record: OrchestrationVerificationRecord,
  ): void {
    if (this.host.isClosed() || this.host.store.isWorkstreamReadOnly(workstreamId) || !taskId) return;
    const task = this.host.tasks.readTask(workstreamId, taskId);
    if (!task || task.swarmSessionId) return;
    const ws = this.host.store.getWorkstream(workstreamId);
    if (!ws) return;

    const currentGate = task.landingGate;
    // Initialize an idle gate for `local-main` tasks on first verification so the panel displays it.
    if (!currentGate) {
      if (task.deliveryTarget !== 'local-main') return;
      const { effectivePolicy } = this.effectivePolicyFor(record.repoRootPath);
      const created = createFreshGate({
        headCommit: snapshotOid,
        blindReviewRequired: effectivePolicy === 'strict' ? true : ws.autonomy.defaultBlindReview !== false,
      });
      if (record.status === 'passed') created.verificationId = record.id;
      this.host.tasks.updateTask(workstreamId, task.id, { landingGate: created });
      return;
    }

    if (currentGate.status === 'published') return;
    if (currentGate.headCommit && currentGate.headCommit !== snapshotOid) return;

    if (record.status === 'passed') {
      const nextGate: SwarmLandingGate = {
        ...currentGate,
        headCommit: currentGate.headCommit ?? snapshotOid,
        verificationId: record.id,
      };
      this.host.tasks.updateTask(workstreamId, task.id, { landingGate: nextGate });
      if (nextGate.publishSummary !== null) {
        void this.advanceGate(workstreamId, task.id);
      }
      return;
    }

    // I6: a non-passing rerun must never keep `awaiting_confirmation` greenlit.
    const configured = this.host.verifier?.verification.configFor(record.repoRootPath);
    const demoteToIdle = configured?.config.policy === 'required' || currentGate.status === 'verifying';
    const nextGate: SwarmLandingGate = {
      ...currentGate,
      ...(demoteToIdle
        ? { status: 'idle' as const, verificationId: record.id, awaitingSince: null }
        : { verificationId: null }),
    };
    this.host.tasks.updateTask(workstreamId, task.id, { landingGate: nextGate });
    if (nextGate.publishSummary !== null && !demoteToIdle && configured?.config.policy === 'advisory') {
      void this.advanceGate(workstreamId, task.id);
    }
    void agentId;
  }

  // Cross-CLI exit blind review (P1-02 / I5) ----------------------------------------------------

  private async startBlindReview(
    ws: Workstream,
    task: WorkstreamTask,
    agent: WorkstreamAgent,
    repo: WorkstreamRepoBinding,
    head: string,
    gate: SwarmLandingGate,
  ): Promise<void> {
    const capable = this.host.availableClis().filter((cli) => !headlessWorkerSupportError(cli, 'read-only'));
    const authorClis = new Set<string>([...agent.authorCliHistory, agent.cliId]);
    const heterogeneous = capable.filter((cli) => !authorClis.has(cli));
    const cliId = heterogeneous[0] ?? capable[0];
    if (!cliId) {
      throw new WorkstreamError('operation_rejected', '本机没有可运行只读盲审的 CLI。');
    }
    const singleCli = heterogeneous.length === 0;
    const { worktreePath } = await createDetachedReviewWorktree({
      mainRepoRoot: repo.rootPath,
      snapshotOid: head,
      reviewSlug: `ws-${task.id.toLowerCase()}`,
    });
    // Record ownership immediately after creation so any subsequent crash cleans up the detached review worktree.
    this.recordReviewWorktreeCleanup(repo.rootPath, worktreePath);
    try {
      const diff = await inspectCommitRangeDiff({
        repoPath: repo.rootPath,
        baseCommit: agent.baseCommit ?? head,
        targetCommit: head,
        branch: agent.branch,
      });
      const verificationRecord = gate.verificationId ? this.host.verifier?.getRecord(gate.verificationId) ?? null : null;
      const evidence = summarizeVerificationForReview(verificationRecord);
      const built = buildRunAdversarialReviewTask({
        runId: `${ws.id}:${task.id}`,
        runObjective: `${task.id}: ${task.title}${task.notes ? `\n\n${task.notes.slice(0, 2_000)}` : ''}`,
        diff,
        integratedWorkers: [],
        reviewRound: 1,
        maxRounds: 1,
        mcpEnabled: true,
        hostVerification: evidence,
        reportInstruction: BLIND_REVIEW_REPORT_INSTRUCTION,
      });
      const ctx = built.taskContext;
      const brief = [
        built.taskSpec,
        ...(ctx.background ? ['', ctx.background] : []),
        ...(ctx.constraints?.length ? ['', 'Constraints:', ...ctx.constraints.map((c) => `- ${c}`)] : []),
        ...(ctx.files?.length ? ['', 'Changed files:', ...ctx.files.map((f) => `- ${f}`)] : []),
        '',
        `Snapshot worktree (read-only): ${worktreePath}`,
      ].join('\n');

      const taskSlug = task.id.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 14) || 'task';
      const handle = `reviewer-${taskSlug}-${randomUUID().replace(/-/g, '').slice(0, 6)}`;
      const reviewer = this.host.store.insertAgent(ws.id, {
        role: 'blind-reviewer',
        title: `盲审 ${task.id} (${cliId})`,
        handle,
        cliId,
        readOnly: true,
        repoId: repo.repoId,
        taskId: task.id,
        cwd: worktreePath,
        workspaceMode: 'worktree',
        worktreePath,
        branch: null,
        ownsBranch: false,
        baseCommit: head,
        swarmSessionId: null,
        swarmMemberId: null,
      });

      this.activeReviewers.set(reviewer.id, {
        workstreamId: ws.id,
        taskId: task.id,
        repoRootPath: repo.rootPath,
        worktreePath,
        headCommit: head,
        brief,
      });

      const nextGate: SwarmLandingGate = {
        ...gate,
        status: 'blind_reviewing',
        blindReviewMemberId: reviewer.id,
        blindReviewStatus: 'running',
        blindReviewCliId: cliId,
        blindReviewSingleCli: singleCli,
        blindReviewFindings: [],
        blindReviewSummary: null,
        blindReviewNudges: 0,
        awaitingSince: null,
      };
      this.host.tasks.updateTask(ws.id, task.id, { landingGate: nextGate });
      this.host.store.appendBoardEvent(ws.id, {
        kind: 'blind-review',
        from: 'host',
        to: [reviewer.handle],
        taskId: task.id,
        summary: `[gate] ${task.id} 出口盲审已启动：${cliId}${singleCli ? '（single-cli：本机所有 CLI 都写过代码，无法异构）' : ''}，审查 ${head.slice(0, 10)}。`,
        refs: [{ type: 'task', value: task.id }],
      });
      this.host.runner.enqueueMessage(ws.id, reviewer.id, brief);
    } catch (error) {
      await this.cleanupReviewWorktree(repo.rootPath, worktreePath);
      throw error;
    }
  }

  /** Information-firewalled `read_board` for a standalone `blind-reviewer`: returns only its own brief. */
  readBlindReviewBrief(caller: WorkstreamCaller): Record<string, unknown> {
    if (caller.role !== 'blind-reviewer' || !caller.agentId) {
      throw new WorkstreamError('permission_denied', '只有出口盲审者可以读取盲审简报。', { reason: 'permission_denied' });
    }
    const active = this.activeReviewers.get(caller.agentId);
    if (!active) return { posts: [], lastSeq: 0 };
    return {
      posts: [{
        seq: 1,
        channel: 'main',
        from: 'host',
        text: active.brief,
        blindScopeMemberId: caller.agentId,
        createdAt: this.nowIso(),
      }],
      lastSeq: 1,
    };
  }

  /** Structured verdict submission via `post_message(verdict, findings, text)` (I5). */
  async submitBlindReview(
    caller: WorkstreamCaller,
    input: { text?: unknown; verdict?: unknown; findings?: unknown },
  ): Promise<Record<string, unknown>> {
    if (caller.role !== 'blind-reviewer' || !caller.agentId) {
      throw new WorkstreamError('permission_denied', '只有出口盲审者可以提交结论。', { reason: 'permission_denied' });
    }
    const active = this.activeReviewers.get(caller.agentId);
    if (!active || active.workstreamId !== caller.workstreamId) {
      throw new WorkstreamError('operation_rejected', '这次盲审已结束或已过期，结论只能提交一次。');
    }
    const task = this.host.tasks.readTask(active.workstreamId, active.taskId);
    const gate = task?.landingGate;
    if (!task || !gate || gate.blindReviewMemberId !== caller.agentId || gate.blindReviewStatus !== 'running') {
      throw new WorkstreamError('operation_rejected', '这次盲审已结束或已过期，结论只能提交一次。');
    }

    const summaryText = typeof input.text === 'string' ? input.text : '';
    const verdict: OrchestrationReviewVerdict | null =
      input.verdict === 'pass' || input.verdict === 'reject' ? input.verdict : null;
    const integrity = await detectReviewWorktreeMutation(active.worktreePath, active.headCommit);
    const evaluation = evaluateAdversarialVerdict({
      verdict,
      findings: input.findings as OrchestrationReviewFinding[] | undefined,
      summary: summaryText,
      mutatedWorkspace: integrity.mutated,
      verificationFailed: integrity.verificationFailed,
      downgradeP2OnlyReject: true,
    });
    const passed = evaluation.effectiveVerdict === 'pass';
    const notes = [
      ...(evaluation.downgradedFromP2OnlyReject ? ['只有 P2 建议，按 I5 降级为通过。'] : []),
      ...(evaluation.overriddenByBlockingFindings ? ['存在 P0/P1，改判为 REJECT。'] : []),
      ...(evaluation.overriddenByWorkspaceIntegrity ? [`盲审者改动了快照（${integrity.reason ?? 'integrity check failed'}），结论作废为 REJECT。`] : []),
      ...(verdict === null ? ['没有给出有效 verdict，按失败关闭处理为 REJECT。'] : []),
    ];
    const findingLines = evaluation.findings.map((f) => `- ${f.severity} ${f.location}: ${f.title}`);
    const reviewerAgent = this.host.store.getAgent(active.workstreamId, caller.agentId);
    const cliLabel = reviewerAgent?.cliId ?? gate.blindReviewCliId ?? 'reviewer';
    const boardSummary = `[blind review ${passed ? 'PASS' : 'REJECT'}] ${task.id} (${cliLabel} @ ${active.headCommit.slice(0, 10)})${notes.length ? `（${notes.join(' ')}）` : ''}\n${summaryText.trim().slice(0, 4_000)}${findingLines.length ? `\n${findingLines.join('\n')}` : ''}`;

    const nextGate: SwarmLandingGate = gate.headCommit === active.headCommit
      ? {
        ...gate,
        blindReviewStatus: passed ? 'passed' : 'rejected',
        blindReviewFindings: evaluation.findings,
        blindReviewSummary: summaryText.trim().slice(0, 4_000) || (notes.join(' ') || null),
        blindReviewMemberId: null,
        ...(!passed ? { status: 'idle' as const, awaitingSince: null } : {}),
      }
      : {
        ...gate,
        blindReviewMemberId: null,
      };
    this.host.tasks.updateTask(active.workstreamId, task.id, { landingGate: nextGate });
    await this.host.store.flushDurable();

    const ev = this.host.store.appendBoardEvent(active.workstreamId, {
      kind: 'blind-review',
      from: reviewerAgent?.handle ?? caller.handle,
      to: ['orchestrator'],
      taskId: task.id,
      summary: boardSummary,
      refs: [{ type: 'task', value: task.id }],
    });

    if (!passed) {
      this.host.notifyOrchestrator(active.workstreamId, {
        priority: 'P1',
        kind: 'notice',
        text: `${task.id} 出口盲审未通过（REJECT）：${notes.join(' ') || summaryText.trim().slice(0, 400) || '请查看盲审发现并修复后重新发布。'}`,
      });
    }

    const reviewerId = caller.agentId;
    setImmediate(() => {
      void this.retireBlindReviewer(reviewerId).then(() => {
        if (passed && !this.host.isClosed()) {
          void this.advanceGate(active.workstreamId, active.taskId);
        }
      });
    });

    return {
      seq: ev.seq,
      effectiveVerdict: evaluation.effectiveVerdict,
      blocking: evaluation.blockingFindings.length,
    };
  }

  /** Bounded feedback nudges on verdictless turns, then fail-closed reject (I5). */
  async onBlindReviewerTurnEnded(agent: WorkstreamAgent): Promise<void> {
    if (agent.role !== 'blind-reviewer') return;
    const active = this.activeReviewers.get(agent.id);
    if (!active) return;
    const task = this.host.tasks.readTask(active.workstreamId, active.taskId);
    const gate = task?.landingGate;
    if (task && gate && gate.blindReviewMemberId === agent.id && gate.blindReviewStatus === 'running') {
      const nudges = gate.blindReviewNudges ?? 0;
      if (!agent.archived && !this.host.isClosed() && nudges < MAX_BLIND_REVIEW_NUDGES) {
        this.host.tasks.updateTask(active.workstreamId, task.id, {
          landingGate: { ...gate, blindReviewNudges: nudges + 1 },
        });
        const commands = (this.host.verifier?.verification.configFor(active.repoRootPath)?.config.commands ?? [])
          .map((c) => `\`${c.command}\``);
        const nudge = [
          `Your turn ended before you called \`post_message\` with the verdict, so nothing was recorded. Finish the review now:`,
          '- Prefer your read-only file/search tools and single simple git commands (`git diff`, `git log`, `git show`; no chaining, pipes or redirection). Most other shell commands are auto-denied in this sandbox.',
          ...(commands.length ? [`- Repository check commands if needed: ${commands.join(' or ')}.`] : []),
          '- End by calling `post_message` exactly once with `verdict` ("pass" | "reject"), `findings` and a concise `text` summary.',
        ].join('\n');
        this.host.runner.enqueueMessage(active.workstreamId, agent.id, nudge);
        return;
      }
      await this.failClosedBlindReview(active, agent, agent.lastError ?? '盲审者结束本轮但没有提交 verdict。');
    }
    await this.retireBlindReviewer(agent.id);
  }

  /** Crashed / unexpectedly exited standalone blind reviewer immediately fails closed (I5). */
  async onBlindReviewerUnexpectedExit(agent: WorkstreamAgent, reason: string): Promise<void> {
    if (agent.role !== 'blind-reviewer') return;
    const active = this.activeReviewers.get(agent.id);
    if (!active) return;
    const task = this.host.tasks.readTask(active.workstreamId, active.taskId);
    const gate = task?.landingGate;
    if (task && gate && gate.blindReviewMemberId === agent.id && gate.blindReviewStatus === 'running') {
      await this.failClosedBlindReview(active, agent, `盲审进程异常退出（${reason}），未提交 verdict。`);
    }
    await this.retireBlindReviewer(agent.id);
  }

  private async failClosedBlindReview(active: ActiveBlindReviewer, agent: WorkstreamAgent, summary: string): Promise<void> {
    if (this.host.store.isWorkstreamReadOnly(active.workstreamId)) return;
    const task = this.host.tasks.readTask(active.workstreamId, active.taskId);
    const gate = task?.landingGate;
    if (!task || !gate || gate.blindReviewMemberId !== agent.id) return;
    this.host.tasks.updateTask(active.workstreamId, task.id, {
      landingGate: {
        ...gate,
        blindReviewStatus: 'rejected',
        blindReviewSummary: summary,
        blindReviewMemberId: null,
        status: 'idle',
        awaitingSince: null,
      },
    });
    this.host.store.appendBoardEvent(active.workstreamId, {
      kind: 'blind-review',
      from: 'host',
      to: ['orchestrator'],
      taskId: task.id,
      summary: `[blind review REJECT] ${task.id} (${agent.cliId}) 未提交有效 verdict，按失败关闭处理：${summary}`,
      refs: [{ type: 'task', value: task.id }],
    });
    this.host.notifyOrchestrator(active.workstreamId, {
      priority: 'P1',
      kind: 'notice',
      text: `${task.id} 出口盲审失败关闭（${summary}），不能合入本地主线；修复或重试后再 publish_to_main(taskId="${task.id}")。`,
    });
  }

  private async retireBlindReviewer(agentId: string): Promise<void> {
    const active = this.activeReviewers.get(agentId);
    this.activeReviewers.delete(agentId);
    this.host.revokeAgentCredentials(agentId);
    try {
      await this.host.runner.stopAgent(agentId);
    } catch (error) {
      console.warn('[workstream] blind reviewer stop failed:', error);
    }
    if (active) {
      await this.cleanupReviewWorktree(active.repoRootPath, active.worktreePath);
      if (!this.host.store.isWorkstreamReadOnly(active.workstreamId)) {
        const current = this.host.store.getAgent(active.workstreamId, agentId);
        if (current && !current.archived) {
          try {
            this.host.store.archiveAgent(active.workstreamId, agentId, { keepWorkspace: false, force: true });
          } catch (error) {
            console.warn('[workstream] blind reviewer archive failed:', error);
          }
        }
      }
    }
  }

  // Confirm publish + durable intent + startup reconciliation (I4 / I5 / I6 / P2-05 / P2-08) -----

  async confirmLanding(workstreamId: string, taskId: string, headCommit: string): Promise<SwarmLandingGate> {
    this.host.store.assertWritable(workstreamId);
    const ws = this.host.store.getWorkstream(workstreamId);
    if (!ws) throw new WorkstreamError('not_found', `Workstream 不存在：${workstreamId}`);
    const initialTask = this.host.tasks.readTask(ws.id, taskId);
    if (!initialTask) throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    if (initialTask.deliveryTarget !== 'local-main') {
      throw new WorkstreamError('operation_rejected', `${initialTask.id} 的交付目标不是 local-main，无需本地合入闸门。`);
    }
    if (initialTask.swarmSessionId) {
      throw new WorkstreamError('operation_rejected', `${initialTask.id} 绑定了嵌套 Swarm，请走 Swarm 出口闸门。`);
    }
    const initialGate = initialTask.landingGate;
    if (!initialGate || initialGate.status !== 'awaiting_confirmation' || !initialGate.headCommit) {
      throw new WorkstreamError('operation_rejected', `${initialTask.id} 当前不在等待确认合入状态。`);
    }
    if (initialGate.headCommit !== headCommit) {
      throw new WorkstreamError('operation_rejected', `提交已变化（期望 ${headCommit.slice(0, 10)}，当前 ${initialGate.headCommit.slice(0, 10)}），请重新核对后再确认。`);
    }
    const initialAgent = this.resolveStandaloneAgent(ws.id, initialTask);
    if (!initialAgent || initialAgent.readOnly || !initialAgent.worktreePath || initialAgent.archived === 'computer-deleted') {
      throw new WorkstreamError('operation_rejected', `${initialTask.id} 没有可合入的独立 worktree，无法执行本地合入。`);
    }

    return this.host.runner.withLifecycleHold(initialAgent.id, '合入', async () => {
      this.host.store.assertWritable(workstreamId);
      const currentWs = this.host.store.getWorkstream(ws.id);
      if (!currentWs) throw new WorkstreamError('not_found', `Workstream 不存在：${ws.id}`);
      let task = this.host.tasks.readTask(ws.id, taskId);
      if (!task) throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
      if (task.publishIntent) {
        await this.reconcileTaskPublishIntent(ws.id, task);
        task = this.host.tasks.readTask(ws.id, taskId)!;
        if (task.landingGate?.status === 'published') return task.landingGate;
      }
      if (task.deliveryTarget !== 'local-main') {
        throw new WorkstreamError('operation_rejected', `${task.id} 的交付目标不是 local-main，无需本地合入闸门。`);
      }
      if (task.swarmSessionId) {
        throw new WorkstreamError('operation_rejected', `${task.id} 绑定了嵌套 Swarm，请走 Swarm 出口闸门。`);
      }
      const gate = task.landingGate;
      if (!gate || gate.status !== 'awaiting_confirmation' || !gate.headCommit) {
        throw new WorkstreamError('operation_rejected', `${task.id} 当前不在等待确认合入状态。`);
      }
      if (gate.headCommit !== headCommit) {
        throw new WorkstreamError('operation_rejected', `提交已变化（期望 ${headCommit.slice(0, 10)}，当前 ${gate.headCommit.slice(0, 10)}），请重新核对后再确认。`);
      }
      const agent = this.host.store.getAgent(ws.id, initialAgent.id);
      if (!agent || agent.readOnly || !agent.worktreePath || agent.archived === 'computer-deleted') {
        throw new WorkstreamError('operation_rejected', `${task.id} 没有可合入的独立 worktree，无法执行本地合入。`);
      }
      if (agent.lastOutcomeUnknown) {
        throw await this.host.outcomeRefusal(agent, `@${agent.handle} 上一轮结果未知（I4 门禁），请先核对并确认结果后再合入。`, 'outcome_unknown_requires_ack');
      }

      // P2-08: actively executing/waiting agents block immediately; idle resident drivers are stopped
      // cleanly right before Git integration once policy/review/verification gates have passed.
      const hasPendingPermission = this.host.runner.listPermissionRequests(ws.id).some((p) => p.agentId === agent.id);
      if (this.host.runner.isRunning(agent.id) || agent.status === 'running' || hasPendingPermission) {
        throw new WorkstreamError('operation_rejected', `@${agent.handle} 仍在写入 worktree，请等其回合结束后再合入。`);
      }

      const repo = this.resolveRepo(currentWs, task, agent);
      if (!repo) {
        throw new WorkstreamError('operation_rejected', `找不到 ${task.id} 绑定的目标仓库，无法合入。`);
      }

      // P1-02 / I5 / D2: re-check effective reviewPolicy at the critical publish point.
      const { configured, effectivePolicy } = this.effectivePolicyFor(repo.rootPath);
      if (gate.blindReviewStatus === 'rejected') {
        throw new WorkstreamError('operation_rejected', `${task.id} 的出口盲审已驳回（I5），修复并重新验证后再合入。`);
      }
      if (effectivePolicy === 'strict' && gate.blindReviewStatus !== 'passed') {
        throw new WorkstreamError(
          'operation_rejected',
          `${task.id} 当前审查策略为 strict（或未配置必需宿主验证），必须通过出口盲审后才能合入本地 ${repo.defaultBranch}（I5/D2）。`,
        );
      }
      if (gate.blindReviewRequired && !gate.skipBlindReviewReason && gate.blindReviewStatus !== 'passed') {
        throw new WorkstreamError('operation_rejected', `${task.id} 尚未通过出口盲审（I5），不能合入本地 ${repo.defaultBranch}。`);
      }

      // P1-03 / I6: strictly re-check persisted verification record against
      // { workstreamId, taskId, agentId, repoRootPath, snapshotOid, configHash, status }.
      // Never trust a bare `Boolean(gate.verificationId)`.
      if (this.host.verifier) {
        const matchingRecords = this.host.verifier.listMatching({
          workstreamId: ws.id,
          taskId: task.id,
          agentId: agent.id,
          repoRootPath: repo.rootPath,
          snapshotOid: headCommit,
        });
        if (matchingRecords.some((v) => v.status === 'queued' || v.status === 'running')) {
          throw new WorkstreamError('operation_rejected', `${task.id} 当前提交的宿主验证正在运行中，请等待完成后再确认合入。`);
        }
        const latestCurrent = configured
          ? matchingRecords.filter((v) => v.configHash === configured.configHash).at(-1) ?? null
          : matchingRecords.at(-1) ?? null;
        if (
          latestCurrent &&
          (latestCurrent.status === 'failed' ||
            latestCurrent.status === 'error' ||
            (latestCurrent.status === 'interrupted' && configured?.config.policy === 'required'))
        ) {
          throw new WorkstreamError('operation_rejected', `${task.id} 当前提交的宿主验证未通过（${latestCurrent.status}），不能合入本地 ${repo.defaultBranch}（I6）。`);
        }
        if (configured && configured.config.policy === 'required') {
          const passed = this.host.verifier.findMatchingPassed({
            workstreamId: ws.id,
            taskId: task.id,
            agentId: agent.id,
            repoRootPath: repo.rootPath,
            snapshotOid: headCommit,
            configHash: configured.configHash,
          });
          if (!passed) {
            throw new WorkstreamError(
              'operation_rejected',
              `${task.id} 所属仓库已启用必需宿主验证，当前提交与当前验证配置下尚无持久化的通过记录，不能合入本地 ${repo.defaultBranch}（I6）。`,
            );
          }
        }
      }

      // P2-08: gracefully stop an idle resident driver inside the hold so OS exit is confirmed before Git writes.
      if (this.host.runner.hasLiveWriter(agent.id)) {
        await this.host.runner.stopRuntime(agent.id, 'stopping idle resident driver before landing');
      }
      if (this.host.runner.hasLiveWriter(agent.id)) {
        throw new WorkstreamError('operation_rejected', `@${agent.handle} 仍在写入 worktree，请等其进程退出后再合入。`);
      }

      // Capture the actual owned branch HEAD right before integration so post-publish CAS deletion verifies exact OID (P2-05).
      const branchHeadBeforePublish = agent.ownsBranch && agent.branch
        ? await resolveBranchRefOid(repo.rootPath, agent.branch)
        : null;

      // P1-04 / I4: persist durable publishIntent inside `beforePublish` BEFORE Git advances `refs/heads/<targetBranch>`.
      let result: Awaited<ReturnType<typeof integrateWorkerChanges>>;
      try {
        result = await integrateWorkerChanges({
          targetRepoPath: repo.rootPath,
          worktreePath: agent.worktreePath,
          recordedBaseCommit: agent.baseCommit,
          expectedSnapshotOid: headCommit,
          expectedTargetRef: `refs/heads/${repo.defaultBranch}`,
          mode: 'squash',
          commitMessage: `${task.id}: ${task.title}\n\n${gate.publishSummary ?? ''}`.trim(),
          beforePublish: async (pub) => {
            const intent: WorkstreamPublishIntent = {
              targetBranch: pub.target,
              targetRepoPath: repo.rootPath,
              preparedCommit: pub.commit,
              beforeCommit: pub.before,
              sourceHead: pub.sourceHead,
              headCommit,
              recordedAt: this.nowIso(),
            };
            this.host.tasks.updateTask(ws.id, task.id, { publishIntent: intent });
            await this.host.store.flushDurable();
          },
        });
      } catch (error) {
        const latest = this.host.tasks.readTask(ws.id, task.id);
        if (latest?.publishIntent) {
          await this.reconcileTaskPublishIntent(ws.id, latest).catch(() => undefined);
        }
        throw error;
      }
      if (!result.integrated && !result.noChanges) {
        this.host.tasks.updateTask(ws.id, task.id, { publishIntent: null });
        throw new WorkstreamError('operation_rejected', result.message, { conflictFiles: result.conflictFiles });
      }

      const publishedGate: SwarmLandingGate = {
        ...gate,
        status: 'published',
        publishedCommit: result.integratedCommit ?? headCommit,
        publishedAt: this.nowIso(),
      };
      this.host.tasks.updateTask(ws.id, task.id, { landingGate: publishedGate, status: 'done', publishIntent: null });
      await this.host.store.flushDurable();
      this.host.store.appendBoardEvent(ws.id, {
        kind: 'landing',
        from: 'user',
        taskId: task.id,
        summary: `人确认合入 ${task.id} 至本地 ${repo.defaultBranch}（${(publishedGate.publishedCommit ?? headCommit).slice(0, 10)}，未推送远端）`,
        refs: [{ type: 'task', value: task.id }],
      });

      // §7.5 & P2-05: clean owned worktree + branch after squash publish; dirty worktrees stay preserved.
      if (currentWs.autonomy.autoCleanupAfterPublish && !agent.archived) {
        try {
          this.host.revokeAgentCredentials(agent.id);
          await this.host.runner.stopAgent(agent.id);
          let removedWorkspace = false;
          let keepReason: string | null = null;
          try {
            await this.host.runner.removeWorkspace(currentWs, agent, {
              allowSquashCasDelete: Boolean(branchHeadBeforePublish),
              expectedBranchOid: branchHeadBeforePublish,
            });
            removedWorkspace = true;
          } catch (error) {
            keepReason = error instanceof Error ? error.message : String(error);
          }
          this.host.store.archiveAgent(ws.id, agent.id, { keepWorkspace: !removedWorkspace, force: true });
          this.host.store.appendBoardEvent(ws.id, {
            kind: 'landing',
            from: 'host',
            to: [agent.handle],
            taskId: task.id,
            summary: removedWorkspace
              ? `[cleanup] 合入后已自动归档 @${agent.handle} 并清理干净 worktree 与自有分支。`
              : `[cleanup] 合入后已归档 @${agent.handle}，但保留了 worktree（${keepReason ?? '存在未提交改动'}）。`,
            refs: [{ type: 'task', value: task.id }],
          });
        } catch (error) {
          console.warn('[workstream] standalone post-publish cleanup skipped:', error);
        }
      }

      return publishedGate;
    });
  }

  /** Startup reconciliation: unfinished publish intents (I4), interrupted blind reviews (I5), and review worktree cleanups. */
  async recover(): Promise<void> {
    for (const ws of this.host.store.listWorkstreams()) {
      if (this.host.store.isWorkstreamReadOnly(ws.id)) continue;
      for (const task of this.host.tasks.listTasks(ws.id)) {
        if (task.publishIntent) {
          await this.reconcileTaskPublishIntent(ws.id, task).catch((error) => {
            console.warn('[workstream] publishIntent reconciliation failed:', error);
          });
        }
        const fresh = this.host.tasks.readTask(ws.id, task.id);
        const gate = fresh?.landingGate;
        if (fresh && gate && !fresh.swarmSessionId && (gate.status === 'blind_reviewing' || gate.blindReviewStatus === 'running')) {
          const reviewerId = gate.blindReviewMemberId;
          this.host.tasks.updateTask(ws.id, fresh.id, {
            landingGate: {
              ...gate,
              status: 'idle',
              blindReviewStatus: 'rejected',
              blindReviewSummary: '应用重启导致出口盲审中断，按失败关闭处理，请重新发起发布。',
              blindReviewMemberId: null,
              awaitingSince: null,
            },
          });
          if (reviewerId) {
            const reviewer = this.host.store.getAgent(ws.id, reviewerId);
            if (reviewer && !reviewer.archived) {
              try {
                this.host.store.archiveAgent(ws.id, reviewerId, { keepWorkspace: false, force: true });
              } catch {
                // Best-effort archive of crashed reviewer record.
              }
            }
          }
        }
      }
    }
    for (const intent of this.readReviewOutbox()) {
      if (!existsSync(intent.worktreePath)) {
        this.writeReviewOutbox(this.readReviewOutbox().filter((i) => i.worktreePath !== intent.worktreePath));
        continue;
      }
      await this.cleanupReviewWorktree(intent.repoRootPath, intent.worktreePath);
    }
  }

  private async reconcileTaskPublishIntent(workstreamId: string, task: WorkstreamTask): Promise<void> {
    const intent = task.publishIntent;
    if (!intent || this.host.store.isWorkstreamReadOnly(workstreamId)) return;
    const currentHead = await resolveBranchRefOid(intent.targetRepoPath, intent.targetBranch);
    if (!currentHead) return;
    const isNoOpPublish = intent.preparedCommit === intent.beforeCommit;
    const alreadyLanded = !isNoOpPublish && await isGitCommitAncestor(intent.targetRepoPath, intent.preparedCommit, currentHead);
    const gate = task.landingGate ?? createFreshGate({ headCommit: intent.headCommit, blindReviewRequired: false });

    if (alreadyLanded) {
      const publishedGate: SwarmLandingGate = {
        ...gate,
        status: 'published',
        publishedCommit: intent.preparedCommit,
        publishedAt: this.nowIso(),
      };
      this.host.tasks.updateTask(workstreamId, task.id, {
        landingGate: publishedGate,
        status: 'done',
        publishIntent: null,
      });
      await this.host.store.flushDurable();
      this.host.store.appendBoardEvent(workstreamId, {
        kind: 'landing',
        from: 'host',
        taskId: task.id,
        summary: `[recovery] 启动对账确认 ${task.id} 已合入本地 ${intent.targetBranch}（${intent.preparedCommit.slice(0, 10)}），已补齐任务完成状态。`,
        refs: [{ type: 'task', value: task.id }],
      });
      return;
    }

    if (currentHead === intent.beforeCommit) {
      // Crash occurred before Git advanced the branch ref: clear only the intent so confirmation can proceed cleanly.
      this.host.tasks.updateTask(workstreamId, task.id, { publishIntent: null });
      await this.host.store.flushDurable();
      return;
    }

    // Target branch moved elsewhere without the prepared commit: clear intent and require fresh re-check.
    this.host.tasks.updateTask(workstreamId, task.id, {
      publishIntent: null,
      landingGate: { ...gate, status: 'idle', awaitingSince: null },
    });
    await this.host.store.flushDurable();
    this.host.store.appendBoardEvent(workstreamId, {
      kind: 'landing',
      from: 'host',
      taskId: task.id,
      summary: `[recovery] ${task.id} 发布中断且目标分支 ${intent.targetBranch} 已前移（未包含预期提交 ${intent.preparedCommit.slice(0, 10)}），已重置出口闸门，请重新确认。`,
      refs: [{ type: 'task', value: task.id }],
    });
  }

  async close(): Promise<void> {
    const ids = [...this.activeReviewers.keys()];
    await Promise.all(ids.map((id) => this.retireBlindReviewer(id).catch(() => undefined)));
  }
}
