import type { GitDeliveryCeiling, GitDeliverySnapshot, GitDeliveryTargetConfig, GitIntegrationRecord, GitSettleMode, GitSettleResult } from '../types';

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
const fail = (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) });

class GitDeliveryClient {
  private state: GitDeliveryClientState = { entries: {}, focus: null };
  private readonly listeners = new Set<() => void>();
  private readonly inflight = new Map<string, Promise<void>>();
  private focusNonce = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): GitDeliveryClientState => this.state;

  private set(patch: Partial<GitDeliveryClientState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  entry(scope: GitScopeId | null): GitDeliveryEntry | null {
    return scope ? this.state.entries[gitScopeKey(scope)] ?? null : null;
  }

  requestFocus(scope: GitScopeId, repoRootPath: string | null) {
    this.focusNonce += 1;
    this.set({ focus: { scope, repoRootPath, nonce: this.focusNonce } });
  }

  /** A handled jump must not replay when the panel mounts again. */
  consumeFocus(nonce: number) {
    if (this.state.focus?.nonce === nonce) this.set({ focus: null });
  }

  refresh(scope: GitScopeId): Promise<void> {
    const key = gitScopeKey(scope);
    const running = this.inflight.get(key);
    if (running) return running;
    const run = (async () => {
      let res: Reply<{ git: GitDeliverySnapshot }>;
      try {
        res = scope.kind === 'workstream'
          ? await (window.vibeMeet.workstream?.gitDeliverySnapshot({ workstreamId: scope.id }) ?? Promise.resolve({ ok: false as const, error: 'Workstream 接口不可用' }))
          : await (window.vibeMeet.swarm?.gitDeliverySnapshot({ swarmId: scope.id }) ?? Promise.resolve({ ok: false as const, error: 'Swarm 接口不可用' }));
      } catch (error) {
        res = fail(error);
      }
      const previous = this.state.entries[key];
      const next: GitDeliveryEntry = res.ok
        ? { snapshot: res.git, error: null, loadedAt: Date.now() }
        : { snapshot: previous?.snapshot ?? null, error: res.error, loadedAt: Date.now() };
      this.set({ entries: { ...this.state.entries, [key]: next } });
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, run);
    return run;
  }

  /** Drops entries of scopes that no longer exist. */
  retain(keys: ReadonlySet<string>) {
    const kept = Object.fromEntries(Object.entries(this.state.entries).filter(([key]) => keys.has(key)));
    if (Object.keys(kept).length !== Object.keys(this.state.entries).length) this.set({ entries: kept });
  }

  private async act<T>(scope: GitScopeId, run: () => Promise<Reply<T>> | undefined): Promise<Reply<T>> {
    let res: Reply<T>;
    try {
      res = (await run()) ?? { ok: false, error: 'Git 交付接口不可用' };
    } catch (error) {
      res = fail(error);
    }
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
}

export const gitDeliveryClient = new GitDeliveryClient();
