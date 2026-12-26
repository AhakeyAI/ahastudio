import type {
  GitApprovalDecision,
  GitApprovalOutcome,
  GitDeliveryCeiling,
  GitDeliverySnapshot,
  GitDeliveryTargetConfig,
  GitIntegrationRecord,
  GitSettleMode,
  GitSettleResult,
} from '../types';

/**
 * Managed Git delivery snapshots per Workstream / Swarm and the person's actions on them. Reads go
 * through the person-only `workstream:git-*` / `swarm:git-*` IPC; every action re-reads the snapshot.
 */

export type GitScopeId = { kind: 'workstream'; id: string } | { kind: 'swarm'; id: string };
export const gitScopeKey = (scope: GitScopeId) => `${scope.kind === 'workstream' ? 'ws' : 'swarm'}:${scope.id}`;

export interface GitDeliveryEntry {
  snapshot: GitDeliverySnapshot | null;
  error: string | null;
  loadedAt: number;
}

export interface GitDeliveryFocus { scope: GitScopeId; repoRootPath: string | null; nonce: number }

export interface GitDeliveryClientState {
  entries: Readonly<Record<string, GitDeliveryEntry>>;
  /** The scope an Activity Center jump asked the Worktrees panel to show. */
  focus: GitDeliveryFocus | null;
}

type Reply<T> = ({ ok: true } & T) | { ok: false; error: string };
type Listener = () => void;
const fail = (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) });

function fingerprintSnapshot(snapshot: GitDeliverySnapshot | null): string {
  return snapshot === null ? '' : JSON.stringify(snapshot);
}

export class GitDeliveryClient {
  private state: GitDeliveryClientState = { entries: {}, focus: null };
  private readonly listeners = new Set<Listener>();
  private readonly focusListeners = new Set<Listener>();
  private readonly byScope = new Map<string, Set<Listener>>();
  private readonly inflight = new Map<string, { generation: number; promise: Promise<void> }>();
  /** Bumped when a person action on the scope finishes; a read started before it is stale. */
  private readonly actionGeneration = new Map<string, number>();
  private readonly appliedSeq = new Map<string, number>();
  private readonly fingerprints = new Map<string, string>();
  private readonly pins = new Map<string, number>();
  private readSeq = 0;
  private focusNonce = 0;

  /** Subscribes to every entry and focus change (legacy catch-all). */
  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Subscribes only to one Workstream or Swarm scope's delivery entry. */
  subscribeScope = (scope: GitScopeId | null | undefined, listener: Listener): (() => void) => {
    if (!scope) return () => {};
    const key = gitScopeKey(scope);
    let set = this.byScope.get(key);
    if (!set) this.byScope.set(key, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) this.byScope.delete(key);
    };
  };

  /** Subscribes only to Activity Center focus jump requests (ignores background snapshot polls). */
  subscribeFocus = (listener: Listener): (() => void) => {
    this.focusListeners.add(listener);
    return () => { this.focusListeners.delete(listener); };
  };

  getSnapshot = (): GitDeliveryClientState => this.state;
  getFocus = (): GitDeliveryFocus | null => this.state.focus;

  private notify(opts: { focus?: boolean; scopeKeys?: Iterable<string> }) {
    const notified = new Set<Listener>();
    const fire = (listener: Listener) => {
      if (notified.has(listener)) return;
      notified.add(listener);
      listener();
    };
    if (opts.focus) {
      for (const listener of [...this.focusListeners]) fire(listener);
    }
    if (opts.scopeKeys) {
      for (const key of opts.scopeKeys) {
        const set = this.byScope.get(key);
        if (!set) continue;
        for (const listener of [...set]) fire(listener);
      }
    }
    for (const listener of [...this.listeners]) fire(listener);
  }

  private set(patch: Partial<GitDeliveryClientState>, scope: { focus?: boolean; scopeKeys?: Iterable<string> }) {
    this.state = { ...this.state, ...patch };
    this.notify(scope);
  }

  entry(scope: GitScopeId | null): GitDeliveryEntry | null {
    return scope ? this.state.entries[gitScopeKey(scope)] ?? null : null;
  }

  requestFocus(scope: GitScopeId, repoRootPath: string | null) {
    this.focusNonce += 1;
    this.set({ focus: { scope, repoRootPath, nonce: this.focusNonce } }, { focus: true });
  }

  /** A handled jump must not replay when the panel mounts again. */
  consumeFocus(nonce: number) {
    if (this.state.focus?.nonce === nonce) this.set({ focus: null }, { focus: true });
  }

  /**
   * Reads the scope's snapshot. A read joins an in-flight one only when no person action finished
   * since that read started; results of an older read never overwrite a newer one. Unchanged
   * snapshots skip state mutation and listener notifications so idle polls never churn React.
   */
  refresh(scope: GitScopeId): Promise<void> {
    const key = gitScopeKey(scope);
    const generation = this.actionGeneration.get(key) ?? 0;
    const running = this.inflight.get(key);
    if (running && running.generation === generation) return running.promise;
    const seq = ++this.readSeq;
    const promise: Promise<void> = (async () => {
      let res: Reply<{ git: GitDeliverySnapshot }>;
      try {
        res = scope.kind === 'workstream'
          ? await (window.vibeMeet.workstream?.gitDeliverySnapshot({ workstreamId: scope.id }) ?? Promise.resolve({ ok: false as const, error: 'Workstream 接口不可用' }))
          : await (window.vibeMeet.swarm?.gitDeliverySnapshot({ swarmId: scope.id }) ?? Promise.resolve({ ok: false as const, error: 'Swarm 接口不可用' }));
      } catch (error) {
        res = fail(error);
      }
      if (seq < (this.appliedSeq.get(key) ?? 0)) return;
      this.appliedSeq.set(key, seq);
      const previous = this.state.entries[key];
      const nextSnapshot = res.ok ? res.git : (previous?.snapshot ?? null);
      const nextError = res.ok ? null : res.error;
      const nextFingerprint = fingerprintSnapshot(nextSnapshot);
      const prevFingerprint = this.fingerprints.get(key);
      if (
        previous &&
        previous.error === nextError &&
        prevFingerprint !== undefined &&
        prevFingerprint === nextFingerprint
      ) {
        previous.loadedAt = Date.now();
        return;
      }
      this.fingerprints.set(key, nextFingerprint);
      const next: GitDeliveryEntry = { snapshot: nextSnapshot, error: nextError, loadedAt: Date.now() };
      this.set({ entries: { ...this.state.entries, [key]: next } }, { scopeKeys: [key] });
    })().finally(() => {
      if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
    });
    this.inflight.set(key, { generation, promise });
    return promise;
  }

  /** Keeps a scope's entry while something on screen shows it (an archived Workstream, a completed Swarm). */
  pin(scope: GitScopeId): () => void {
    const key = gitScopeKey(scope);
    this.pins.set(key, (this.pins.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.pins.get(key) ?? 1) - 1;
      if (left > 0) this.pins.set(key, left);
      else this.pins.delete(key);
    };
  }

  /** Drops entries of scopes that no longer exist and that nothing on screen still shows. */
  retain(keys: ReadonlySet<string>) {
    const dropped: string[] = [];
    const kept: Record<string, GitDeliveryEntry> = {};
    for (const [key, entry] of Object.entries(this.state.entries)) {
      if (keys.has(key) || this.pins.has(key)) {
        kept[key] = entry;
      } else {
        dropped.push(key);
        this.fingerprints.delete(key);
      }
    }
    if (dropped.length > 0) this.set({ entries: kept }, { scopeKeys: dropped });
  }

  private async act<T>(scope: GitScopeId, run: () => Promise<Reply<T>> | undefined): Promise<Reply<T>> {
    let res: Reply<T>;
    try {
      res = (await run()) ?? { ok: false, error: 'Git 交付接口不可用' };
    } catch (error) {
      res = fail(error);
    }
    const key = gitScopeKey(scope);
    this.actionGeneration.set(key, (this.actionGeneration.get(key) ?? 0) + 1);
    await this.refresh(scope);
    return res;
  }

  update(scope: GitScopeId, input: { config?: GitDeliveryTargetConfig | null; goal?: GitDeliveryCeiling | null }) {
    return this.act(scope, () => (scope.kind === 'workstream'
      ? window.vibeMeet.workstream?.updateGitDelivery({ workstreamId: scope.id, ...input })
      : window.vibeMeet.swarm?.updateGitDelivery({ swarmId: scope.id, ...input })));
  }

  takeover(scope: GitScopeId): Promise<Reply<{ integration: GitIntegrationRecord }>> {
    return this.act(scope, () => (scope.kind === 'workstream'
      ? window.vibeMeet.workstream?.takeoverIntegration({ workstreamId: scope.id })
      : window.vibeMeet.swarm?.takeoverIntegration({ swarmId: scope.id })));
  }

  resume(scope: GitScopeId): Promise<Reply<{ integration: GitIntegrationRecord }>> {
    return this.act(scope, () => (scope.kind === 'workstream'
      ? window.vibeMeet.workstream?.resumeIntegration({ workstreamId: scope.id })
      : window.vibeMeet.swarm?.resumeIntegration({ swarmId: scope.id })));
  }

  /** `actorId`: an agent (Workstream) or member (Swarm) step; omitted for the integration's own step. */
  settle(scope: GitScopeId, mode: GitSettleMode, actorId?: string | null): Promise<Reply<{ result: GitSettleResult }>> {
    return this.act(scope, () => (scope.kind === 'workstream'
      ? window.vibeMeet.workstream?.settlePendingGitAction({ workstreamId: scope.id, mode, ...(actorId ? { agentId: actorId } : {}) })
      : window.vibeMeet.swarm?.settlePendingGitAction({ swarmId: scope.id, mode, ...(actorId ? { memberId: actorId } : {}) })));
  }

  /** The person's answer to a sub-agent's managed GitCommit / GitPush request. */
  respondApproval(scope: GitScopeId, approvalId: string, decision: GitApprovalDecision): Promise<Reply<{ outcome: GitApprovalOutcome }>> {
    return this.act(scope, () => (scope.kind === 'workstream'
      ? window.vibeMeet.workstream?.respondGitApproval({ workstreamId: scope.id, approvalId, decision })
      : window.vibeMeet.swarm?.respondGitApproval({ swarmId: scope.id, approvalId, decision })));
  }

  revokeTrust(scope: GitScopeId): Promise<Reply<{ revoked: boolean }>> {
    return this.act(scope, () => (scope.kind === 'workstream'
      ? window.vibeMeet.workstream?.revokeGitSessionTrust({ workstreamId: scope.id })
      : window.vibeMeet.swarm?.revokeGitSessionTrust({ swarmId: scope.id })));
  }
}

export const gitDeliveryClient = new GitDeliveryClient();
