import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { addGitWorktree } from '../git/git-service.js';
import type { CleanupIntent, CleanupResult } from './cleanup-outbox.js';
import {
  OrchestrationError,
  type OrchestrationDispatchRecord,
  type OrchestrationMessageRecord,
  type OrchestrationVerificationCommandResult,
  type OrchestrationVerificationPolicy,
  type OrchestrationVerificationRecord,
  type OrchestrationVerificationScope,
} from './orchestration-types.js';
import { verificationConfigHash, type VerificationRepoConfig } from './verification-config.js';
import { copyIgnoredFiles, runVerificationCommand, verificationEnvironment } from './verification-runner.js';
import { captureWorkerSnapshotOid, resolveMainRepoRoot } from './worker-git-integration.js';

export interface VerificationCleanupSubmitter {
  submit(intent: CleanupIntent, force?: boolean, manualForce?: boolean): Promise<CleanupResult>;
}

export interface VerificationCreateInput {
  runId: string;
  dispatchId: string | null;
  scope: OrchestrationVerificationScope;
  snapshotOid: string;
  configHash: string;
  policy: OrchestrationVerificationPolicy;
  trigger: OrchestrationVerificationRecord['trigger'];
  repoRootPath: string;
  worktreeName: string | null;
  actor: OrchestrationVerificationRecord['actor'];
}

export interface VerificationUpdatePatch {
  status?: OrchestrationVerificationRecord['status'];
  results?: OrchestrationVerificationCommandResult[];
  error?: string | null;
  worktreeName?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  announcedAt?: string | null;
}

/** Narrow persistence contract required by OrchestrationVerificationService (satisfied by both OrchestrationStore and Swarm stores). */
export interface VerificationStore {
  isReadOnly(): boolean;
  listVerifications(filter?: { runId?: string; dispatchId?: string; scope?: OrchestrationVerificationScope }): OrchestrationVerificationRecord[];
  getVerification(id: string): OrchestrationVerificationRecord | undefined;
  createVerification(input: VerificationCreateInput): OrchestrationVerificationRecord;
  updateVerification(id: string, patch: VerificationUpdatePatch): OrchestrationVerificationRecord | undefined;
  runMutation<T>(fn: () => T): T;
  flushDurable(): Promise<void>;
  redactDispatchCredentials?(text: string): string;
  appendObservationFact?(fact: {
    runId: string;
    dispatchId: string | null;
    workerId: string | null;
    kind: 'verification';
    data: Record<string, string | number | boolean | null>;
  }): unknown;
  getRun?(runId: string): unknown;
  getDispatchContext?(dispatchId: string): OrchestrationDispatchRecord | undefined;
  insertMessage?(input: {
    runId?: string | null;
    from: string;
    to: string;
    type?: 'status';
    priority?: 'normal' | 'high';
    subject: string;
    body?: string;
    fromRole?: string;
    mentions?: readonly string[];
    kind?: 'post' | 'update';
    artifacts?: { snapshotOid?: string } | null;
  }): OrchestrationMessageRecord;
}

/** Service capabilities OrchestrationVerificationService relies on; supplied by OrchestrationService or SwarmService. */
export interface OrchestrationVerificationHost {
  readonly store: VerificationStore;
  readonly cleanup: VerificationCleanupSubmitter;
  /** The person-confirmed settings for a repository root, or null when none are configured. */
  readonly getConfig: (repoRootPath: string) => VerificationRepoConfig | null;
  readonly emitChanged: (reason: string, runId?: string) => void;
  /** Optional custom redactor for command output and error text; falls back to store.redactDispatchCredentials. */
  readonly redactOutput?: (text: string) => string;
  /**
   * Optional custom announcement hook for non-v1 hosts (e.g. Swarm 2.0). Runs inside `store.runMutation`
   * when a verification settles or recovers; may return a post-flush callback invoked after `flushDurable()`.
   */
  readonly announceVerification?: (record: OrchestrationVerificationRecord) => (() => void) | void;
  /** Optional custom retry hint appended to `requirePassed` rejection errors. */
  readonly retryHint?: string;
  /** Wakes the Run's Coordinator for a board post that mentions it; never a Worker (red line 10). */
  readonly notifyCoordinator?: (runId: string, message: OrchestrationMessageRecord) => void;
  readonly resolveRoleNameForDispatch?: (dispatch: OrchestrationDispatchRecord) => string;
  readonly disposed: () => boolean;
  readonly now: () => number;
}

export interface VerificationTarget {
  scope: OrchestrationVerificationScope;
  runId: string;
  dispatchId: string | null;
  snapshotOid: string;
  repoRootPath: string;
}

const STATUS_LABELS: Record<OrchestrationVerificationRecord['status'], string> = {
  queued: '已排队', running: '进行中', passed: '通过', failed: '未通过', error: '无法执行', interrupted: '被中断',
};
const FAILURE_TAIL_CHARS = 800;

export function verificationFailures(record: OrchestrationVerificationRecord): OrchestrationVerificationCommandResult[] {
  return record.results.filter((r) => r.required && (r.timedOut || r.exitCode !== 0));
}

/** Short failure lines with redacted output tails, for rejections and board posts. */
export function formatVerificationFailures(record: OrchestrationVerificationRecord, tailChars = FAILURE_TAIL_CHARS): string {
  const lines: string[] = [];
  if (record.error) lines.push(record.error);
  for (const r of verificationFailures(record)) {
    lines.push(`✗ ${r.name}: ${r.timedOut ? 'timed out' : `exit ${r.exitCode ?? 'n/a'}`} (${Math.round(r.durationMs / 100) / 10}s)`);
    if (r.outputTail) lines.push(r.outputTail.slice(-tailChars));
  }
  return lines.join('\n');
}

/**
 * Host verification (red line 12): runs the person-confirmed commands against an immutable
 * snapshot in its own detached worktree, one at a time, and keeps a durable record bound to the
 * snapshot and the configuration hash. Results go to the Coordinator once; Workers are not woken.
 */
export class OrchestrationVerificationService {
  constructor(private readonly host: OrchestrationVerificationHost) {}

  private chain: Promise<void> = Promise.resolve();
  private readonly settledWaiters = new Map<string, Array<() => void>>();
  private readonly abort = new AbortController();

  configFor(repoRootPath: string | null | undefined): { config: VerificationRepoConfig; configHash: string } | null {
    const config = repoRootPath ? this.host.getConfig(repoRootPath) : null;
    // Only a configuration with a required command can produce a meaningful pass.
    return config && config.commands.some((c) => c.required) ? { config, configHash: verificationConfigHash(config) } : null;
  }

  policyFor(repoRootPath: string | null | undefined): OrchestrationVerificationPolicy {
    return this.configFor(repoRootPath)?.config.policy ?? 'off';
  }

  private matching(target: Omit<VerificationTarget, 'dispatchId' | 'repoRootPath'>, configHash: string): OrchestrationVerificationRecord[] {
    return this.host.store.listVerifications({ runId: target.runId, scope: target.scope })
      .filter((r) => r.snapshotOid === target.snapshotOid && r.configHash === configHash)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** The passed record that still counts for this snapshot under the current configuration. */
  findPassed(target: Omit<VerificationTarget, 'dispatchId'>): OrchestrationVerificationRecord | null {
    const current = this.configFor(target.repoRootPath);
    if (!current) return null;
    return this.matching(target, current.configHash).filter((r) => r.status === 'passed').at(-1) ?? null;
  }

  /**
   * Throws `operation_rejected` (reason `verification_required`) unless a passed record binds this
   * snapshot to the current configuration. A snapshot with no record yet, or only an interrupted
   * one, is queued so the Coordinator is told when it finishes.
   */
  requirePassed(target: VerificationTarget, purpose: string): OrchestrationVerificationRecord {
    const current = this.configFor(target.repoRootPath);
    if (!current) {
      throw new OrchestrationError('operation_rejected',
        `${purpose}需要宿主验证记录，但该仓库尚未配置验证命令；请在设置 → 编排 → 宿主验证中配置并确认。`,
        { reason: 'verification_required', status: 'unconfigured' });
    }
    const records = this.matching(target, current.configHash);
    const passed = records.filter((r) => r.status === 'passed').at(-1);
    if (passed) return passed;
    let latest = records.at(-1);
    if (!latest || latest.status === 'interrupted') {
      latest = this.enqueue({ ...target, trigger: 'auto', actor: 'orchestrator' });
    }
    const pending = latest.status === 'queued' || latest.status === 'running';
    const retryHint = this.host.retryHint ?? '修复后重新 report_done，或用 verify_worker 重跑。';
    const detail = pending
      ? `宿主验证 ${latest.id} ${STATUS_LABELS[latest.status]}（快照 ${target.snapshotOid.slice(0, 10)}），完成后会通知 @coordinator，届时重试。`
      : `宿主验证 ${latest.id} ${STATUS_LABELS[latest.status]}（快照 ${target.snapshotOid.slice(0, 10)}）：\n${formatVerificationFailures(latest)}\n${retryHint}`;
    throw new OrchestrationError('operation_rejected', `${purpose}被拦截：${detail}`, {
      reason: 'verification_required', verificationId: latest.id, status: latest.status,
      snapshotOid: target.snapshotOid, configHash: current.configHash,
      failed: verificationFailures(latest).map((r) => ({
        name: r.name, exitCode: r.exitCode, timedOut: r.timedOut, outputTail: r.outputTail.slice(-FAILURE_TAIL_CHARS),
      })),
    });
  }

  /**
   * Queues a verification of `snapshotOid`. An equal request (same snapshot and configuration)
   * that is queued, running or passed is returned as is; a failed one is only re-run on `rerun`.
   */
  enqueue(input: VerificationTarget & { trigger: 'auto' | 'manual'; actor: OrchestrationVerificationRecord['actor']; rerun?: boolean }): OrchestrationVerificationRecord {
    if (this.host.store.isReadOnly()) throw new OrchestrationError('operation_rejected', 'Orchestration state is read-only.');
    const current = this.configFor(input.repoRootPath);
    if (!current) {
      throw new OrchestrationError('operation_rejected', '该仓库尚未配置宿主验证命令；请在设置 → 编排 → 宿主验证中配置并确认。',
        { reason: 'verification_unconfigured' });
    }
    if (!/^[0-9a-f]{40,64}$/.test(input.snapshotOid)) throw new OrchestrationError('invalid_argument', 'Invalid snapshot OID for verification.');
    const existing = this.matching(input, current.configHash).at(-1);
    if (existing && (existing.status === 'queued' || existing.status === 'running' || existing.status === 'passed' ||
        (!input.rerun && (existing.status === 'failed' || existing.status === 'error')))) {
      return existing;
    }
    const record = this.host.store.createVerification({
      runId: input.runId, dispatchId: input.dispatchId, scope: input.scope, snapshotOid: input.snapshotOid,
      configHash: current.configHash, policy: current.config.policy, trigger: input.trigger,
      repoRootPath: input.repoRootPath, worktreeName: null, actor: input.actor,
    });
    this.host.emitChanged('verification:queued', record.runId);
    // One verification at a time, so verification never competes with Workers for every core.
    this.chain = this.chain.then(() => this.execute(record.id)).catch(() => {});
    return record;
  }

  /** Resolves once the record is no longer queued or running (tests and host callers). */
  waitFor(id: string): Promise<OrchestrationVerificationRecord | undefined> {
    const record = this.host.store.getVerification(id);
    if (!record || (record.status !== 'queued' && record.status !== 'running')) return Promise.resolve(record);
    return new Promise((resolve) => {
      const list = this.settledWaiters.get(id) ?? [];
      list.push(() => resolve(this.host.store.getVerification(id)));
      this.settledWaiters.set(id, list);
    });
  }

  /** Where a Worker's snapshot is verified: its main repository root. */
  async resolveWorkerRepo(target: Pick<OrchestrationDispatchRecord, 'worktreePath' | 'repoRootPath'>): Promise<string | null> {
    if (!target.worktreePath) return null;
    return resolveMainRepoRoot(target.worktreePath, target.repoRootPath ?? null).catch(() => null);
  }

  /** Finds a configured repository root (with a required command) among `path` and its ancestors without spawning Git. */
  configuredRepoForPath(path: string | null | undefined): string | null {
    let current = path?.trim() || '';
    while (current) {
      if (this.configFor(current)) return current;
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
    return null;
  }

  /** Finds a configured repository root among `path` and its ancestors without spawning Git. */
  private configuredAncestor(path: string): string | null {
    let current = path;
    while (current) {
      if (this.policyFor(current) !== 'off') return current;
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
    return null;
  }

  /** `report_done(completed)` settled an implementation Worker: queue it under required/advisory. */
  async onWorkerSettled(dispatch: OrchestrationDispatchRecord): Promise<void> {
    if (dispatch.reviewOfDispatchId || dispatch.reviewOfRunId || !dispatch.worktreePath || this.host.disposed()) return;
    // Settings are keyed by the main repository root; avoid spawning Git unless a matching
    // repository (or ancestor for a subdirectory Worker) actually has verification enabled.
    try {
      let repo: string | null = dispatch.repoRootPath && this.policyFor(dispatch.repoRootPath) !== 'off'
        ? dispatch.repoRootPath
        : null;
      if (!repo && !dispatch.repoRootPath && this.configuredAncestor(dispatch.worktreePath)) {
        repo = await this.resolveWorkerRepo(dispatch);
      }
      if (!repo || this.policyFor(repo) === 'off') return;
      const snap = await captureWorkerSnapshotOid(dispatch.worktreePath, { rejectStagedDivergence: true });
      if (!snap.snapshotOid || this.host.disposed() || this.host.store.isReadOnly()) return;
      this.enqueue({ scope: 'worker', runId: dispatch.runId, dispatchId: dispatch.id, snapshotOid: snap.snapshotOid,
        repoRootPath: repo, trigger: 'auto', actor: 'orchestrator' });
    } catch {
      // The merge gate queues the snapshot again when it is actually needed.
    }
  }

  private redact(text: string): string {
    if (this.host.redactOutput) return this.host.redactOutput(text);
    if (this.host.store.redactDispatchCredentials) return this.host.store.redactDispatchCredentials(text);
    return text;
  }

  private worktreeDir(repoRootPath: string): string {
    return join(dirname(repoRootPath), `${basename(repoRootPath)}.aha-worktrees`);
  }

  private settle(id: string): void {
    for (const notify of this.settledWaiters.get(id) ?? []) notify();
    this.settledWaiters.delete(id);
  }

  private async execute(id: string): Promise<void> {
    const { store } = this.host;
    const record = store.getVerification(id);
    if (!record || record.status !== 'queued') return this.settle(id);
    // Left queued on shutdown; the next start marks it interrupted.
    if (this.host.disposed()) return;
    const current = this.configFor(record.repoRootPath);
    if (!current || current.configHash !== record.configHash) {
      await this.finish(id, {
        status: 'error', error: '验证配置在排队期间已变更，此记录作废。', endedAt: new Date(this.host.now()).toISOString(),
      });
      return;
    }
    const slug = (record.scope === 'run' ? `run-${record.runId}` : record.dispatchId ?? 'worker').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 40);
    const worktreeName = `_verify-${slug}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const worktreePath = join(this.worktreeDir(record.repoRootPath), worktreeName);
    // Persist the path before Git creates it, so a crash in between still leaves an owner to clean up.
    store.updateVerification(id, { status: 'running', startedAt: new Date(this.host.now()).toISOString(), worktreeName });
    await store.flushDurable();
    this.host.emitChanged('verification:running', record.runId);
    const results: OrchestrationVerificationCommandResult[] = [];
    let error: string | undefined;
    try {
      mkdirSync(this.worktreeDir(record.repoRootPath), { recursive: true });
      const created = await addGitWorktree({ cwd: record.repoRootPath, worktreePath, detach: true, startPoint: record.snapshotOid });
      if (!created.ok) throw new Error(`无法创建验证工作树：${created.error}`);
      const { env, secrets } = verificationEnvironment();
      secrets.push(...await copyIgnoredFiles({ repoRootPath: record.repoRootPath, worktreePath, paths: current.config.copyIgnored }));
      for (const command of current.config.commands) {
        if (this.abort.signal.aborted) break;
        const result = await runVerificationCommand({
          ...command, cwd: worktreePath, env, secrets, signal: this.abort.signal, now: this.host.now,
        });
        results.push({ ...result, outputTail: this.redact(result.outputTail) });
        store.updateVerification(id, { results });
        this.host.emitChanged('verification:progress', record.runId);
      }
    } catch (err) {
      error = this.redact(err instanceof Error ? err.message : String(err));
    }
    const status: OrchestrationVerificationRecord['status'] = this.abort.signal.aborted ? 'interrupted'
      : error ? 'error'
        : results.some((r) => r.required) && results.every((r) => !r.required || (r.exitCode === 0 && !r.timedOut)) ? 'passed' : 'failed';
    await this.finish(id, {
      status, results, endedAt: new Date(this.host.now()).toISOString(),
      ...(error ? { error } : status === 'interrupted' ? { error: 'AhaStation 退出时验证被中断，可重跑。' } : {}),
    });
  }

  private async finish(
    id: string,
    terminalPatch: Partial<Pick<OrchestrationVerificationRecord, 'status' | 'results' | 'error' | 'endedAt'>>,
  ): Promise<void> {
    const { store } = this.host;
    let settled: {
      record: OrchestrationVerificationRecord;
      announced: { message?: OrchestrationMessageRecord; postFlushNotify?: () => void } | null;
    } | null = null;
    try {
      // Commit terminal status, observation fact and board post in one synchronous mutation so no
      // observer can see a settled verification before its Coordinator notice exists in the store.
      settled = store.runMutation(() => {
        const record = store.updateVerification(id, terminalPatch);
        if (!record) return null;
        const failed = verificationFailures(record);
        store.appendObservationFact?.({
          runId: record.runId, dispatchId: record.dispatchId, workerId: null, kind: 'verification',
          data: {
            verificationId: record.id, scope: record.scope, status: record.status, snapshotOid: record.snapshotOid,
            configHash: record.configHash, policy: record.policy, trigger: record.trigger, actor: record.actor,
            commands: record.results.length, failed: failed.map((r) => r.name).join(', ') || null,
            durationMs: record.results.reduce((sum, r) => sum + r.durationMs, 0),
          },
        });
        const shouldAnnounce = record.status !== 'interrupted' || !this.host.disposed();
        let announced: { message?: OrchestrationMessageRecord; postFlushNotify?: () => void } | null = null;
        if (shouldAnnounce) {
          try {
            announced = this.recordAnnouncementInMutation(record);
          } catch (error) {
            console.warn('[verification] announcement mutation failed:', error);
          }
        }
        return { record, announced };
      });
      if (!settled) return;
      await store.flushDurable().catch(() => {});
      if (settled.announced?.postFlushNotify) {
        try {
          settled.announced.postFlushNotify();
        } catch (error) {
          console.warn('[verification] post-flush announcement callback failed:', error);
        }
      } else if (settled.announced?.message) {
        try {
          this.host.notifyCoordinator?.(settled.record.runId, settled.announced.message);
        } catch (error) {
          console.warn('[verification] coordinator notification failed:', error);
        }
      }
      await this.cleanupWorktree(settled.record);
      this.host.emitChanged('verification:settled', settled.record.runId);
    } finally {
      this.settle(id);
    }
  }

  private async cleanupWorktree(record: OrchestrationVerificationRecord): Promise<void> {
    if (!record.worktreeName || this.host.disposed()) return;
    const worktreePath = join(this.worktreeDir(record.repoRootPath), record.worktreeName);
    if (!existsSync(worktreePath)) return;
    try {
      await this.host.cleanup.submit({
        kind: 'verify_worktree.cleanup', runId: record.runId, repoRootPath: record.repoRootPath,
        worktreePath, worktreeBranch: null,
      }, true);
    } catch {
      // The outbox keeps the intent and retries it.
    }
  }

  private recordAnnouncementInMutation(
    record: OrchestrationVerificationRecord,
  ): { message?: OrchestrationMessageRecord; postFlushNotify?: () => void } | null {
    const { store } = this.host;
    if (this.host.announceVerification) {
      const fresh = store.getVerification(record.id);
      if (!fresh || fresh.announcedAt || store.isReadOnly()) return null;
      const postFlush = this.host.announceVerification(fresh);
      if (!store.getVerification(record.id)?.announcedAt) {
        store.updateVerification(record.id, { announcedAt: new Date(this.host.now()).toISOString() });
      }
      return typeof postFlush === 'function' ? { postFlushNotify: postFlush } : {};
    }
    const message = this.recordAnnouncement(record);
    return message ? { message } : null;
  }

  /** Inserts the one-time board post for `record` and marks `announcedAt`; caller notifies the Coordinator. */
  private recordAnnouncement(record: OrchestrationVerificationRecord): OrchestrationMessageRecord | null {
    const { store } = this.host;
    const fresh = store.getVerification(record.id);
    if (!fresh || fresh.announcedAt || !store.getRun?.(record.runId) || !store.insertMessage || store.isReadOnly()) return null;
    const dispatch = record.dispatchId ? store.getDispatchContext?.(record.dispatchId) : undefined;
    const role = dispatch ? this.host.resolveRoleNameForDispatch?.(dispatch) || dispatch.id : null;
    const subject = `${record.scope === 'run' ? 'Run 级验证' : `验证 @${role ?? record.dispatchId}`} ${STATUS_LABELS[record.status]}`;
    const summary = record.results.map((r) =>
      `${!r.required || (r.exitCode === 0 && !r.timedOut) ? '✓' : '✗'} ${r.name}${r.required ? '' : '（可选）'}: ${r.timedOut ? '超时' : `exit ${r.exitCode ?? 'n/a'}`} (${Math.round(r.durationMs / 100) / 10}s)`);
    let next: string;
    if (record.status === 'passed') {
      next = record.scope === 'run'
        ? '集成分支头已通过 Run 级验证，可再次调用 finalize_run_integration。'
        : `可继续评审或合入（expectedSnapshotOid=${record.snapshotOid}）。`;
    } else if (record.status === 'failed') {
      next = role ? `需要修复时用 message_worker(role="@${role}") 转交失败项；若是环境问题，修正设置后用 verify_worker 重跑。` : '修复后用 verify_worker(run=true) 重跑。';
    } else {
      next = '这不是代码失败；检查环境或配置后用 verify_worker 重跑。';
    }
    const failures = record.status === 'passed' ? '' : formatVerificationFailures(record);
    const message = store.insertMessage({
      runId: record.runId, from: 'system', to: `run:${record.runId}`, type: 'status',
      priority: record.status === 'passed' ? 'normal' : 'high',
      subject,
      body: [`快照 ${record.snapshotOid.slice(0, 10)} · 配置 ${record.configHash.slice(0, 8)} · ${record.id}`, ...summary,
        ...(failures ? ['', failures] : []), '', next].join('\n'),
      fromRole: 'system', mentions: ['coordinator'], kind: 'post',
      artifacts: { snapshotOid: record.snapshotOid },
    });
    store.updateVerification(record.id, { announcedAt: message.createdAt });
    return message;
  }

  /** Posts the result to the Run board for the Coordinator, once per record. */
  private async announce(record: OrchestrationVerificationRecord): Promise<void> {
    if (this.host.announceVerification) {
      let announced: { message?: OrchestrationMessageRecord; postFlushNotify?: () => void } | null = null;
      try {
        announced = this.host.store.runMutation(() => this.recordAnnouncementInMutation(record));
      } catch (error) {
        console.warn('[verification] recovery announcement mutation failed:', error);
        return;
      }
      if (!announced) return;
      await this.host.store.flushDurable().catch(() => {});
      try {
        announced.postFlushNotify?.();
      } catch (error) {
        console.warn('[verification] recovery post-flush announcement callback failed:', error);
      }
      return;
    }
    const message = this.recordAnnouncement(record);
    if (message) this.host.notifyCoordinator?.(record.runId, message);
  }

  /**
   * Startup recovery: records found queued or running were marked interrupted while loading.
   * Their worktrees go to the cleanup outbox and the Coordinator is told once; nothing re-runs.
   */
  async recover(): Promise<void> {
    if (this.host.store.isReadOnly()) return;
    for (const record of this.host.store.listVerifications()) {
      if (record.status === 'queued' || record.status === 'running') continue;
      if (!record.announcedAt) await this.announce(record);
      await this.cleanupWorktree(record);
    }
  }

  /** Records a person's UI override of a verification gate for audit. */
  recordOverride(input: { runId: string; dispatchId: string | null; scope: OrchestrationVerificationScope; snapshotOid: string; repoRootPath: string }): void {
    const { store } = this.host;
    const current = this.configFor(input.repoRootPath);
    const latest = current ? this.matching(input, current.configHash).at(-1) : undefined;
    store.runMutation(() => {
      store.appendObservationFact?.({
        runId: input.runId, dispatchId: input.dispatchId, workerId: null, kind: 'verification',
        data: { override: true, actor: 'person', scope: input.scope, snapshotOid: input.snapshotOid,
          configHash: current?.configHash ?? null, status: latest?.status ?? 'none', verificationId: latest?.id ?? null },
      });
      store.insertMessage?.({
        runId: input.runId, from: 'person', to: `run:${input.runId}`, type: 'status',
        subject: '人工放行：未通过宿主验证',
        body: `${input.scope === 'run' ? 'Run 收尾' : '合入'}在没有通过的宿主验证记录时由人工强制放行（快照 ${input.snapshotOid.slice(0, 10)}，最近验证 ${latest ? STATUS_LABELS[latest.status] : '无'}）。`,
        kind: 'update', artifacts: { snapshotOid: input.snapshotOid },
      });
    });
  }

  dispose(): void {
    this.abort.abort();
  }
}
