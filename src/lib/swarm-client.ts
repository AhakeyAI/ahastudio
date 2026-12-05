import { getSwarmTransport } from './swarm-transport';
import type { OrchestrationVerificationRecord, SwarmMemberView, SwarmPost, SwarmSessionView, SwarmSummaryView } from '../types';

/** One Swarm as the panel holds it: the newest session/members plus every post loaded so far. */
export interface SwarmDetail {
  session: SwarmSessionView;
  members: SwarmMemberView[];
  posts: SwarmPost[];
  verifications: OrchestrationVerificationRecord[];
  readOnly: boolean;
}

export interface SwarmClientState {
  loaded: boolean;
  swarms: SwarmSummaryView[];
  details: Readonly<Record<string, SwarmDetail>>;
  errors: Readonly<Record<string, string>>;
}

const MAX_POSTS = 2_000;

/** Merges a snapshot page into what is held: posts by `#seq`, a host reset (lower head) starts over. */
export function mergeSwarmDetail(previous: SwarmDetail | undefined, page: {
  session: SwarmSessionView; members: SwarmMemberView[]; posts: SwarmPost[]; since: number;
  verifications: OrchestrationVerificationRecord[]; readOnly: boolean;
}): SwarmDetail {
  const reset = !previous || page.since === 0 || page.session.lastSeq < (previous.posts.at(-1)?.seq ?? 0);
  const base = reset ? [] : previous!.posts;
  const known = new Set(base.map((p) => p.seq));
  const merged = [...base, ...page.posts.filter((p) => !known.has(p.seq))].sort((a, b) => a.seq - b.seq);
  return {
    session: page.session, members: page.members, verifications: page.verifications, readOnly: page.readOnly,
    posts: merged.length > MAX_POSTS ? merged.slice(-MAX_POSTS) : merged,
  };
}

type Listener = () => void;

/** Swarm list and watched Swarm details, kept current from `swarm:changed` pushes. */
class SwarmClient {
  private state: SwarmClientState = { loaded: false, swarms: [], details: {}, errors: {} };
  private readonly listeners = new Set<Listener>();
  private readonly watched = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private offChanged: (() => void) | null = null;
  private listTimer: ReturnType<typeof setTimeout> | null = null;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    this.connect();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.disconnect();
    };
  };

  getSnapshot = (): SwarmClientState => this.state;

  private set(patch: Partial<SwarmClientState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private connect(): void {
    if (this.offChanged) return;
    this.offChanged = getSwarmTransport().onChanged(({ swarmId }) => {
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
    const res = await getSwarmTransport().list();
    if (res.ok) this.set({ loaded: true, swarms: res.swarms });
    else this.set({ loaded: true });
  }

  /** Keeps `swarmId` loaded while at least one view watches it. */
  watch(swarmId: string): () => void {
    this.watched.set(swarmId, (this.watched.get(swarmId) ?? 0) + 1);
    void this.refresh(swarmId);
    return () => {
      const count = (this.watched.get(swarmId) ?? 1) - 1;
      if (count <= 0) this.watched.delete(swarmId);
      else this.watched.set(swarmId, count);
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
      const previous = this.state.details[swarmId];
      const since = previous?.posts.at(-1)?.seq ?? 0;
      const res = await getSwarmTransport().snapshot({ swarmId, since });
      if (!res.ok) {
        this.set({ errors: { ...this.state.errors, [swarmId]: res.error } });
        return;
      }
      const { [swarmId]: _dropped, ...errors } = this.state.errors;
      this.set({ details: { ...this.state.details, [swarmId]: mergeSwarmDetail(previous, res.snapshot) }, errors });
    })().finally(() => {
      this.inflight.delete(swarmId);
      if (this.again.delete(swarmId)) void this.refresh(swarmId);
    });
    this.inflight.set(swarmId, run);
    return run;
  }
}

export const swarmClient = new SwarmClient();

/** Opens the right panel's Swarm tab on `swarmId` (handled by LocalTerminalWorkspace). */
export const OPEN_SWARM_EVENT = 'aha:open-swarm';
export function openSwarmPanel(swarmId?: string, memberId?: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_SWARM_EVENT, { detail: { swarmId, memberId } }));
}
