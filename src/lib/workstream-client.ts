import { getWorkstreamTransport, workstreamAvailable } from './workstream-transport';
import type { WorkstreamSnapshot, WorkstreamTask } from '../types';

export interface WorkstreamClientState {
  /** False until the first snapshot attempt finished. */
  loaded: boolean;
  /** The host exposes Workstreams (W2a wiring present and enabled). */
  available: boolean;
  snapshot: WorkstreamSnapshot | null;
  error: string | null;
}

type Listener = () => void;

const REFRESH_DEBOUNCE_MS = 80;

/**
 * The active Workstream as the left and middle columns hold it, kept current from the throttled
 * `workstream:changed` pushes (the host already collapses bursts into one event per 120 ms).
 */
class WorkstreamClient {
  private state: WorkstreamClientState = { loaded: false, available: false, snapshot: null, error: null };
  private readonly listeners = new Set<Listener>();
  private offEvent: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private again = false;
  private wanted: string | null = null;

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

  private connect(): void {
    if (this.offEvent) return;
    if (!workstreamAvailable()) {
      this.set({ loaded: true, available: false });
      return;
    }
    this.offEvent = getWorkstreamTransport().onEvent(() => this.schedule());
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
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    const run = (async () => {
      const workstreamId = this.wanted ?? this.state.snapshot?.activeWorkstreamId ?? undefined;
      const res = await getWorkstreamTransport().snapshot(workstreamId ? { workstreamId } : {});
      if (res.ok) this.set({ loaded: true, available: true, snapshot: res.snapshot, error: null });
      else this.set({ loaded: true, available: this.state.available, error: res.error });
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

  /** Switches the active Workstream (persisted by the host) and loads its details. */
  async setActive(workstreamId: string): Promise<string | null> {
    this.wanted = workstreamId;
    const res = await getWorkstreamTransport().setActive({ workstreamId });
    await this.refresh();
    return res.ok ? null : res.error;
  }

  /** The task of the active Workstream with this id, if loaded. */
  findTask(taskId: string): WorkstreamTask | null {
    return this.state.snapshot?.tasks.find((task) => task.id === taskId) ?? null;
  }
}

export const workstreamClient = new WorkstreamClient();

/** Opens the right panel on a task (handled by LocalTerminalWorkspace; the task detail tab arrives in W2b). */
export const OPEN_WORKSTREAM_TASK_EVENT = 'aha:open-workstream-task';
/** Opens a Shared File Space document at an optional heading (handled by the right panel). */
export const OPEN_WORKSTREAM_DOC_EVENT = 'aha:open-workstream-doc';

export function openWorkstreamTask(taskId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_TASK_EVENT, { detail: { taskId } }));
}

export function openWorkstreamDoc(path: string, heading?: string | null): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_DOC_EVENT, { detail: { path, heading: heading ?? null } }));
}

/** Opens a Workstream agent (session link) in the right panel; the member tab arrives in W2b. */
export const OPEN_WORKSTREAM_AGENT_EVENT = 'aha:open-workstream-agent';

export function openWorkstreamAgent(agentId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_AGENT_EVENT, { detail: { agentId } }));
}
