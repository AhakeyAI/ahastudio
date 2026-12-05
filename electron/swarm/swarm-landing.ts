import {
  buildRunAdversarialReviewTask,
  evaluateAdversarialVerdict,
  summarizeVerificationForReview,
} from '../orchestration/adversarial-review.js';
import { headlessWorkerSupportError } from '../orchestration/headless-workers.js';
import {
  OrchestrationError,
  type OrchestrationReviewFinding,
  type OrchestrationReviewVerdict,
  type OrchestrationVerificationRecord,
} from '../orchestration/orchestration-types.js';
import { applyWorkerBaseSync, previewWorkerBaseSync } from '../orchestration/worker-base-sync.js';
import {
  captureWorkerSnapshotOid,
  createDetachedReviewWorktree,
  detectReviewWorktreeMutation,
  finalizeRunIntegrationBranch,
  inspectCommitRangeDiff,
  integrateWorkerIntoRunBranch,
  removeDetachedReviewWorktree,
  resolveBranchRefOid,
} from '../orchestration/worker-git-integration.js';
import { BLIND_REVIEW_REPORT_INSTRUCTION } from './swarm-prompts.js';
import type { SwarmService } from './swarm-service.js';
import type { SwarmCaller, SwarmLandingGate, SwarmMember, SwarmSession } from './swarm-types.js';

export type SwarmSyncResult =
  | { status: 'up_to_date' | 'synced'; targetCommit: string; changedFiles: string[] }
  | { status: 'conflict' | 'unverifiable'; targetCommit: string; conflictFiles: string[]; reason?: string };

const STATUS_LABELS: Record<string, string> = { passed: '通过', failed: '未通过', error: '无法执行', interrupted: '被中断' };
/** Verdictless turns a reviewer may retry with host feedback before the review fails closed. */
const MAX_BLIND_REVIEW_NUDGES = 2;

/**
 * Rebinds the gate to `headCommit`, dropping every result earned on another head. With
 * `dropRequest` the pending `publish_to_main` request (summary and skip reason) goes too: it was
 * made for a different head, so a new head needs a new request (I5, I6).
 */
function resetGateResults(gate: SwarmLandingGate, headCommit: string | null, opts: { dropRequest: boolean }): void {
  Object.assign(gate, {
    status: 'idle', headCommit, verificationId: null, blindReviewMemberId: null, blindReviewStatus: 'none',
    blindReviewCliId: null, blindReviewSingleCli: false, blindReviewFindings: [], blindReviewSummary: null,
    blindReviewNudges: 0, awaitingSince: null,
  } satisfies Partial<SwarmLandingGate>);
  if (opts.dropRequest) Object.assign(gate, { publishSummary: null, skipBlindReviewReason: null } satisfies Partial<SwarmLandingGate>);
}

/**
 * Git exits of a Swarm (§5.3–5.4): lossless `sync` / `land` through in-memory `merge-tree`, host
 * verification, the one-shot cross-CLI blind reviewer and the single `main` gate (I2, I5, I6).
 * Free collaboration happens on `aha/run/<id>`; only `publish_to_main` touches the target branch.
 */
export class SwarmLanding {
  private readonly advancing = new Set<string>();
  /** Per-Swarm tail of host Git steps: sync, land and publish never interleave on one Swarm's state. */
  private readonly gitQueue = new Map<string, Promise<void>>();

  constructor(private readonly host: SwarmService) {}

  private writer(swarmId: string, name: string): { session: SwarmSession; member: SwarmMember; worktreePath: string } {
    const session = this.host.requireSession(swarmId);
    const member = this.host.requireMember(swarmId, name);
    if (member.readOnly || !member.worktreePath) throw new OrchestrationError('invalid_argument', `@${member.name} 是只读成员，没有可同步或落盘的 worktree。`);
    return { session, member, worktreePath: member.worktreePath };
  }

  private serialized<T>(swarmId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.gitQueue.get(swarmId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.gitQueue.set(swarmId, tail);
    void tail.then(() => { if (this.gitQueue.get(swarmId) === tail) this.gitQueue.delete(swarmId); });
    return run;
  }

  /** A Git step on one member's worktree: serialized per Swarm and holding the member idle (I1). */
  private onMemberWorktree<T>(swarmId: string, name: string, fn: (ctx: { session: SwarmSession; member: SwarmMember; worktreePath: string }) => Promise<T>): Promise<T> {
    return this.serialized(swarmId, () => {
      const ctx = this.writer(swarmId, name);
      return this.host.holdMemberWorktree(ctx.member, () => fn(ctx));
    });
  }

  private async snapshot(worktreePath: string): Promise<{ headCommit: string; snapshotOid: string }> {
    const snap = await captureWorkerSnapshotOid(worktreePath);
    if (snap.stagedDivergentFiles.length > 0) {
      throw new OrchestrationError('operation_rejected', `暂存区与工作区不一致：${snap.stagedDivergentFiles.join(', ')}。请让成员统一后再试。`);
    }
    if (!snap.headCommit || !snap.snapshotOid) throw new OrchestrationError('worktree_failed', `无法读取 ${worktreePath} 的 Git 快照。`);
    return { headCommit: snap.headCommit, snapshotOid: snap.snapshotOid };
  }

  /** Head of the integration branch, or of the target branch before the first land. */
  private async baseHead(session: SwarmSession): Promise<string> {
    const branch = session.integrationBranch ?? session.targetBranch;
    const oid = await resolveBranchRefOid(session.repoRootPath, branch);
    if (!oid) throw new OrchestrationError('worktree_failed', `分支 ${branch} 不存在。`);
    return oid;
  }

  /** `swarm(action="sync")`: moves the member onto the latest base; a conflict leaves its worktree untouched. */
  sync(swarmId: string, name: string, opts: { quiet?: boolean } = {}): Promise<SwarmSyncResult> {
    return this.onMemberWorktree(swarmId, name, (ctx) => this.syncHeld(ctx, opts));
  }

  private async syncHeld(
    { session, member, worktreePath }: { session: SwarmSession; member: SwarmMember; worktreePath: string },
    opts: { quiet?: boolean },
  ): Promise<SwarmSyncResult> {
    const targetCommit = await this.baseHead(session);
    const snap = await this.snapshot(worktreePath);
    const preview = await previewWorkerBaseSync({
      worktreePath, headCommit: snap.headCommit, snapshotOid: snap.snapshotOid, targetCommit, pendingConflicts: member.pendingConflicts,
    });
    if (preview.status === 'up_to_date') return { status: 'up_to_date', targetCommit, changedFiles: [] };
    if (preview.status === 'clean') {
      await applyWorkerBaseSync(worktreePath, preview);
      this.host.store.runMutation(() => {
        member.baseCommit = targetCommit;
        member.pendingConflicts = [];
        member.updatedAt = new Date(this.host.now()).toISOString();
      });
      await this.host.store.flushDurable();
      return { status: 'synced', targetCommit, changedFiles: preview.changedFiles };
    }
    const files = [...preview.conflictFiles, ...preview.ignoredCollisionFiles];
    this.host.store.runMutation(() => { member.pendingConflicts = preview.pendingConflicts; });
    if (preview.status === 'conflict' && !opts.quiet) {
      this.host.hostPost(session, `@${member.name} @coordinator [sync conflict] 同步到 ${targetCommit.slice(0, 10)} 有冲突，你的 worktree 未被改动：${files.join(', ')}。请在自己的 worktree 里按目标版本手工合并这些文件（不要用 git merge/rebase），完成后发 [done]，再由 @coordinator 重新 sync。`, { wake: [member.name] });
    }
    return { status: preview.status, targetCommit, conflictFiles: files, ...(preview.reason ? { reason: preview.reason } : {}) };
  }

  /** `swarm(action="land")`: squashes the member snapshot into `aha/run/<id>`; the member stays resident. */
  land(swarmId: string, name: string, message?: string): Promise<Record<string, unknown>> {
    return this.onMemberWorktree(swarmId, name, (ctx) => this.landHeld(ctx, message));
  }

  private async landHeld(
    { session, member, worktreePath }: { session: SwarmSession; member: SwarmMember; worktreePath: string },
    message?: string,
  ): Promise<Record<string, unknown>> {
    if (member.pendingConflicts.length > 0) {
      throw new OrchestrationError('operation_rejected', `@${member.name} 还有未解决的同步冲突：${member.pendingConflicts.map((c) => c.file).join(', ')}；先解决并 sync。`);
    }
    const snap = await this.snapshot(worktreePath);
    const landed = await integrateWorkerIntoRunBranch({
      mainRepoRoot: session.repoRootPath,
      runId: session.id,
      existingBranch: session.integrationBranch,
      existingWorktreePath: session.integrationWorktreePath,
      existingBaseCommit: session.integrationBaseCommit,
      existingBaseBranch: session.targetBranch,
      worktreePath,
      baseCommit: member.baseCommit,
      recordedBaseCommit: member.baseCommit,
      expectedSnapshotOid: snap.snapshotOid,
      mode: 'squash',
      commitMessage: `swarm(@${member.name}): ${(message ?? `land ${member.name}`).trim().slice(0, 200)}`,
    });
    const { result } = landed;
    if (result.integrated) {
      const droppedRequest = session.landingGate.publishSummary !== null && session.landingGate.status !== 'published';
      this.host.store.runMutation(() => {
        session.integrationBranch = landed.integrationBranch;
        session.integrationWorktreePath = landed.integrationWorktreePath;
        session.integrationBaseCommit = session.integrationBaseCommit ?? landed.integrationBaseCommit;
        session.authorCliHistory = [...new Set([...session.authorCliHistory, ...member.authorCliHistory])];
        resetGateResults(session.landingGate, result.integratedCommit, { dropRequest: true });
        session.updatedAt = new Date(this.host.now()).toISOString();
      });
      await this.host.store.flushDurable();
      // The member continues from the new head; its landed work is already in it.
      const synced = await this.syncHeld({ session, member, worktreePath }, { quiet: true }).catch((error: unknown) => ({
        status: 'unverifiable' as const, reason: error instanceof Error ? error.message : String(error),
      }));
      this.host.hostPost(session, `[landed] @${member.name} → ${landed.integrationBranch} @ ${result.integratedCommit?.slice(0, 10)}（${result.changedFiles.length} 个文件）。${droppedRequest ? ' @coordinator 之前的 publish_to_main 请求针对旧集成头，已作废；需要发布时请重新调用。' : ''}`);
      this.host.changed(session.id, 'landing:landed');
      return { landed: true, integrationBranch: landed.integrationBranch, commit: result.integratedCommit, changedFiles: result.changedFiles, memberSync: synced.status };
    }
    if (result.noChanges) return { landed: false, noChanges: true, message: result.message };
    return {
      landed: false,
      checkStatus: result.checkStatus,
      conflictFiles: result.conflictFiles,
      ignoredCollisionFiles: result.ignoredCollisionFiles,
      message: `${result.message} 先 swarm(action="sync", name="${member.name}") 让成员在自己的 worktree 里解决，再 land。`,
    };
  }

  // Host verification ----------------------------------------------------------------------------

  /** `verify`: queues the app-configured checks on a member snapshot or the integration head. */
  async verify(caller: SwarmCaller, input: { scope?: 'member' | 'integration'; name?: string }): Promise<OrchestrationVerificationRecord> {
    const session = this.host.requireSession(caller.swarmId);
    const scope = input.scope ?? (caller.role === 'member' ? 'member' : 'integration');
    const actor = caller.role === 'user' ? 'person' : caller.role === 'coordinator' ? 'coordinator' : 'orchestrator';
    if (scope === 'member') {
      const name = caller.role === 'member' ? caller.name : String(input.name ?? '');
      const member = this.host.requireMember(session.id, name);
      if (!member.worktreePath) throw new OrchestrationError('invalid_argument', `@${member.name} 没有独立 worktree。`);
      const snap = await this.snapshot(member.worktreePath);
      return this.host.verification.enqueue({
        scope: 'worker', runId: session.id, dispatchId: member.id, snapshotOid: snap.snapshotOid,
        repoRootPath: session.repoRootPath, trigger: 'manual', actor, rerun: true,
      });
    }
    if (!session.integrationBranch) throw new OrchestrationError('operation_rejected', '还没有任何成员落盘到集成分支。');
    return this.host.verification.enqueue({
      scope: 'run', runId: session.id, dispatchId: null, snapshotOid: await this.baseHead(session),
      repoRootPath: session.repoRootPath, trigger: 'manual', actor, rerun: true,
    });
  }

  /** Runs inside the verification kernel's mutation: one board post per settled record. */
  announceVerification(record: OrchestrationVerificationRecord): (() => void) | void {
    const session = this.host.store.getSession(record.runId);
    if (!session) return;
    const label = STATUS_LABELS[record.status] ?? record.status;
    const failed = record.results.filter((r) => r.required && (r.timedOut || r.exitCode !== 0)).map((r) => r.name);
    const detail = `${record.results.map((r) => `${r.required && (r.timedOut || r.exitCode !== 0) ? '✗' : '✓'} ${r.name}`).join(' · ')}${record.error ? `；${record.error}` : ''}`;
    if (record.scope === 'run') {
      this.host.hostPost(session, `@coordinator [verify] 集成分支 ${record.snapshotOid.slice(0, 10)} 宿主验证${label}：${detail}`);
      return () => { if (session.landingGate.publishSummary !== null) void this.advanceGate(session.id); };
    }
    const member = record.dispatchId ? this.host.store.getMember(record.dispatchId) : undefined;
    const name = member && member.state !== 'killed' ? member.name : null;
    this.host.hostPost(session, `@coordinator${name ? ` @${name}` : ''} [verify] ${name ? `@${name} 的` : '成员'}快照 ${record.snapshotOid.slice(0, 10)} 宿主验证${label}：${detail}${failed.length && name ? '。请修复后再 verify。' : ''}`, {
      wake: name && failed.length ? [name] : [],
    });
  }

  // The main gate --------------------------------------------------------------------------------

  /** `publish_to_main`: asks the host to drive the gate; it advances itself as checks finish. */
  async publishToMain(caller: SwarmCaller, input: { summary: string; skipBlindReviewReason?: string }): Promise<SwarmLandingGate> {
    const session = this.host.requireSession(caller.swarmId);
    const summary = String(input.summary ?? '').trim();
    if (!summary) throw new OrchestrationError('invalid_argument', 'publish_to_main 需要 summary（四段验收简报）。');
    if (!session.integrationBranch) throw new OrchestrationError('operation_rejected', '还没有任何成员落盘到集成分支。');
    const skip = input.skipBlindReviewReason?.trim() || null;
    if (skip && session.landingGate.blindReviewStatus === 'rejected') {
      throw new OrchestrationError('operation_rejected', '出口盲审已对当前集成头给出 REJECT，不能跳过；修复并重新 land 后再发布（I5）。');
    }
    const head = await this.baseHead(session);
    this.host.store.runMutation(() => {
      // The request binds to the head it was made on; results from another head never carry over.
      if (session.landingGate.headCommit !== head) resetGateResults(session.landingGate, head, { dropRequest: true });
      session.landingGate.publishSummary = summary.slice(0, 8_000);
      session.landingGate.skipBlindReviewReason = skip;
      session.phase = 'landing';
    });
    await this.advanceGate(session.id);
    return session.landingGate;
  }

  /** Drives verification → blind review → confirmation for the current integration head. Idempotent. */
  async advanceGate(swarmId: string): Promise<void> {
    if (this.advancing.has(swarmId)) return;
    this.advancing.add(swarmId);
    try {
      await this.advanceGateOnce(this.host.requireSession(swarmId));
    } catch (error) {
      const session = this.host.store.getSession(swarmId);
      if (session) this.host.hostPost(session, `@coordinator [gate] 出口闸门推进失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.advancing.delete(swarmId);
    }
  }

  private async advanceGateOnce(session: SwarmSession): Promise<void> {
    const gate = session.landingGate;
    if (gate.publishSummary === null || gate.status === 'published') return;
    const head = await this.baseHead(session);
    if (gate.headCommit !== head) {
      // The integration branch moved under a pending request: it was meant for another head.
      this.host.store.runMutation(() => resetGateResults(gate, head, { dropRequest: true }));
      this.host.hostPost(session, `@coordinator [gate] 集成头已变为 ${head.slice(0, 10)}，之前的 publish_to_main 请求作废；确认后请重新调用。`);
      return;
    }
    const target = { scope: 'run' as const, runId: session.id, snapshotOid: head, repoRootPath: session.repoRootPath };

    const configured = this.host.verification.configFor(session.repoRootPath);
    if (configured && configured.config.policy !== 'off') {
      const passed = this.host.verification.findPassed(target);
      if (passed) {
        this.host.store.runMutation(() => { gate.verificationId = passed.id; });
      } else {
        const latest = this.host.store.listVerifications({ runId: session.id, scope: 'run' })
          .filter((r) => r.snapshotOid === head && r.configHash === configured.configHash)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
        const settledBad = latest && (latest.status === 'failed' || latest.status === 'error');
        if (settledBad && configured.config.policy === 'required') {
          this.host.store.runMutation(() => { gate.status = 'idle'; gate.verificationId = latest.id; });
          this.host.hostPost(session, `@coordinator [gate] 集成头 ${head.slice(0, 10)} 宿主验证${STATUS_LABELS[latest.status]}，不能发布到 ${session.targetBranch}（I6）。修复、重新 land 后再 publish_to_main。`);
          return;
        }
        if (!settledBad) {
          const record = latest && latest.status !== 'interrupted'
            ? latest
            : this.host.verification.enqueue({ ...target, dispatchId: null, trigger: 'auto', actor: 'orchestrator' });
          if (record.status === 'queued' || record.status === 'running') {
            this.host.store.runMutation(() => { gate.status = 'verifying'; gate.verificationId = record.id; });
            return;
          }
        }
      }
    }

    const needsReview = gate.blindReviewRequired && !gate.skipBlindReviewReason;
    if (needsReview) {
      if (gate.blindReviewStatus === 'running') return;
      if (gate.blindReviewStatus === 'rejected') {
        this.host.store.runMutation(() => { gate.status = 'idle'; });
        return;
      }
      if (gate.blindReviewStatus !== 'passed') {
        await this.startBlindReview(session, head);
        return;
      }
    } else if (gate.blindReviewStatus !== 'skipped') {
      this.host.store.runMutation(() => { gate.blindReviewStatus = 'skipped'; });
    }

    // Opt-in auto-publish needs a passed host verification on this exact head, like v1 (U6);
    // without one the person confirms instead.
    const verified = gate.verificationId ? this.host.store.getVerification(gate.verificationId) : null;
    const autoPublishable = Boolean(configured && verified?.status === 'passed' && verified.snapshotOid === head);
    if (this.host.autoPublishEnabled && autoPublishable) {
      await this.serialized(session.id, async () => {
        // A land queued ahead of this publish moves the head; the gate then starts over.
        if (await this.baseHead(session) !== head) return;
        await this.finalize(session, head);
      });
      return;
    }
    if (gate.status !== 'awaiting_confirmation') {
      this.host.store.runMutation(() => {
        gate.status = 'awaiting_confirmation';
        gate.awaitingSince = new Date(this.host.now()).toISOString();
      });
      const notes = [
        ...(gate.skipBlindReviewReason ? [`盲审已跳过：${gate.skipBlindReviewReason}`] : []),
        ...(this.host.autoPublishEnabled ? ['自动发布需要该集成头的宿主验证通过，已改为人工确认'] : []),
      ];
      this.host.hostPost(session, `@coordinator [gate] 集成头 ${head.slice(0, 10)} 已全部绿灯${notes.length ? `（${notes.join('；')}）` : ''}，等待人工确认发布到 ${session.targetBranch}：人可以点「确认合入主线」，也可以在主对话里回复确认，你再在那一轮调用 publish_to_main(confirmHead="${head}")。`);
    }
  }

  /**
   * The person's confirmation given in the main conversation: the coordinator relays it with the
   * exact head, inside the turn the person's own message started after the gate began waiting.
   */
  async confirmPublishFromChat(caller: SwarmCaller, headCommit: string): Promise<SwarmLandingGate> {
    const session = this.host.requireSession(caller.swarmId);
    const gate = session.landingGate;
    if (gate.status !== 'awaiting_confirmation' || gate.headCommit !== headCommit) {
      throw new OrchestrationError('operation_rejected', `确认的提交与闸门不符：当前${gate.status === 'awaiting_confirmation' ? `等待确认的是 ${gate.headCommit}` : '闸门还没有全部绿灯'}。`);
    }
    const words = this.host.requirePersonConfirmation(session, gate.awaitingSince, '合入主线');
    this.host.hostPost(session, `[confirmed in chat] 人在主对话中确认合入（「${words}」），集成头 ${headCommit.slice(0, 10)}。`);
    return this.confirmPublish(caller.swarmId, headCommit);
  }

  /** The person's one-click confirmation, bound to the exact head they saw. */
  confirmPublish(swarmId: string, headCommit: string): Promise<SwarmLandingGate> {
    return this.serialized(swarmId, () => this.confirmPublishSerialized(swarmId, headCommit));
  }

  private async confirmPublishSerialized(swarmId: string, headCommit: string): Promise<SwarmLandingGate> {
    const session = this.host.requireSession(swarmId);
    const gate = session.landingGate;
    if (gate.status !== 'awaiting_confirmation' || gate.headCommit !== headCommit) {
      throw new OrchestrationError('operation_rejected', '发布确认已过期：集成头已变化或闸门未全部绿灯。');
    }
    if (await this.baseHead(session) !== headCommit) throw new OrchestrationError('operation_rejected', '集成分支在确认前移动了，请重新检查。');
    await this.finalize(session, headCommit);
    return gate;
  }

  private async finalize(session: SwarmSession, head: string): Promise<void> {
    const gate = session.landingGate;
    if (!session.integrationBranch || !session.integrationWorktreePath) throw new OrchestrationError('operation_rejected', '没有集成分支。');
    const published = await finalizeRunIntegrationBranch({
      mainRepoRoot: session.repoRootPath,
      integrationBranch: session.integrationBranch,
      integrationWorktreePath: session.integrationWorktreePath,
      baseCommit: session.integrationBaseCommit,
      expectedTargetRef: `refs/heads/${session.targetBranch}`,
      expectedSnapshotOid: head,
      mode: 'squash',
      commitMessage: `swarm: ${session.title}\n\n${gate.publishSummary ?? ''}`.trim(),
      keepWorktree: true,
    });
    const { result } = published;
    if (!result.integrated && !result.noChanges) {
      this.host.hostPost(session, `@coordinator [publish failed] ${result.message}`);
      throw new OrchestrationError('operation_rejected', result.message, { conflictFiles: result.conflictFiles });
    }
    this.host.store.runMutation(() => {
      gate.status = 'published';
      gate.publishedCommit = result.integratedCommit;
      gate.publishedAt = new Date(this.host.now()).toISOString();
      session.phase = 'completed';
    });
    await this.host.store.flushDurable();
    this.host.hostPost(session, `@coordinator [published] 已发布到本地 ${session.targetBranch} @ ${result.integratedCommit?.slice(0, 10) ?? '(no changes)'}；未推送远端。请在主对话里给人一段四段式复盘（改了什么、怎么验证的、风险、后续）。`);
    this.host.changed(session.id, 'landing:published');
    if (this.host.autoCleanupEnabled) setImmediate(() => { void this.cleanupAfterPublish(session.id); });
  }

  /**
   * After publishing, ends every member and removes its worktree. A worktree still holding work that
   * never landed is kept (no force), and the board says which.
   */
  async cleanupAfterPublish(swarmId: string): Promise<{ ended: string[]; kept: Array<{ name: string; reason: string }> }> {
    const session = this.host.store.getSession(swarmId);
    const ended: string[] = [];
    const kept: Array<{ name: string; reason: string }> = [];
    if (!session) return { ended, kept };
    for (const member of this.host.store.listMembers(swarmId)) {
      if (member.state === 'killed' || member.roleKind !== 'member') continue;
      try {
        await this.host.killMember(swarmId, member.name);
        ended.push(member.name);
      } catch (error) {
        kept.push({ name: member.name, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    if (ended.length || kept.length) {
      this.host.hostPost(session, `[cleanup] 合入后已自动结束 ${ended.length} 名成员并清理 worktree${ended.length ? `（${ended.map((n) => `@${n}`).join(' ')}）` : ''}${kept.length ? `；保留：${kept.map((k) => `@${k.name}（${k.reason.slice(0, 120)}）`).join('；')}` : ''}。`);
    }
    return { ended, kept };
  }

  // Exit blind review (I5) ------------------------------------------------------------------------

  private async startBlindReview(session: SwarmSession, head: string): Promise<void> {
    const gate = session.landingGate;
    const capable = this.host.availableClis().filter((cli) => !headlessWorkerSupportError(cli, 'workspace-write'));
    const heterogeneous = capable.filter((cli) => !session.authorCliHistory.includes(cli));
    // Prefer a CLI nobody on the team used at all, then any CLI that wrote none of the code (I5).
    const teamClis = new Set(this.host.store.listMembers(session.id).filter((m) => m.roleKind === 'member').map((m) => m.cliId));
    const cliId = heterogeneous.find((cli) => !teamClis.has(cli)) ?? heterogeneous[0] ?? capable[0];
    if (!cliId) throw new OrchestrationError('operation_rejected', '本机没有可运行只读盲审的 CLI。');
    const { worktreePath } = await createDetachedReviewWorktree({ mainRepoRoot: session.repoRootPath, snapshotOid: head, reviewSlug: `swarm-${session.id}` });
    try {
      const diff = await inspectCommitRangeDiff({
        repoPath: session.repoRootPath, baseCommit: session.integrationBaseCommit ?? head, targetCommit: head, branch: session.integrationBranch,
      });
      const evidence = summarizeVerificationForReview(gate.verificationId ? this.host.store.getVerification(gate.verificationId) : null);
      const built = buildRunAdversarialReviewTask({
        runId: session.id, runObjective: session.objective, diff, integratedWorkers: [], reviewRound: 1, maxRounds: 1,
        mcpEnabled: true, hostVerification: evidence, reportInstruction: BLIND_REVIEW_REPORT_INSTRUCTION,
      });
      const ctx = built.taskContext;
      const brief = [
        built.taskSpec,
        ...(ctx.background ? ['', ctx.background] : []),
        ...(ctx.constraints?.length ? ['', 'Constraints:', ...ctx.constraints.map((c) => `- ${c}`)] : []),
        ...(ctx.files?.length ? ['', 'Changed files:', ...ctx.files.map((f) => `- ${f}`)] : []),
        '', `Snapshot worktree (read-only): ${worktreePath}`,
      ].join('\n');
      const reviewer = this.host.addBlindReviewer(session, { cliId, cwd: worktreePath, headCommit: head, brief });
      this.host.store.runMutation(() => {
        gate.status = 'blind_reviewing';
        gate.blindReviewMemberId = reviewer.id;
        gate.blindReviewStatus = 'running';
        gate.blindReviewCliId = cliId;
        gate.blindReviewSingleCli = heterogeneous.length === 0;
      });
      this.host.hostPost(session, `@coordinator [gate] 出口盲审已启动：${cliId}${heterogeneous.length === 0 ? '（single-cli：本机所有 CLI 都写过代码，无法异构）' : ''}，审查 ${head.slice(0, 10)}。`);
    } catch (error) {
      await removeDetachedReviewWorktree(session.repoRootPath, worktreePath);
      throw error;
    }
  }

  /** The blind reviewer's single structured verdict, through `post_message(verdict, findings)`. */
  async submitBlindReview(caller: SwarmCaller, input: { text?: string; verdict?: unknown; findings?: unknown }): Promise<Record<string, unknown>> {
    const session = this.host.requireSession(caller.swarmId);
    const member = caller.memberId ? this.host.store.getMember(caller.memberId) : undefined;
    const gate = session.landingGate;
    if (!member || member.roleKind !== 'blind-reviewer') throw new OrchestrationError('operation_rejected', '只有出口盲审者可以提交结论。');
    if (gate.blindReviewMemberId !== member.id || gate.blindReviewStatus !== 'running') {
      throw new OrchestrationError('operation_rejected', '这次盲审已结束或已过期，结论只能提交一次。');
    }
    const verdict: OrchestrationReviewVerdict | null = input.verdict === 'pass' || input.verdict === 'reject' ? input.verdict : null;
    const integrity = await detectReviewWorktreeMutation(member.cwd, member.reviewHeadCommit);
    // The raw findings go in untouched: the P2-only downgrade must see the reviewer's own severities,
    // so an unknown level or a content-less P0 can never be coerced into an advisory P2 (I5).
    const evaluation = evaluateAdversarialVerdict({
      verdict, findings: input.findings as OrchestrationReviewFinding[] | undefined, summary: input.text ?? '', mutatedWorkspace: integrity.mutated,
      verificationFailed: integrity.verificationFailed, downgradeP2OnlyReject: true,
    });
    const passed = evaluation.effectiveVerdict === 'pass';
    const findingLines = evaluation.findings.map((f) => `- ${f.severity} ${f.location}: ${f.title}`);
    const notes = [
      ...(evaluation.downgradedFromP2OnlyReject ? ['只有 P2 建议，按 I5 降级为通过。'] : []),
      ...(evaluation.overriddenByBlockingFindings ? ['存在 P0/P1，改判为 REJECT。'] : []),
      ...(evaluation.overriddenByWorkspaceIntegrity ? [`盲审者改动了快照（${integrity.reason ?? 'integrity check failed'}），结论作废为 REJECT。`] : []),
      ...(verdict === null ? ['没有给出有效 verdict，按失败关闭处理为 REJECT。'] : []),
    ];
    const text = `@coordinator [blind review ${passed ? 'PASS' : 'REJECT'}] ${member.cliId} 审查 ${member.reviewHeadCommit?.slice(0, 10)}${notes.length ? `（${notes.join(' ')}）` : ''}\n${(input.text ?? '').trim().slice(0, 4_000)}${findingLines.length ? `\n${findingLines.join('\n')}` : ''}`;
    const post = this.host.postMessage(caller, { text });
    this.host.store.runMutation(() => {
      if (gate.headCommit === member.reviewHeadCommit) {
        gate.blindReviewStatus = passed ? 'passed' : 'rejected';
        gate.blindReviewFindings = evaluation.findings;
        gate.blindReviewSummary = (input.text ?? '').trim().slice(0, 4_000) || null;
        if (!passed) gate.status = 'idle';
      }
      gate.blindReviewMemberId = null;
    });
    await this.host.store.flushDurable();
    setImmediate(() => { void this.closeBlindReviewer(member).then(() => this.advanceGate(session.id)); });
    return { seq: post.seq, effectiveVerdict: evaluation.effectiveVerdict, blocking: evaluation.blockingFindings.length };
  }

  /**
   * A reviewer whose turn ended without a verdict first gets bounded feedback nudges — a CLI like
   * Grok ends the whole turn on a single denied permission, so without guidance it can never
   * finish — and only then fails closed (I5).
   */
  async onBlindReviewerTurnEnded(member: SwarmMember): Promise<void> {
    const session = this.host.store.getSession(member.swarmId);
    if (!session) return;
    const gate = session.landingGate;
    if (gate.blindReviewMemberId === member.id && gate.blindReviewStatus === 'running') {
      const nudges = gate.blindReviewNudges ?? 0;
      if (member.state !== 'killed' && nudges < MAX_BLIND_REVIEW_NUDGES) {
        this.host.store.runMutation(() => { gate.blindReviewNudges = nudges + 1; });
        await this.host.store.flushDurable();
        this.host.hostPost(session, this.buildReviewerNudge(session, member), { wake: [member.name], blindScopeMemberId: member.id });
        return;
      }
      this.host.store.runMutation(() => {
        gate.blindReviewStatus = 'rejected';
        gate.blindReviewSummary = member.lastError ?? '盲审者结束本轮但没有提交 verdict。';
        gate.blindReviewMemberId = null;
        gate.status = 'idle';
      });
      this.host.hostPost(session, `@coordinator [blind review REJECT] ${member.cliId} 结束时没有提交 verdict，按失败关闭处理。修复问题或重新 land 后再 publish_to_main。`);
    }
    await this.closeBlindReviewer(member);
  }

  /** The feedback a reviewer gets after a verdictless turn, in the same language as its brief. */
  private buildReviewerNudge(session: SwarmSession, member: SwarmMember): string {
    const commands = (this.host.verificationConfig(session.repoRootPath)?.commands ?? []).map((c) => `\`${c.command}\``);
    return [
      `@${member.name} Your turn ended before you called \`post_message\` with the verdict, so nothing was recorded. Finish the review now:`,
      '- Prefer your read-only file/search tools and single simple git commands (`git diff`, `git log`, `git show`; no chaining, pipes or redirection). Most other shell commands are auto-denied in this sandbox, and a denial may end your whole turn.',
      ...(commands.length ? [`- If you really need to run the repository check, it must be exactly: ${commands.join(' or ')} — nothing chained or appended.`] : []),
      '- Even when a check cannot run, complete the review from the code and diff you can read and say what you could not verify. End by calling `post_message` exactly once with `verdict`, `findings` and a concise `text` summary.',
    ].join('\n');
  }

  private async closeBlindReviewer(member: SwarmMember): Promise<void> {
    const fresh = this.host.store.getMember(member.id);
    if (!fresh || fresh.state === 'killed') return;
    await this.host.retireMember(fresh, 'blind-review-closed');
    const session = this.host.store.getSession(member.swarmId);
    if (session) await removeDetachedReviewWorktree(session.repoRootPath, member.cwd);
  }
}
