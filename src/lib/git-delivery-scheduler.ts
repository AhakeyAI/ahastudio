// Targeted, visibility-aware background Git delivery refresh scheduler for Activity Center.
// Replaces blind all-scope polling on every Workstream/Swarm tick with per-scope dirty coalescing,
// background window deferral, and adaptive idle/active cadence.

import type { GitDeliverySnapshot } from '../types';
import { gitScopeKey, type GitScopeId } from './git-delivery-client';

/** Fast cadence while the Activity Center is open or any scope has pending Git decisions/actions. */
export const GIT_DELIVERY_ACTIVE_POLL_MS = 15_000;
/** Slow fallback cadence while collapsed and idle; host pushes still trigger targeted 1.5s reads. */
export const GIT_DELIVERY_IDLE_POLL_MS = 60_000;
/** Coalesces rapid bursts of pushes for the same Workstream or Swarm into one snapshot read. */
export const GIT_DELIVERY_PUSH_DEBOUNCE_MS = 1_500;

/** True when a scope has live approvals, paused integration, live writers, or unsettled WAL steps. */
export function hasUrgentGitDelivery(snapshots: Iterable<GitDeliverySnapshot | null | undefined>): boolean {
  for (const snap of snapshots) {
    if (!snap) continue;
    if (snap.approvals && snap.approvals.length > 0) return true;
    if (snap.integration?.paused || snap.integrationWritersLive) return true;
    if (snap.integration?.pendingAction) return true;
    if (snap.agents?.some((a) => Boolean(a.pendingAction))) return true;
    if (snap.members?.some((m) => Boolean(m.pendingAction))) return true;
  }
  return false;
}

export interface GitDeliverySchedulerDeps {
  refresh: (scope: GitScopeId) => void | Promise<void>;
  isVisible: () => boolean;
  now?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  activePollMs?: number;
  idlePollMs?: number;
  debounceMs?: number;
}

export interface GitDeliveryScheduler {
  setScopes: (scopes: readonly GitScopeId[]) => void;
  setUrgent: (urgent: boolean) => void;
  /** Marks one Workstream or Swarm dirty after a host push; refreshes ONLY that scope after debounce. */
  markDirty: (scope: GitScopeId) => void;
  /** Syncs visibility transitions: stops background intervals on hide and flushes dirty/overdue scopes on return. */
  onVisibilityChange: (visible?: boolean) => void;
  /** Immediately refreshes every tracked scope (manual refresh action). */
  refreshAllNow: () => void;
  dispose: () => void;
  /** Diagnostics / tests */
  currentPollMs: () => number | null;
  pendingDirtyCount: () => number;
}

export function createGitDeliveryScheduler(deps: GitDeliverySchedulerDeps): GitDeliveryScheduler {
  const now = deps.now ?? (() => Date.now());
  const setT = deps.setTimeoutFn ?? setTimeout;
  const clearT = deps.clearTimeoutFn ?? clearTimeout;
  const setI = deps.setIntervalFn ?? setInterval;
  const clearI = deps.clearIntervalFn ?? clearInterval;
  const activePollMs = deps.activePollMs ?? GIT_DELIVERY_ACTIVE_POLL_MS;
  const idlePollMs = deps.idlePollMs ?? GIT_DELIVERY_IDLE_POLL_MS;
  const debounceMs = deps.debounceMs ?? GIT_DELIVERY_PUSH_DEBOUNCE_MS;

  const scopesByKey = new Map<string, GitScopeId>();
  const dirtyKeys = new Set<string>();
  let urgent = false;
  let disposed = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollIntervalMs: number | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFullRefreshAt = 0;

  const clearPoll = () => {
    if (pollTimer !== null) {
      clearI(pollTimer);
      pollTimer = null;
      pollIntervalMs = null;
    }
  };

  const clearDebounce = () => {
    if (debounceTimer !== null) {
      clearT(debounceTimer);
      debounceTimer = null;
    }
  };

  const refreshKeys = (keys: Iterable<string>) => {
    for (const key of keys) {
      const scope = scopesByKey.get(key);
      if (scope) void deps.refresh(scope);
    }
  };

  const flushDirty = () => {
    clearDebounce();
    if (disposed || !dirtyKeys.size || !deps.isVisible()) return;
    const batch = [...dirtyKeys];
    dirtyKeys.clear();
    refreshKeys(batch);
  };

  const refreshAll = () => {
    if (disposed || !scopesByKey.size || !deps.isVisible()) return;
    dirtyKeys.clear();
    clearDebounce();
    lastFullRefreshAt = now();
    for (const scope of scopesByKey.values()) void deps.refresh(scope);
  };

  const syncPollTimer = () => {
    if (disposed || scopesByKey.size === 0 || !deps.isVisible()) {
      clearPoll();
      return;
    }
    const wanted = urgent ? activePollMs : idlePollMs;
    if (pollTimer !== null && pollIntervalMs === wanted) return;
    clearPoll();
    pollIntervalMs = wanted;
    pollTimer = setI(() => {
      if (!deps.isVisible()) {
        clearPoll();
        return;
      }
      refreshAll();
    }, wanted);
  };

  return {
    setScopes(scopes) {
      if (disposed) return;
      const added: string[] = [];
      const nextKeys = new Set<string>();
      for (const scope of scopes) {
        const key = gitScopeKey(scope);
        nextKeys.add(key);
        if (!scopesByKey.has(key)) added.push(key);
        scopesByKey.set(key, scope);
      }
      for (const key of [...scopesByKey.keys()]) {
        if (!nextKeys.has(key)) {
          scopesByKey.delete(key);
          dirtyKeys.delete(key);
        }
      }
      if (added.length > 0) {
        if (deps.isVisible()) {
          if (lastFullRefreshAt === 0) lastFullRefreshAt = now();
          refreshKeys(added);
        } else {
          for (const key of added) dirtyKeys.add(key);
        }
      }
      syncPollTimer();
    },

    setUrgent(nextUrgent) {
      if (disposed || urgent === nextUrgent) return;
      urgent = nextUrgent;
      syncPollTimer();
      // If becoming urgent while visible and overdue against the fast cadence, catch up promptly.
      if (urgent && deps.isVisible() && scopesByKey.size > 0 && now() - lastFullRefreshAt >= activePollMs) {
        refreshAll();
      }
    },

    markDirty(scope) {
      if (disposed) return;
      const key = gitScopeKey(scope);
      if (!scopesByKey.has(key)) return;
      dirtyKeys.add(key);
      if (!deps.isVisible()) return;
      if (debounceTimer !== null) return;
      debounceTimer = setT(() => {
        debounceTimer = null;
        flushDirty();
      }, debounceMs);
    },

    onVisibilityChange(visibleOverride) {
      if (disposed) return;
      const visible = visibleOverride ?? deps.isVisible();
      if (!visible) {
        clearPoll();
        clearDebounce();
        return;
      }
      syncPollTimer();
      const targetInterval = urgent ? activePollMs : idlePollMs;
      if (scopesByKey.size > 0 && (lastFullRefreshAt === 0 || now() - lastFullRefreshAt >= targetInterval)) {
        refreshAll();
      } else if (dirtyKeys.size > 0) {
        flushDirty();
      }
    },

    refreshAllNow() {
      if (disposed || !scopesByKey.size) return;
      dirtyKeys.clear();
      clearDebounce();
      lastFullRefreshAt = now();
      for (const scope of scopesByKey.values()) void deps.refresh(scope);
    },

    dispose() {
      disposed = true;
      clearPoll();
      clearDebounce();
      dirtyKeys.clear();
      scopesByKey.clear();
    },

    currentPollMs: () => pollIntervalMs,
    pendingDirtyCount: () => dirtyKeys.size,
  };
}
