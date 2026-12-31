import { createHash, randomBytes } from 'node:crypto';
import { gitDeliveryRank, type GitDeliveryCeiling, type GitDeliveryRole } from './git-delivery-policy.js';

/**
 * Person-only ASK approvals for managed Git steps (ADR D7.1; see docs/adr-d7-1-managed-git-delivery.md):
 * a `GitPush` the person wants to see first or whose only missing limit is verified driver isolation, and a `GitCommit` / `GitPush` that
 * would run repository hooks the person has not trusted. Everything here is in memory and per integration
 * scope (a Workstream incl. its nested Swarms, or a standalone Swarm): pending requests and session trust
 * never survive a restart. Trusted hooks are kept by `shared/person-trust.ts`. Only the person's IPC calls
 * `respond` / `revokeTrust`; agents, wakes and tool arguments have no path here.
 */

export const GIT_APPROVAL_DECISIONS = ['allow-once', 'allow-session', 'deny'] as const;
export type GitApprovalDecision = (typeof GIT_APPROVAL_DECISIONS)[number];
export type GitApprovalTool = 'GitCommit' | 'GitPush';
export const GIT_APPROVAL_ID = /^gap_[a-f0-9]{16}$/;

/** What the person sees and approves: the exact operation, bound to `payloadHash`. */
export interface GitDeliveryApprovalView {
  id: string;
  tool: GitApprovalTool;
  /** Workstream agent id or Swarm member id. */
  actorId: string | null;
  actorLabel: string;
  role: GitDeliveryRole;
  /** The plane the request came from; a nested Swarm member is `swarm` with its `swarmId`. */
  plane: 'workstream' | 'swarm';
  swarmId: string | null;
  worktreePath: string | null;
  branch: string | null;
  /** Commit: the HEAD the commit is bound to. */
  headOid: string | null;
  /** Commit: normalized explicit path list. */
  paths: string[];
  message: string | null;
  /** Push: the pinned commit, remote, credential-free URL and destination ref. */
  sourceOid: string | null;
  remote: string | null;
  remoteUrl: string | null;
  targetRef: string | null;
  /** SHA-256 of the canonical payload plus (commit) the exact content fingerprint. */
  payloadHash: string;
  /** Delivery level the operation needs (`local-commit` / `push-branch`); lowering the ceiling below it prunes the request. */
  requiredLevel: GitDeliveryCeiling;
  driver: { cliId: string; platform: string; mode?: string | null } | null;
  /** What stopped it: `allow-session` trusts these hooks for the repository (`hooks`), or this session's pushes. */
  cause: 'push' | 'hooks';
  /** Untrusted repository hooks the operation will run on the host. */
  hooks: string[];
  reason: string;
  requestedAt: string;
}

export interface GitApprovalOutcome {
  approvalId: string;
  decision: GitApprovalDecision;
  /** The executed tool result, or a structured refusal (drift, policy no longer satisfied). */
  result: Record<string, unknown> | null;
}

interface Entry {
  view: GitDeliveryApprovalView;
  /** Re-verifies everything under the scope lock and runs the exact approved operation. */
  execute: () => Promise<Record<string, unknown>>;
  /** Stores what `allow-session` trusts beyond this session (the hooks shown in the request). */
  remember?: () => Promise<void>;
  /** Tells the requesting agent what happened (it never re-issues the call). */
  notify: (text: string) => void;
}

interface ScopeState {
  pending: Map<string, Entry>;
  trustedAt: number | null;
}

/** Deterministic hash of a canonical JSON value (object keys sorted). */
export function canonicalHash(value: unknown): string {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
    }
    return v === undefined ? null : v;
  };
  return createHash('sha256').update(JSON.stringify(canon(value))).digest('hex');
}

/** Display-only: strips any `user[:password]@` from a URL (pinned URLs are already credential-free). */
export function sanitizeRemoteUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1');
}

function errorResult(error: unknown): Record<string, unknown> {
  const e = error as { code?: unknown; message?: unknown; data?: Record<string, unknown> } | null;
  const reason = e?.data && typeof e.data.reason === 'string' ? e.data.reason : null;
  return {
    ok: false,
    code: reason ?? (typeof e?.code === 'string' ? e.code : 'operation_rejected'),
    error: typeof e?.message === 'string' ? e.message : String(error),
  };
}

function describe(view: GitDeliveryApprovalView): string {
  return view.tool === 'GitCommit'
    ? `GitCommit（${view.branch ?? '?'}，${view.paths.length} 个文件）`
    : `GitPush（${view.remote ?? '?'} → ${view.targetRef ?? '?'}）`;
}

/** The text the requesting agent receives after the person decided. */
export function approvalNotice(view: GitDeliveryApprovalView, decision: GitApprovalDecision, result: Record<string, unknown> | null): string {
  const what = describe(view);
  if (decision === 'deny') {
    return `[git approval] 人拒绝了你的 ${what} 请求（${view.id}）。不要重复申请同一操作；改动保留在工作树里给人审阅，继续其余工作或说明情况。`;
  }
  const trust = decision !== 'allow-session' ? '' : view.cause === 'hooks' ? '（并信任此仓库当前的 Hook）' : '（并信任本次会话的受控推送）';
  if (result && result.ok === true) {
    const done = view.tool === 'GitCommit'
      ? `已提交 ${String(result.commitOid ?? '')}`
      : `已推送 ${String(result.sourceOid ?? view.sourceOid ?? '')} 到 ${String(result.remote ?? view.remote ?? '')}/${String(result.destinationRef ?? view.targetRef ?? '').replace(/^refs\/heads\//, '')}（${String(result.status ?? 'pushed')}）`;
    return `[git approval] 人批准了你的 ${what}${trust}：${done}。不需要重新调用，继续你的任务。`;
  }
  const code = result && typeof result.code === 'string' ? result.code : (result && typeof result.status === 'string' ? result.status : 'failed');
  const error = result && typeof result.error === 'string' ? result.error : '执行前核对失败';
  return `[git approval] 人批准了你的 ${what}${trust}，但执行时被安全拒绝（${code}）：${error}。没有提交或推送未经审阅的内容；核对当前状态后如仍需要，重新调用一次申请。`;
}

export class GitDeliveryApprovals {
  private readonly scopes = new Map<string, ScopeState>();
  /** Bumped whenever trust is revoked or the scope is cleared; survives `gc`, so an in-flight allow-session can tell. */
  private readonly trustEpochs = new Map<string, number>();

  constructor(private readonly onChange: (scope: string) => void = () => undefined, private readonly nowMs: () => number = Date.now) {}

  private state(scope: string, create: true): ScopeState;
  private state(scope: string, create?: false): ScopeState | undefined;
  private state(scope: string, create = false): ScopeState | undefined {
    let s = this.scopes.get(scope);
    if (!s && create) this.scopes.set(scope, s = { pending: new Map(), trustedAt: null });
    return s;
  }

  private gc(scope: string): void {
    const s = this.scopes.get(scope);
    if (s && !s.pending.size && s.trustedAt === null) this.scopes.delete(scope);
  }

  isTrusted(scope: string): boolean {
    return this.scopes.get(scope)?.trustedAt != null;
  }

  trustedAt(scope: string): number | null {
    return this.scopes.get(scope)?.trustedAt ?? null;
  }

  list(scope: string): GitDeliveryApprovalView[] {
    return [...(this.scopes.get(scope)?.pending.values() ?? [])].map((e) => ({ ...e.view, paths: [...e.view.paths] }))
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  }

  /** Snapshot fields shared by the Workstream and Swarm planes. */
  snapshot(scope: string): { approvals: GitDeliveryApprovalView[]; sessionTrusted: boolean; sessionTrustedAt: number | null } {
    return { approvals: this.list(scope), sessionTrusted: this.isTrusted(scope), sessionTrustedAt: this.trustedAt(scope) };
  }

  /** Records a request; an identical pending one (same actor and payload) is returned instead of a duplicate. */
  request(scope: string, input: Omit<Entry, 'view'> & { view: Omit<GitDeliveryApprovalView, 'id' | 'requestedAt'> }): { approvalId: string; deduped: boolean } {
    const s = this.state(scope, true);
    for (const entry of s.pending.values()) {
      if (entry.view.actorId === input.view.actorId && entry.view.payloadHash === input.view.payloadHash) {
        return { approvalId: entry.view.id, deduped: true };
      }
    }
    const id = `gap_${randomBytes(8).toString('hex')}`;
    const view: GitDeliveryApprovalView = { ...input.view, paths: [...input.view.paths], id, requestedAt: new Date(this.nowMs()).toISOString() };
    s.pending.set(id, { view, execute: input.execute, notify: input.notify, ...(input.remember ? { remember: input.remember } : {}) });
    this.onChange(scope);
    return { approvalId: id, deduped: false };
  }

  has(scope: string, approvalId: string): boolean {
    return Boolean(this.scopes.get(scope)?.pending.has(approvalId));
  }

  view(scope: string, approvalId: string): GitDeliveryApprovalView | null {
    const entry = this.scopes.get(scope)?.pending.get(approvalId);
    return entry ? { ...entry.view, paths: [...entry.view.paths] } : null;
  }

  /**
   * The person's decision. The request leaves the queue before anything runs (a second click finds
   * nothing); `allow-*` executes through `execute`, which re-verifies policy, HEAD and content under
   * the scope lock. `allow-session` turns trust on only after that exact operation succeeded, and not
   * if trust was revoked or the scope cleared meanwhile. The agent is told the outcome either way.
   */
  async respond(scope: string, approvalId: string, decision: GitApprovalDecision): Promise<GitApprovalOutcome | null> {
    const s = this.scopes.get(scope);
    const entry = s?.pending.get(approvalId);
    if (!s || !entry) return null;
    s.pending.delete(approvalId);
    const epoch = this.trustEpochs.get(scope) ?? 0;
    this.onChange(scope);
    let result: Record<string, unknown> | null = null;
    if (decision === 'allow-session' && entry.remember) {
      // About the hooks the person saw, not about this operation: a commit its own hook refuses keeps the answer.
      await entry.remember().catch((error) => console.warn('[git-approval] could not store the hook trust:', error));
    }
    if (decision !== 'deny') {
      try {
        result = await entry.execute();
      } catch (error) {
        result = errorResult(error);
      }
    }
    if (decision === 'allow-session' && entry.view.cause === 'push' && result?.ok === true && (this.trustEpochs.get(scope) ?? 0) === epoch) {
      const current = this.state(scope, true);
      if (current.trustedAt === null) current.trustedAt = this.nowMs();
    }
    this.gc(scope);
    try {
      entry.notify(approvalNotice(entry.view, decision, result));
    } catch (error) {
      console.warn('[git-approval] could not notify the requesting agent:', error);
    }
    this.onChange(scope);
    return { approvalId, decision, result };
  }

  /** Ends session trust (person revoke, takeover, ceiling demotion). Returns whether it was on. */
  revokeTrust(scope: string): boolean {
    this.trustEpochs.set(scope, (this.trustEpochs.get(scope) ?? 0) + 1);
    const s = this.scopes.get(scope);
    if (!s || s.trustedAt === null) return false;
    s.trustedAt = null;
    this.gc(scope);
    this.onChange(scope);
    return true;
  }

  /** Drops pending requests the predicate no longer allows; each requester is told it was withdrawn. */
  prune(scope: string, keep: (view: GitDeliveryApprovalView) => boolean, why: string): number {
    const s = this.scopes.get(scope);
    if (!s) return 0;
    let removed = 0;
    for (const [id, entry] of [...s.pending]) {
      if (keep(entry.view)) continue;
      s.pending.delete(id);
      removed += 1;
      try {
        entry.notify(`[git approval] 你的 ${describe(entry.view)} 请求（${id}）已撤回：${why}。不要重复申请；改动保留在工作树里给人审阅。`);
      } catch (error) {
        console.warn('[git-approval] could not notify the requesting agent:', error);
      }
    }
    if (removed) {
      this.gc(scope);
      this.onChange(scope);
    }
    return removed;
  }

  /** Prunes requests that need more than `cap` (the person's lowered ceiling / goal). */
  pruneAbove(scope: string, cap: GitDeliveryCeiling, why: string): number {
    return this.prune(scope, (view) => gitDeliveryRank(view.requiredLevel) <= gitDeliveryRank(cap), why);
  }

  /** The requester is gone (archived agent, killed member): its pending requests cannot be answered usefully. */
  pruneActor(scope: string, match: { actorId: string; plane?: 'workstream' | 'swarm' }, why: string): number {
    return this.prune(scope, (view) => !(view.actorId === match.actorId && (match.plane === undefined || view.plane === match.plane)), why);
  }

  /** A nested Swarm was removed: its members' requests leave the owning Workstream's queue. */
  pruneSwarm(scope: string, swarmId: string, why: string): number {
    return this.prune(scope, (view) => !(view.plane === 'swarm' && view.swarmId === swarmId), why);
  }

  /** Scope archived, deleted or shut down: pending requests and trust disappear without executing. */
  clear(scope: string): void {
    this.trustEpochs.set(scope, (this.trustEpochs.get(scope) ?? 0) + 1);
    if (!this.scopes.delete(scope)) return;
    this.onChange(scope);
  }
}
