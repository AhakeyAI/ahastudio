import type {
  SwarmApi,
  SwarmMode,
  SwarmSnapshotView,
  SwarmSummaryView,
  WorkerTimelinePatch,
  WorkerTimelineSnapshot,
} from '../types';

export type SwarmTransportResult<T> = ({ ok: true } & T) | { ok: false; error: string };

/**
 * Everything the Swarm panel reads and does, independent of how it travels (parallel to
 * `OrchestrationTransport`). The desktop build uses the `swarm:*` IPC; a remote client can supply
 * the same contract over WebSocket/SSE.
 */
export interface SwarmTransport {
  list(): Promise<SwarmTransportResult<{ swarms: SwarmSummaryView[] }>>;
  snapshot(opts: { swarmId: string; since?: number }): Promise<SwarmTransportResult<{ snapshot: SwarmSnapshotView }>>;
  start(opts: { sessionId: string; mode: SwarmMode; objective: string }): Promise<SwarmTransportResult<{ swarmId: string }>>;
  unbind(opts: { sessionId: string }): Promise<SwarmTransportResult<object>>;
  approvePlan(opts: { swarmId: string; proposedAt: string }): Promise<SwarmTransportResult<object>>;
  post(opts: { swarmId: string; text: string; channel?: string; replyTo?: number }): Promise<SwarmTransportResult<{ seq: number; woke: string[]; skipped: Array<{ target: string; reason: string }> }>>;
  memberAction(opts: { swarmId: string; name: string; action: 'kill'; force?: boolean }): Promise<SwarmTransportResult<{ result: Record<string, unknown> }>>;
  respondGrant(opts: { swarmId: string; memberId: string; requestId: string; allow: boolean; reason?: string }): Promise<SwarmTransportResult<{ result: { granted: string } | { declined: string } }>>;
  memberTimeline(opts: { swarmId: string; memberId: string }): Promise<SwarmTransportResult<{ timeline: WorkerTimelineSnapshot | null }>>;
  onChanged(cb: (event: { swarmId: string; reason: string }) => void): () => void;
  onMemberTimelinePatch(cb: (patch: WorkerTimelinePatch) => void): () => void;
}

const unavailable = { ok: false as const, error: 'Swarm 接口不可用' };

async function call<T>(fn: (() => Promise<SwarmTransportResult<T>>) | undefined): Promise<SwarmTransportResult<T>> {
  if (!fn) return unavailable;
  try {
    return await fn();
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Looks the bridge up on every call so tests and late preload injection see the current one.
const ipc = (): SwarmApi | undefined => (typeof window !== 'undefined' ? window.vibeMeet?.swarm : undefined);
const via = <K extends keyof SwarmApi>(key: K) => ipc()?.[key];

export const desktopSwarmTransport: SwarmTransport = {
  list: () => call(via('list') && (() => ipc()!.list())),
  snapshot: (opts) => call(via('snapshot') && (() => ipc()!.snapshot(opts))),
  start: (opts) => call(via('start') && (() => ipc()!.start(opts))),
  unbind: (opts) => call(via('unbind') && (() => ipc()!.unbind(opts))),
  approvePlan: (opts) => call(via('approvePlan') && (() => ipc()!.approvePlan(opts))),
  post: (opts) => call(via('post') && (() => ipc()!.post(opts))),
  memberAction: (opts) => call(via('memberAction') && (() => ipc()!.memberAction(opts))),
  respondGrant: (opts) => call(via('respondGrant') && (() => ipc()!.respondGrant(opts))),
  memberTimeline: (opts) => call(via('memberTimeline') && (() => ipc()!.memberTimeline(opts))),
  onChanged: (cb) => ipc()?.onChanged?.(cb) ?? (() => {}),
  onMemberTimelinePatch: (cb) => ipc()?.onMemberTimelinePatch?.(cb) ?? (() => {}),
};

let current: SwarmTransport = desktopSwarmTransport;
export const getSwarmTransport = () => current;
export function setSwarmTransport(transport: SwarmTransport) {
  current = transport;
}
