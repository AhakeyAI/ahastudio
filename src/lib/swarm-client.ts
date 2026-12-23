import { createSnapshotCache } from './snapshot-cache';
import { getSwarmTransport, type SwarmTransport } from './swarm-transport';
import type { SwarmMemberView, SwarmPost, SwarmSessionView, SwarmSummaryView } from '../types';

/** One Swarm as the panel holds it: the newest session/members plus every post loaded so far. */
export interface SwarmDetail {
  session: SwarmSessionView;
  members: SwarmMemberView[];
  posts: SwarmPost[];
  readOnly: boolean;
}

export interface SwarmClientState {
  loaded: boolean;
  swarms: SwarmSummaryView[];
  details: Readonly<Record<string, SwarmDetail>>;
  errors: Readonly<Record<string, string>>;
}

const MAX_POSTS = 2_000;
/** Unwatched Swarm details beyond this LRU cap are evicted immediately on unwatch. */
export const SWARM_DETAIL_CACHE_LIMIT = 8;

/** Merges a snapshot page into what is held: posts by `#seq`, a host reset (lower head) starts over. */
export function mergeSwarmDetail(previous: SwarmDetail | undefined, page: {
  session: SwarmSessionView; members: SwarmMemberView[]; posts: SwarmPost[]; since: number;
  readOnly: boolean;
}): SwarmDetail {
  const reset = !previous || page.since === 0 || page.session.lastSeq < (previous.posts.at(-1)?.seq ?? 0);
  const base = reset ? [] : previous!.posts;
  const known = new Set(base.map((p) => p.seq));
  const merged = [...base, ...page.posts.filter((p) => !known.has(p.seq))].sort((a, b) => a.seq - b.seq);
  return {
    session: page.session, members: page.members, readOnly: page.readOnly,
    posts: merged.length > MAX_POSTS ? merged.slice(-MAX_POSTS) : merged,
  };
}

function swarmsEqual(a: readonly SwarmSummaryView[], b: readonly SwarmSummaryView[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.mode !== y.mode ||
      x.phase !== y.phase ||
      x.title !== y.title ||
      x.objective !== y.objective ||
      x.repoRootPath !== y.repoRootPath ||
      x.coordinatorSessionId !== y.coordinatorSessionId ||
      x.memberCount !== y.memberCount ||
      x.activeCount !== y.activeCount ||
      x.lastSeq !== y.lastSeq ||
      x.createdAt !== y.createdAt ||
      x.updatedAt !== y.updatedAt
    ) {
      return false;
    }
  }
  return true;
}

type Listener = () => void;

export interface SwarmClientDeps {
  transport?: () => SwarmTransport;
  detailLimit?: number;
}

/** Swarm list and watched Swarm details, kept current from `swarm:changed` pushes with bounded LRU eviction. */
export class SwarmClient {
  private state: SwarmClientState = { loaded: false, swarms: [], details: {}, errors: {} };
  private readonly listeners = new Set<Listener>();
  private readonly listListeners = new Set<Listener>();
  private readonly bySwarm = new Map<string, Set<Listener>>();
  private readonly watched = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private readonly transport: () => SwarmTransport;
  private readonly detailCache: ReturnType<typeof createSnapshotCache<SwarmDetail>>;
  private readonly pendingEvicted: string[] = [];
  private offChanged: (() => void) | null = null;
  private listTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: SwarmClientDeps = {}) {
    this.transport = deps.transport ?? getSwarmTransport;
    const limit = deps.detailLimit ?? SWARM_DETAIL_CACHE_LIMIT;
    this.detailCache = createSnapshotCache<SwarmDetail>(
      limit,
      (id) => this.watched.has(id),
      (evictedId) => { this.pendingEvicted.push(evictedId); },
    );
  }

  private hasSubscribers(): boolean {
    return this.listeners.size > 0 || this.listListeners.size > 0 || this.bySwarm.size > 0;
  }

  private maybeDisconnect(): void {
    if (!this.hasSubscribers()) this.disconnect();
  }

  /** Subscribes to any list or detail change (legacy catch-all). */
  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    this.connect();
    return () => {
      this.listeners.delete(listener);
      this.maybeDisconnect();
    };
  };

  /** Subscribes only to Swarm list/loaded changes (never fires on per-Swarm post/detail updates). */
  subscribeList = (listener: Listener): (() => void) => {
    this.listListeners.add(listener);
    this.connect();
    return () => {
      this.listListeners.delete(listener);
      this.maybeDisconnect();
    };
  };

  /** Subscribes only to one Swarm's detail and error state. */
  subscribeSwarm = (swarmId: string, listener: Listener): (() => void) => {
    let set = this.bySwarm.get(swarmId);
    if (!set) this.bySwarm.set(swarmId, (set = new Set()));
    set.add(listener);
    this.connect();
    return () => {
      set.delete(listener);
      if (!set.size) this.bySwarm.delete(swarmId);
      this.maybeDisconnect();
    };
  };

  /** Subscribes to a specific set of Swarms' detail/error states. */
  subscribeSwarms = (swarmIds: readonly (string | null | undefined)[], listener: Listener): (() => void) => {
    const unique = new Set<string>();
    for (const id of swarmIds) if (id) unique.add(id);
    if (!unique.size) return () => {};
    const offs = [...unique].map((id) => this.subscribeSwarm(id, listener));
    return () => { for (const off of offs) off(); };
  };

  getSnapshot = (): SwarmClientState => this.state;
  getSwarms = (): SwarmSummaryView[] => this.state.swarms;
  getDetail = (swarmId: string | null | undefined): SwarmDetail | undefined =>
    swarmId ? this.state.details[swarmId] : undefined;
  getError = (swarmId: string | null | undefined): string | undefined =>
    swarmId ? this.state.errors[swarmId] : undefined;
  cachedDetailIds = (): string[] => this.detailCache.keys();

  private notify(opts: { list?: boolean; swarmIds?: Iterable<string> }): void {
    const notified = new Set<Listener>();
    if (opts.list) {
      for (const listener of [...this.listListeners]) {
        notified.add(listener);
        listener();
      }
    }
    if (opts.swarmIds) {
      for (const id of opts.swarmIds) {
        for (const listener of [...(this.bySwarm.get(id) ?? [])]) {
          if (notified.has(listener)) continue;
          notified.add(listener);
          listener();
        }
      }
    }
    for (const listener of [...this.listeners]) {
      if (notified.has(listener)) continue;
      notified.add(listener);
      listener();
    }
  }

  private drainEvictions(): string[] {
    if (!this.pendingEvicted.length) return [];
    const evicted = this.pendingEvicted.splice(0);
    const nextDetails = { ...this.state.details };
    const nextErrors = { ...this.state.errors };
    let detailsChanged = false;
    let errorsChanged = false;
    for (const id of evicted) {
      if (Object.prototype.hasOwnProperty.call(nextDetails, id)) {
        delete nextDetails[id];
        detailsChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(nextErrors, id)) {
        delete nextErrors[id];
        errorsChanged = true;
      }
    }
    if (detailsChanged || errorsChanged) {
      this.state = {
        ...this.state,
        ...(detailsChanged ? { details: nextDetails } : {}),
        ...(errorsChanged ? { errors: nextErrors } : {}),
      };
      return evicted;
    }
    return [];
  }

  private connect(): void {
    if (this.offChanged) return;
    this.offChanged = this.transport().onChanged(({ swarmId }) => {
      this.scheduleList();
      if (this.watched.has(swarmId)) void this.refresh(swarmId);
    });
    void this.refreshList();
  }

  private disconnect(): void {
    this.offChanged?.();
    this.offChanged = null;
    if (this.listTimer) clearTimeout(this.listTimer);
    this.listTimer = null;
  }

  private scheduleList(): void {
    if (this.listTimer) return;
    this.listTimer = setTimeout(() => {
      this.listTimer = null;
      void this.refreshList();
    }, 400);
  }

  async refreshList(): Promise<void> {
    const res = await this.transport().list();
    if (!res.ok) {
      if (!this.state.loaded) {
        this.state = { ...this.state, loaded: true };
        this.notify({ list: true });
      }
      return;
    }
    const liveIds = new Set(res.swarms.map((s) => s.id));
    const pruned: string[] = [];
    let nextDetails: Record<string, SwarmDetail> | null = null;
    let nextErrors: Record<string, string> | null = null;
    for (const id of Object.keys(this.state.details)) {
      if (!liveIds.has(id) && !this.watched.has(id)) {
        nextDetails ??= { ...this.state.details };
        delete nextDetails[id];
        this.detailCache.delete(id);
        pruned.push(id);
      }
    }
    for (const id of Object.keys(this.state.errors)) {
      if (!liveIds.has(id) && !this.watched.has(id)) {
        nextErrors ??= { ...this.state.errors };
        delete nextErrors[id];
        if (!pruned.includes(id)) pruned.push(id);
      }
    }
    const listChanged = !this.state.loaded || !swarmsEqual(this.state.swarms, res.swarms);
    if (!listChanged && !pruned.length) return;
    this.state = {
      ...this.state,
      loaded: true,
      ...(listChanged ? { swarms: res.swarms } : {}),
      ...(nextDetails ? { details: nextDetails } : {}),
      ...(nextErrors ? { errors: nextErrors } : {}),
    };
    this.notify({ list: listChanged, swarmIds: pruned.length ? pruned : undefined });
  }

  /** Keeps `swarmId` loaded and pinned in cache while at least one view watches it. */
  watch(swarmId: string): () => void {
    this.watched.set(swarmId, (this.watched.get(swarmId) ?? 0) + 1);
    this.detailCache.get(swarmId);
    void this.refresh(swarmId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.watched.get(swarmId) ?? 1) - 1;
      if (count <= 0) {
        this.watched.delete(swarmId);
        this.again.delete(swarmId);
        this.detailCache.trim();
        const evicted = this.drainEvictions();
        if (evicted.length) this.notify({ swarmIds: evicted });
      } else {
        this.watched.set(swarmId, count);
      }
    };
  }

  /** Fetches what changed since the newest post held; overlapping calls collapse into one follow-up. */
  refresh(swarmId: string): Promise<void> {
    const running = this.inflight.get(swarmId);
    if (running) {
      this.again.add(swarmId);
      return running;
    }
    const run = (async () => {
      const previous = this.detailCache.peek(swarmId) ?? this.state.details[swarmId];
      const since = previous?.posts.at(-1)?.seq ?? 0;
      const res = await this.transport().snapshot({ swarmId, since });
      if (!res.ok) {
        if (this.state.errors[swarmId] === res.error) return;
        this.state = { ...this.state, errors: { ...this.state.errors, [swarmId]: res.error } };
        this.notify({ swarmIds: [swarmId] });
        return;
      }
      const merged = mergeSwarmDetail(previous, res.snapshot);
      this.detailCache.set(swarmId, merged);
      if (!this.watched.has(swarmId)) this.detailCache.trim();
      const { [swarmId]: _dropped, ...errors } = this.state.errors;
      this.state = {
        ...this.state,
        details: { ...this.state.details, [swarmId]: merged },
        errors,
      };
      const evicted = this.drainEvictions();
      this.notify({ swarmIds: evicted.length ? [swarmId, ...evicted] : [swarmId] });
    })().finally(() => {
      this.inflight.delete(swarmId);
      if (this.again.delete(swarmId) && this.watched.has(swarmId)) void this.refresh(swarmId);
    });
    this.inflight.set(swarmId, run);
    return run;
  }

  /** Resets all cached state and listeners (for unit tests). */
  reset(): void {
    this.disconnect();
    this.watched.clear();
    this.inflight.clear();
    this.again.clear();
    this.detailCache.clear();
    this.pendingEvicted.length = 0;
    this.state = { loaded: false, swarms: [], details: {}, errors: {} };
  }
}

export const swarmClient = new SwarmClient();

/** Opens the right panel's Swarm tab on `swarmId` (handled by LocalTerminalWorkspace). */
export const OPEN_SWARM_EVENT = 'aha:open-swarm';
export function openSwarmPanel(swarmId?: string, memberId?: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_SWARM_EVENT, { detail: { swarmId, memberId } }));
}
