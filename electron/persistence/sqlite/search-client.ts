import type { SearchScope } from '../board-access.js';
import { Worker } from 'node:worker_threads';
import { runtimeLog } from '../../diagnostics/runtime-logger.js';

export type SearchOptions = { root: string; profile: string; secrets: string[]; reserveBytes?: number; reconcileMs?: number };
export type SearchCommand = { type: 'status' | 'sync' | 'rebuild' | 'close' }
  | { type: 'pause'; value: boolean } | { type: 'secrets'; value: string[] }
  | { type: 'query'; text: string; cancel: Int32Array; scope?: SearchScope };
export interface StorageUsage {
  app: number; runtime: number; wal: number; search: number; memory: number; shared: number;
  attachments: number; caches: number; backups: number; free: number;
  ready: boolean; rebuilding: boolean; rebuilds: number; warning: string;
}
export interface SearchResult {
  hits: { label: string; snippet: string }[]; truncated: boolean; dbMs: number; waitMs: number;
}

export function startSearch(options: SearchOptions) {
  const worker = new Worker(new URL('./search-worker.js', import.meta.url), { workerData: options });
  let next = 0, stopped = false;
  const pending = new Map<number, { resolve(value: unknown): void; reject(err: Error): void }>();
  const fail = () => {
    stopped = true;
    for (const p of pending.values()) p.reject(new Error('搜索服务已停止'));
    pending.clear();
  };
  const exited = new Promise<void>(resolve => worker.once('exit', () => { fail(); resolve(); }));
  worker.on('error', (error) => {
    runtimeLog.warn('search', 'search worker failed; search is unavailable until restart', error);
    fail();
  });
  worker.on('message', ({ id, value, error, waitMs, log }) => {
    if (log && id === undefined) {
      runtimeLog.warn('search', String(log.message ?? 'search worker warning'), log.detail);
      return;
    }
    const request = pending.get(id);
    pending.delete(id);
    if (error) request?.reject(new Error(error));
    else request?.resolve(value?.hits ? { ...value, waitMs } : value);
  });
  function send<T>(cmd: SearchCommand): Promise<T> {
    if (stopped) return Promise.reject(new Error('搜索服务已停止'));
    return new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve: value => resolve(value as T), reject });
      try { worker.postMessage({ id, cmd, sent: performance.now() }); }
      catch (err) { pending.delete(id); reject(err); }
    });
  }
  return {
    async query(text: string, signal?: AbortSignal, scope?: SearchScope) {
      if (!text.trim() || text.length > 256) throw new Error('请输入 1–256 个字符');
      signal?.throwIfAborted();
      const cancel = new Int32Array(new SharedArrayBuffer(4));
      const abort = () => Atomics.store(cancel, 0, 1);
      signal?.addEventListener('abort', abort, { once: true });
      try {
        const value = await send<SearchResult>({ type: 'query', text: text.trim(), cancel, scope });
        signal?.throwIfAborted();
        return value;
      } finally { signal?.removeEventListener('abort', abort); }
    },
    status: () => send<StorageUsage>({ type: 'status' }),
    sync: () => send<StorageUsage>({ type: 'sync' }),
    rebuild: () => send<StorageUsage>({ type: 'rebuild' }),
    pause: (value: boolean) => send<void>({ type: 'pause', value }),
    secrets: (value: string[]) => send<void>({ type: 'secrets', value }),
    pending: () => pending.size,
    async close() {
      if (!stopped) worker.postMessage({ cmd: { type: 'close' } });
      fail();
      const timer = setTimeout(() => { void worker.terminate(); }, 3000);
      try { await exited; } finally { clearTimeout(timer); }
    },
  };
}
export type SearchPort = ReturnType<typeof startSearch>;
