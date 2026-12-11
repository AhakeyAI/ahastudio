import { createContext } from 'react';
import { getWorkstreamTransport, workstreamAvailable, type WorkstreamTransport } from './workstream-transport';
import type { OrchestratorRolloverMode, WorkstreamSnapshot, WorkstreamTask } from '../types';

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
  private offEvent: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private again = false;
  private wanted: string | null = null;
  /** True once the host explicitly reports `disabled: true` (workstreamsEnabled === false, P2-07). */
  private disabledByHost = false;
  private readonly transport: () => WorkstreamTransport;
  private readonly isAvailable: () => boolean;

  constructor(deps: WorkstreamClientDeps = {}) {
    this.transport = deps.transport ?? getWorkstreamTransport;
    this.isAvailable = deps.isAvailable ?? workstreamAvailable;
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    this.connect();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.disconnect();
    };
  };

  getSnapshot = (): WorkstreamClientState => this.state;

  private set(patch: Partial<WorkstreamClientState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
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
    if (this.offEvent || this.disabledByHost) return;
    if (!this.isAvailable()) {
      this.set({ loaded: true, available: false });
      return;
    }
    this.offEvent = this.transport().onEvent((event) => {
      if (this.disabledByHost) return;
      this.schedule();
      if (this.watched.has(event.workstreamId)) void this.refreshSpace(event.workstreamId);
    });
    void this.refresh();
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
    if (this.disabledByHost) return Promise.resolve();
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    const run = (async () => {
      const prevActiveId = this.state.snapshot?.activeWorkstreamId ?? null;
      const workstreamId = this.wanted ?? prevActiveId ?? undefined;
      const res = await this.transport().snapshot(workstreamId ? { workstreamId } : {});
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
      } else if (res.disabled) {
        // Host rolled back Workstreams (workstreamsEnabled === false): cleanly disable without error or retries (P2-07).
        this.disabledByHost = true;
        this.again = false;
        this.disconnect();
        this.set({ loaded: true, available: false, snapshot: null, spaces: {}, error: null });
      } else {
        this.set({ loaded: true, available: this.state.available, error: res.error });
      }
    })().finally(() => {
      this.inflight = null;
      if (this.again && !this.disabledByHost) {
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
    if (!this.disabledByHost) void this.refreshSpace(workstreamId);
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
          this.set({ spaces: next });
        }
      } else {
        this.watched.set(workstreamId, count);
      }
    };
  }

  async refreshSpace(workstreamId: string): Promise<void> {
    if (this.disabledByHost || !this.isAvailable()) return;
    const seq = ++this.nextSpaceSeq;
    this.spaceSeq.set(workstreamId, seq);
    const res = await this.transport().snapshot({ workstreamId });
    if (this.disabledByHost || this.spaceSeq.get(workstreamId) !== seq) return;
    if (!res.ok && res.disabled) {
      this.disabledByHost = true;
      this.disconnect();
      this.set({ loaded: true, available: false, snapshot: null, spaces: {}, error: null });
      return;
    }
    if (res.ok && res.snapshot.activeWorkstreamId === workstreamId) {
      const syncActive =
        this.state.snapshot?.activeWorkstreamId === workstreamId &&
        (!this.wanted || this.wanted === workstreamId);
      this.set({
        spaces: { ...this.state.spaces, [workstreamId]: res.snapshot },
        ...(syncActive ? { snapshot: res.snapshot } : {}),
      });
    } else if (res.ok && !res.snapshot.workstreams.some((ws) => ws.id === workstreamId)) {
      this.spaceSeq.delete(workstreamId);
      this.watched.delete(workstreamId);
      if (Object.prototype.hasOwnProperty.call(this.state.spaces, workstreamId)) {
        const next = { ...this.state.spaces };
        delete next[workstreamId];
        this.set({ spaces: next });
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
    if (pruned !== this.state.spaces) this.set({ spaces: pruned });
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

export const workstreamClient = new WorkstreamClient();

/** Opens the right panel on a task (handled by LocalTerminalWorkspace; the task detail tab arrives in W2b). */
export const OPEN_WORKSTREAM_TASK_EVENT = 'aha:open-workstream-task';
/** Opens a Shared File Space document at an optional heading (handled by the right panel). */
export const OPEN_WORKSTREAM_DOC_EVENT = 'aha:open-workstream-doc';

export function openWorkstreamTask(taskId: string, workstreamId: string | null): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_TASK_EVENT, { detail: { taskId, workstreamId } }));
}

export function openWorkstreamDoc(path: string, heading: string | null | undefined, workstreamId: string | null): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_DOC_EVENT, { detail: { path, heading: heading ?? null, workstreamId } }));
}

/** Opens a Workstream agent (session link) in the right panel; the member tab arrives in W2b. */
export const OPEN_WORKSTREAM_AGENT_EVENT = 'aha:open-workstream-agent';

export function openWorkstreamAgent(agentId: string, workstreamId: string | null): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_AGENT_EVENT, { detail: { agentId, workstreamId } }));
}

/** Opens (and if needed starts) a Workstream's Orchestrator conversation as the active tab. */
export const OPEN_WORKSTREAM_ORCHESTRATOR_EVENT = 'aha:open-workstream-orchestrator';

export function openWorkstreamOrchestrator(workstreamId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_ORCHESTRATOR_EVENT, { detail: { workstreamId } }));
}

/** The Workstream a rendered conversation belongs to: chips and cards resolve tasks and docs there. */
export const WorkstreamScopeContext = createContext<string | null>(null);
