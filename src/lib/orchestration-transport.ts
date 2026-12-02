import type {
  OrchestrationBoardAsset,
  OrchestrationEvent,
  OrchestrationExposedMessage,
  OrchestrationPaneClosedEvent,
  OrchestrationPaneSpawnedEvent,
  OrchestrationRunOverview,
  OrchestrationSnapshot,
  WorkerTimelinePatch,
  WorkerTimelineSnapshot,
} from '../types';

export type TransportResult<T> = ({ ok: true } & T) | { ok: false; error: string };

/**
 * Everything the orchestration views read, independent of how it travels. The desktop build
 * uses Electron IPC; a remote client can supply WebSocket/SSE adapters with the same contract.
 */
export interface OrchestrationTransport {
  snapshot(opts?: { runId?: string }): Promise<TransportResult<{ snapshot: OrchestrationSnapshot }>>;
  onEvent(cb: (event: OrchestrationEvent) => void): () => void;
  runOverview(opts: { runId: string }): Promise<TransportResult<{ overview: OrchestrationRunOverview | null }>>;
  /** Board posts strictly after `since`, oldest first, at most `limit`. */
  boardSince(opts: { runId: string; since: number; limit: number }): Promise<TransportResult<{ headSeq: number; posts: OrchestrationExposedMessage[] }>>;
  boardAsset(opts: { runId: string; assetId: string }): Promise<TransportResult<{ asset: OrchestrationBoardAsset }>>;
  workerTimeline(opts: { dispatchId?: string; workerHandle?: string }): Promise<TransportResult<{ timeline: WorkerTimelineSnapshot | null }>>;
  onWorkerTimelinePatch?(cb: (patch: WorkerTimelinePatch) => void): () => void;
  /** Desktop terminal panes only. */
  onPaneSpawned?(cb: (event: OrchestrationPaneSpawnedEvent) => void): () => void;
  onPaneClosed?(cb: (event: OrchestrationPaneClosedEvent) => void): () => void;
}

const unavailable = { ok: false as const, error: '编排接口不可用' };

async function call<T>(fn: (() => Promise<TransportResult<T>>) | undefined): Promise<TransportResult<T>> {
  if (!fn) return unavailable;
  try {
    return await fn();
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Looks the bridge up on every call so tests and late preload injection see the current one.
const ipc = () => (typeof window !== 'undefined' ? window.vibeMeet?.orchestration : undefined);

export const desktopOrchestrationTransport: OrchestrationTransport = {
  snapshot: (opts) => call(ipc() && (() => ipc()!.getSnapshot(opts))),
  onEvent: (cb) => ipc()?.onEvent(cb) ?? (() => {}),
  runOverview: (opts) => { const api = ipc()?.runOverview; return call(api && (() => api(opts))); },
  boardSince: ({ runId, since, limit }) => {
    const api = ipc()?.boardRead;
    return call<{ headSeq: number; posts: OrchestrationExposedMessage[] }>(api && (async () => {
      const res = await api({ runId, since, limit });
      return res.ok ? { ok: true as const, headSeq: res.headSeq, posts: res.posts } : res;
    }));
  },
  boardAsset: (opts) => { const api = ipc()?.boardAsset; return call(api && (() => api(opts))); },
  workerTimeline: (opts) => { const api = ipc()?.workerTimelineGet; return call(api && (() => api(opts))); },
  onWorkerTimelinePatch: (cb) => ipc()?.onWorkerTimelinePatch?.(cb) ?? (() => {}),
  onPaneSpawned: (cb) => ipc()?.onPaneSpawned(cb) ?? (() => {}),
  onPaneClosed: (cb) => ipc()?.onPaneClosed?.(cb) ?? (() => {}),
};

let current: OrchestrationTransport = desktopOrchestrationTransport;
export const getOrchestrationTransport = () => current;
export function setOrchestrationTransport(transport: OrchestrationTransport) {
  current = transport;
}
