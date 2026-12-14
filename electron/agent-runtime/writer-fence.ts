import { EXIT_CONFIRM_MS, waitForProcessExit, type AgentSessionDriver } from '../orchestration/agent-session-driver.js';

interface RemoteWriter {
  status(id: string): { status?: string; exitConfirmed?: boolean; stopRequested?: boolean };
  operate(id: string, operation: 'stop'): Promise<void>;
}

export function remoteExited(remote: RemoteWriter | undefined, id: string): boolean {
  const state = remote?.status(id);
  return state?.status === 'rejected' || (state?.exitConfirmed === true &&
    ['stopped', 'released', 'failed'].includes(state.status ?? ''));
}

// A successful control call means queued. Only the target can confirm process exit.
export async function stopRemoteWriter(remote: RemoteWriter | undefined, id: string) {
  if (!remote) throw new Error('跨设备服务不可用，无法确认远端进程退出。');
  if (remoteExited(remote, id)) return;
  if (!remote.status(id).stopRequested) await remote.operate(id, 'stop');
  if (!remoteExited(remote, id)) throw new Error('远端进程尚未确认退出，请在设备重连并确认停止后重试。');
}

/** The part of a sub-agent runtime the fence owns: its driver and whether a stop has begun. */
export interface FencedRuntime {
  driver: Pick<AgentSessionDriver, 'close' | 'processExited' | 'exitConfirmed'>;
  /** A host stop or a transport loss began: this process's events no longer change the agent. */
  stopping: boolean;
}

export interface WriterFenceOptions<R extends FencedRuntime> {
  /** Bounded wait for the OS exit after `close()` (default `EXIT_CONFIRM_MS`). */
  exitConfirmMs?: number;
  /** The error a stop throws when the OS exit stays unconfirmed (the slot stays closed). */
  unconfirmedError: (closeError: unknown) => Error;
  /**
   * The OS confirmed the exit of a runtime that was still registered: a stop that could not be
   * confirmed in time, a lost transport, or a process that died on its own (`hostStopped` false).
   */
  onExited?: (id: string, rt: R, hostStopped: boolean) => void;
}

/**
 * Single-writer fence shared by Swarm members and Workstream sub-agents (I1 / I4). One registered
 * runtime per agent id; the slot is freed only on the driver's OS-level exit confirmation
 * (`processExited` / `exitConfirmed`), never on a lost transport or a `close()` that timed out.
 * Holds no agent state and reads no store: callers keep their own bookkeeping around it.
 */
export class WriterFence<R extends FencedRuntime> {
  private readonly slots = new Map<string, R>();
  private readonly stops = new Map<string, Promise<void>>();

  constructor(private readonly opts: WriterFenceOptions<R>) {}

  get(id: string): R | undefined {
    return this.slots.get(id);
  }

  has(id: string): boolean {
    return this.slots.has(id);
  }

  isCurrent(id: string, rt: R): boolean {
    return this.slots.get(id) === rt;
  }

  ids(): string[] {
    return [...this.slots.keys()];
  }

  entries(): Array<[string, R]> {
    return [...this.slots.entries()];
  }

  /** True while a process of this agent may still write: a registered runtime or a stop in flight. */
  hasLiveWriter(id: string): boolean {
    return this.slots.has(id) || this.stops.has(id);
  }

  /** A host stop of this agent is running. */
  isStopInFlight(id: string): boolean {
    return this.stops.has(id);
  }

  /** Registers a freshly launched runtime; its OS exit frees the slot by itself. */
  register(id: string, rt: R): void {
    this.slots.set(id, rt);
    void rt.driver.exitConfirmed?.then(() => this.exited(id, rt));
  }

  private exited(id: string, rt: R): void {
    const inFlight = this.stops.get(id);
    if (inFlight) {
      // The running stop frees the slot itself; only one that timed out leaves it to this hook.
      void inFlight.catch(() => undefined).then(() => this.exited(id, rt));
      return;
    }
    if (this.slots.get(id) !== rt) return;
    const hostStopped = rt.stopping;
    rt.stopping = true;
    this.slots.delete(id);
    this.opts.onExited?.(id, rt, hostStopped);
  }

  /** Waits for a stop in flight, ignoring its outcome. */
  async settle(id: string): Promise<void> {
    await this.stops.get(id)?.catch(() => undefined);
  }

  /**
   * Host stop: closes the process and waits (bounded) for the OS exit. Joins a stop in flight
   * (returning null); `expected` limits the stop to that runtime. Returns the runtime this call
   * stopped. When the exit stays unconfirmed the runtime stays registered and this throws.
   */
  async stop(id: string, expected: R | null = null): Promise<R | null> {
    const inFlight = this.stops.get(id);
    if (inFlight) {
      await inFlight;
      return null;
    }
    const rt = this.slots.get(id);
    if (!rt || (expected && rt !== expected)) return null;
    rt.stopping = true;
    const run = (async () => {
      let closeError: unknown = null;
      try {
        await rt.driver.close(true);
      } catch (error) {
        closeError = error;
      }
      // `close()` resolving (or `alive` turning false) is not proof: wait for the OS exit itself.
      if (!await waitForProcessExit(rt.driver, this.opts.exitConfirmMs ?? EXIT_CONFIRM_MS)) throw this.opts.unconfirmedError(closeError);
      if (this.slots.get(id) === rt) this.slots.delete(id);
    })();
    this.stops.set(id, run);
    try {
      await run;
    } finally {
      if (this.stops.get(id) === run) this.stops.delete(id);
    }
    return rt;
  }

  /**
   * The transport ended (or the process died) without a host stop: the runtime stops taking work
   * but stays registered as a possible writer until the OS confirms the exit. False when it was
   * not the current runtime or a stop had already begun.
   */
  lost(id: string, rt: R): boolean {
    if (this.slots.get(id) !== rt || rt.stopping) return false;
    rt.stopping = true;
    if (rt.driver.processExited) this.slots.delete(id);
    void rt.driver.close(true).catch(() => undefined);
    return true;
  }

  /**
   * Shutdown: waits for stops in flight, closes every registered process at once, and frees only the
   * slots whose exit the OS confirmed. Returns the ids still possibly writing (their slots stay).
   */
  async closeAll(beforeClose?: (id: string, rt: R) => void): Promise<{ released: Array<[string, R]>; unconfirmed: string[] }> {
    await Promise.all([...this.stops.values()].map((stop) => stop.catch(() => undefined)));
    const runtimes = this.entries();
    for (const [id, rt] of runtimes) {
      rt.stopping = true;
      beforeClose?.(id, rt);
    }
    await Promise.all(runtimes.map(([, rt]) => rt.driver.close(true).catch(() => undefined)));
    const released: Array<[string, R]> = [];
    const unconfirmed: string[] = [];
    await Promise.all(runtimes.map(async ([id, rt]) => {
      if (await waitForProcessExit(rt.driver, this.opts.exitConfirmMs ?? EXIT_CONFIRM_MS)) {
        if (this.slots.get(id) === rt) this.slots.delete(id);
        released.push([id, rt]);
      } else {
        unconfirmed.push(id);
      }
    }));
    return { released, unconfirmed };
  }
}
