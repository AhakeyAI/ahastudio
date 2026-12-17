import { Worker } from 'node:worker_threads';
import { StorageError } from './errors.js';
import type { Command } from './worker.js';
import type { Profile } from './profile.js';
import type { AppCall, AppState } from './app-state.js';
import type { HistoryCall, HistoryState } from './runtime-sessions.js';
export type { AppState } from './app-state.js';
export type {
  HistoryBatch, HistoryPage, HistorySessionKind, HistorySessionRow, HistorySessionWrite, HistoryState, HistoryTextWrite,
} from './runtime-sessions.js';

/** Main-process API. No SQL or arbitrary callbacks cross the worker boundary. */
export async function openProfile(directory: string, restoreFrom?: string) {
  const worker = new Worker(new URL('./worker.js', import.meta.url));
  const pending = new Map<number, { type: Command['type']; resolve(value: unknown): void; reject(error: Error): void }>();
  let next = 0;
  let failure: Error | undefined;
  let closing: Promise<void> | undefined;
  function fail(err: Error) {
    failure ??= err;
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
  }
  worker.on('error', err => fail(new StorageError('INTERNAL', err.message)));
  const exited = new Promise<void>(resolve => worker.once('exit', code => {
    if (code !== 0 || !closing || pending.size) {
      fail(new StorageError('INTERNAL', `SQLite worker exited (${code})`));
    }
    resolve();
  }));
  worker.on('message', ({ id, value, error }) => {
    const request = pending.get(id);
    pending.delete(id);
    if (error) request?.reject(Object.assign(new StorageError(error.code, error.message), error));
    else request?.resolve(value);
  });
  function send<T>(cmd: Command): Promise<T> {
    if (failure || closing) return Promise.reject(failure ?? new StorageError('CLOSED', 'Profile closing'));
    return new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { type: cmd.type, resolve: value => resolve(value as T), reject });
      try { worker.postMessage({ id, cmd }); }
      catch (err) { pending.delete(id); reject(err); }
    });
  }
  function close(timeoutMs = 10_000) {
    if (closing) return closing;
    const drain = send<void>({ type: 'close' }).finally(() => exited);
    let timer: NodeJS.Timeout;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const unfinished = [...pending.values()].map(p => p.type).join(', ') || 'exit';
        const error = new StorageError('CLOSE_TIMEOUT', `Worker exit unconfirmed; unfinished: ${unfinished}`);
        fail(error);
        worker.unref();
        void worker.terminate().catch(() => undefined);
        reject(error);
      }, timeoutMs);
    });
    closing = Promise.race([drain, deadline]).finally(() => clearTimeout(timer));
    return closing;
  }
  try {
    const info = await send<Awaited<ReturnType<Profile['open']>>>({ type: 'open', directory, restoreFrom });
    const operation = <K extends keyof AppState>(method: K) => (...args: Parameters<AppState[K]>) =>
      send<Awaited<ReturnType<AppState[K]>>>({ type: 'application', call: { method, args } as AppCall });
    const appState: AppState = {
      readSettings: operation('readSettings'), saveSettings: operation('saveSettings'),
      readWorkspace: operation('readWorkspace'), saveWorkspace: operation('saveWorkspace'),
      readSetup: operation('readSetup'), saveSetup: operation('saveSetup'), trustSetup: operation('trustSetup'),
      projects: operation('projects'), saveProject: operation('saveProject'),
      history: operation('history'), appendHistory: operation('appendHistory'), pendingFiles: operation('pendingFiles'),
      beginFile: operation('beginFile'), finishFile: operation('finishFile'),
      readTidy: operation('readTidy'), saveTidy: operation('saveTidy'), recoverTidy: operation('recoverTidy'),
      readModels: operation('readModels'), saveModels: operation('saveModels'),
    };
    const runtimeOperation = <K extends keyof HistoryState>(method: K) => (...args: Parameters<HistoryState[K]>) =>
      send<Awaited<ReturnType<HistoryState[K]>>>({ type: 'runtime', call: { method, args } as HistoryCall });
    const history: HistoryState = {
      writeHistory: runtimeOperation('writeHistory'), recoverHistory: runtimeOperation('recoverHistory'),
      historySessions: runtimeOperation('historySessions'), historyPage: runtimeOperation('historyPage'),
      historyText: runtimeOperation('historyText'), historyByThread: runtimeOperation('historyByThread'),
      historyIdentities: runtimeOperation('historyIdentities'), attachmentClaims: runtimeOperation('attachmentClaims'),
      forgetAttachments: runtimeOperation('forgetAttachments'),
    };
    return {
      ...info, close, appState, history,
      probe: () => send<ReturnType<Profile['probe']>>({ type: 'probe' }),
      snapshot: (destination: string) => send<void>({ type: 'snapshot', destination }),
    };
  } catch (err) {
    await close().catch(() => undefined);
    throw err;
  }
}
