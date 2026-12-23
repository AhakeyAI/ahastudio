import { createContext } from 'react';
import { getWorkstreamTransport, workstreamAvailable, type WorkstreamTransport } from './workstream-transport';
import type { OrchestratorRolloverMode, WorkstreamEvent, WorkstreamSnapshot, WorkstreamTask } from '../types';

export interface WorkstreamClientState {
  /** False until the first snapshot attempt finished. */
  loaded: boolean;
  /** The host exposes Workstreams (W2a wiring present and enabled). */
  available: boolean;
  snapshot: WorkstreamSnapshot | null;
  /** Snapshots of Workstreams watched by a conversation (its own space, whatever the sidebar shows). */
  spaces: Readonly<Record<string, WorkstreamSnapshot>>;
  error: string | null;
}

type Listener = () => void;

interface TaskSubscription {
  key: string;
  workstreamId: string;
  taskId: string;
  lastMeta: string;
  listeners: Set<Listener>;
}

interface NotifyScope {
  index?: boolean;
  availability?: boolean;
  spaces?: Iterable<string>;
}

const REFRESH_DEBOUNCE_MS = 80;

export interface WorkstreamClientDeps {
  transport?: () => WorkstreamTransport;
  isAvailable?: () => boolean;
}

/**
 * The active Workstream as the left, middle and right columns hold it, kept current from the
 * throttled `workstream:changed` pushes (the host already collapses bursts into one event per 120 ms).
 */
export class WorkstreamClient {
  private state: WorkstreamClientState = { loaded: false, available: false, snapshot: null, spaces: {}, error: null };
  private readonly watched = new Map<string, number>();
  /** Global strictly-monotonic sequence generator so unwatching + re-watching never suffers ABA reuse (P2-03). */
  private nextSpaceSeq = 0;
  /** Latest issued sequence per Workstream for `refreshSpace` so out-of-order responses never overwrite newer ones. */
  private readonly spaceSeq = new Map<string, number>();
  private readonly listeners = new Set<Listener>();
  private readonly indexListeners = new Set<Listener>();
  private readonly bySpace = new Map<string, Set<Listener>>();
  private readonly byTask = new Map<string, TaskSubscription>();
  private readonly tasksByWorkstream = new Map<string, Set<TaskSubscription>>();
  private offEvent: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private again = false;
  private wanted: string | null = null;
  /** List patches from pushes, replayed over any snapshot whose request started before them. */
  private patchSeq = 0;
  private readonly listPatches = new Map<string, { seq: number; workstream: NonNullable<WorkstreamEvent['workstream']>; summary: NonNullable<WorkstreamEvent['summary']> }>();
  private readonly transport: () => WorkstreamTransport;
  private readonly isAvailable: () => boolean;

  constructor(deps: WorkstreamClientDeps = {}) {
    this.transport = deps.transport ?? getWorkstreamTransport;
    this.isAvailable = deps.isAvailable ?? workstreamAvailable;
  }

  private hasSubscribers(): boolean {
    return this.listeners.size > 0 || this.indexListeners.size > 0 || this.bySpace.size > 0 || this.byTask.size > 0;
  }

  private maybeDisconnect(): void {
    if (!this.hasSubscribers()) this.disconnect();
  }

  /** Subscribes to every index and space change (legacy catch-all). */
  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    this.connect();
    return () => {
      this.listeners.delete(listener);
      this.maybeDisconnect();
    };
  };

  /** Subscribes only to index/active snapshot, availability, and error changes (ignores non-active space refreshes). */
  subscribeIndex = (listener: Listener): (() => void) => {
    this.indexListeners.add(listener);
    this.connect();
    return () => {
      this.indexListeners.delete(listener);
      this.maybeDisconnect();
    };
  };

  /** Subscribes only to one Workstream's space snapshot and host availability changes. */
  subscribeSpace = (workstreamId: string, listener: Listener): (() => void) => {
    let set = this.bySpace.get(workstreamId);
    if (!set) this.bySpace.set(workstreamId, (set = new Set()));
    set.add(listener);
    this.connect();
    return () => {
      set.delete(listener);
      if (!set.size) this.bySpace.delete(workstreamId);
      this.maybeDisconnect();
    };
  };

  /** Subscribes to a specific set of Workstream spaces. */
  subscribeSpaces = (workstreamIds: readonly (string | null | undefined)[], listener: Listener): (() => void) => {
    const unique = new Set<string>();
    for (const id of workstreamIds) if (id) unique.add(id);
    if (!unique.size) return () => {};
    const offs = [...unique].map((id) => this.subscribeSpace(id, listener));
    return () => { for (const off of offs) off(); };
  };

  /** Subscribes to one task's `status\0title` meta inside a specific Workstream (zero wakeups on unrelated events). */
  subscribeTask = (workstreamId: string, taskId: string, listener: Listener): (() => void) => {
    const key = `${workstreamId}\0${taskId}`;
    let entry = this.byTask.get(key);
    if (!entry) {
      entry = { key, workstreamId, taskId, lastMeta: this.taskMeta(workstreamId, taskId), listeners: new Set() };
      this.byTask.set(key, entry);
      let group = this.tasksByWorkstream.get(workstreamId);
      if (!group) this.tasksByWorkstream.set(workstreamId, (group = new Set()));
      group.add(entry);
    }
    entry.listeners.add(listener);
    this.connect();
    return () => {
      entry.listeners.delete(listener);
      if (!entry.listeners.size) {
        this.byTask.delete(key);
        const group = this.tasksByWorkstream.get(workstreamId);
        if (group) {
          group.delete(entry);
          if (!group.size) this.tasksByWorkstream.delete(workstreamId);
        }
      }
      this.maybeDisconnect();
    };
  };

  taskMeta = (workstreamId: string | null | undefined, taskId: string): string => {
    const found = this.findTask(taskId, workstreamId);
    return found ? `${found.status}\0${found.title}` : '';
  };

  getSnapshot = (): WorkstreamClientState => this.state;

  private set(patch: Partial<WorkstreamClientState>, scope?: NotifyScope): void {
    const prev = this.state;
    const next = { ...prev, ...patch };
    this.state = next;

    const availabilityChanged = prev.available !== next.available || prev.loaded !== next.loaded;
    const indexChanged = scope?.index ?? (
      availabilityChanged || prev.snapshot !== next.snapshot || prev.error !== next.error
    );
    const changedSpaces = new Set<string>(scope?.spaces ?? []);
    if (!scope?.spaces) {
      if (prev.snapshot !== next.snapshot) {
        if (prev.snapshot?.activeWorkstreamId) changedSpaces.add(prev.snapshot.activeWorkstreamId);
        if (next.snapshot?.activeWorkstreamId) changedSpaces.add(next.snapshot.activeWorkstreamId);
      }
      if (prev.spaces !== next.spaces) {
        for (const id of Object.keys(prev.spaces)) {
          if (prev.spaces[id] !== next.spaces[id]) changedSpaces.add(id);
        }
        for (const id of Object.keys(next.spaces)) {
          if (prev.spaces[id] !== next.spaces[id]) changedSpaces.add(id);
        }
      }
    }

    const notified = new Set<Listener>();
    const fire = (listener: Listener) => {
      if (notified.has(listener)) return;
      notified.add(listener);
      listener();
    };

    if (indexChanged) {
      for (const listener of [...this.indexListeners]) fire(listener);
    }
    if (scope?.availability ?? availabilityChanged) {
      for (const set of [...this.bySpace.values()]) {
        for (const listener of [...set]) fire(listener);
      }
    } else {
      for (const id of changedSpaces) {
        const set = this.bySpace.get(id);
        if (!set) continue;
        for (const listener of [...set]) fire(listener);
      }
    }
    if (changedSpaces.size > 0) {
      for (const id of changedSpaces) {
        const group = this.tasksByWorkstream.get(id);
        if (!group || !group.size) continue;
        const tasks = this.spaceSnapshot(id)?.tasks;
        const byId = tasks && tasks.length > 0 && group.size > 1
          ? new Map(tasks.map((task) => [task.id, task]))
          : null;
        for (const entry of [...group]) {
          const found = byId ? byId.get(entry.taskId) : tasks?.find((task) => task.id === entry.taskId);
          const meta = found ? `${found.status}\0${found.title}` : '';
          if (meta === entry.lastMeta) continue;
          entry.lastMeta = meta;
          for (const listener of [...entry.listeners]) fire(listener);
        }
      }
    }
    for (const listener of [...this.listeners]) fire(listener);
  }

  private pruneSpaces(opts: { existingIds?: ReadonlySet<string>; dropUnwatchedExcept?: string | null } = {}): Readonly<Record<string, WorkstreamSnapshot>> {
    const current = this.state.spaces;
    let changed = false;
    const next: Record<string, WorkstreamSnapshot> = {};
    for (const [id, snap] of Object.entries(current)) {
      const removed = opts.existingIds !== undefined && !opts.existingIds.has(id);
      const staleUnwatched = opts.dropUnwatchedExcept !== undefined && !this.watched.has(id) && id !== opts.dropUnwatchedExcept;
      if (removed || staleUnwatched) {
        changed = true;
        this.spaceSeq.delete(id);
        if (removed) this.watched.delete(id);
        continue;
      }
      next[id] = snap;
    }
    if (opts.existingIds) {
      for (const id of [...this.spaceSeq.keys()]) {
        if (!opts.existingIds.has(id)) this.spaceSeq.delete(id);
      }
    }
    return changed ? next : current;
  }

  private connect(): void {
    if (this.offEvent) return;
    if (!this.isAvailable()) {
      this.set({ loaded: true, available: false });
      return;
    }
    this.offEvent = this.transport().onEvent((event) => this.onEvent(event));
    void this.refresh();
  }

  /**
   * One full snapshot per relevant change: the active Workstream (and list-level changes) go through
   * the debounced `refresh`, which also keeps a watched `spaces[active]` in step, so an active and
   * watched Workstream is never fetched twice. A watched non-active one refreshes its own space. Any
   * other Workstream only patches its list entry and counters from the push itself.
   */
  private onEvent(event: WorkstreamEvent): void {
    const id = event.workstreamId;
    const activeId = this.wanted ?? this.state.snapshot?.activeWorkstreamId ?? null;
    const reasons = event.reasons ?? [event.reason];
    const listLevel = reasons.some((reason) => typeof reason === 'string' && reason.startsWith('workstream:'));
    if (id === activeId || listLevel || !this.patchListEntry(event)) this.schedule();
    if (id !== activeId && this.watched.has(id)) void this.refreshSpace(id);
  }

  /** Patches a non-active Workstream's record and counters into the cached snapshots; false: a full refresh is needed. */
  private patchListEntry(event: WorkstreamEvent): boolean {
    const { workstream, summary } = event;
    const snapshot = this.state.snapshot;
    if (!snapshot || !workstream || !summary || workstream.id !== event.workstreamId) return false;
    const previous = snapshot.summaries[workstream.id];
    // Unknown to this list, or the Workstream just became read-only (a fence also changes the active view).
    if (!previous || !snapshot.workstreams.some((ws) => ws.id === workstream.id) || previous.readOnly !== summary.readOnly) return false;
    this.listPatches.set(workstream.id, { seq: ++this.patchSeq, workstream, summary });
    let spaces = this.state.spaces;
    for (const [key, snap] of Object.entries(spaces)) {
      if (key === workstream.id || !snap.summaries[workstream.id]) continue;
      if (spaces === this.state.spaces) spaces = { ...spaces };
      (spaces as Record<string, WorkstreamSnapshot>)[key] = patchEntry(snap, workstream, summary);
    }
    // Only the index and the patched Workstream changed; unrelated watched spaces do not re-render.
    this.set({ snapshot: patchEntry(snapshot, workstream, summary), spaces }, { index: true, spaces: [workstream.id] });
    return true;
  }

  /** A snapshot requested before a push must not roll that Workstream's entry back; later requests already include it. */
  private replayPatches(snapshot: WorkstreamSnapshot, startedSeq: number): WorkstreamSnapshot {
    let out = snapshot;
    for (const [id, patch] of [...this.listPatches]) {
      if (patch.seq <= startedSeq) {
        this.listPatches.delete(id);
        continue;
      }
      if (id === snapshot.activeWorkstreamId || !snapshot.summaries[id]) continue;
      out = patchEntry(out, patch.workstream, patch.summary);
    }
    return out;
  }

  private disconnect(): void {
    this.offEvent?.();
    this.offEvent = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, REFRESH_DEBOUNCE_MS);
  }

  /** Re-reads the snapshot of the active (or explicitly chosen) Workstream; overlapping calls collapse. */
  refresh(): Promise<void> {
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    const run = (async () => {
      const prevActiveId = this.state.snapshot?.activeWorkstreamId ?? null;
      const workstreamId = this.wanted ?? prevActiveId ?? undefined;
      const startedSeq = this.patchSeq;
      const fetched = await this.transport().snapshot(workstreamId ? { workstreamId } : {});
      const res = fetched.ok ? { ...fetched, snapshot: this.replayPatches(fetched.snapshot, startedSeq) } : fetched;
      if (res.ok) {
        const activeId = res.snapshot.activeWorkstreamId;
        const existingIds = new Set(res.snapshot.workstreams.map((ws) => ws.id));
        // Drop a stale in-flight snapshot if `setActive` already moved `wanted` to another existing Workstream.
        if (this.wanted && activeId !== this.wanted && existingIds.has(this.wanted)) {
          this.again = true;
          return;
        }
        if (this.wanted && !existingIds.has(this.wanted)) {
          this.wanted = activeId;
        }
        const switched = prevActiveId !== null && prevActiveId !== activeId;
        let spaces = this.pruneSpaces({
          existingIds,
          ...(switched ? { dropUnwatchedExcept: activeId } : {}),
        });
        // Keep watched/cached space snapshot in sync with active `snapshot` and fence older `refreshSpace` calls.
        if (activeId && (this.watched.has(activeId) || Object.prototype.hasOwnProperty.call(spaces, activeId))) {
          this.spaceSeq.set(activeId, ++this.nextSpaceSeq);
          spaces = { ...spaces, [activeId]: res.snapshot };
        }
        this.set({ loaded: true, available: true, snapshot: res.snapshot, spaces, error: null });
      } else {
        this.set({ loaded: true, available: this.state.available, error: res.error });
      }
    })().finally(() => {
      this.inflight = null;
      if (this.again) {
        this.again = false;
        void this.refresh();
      }
    });
    this.inflight = run;
    return run;
  }

  /** Keeps one Workstream's snapshot loaded while a conversation of that Workstream is open. */
  watchSpace(workstreamId: string): () => void {
    this.watched.set(workstreamId, (this.watched.get(workstreamId) ?? 0) + 1);
    void this.refreshSpace(workstreamId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.watched.get(workstreamId);
      if (current === undefined) return;
      const count = current - 1;
      if (count <= 0) {
        this.watched.delete(workstreamId);
        // Drop the cached snapshot and invalidate any in-flight refresh once nobody watches it.
        this.spaceSeq.delete(workstreamId);
        if (Object.prototype.hasOwnProperty.call(this.state.spaces, workstreamId)) {
          const next = { ...this.state.spaces };
          delete next[workstreamId];
          this.set({ spaces: next }, { index: false, spaces: [workstreamId] });
        }
      } else {
        this.watched.set(workstreamId, count);
      }
    };
  }

  async refreshSpace(workstreamId: string): Promise<void> {
    if (!this.isAvailable()) return;
    const seq = ++this.nextSpaceSeq;
    this.spaceSeq.set(workstreamId, seq);
    const res = await this.transport().snapshot({ workstreamId });
    if (this.spaceSeq.get(workstreamId) !== seq) return;
    if (res.ok && res.snapshot.activeWorkstreamId === workstreamId) {
      const syncActive =
        this.state.snapshot?.activeWorkstreamId === workstreamId &&
        (!this.wanted || this.wanted === workstreamId);
      this.set(
        {
          spaces: { ...this.state.spaces, [workstreamId]: res.snapshot },
          ...(syncActive ? { snapshot: res.snapshot } : {}),
        },
        { index: syncActive, spaces: [workstreamId] },
      );
    } else if (res.ok && !res.snapshot.workstreams.some((ws) => ws.id === workstreamId)) {
      this.spaceSeq.delete(workstreamId);
      this.watched.delete(workstreamId);
      if (Object.prototype.hasOwnProperty.call(this.state.spaces, workstreamId)) {
        const next = { ...this.state.spaces };
        delete next[workstreamId];
        this.set({ spaces: next }, { index: false, spaces: [workstreamId] });
      }
    }
  }

  /** The snapshot holding `workstreamId`'s details: its watched snapshot, or the active one if it matches. */
  spaceSnapshot(workstreamId: string | null | undefined): WorkstreamSnapshot | null {
    if (!workstreamId) return null;
    return this.state.spaces[workstreamId] ?? (this.state.snapshot?.activeWorkstreamId === workstreamId ? this.state.snapshot : null);
  }

  /** Switches the active Workstream (persisted by the host) and loads its details. */
  async setActive(workstreamId: string): Promise<string | null> {
    this.wanted = workstreamId;
    const pruned = this.pruneSpaces({ dropUnwatchedExcept: workstreamId });
    if (pruned !== this.state.spaces) this.set({ spaces: pruned }, { index: false });
    const res = await this.transport().setActive({ workstreamId });
    await this.refresh();
    while (this.inflight) await this.inflight;
    if (this.wanted === workstreamId && this.state.snapshot?.activeWorkstreamId !== workstreamId) {
      await this.refresh();
    }
    return res.ok ? null : res.error;
  }

  /**
   * Compacts the Orchestrator's context or rolls it over onto a fresh thread (W3a). Returns null on
   * success, else the host's reason.
   */
  async rolloverOrchestrator(workstreamId: string, mode: OrchestratorRolloverMode): Promise<string | null> {
    const res = await this.transport().rolloverOrchestrator({ workstreamId, mode });
    return res.ok ? null : res.error;
  }

  /** The task with this id in the given Workstream (never another Workstream's same-numbered task). */
  findTask(taskId: string, workstreamId: string | null | undefined): WorkstreamTask | null {
    return this.spaceSnapshot(workstreamId)?.tasks.find((task) => task.id === taskId) ?? null;
  }
}

function patchEntry(snap: WorkstreamSnapshot, workstream: NonNullable<WorkstreamEvent['workstream']>, summary: NonNullable<WorkstreamEvent['summary']>): WorkstreamSnapshot {
  return {
    ...snap,
    workstreams: snap.workstreams.map((ws) => (ws.id === workstream.id ? workstream : ws)),
    summaries: { ...snap.summaries, [workstream.id]: summary },
  };
}

export const workstreamClient = new WorkstreamClient();

/** Opens the right panel on a task (handled by LocalTerminalWorkspace). */
export const OPEN_WORKSTREAM_TASK_EVENT = 'aha:open-workstream-task';
/** Opens a Shared File Space document at an optional heading (handled by the right panel). */
export const OPEN_WORKSTREAM_DOC_EVENT = 'aha:open-workstream-doc';

export function openWorkstreamTask(taskId: string, workstreamId: string | null): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_TASK_EVENT, { detail: { taskId, workstreamId } }));
}

export function openWorkstreamDoc(path: string, heading: string | null | undefined, workstreamId: string | null): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_DOC_EVENT, { detail: { path, heading: heading ?? null, workstreamId } }));
}

/** Opens a Workstream agent (session link) in the right panel. */
export const OPEN_WORKSTREAM_AGENT_EVENT = 'aha:open-workstream-agent';

export function openWorkstreamAgent(agentId: string, workstreamId: string | null): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_AGENT_EVENT, { detail: { agentId, workstreamId } }));
}

/** Opens a Workstream's settings (objective, models) in the right panel. */
export const OPEN_WORKSTREAM_SETTINGS_EVENT = 'aha:open-workstream-settings';

export function openWorkstreamSettings(workstreamId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_SETTINGS_EVENT, { detail: { workstreamId, settings: true } }));
}

/** Opens (and if needed starts) a Workstream's Orchestrator conversation as the active tab. */
export const OPEN_WORKSTREAM_ORCHESTRATOR_EVENT = 'aha:open-workstream-orchestrator';

export function openWorkstreamOrchestrator(workstreamId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_ORCHESTRATOR_EVENT, { detail: { workstreamId } }));
}

/** The Workstream a rendered conversation belongs to: chips and cards resolve tasks and docs there. */
export const WorkstreamScopeContext = createContext<string | null>(null);
