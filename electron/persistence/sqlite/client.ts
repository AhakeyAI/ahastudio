import { startSearch, type SearchOptions, type SearchPort } from './search-client.js';
export type { SearchPort, StorageUsage, SearchResult } from './search-client.js';
import { Worker } from 'node:worker_threads';
import { StorageError } from './errors.js';
import { runtimeLog } from '../../diagnostics/runtime-logger.js';
import type { Command } from './worker.js';
import type { Profile } from './profile.js';
import type { AppCall, AppState } from './app-state.js';
import type { HistoryCall, HistoryState } from './runtime-sessions.js';
import type { OrchestrationCall, OrchestrationState } from './runtime-orchestration.js';
export type { AppState } from './app-state.js';
export type {
  HistoryBatch, HistoryPage, HistorySessionKind, HistorySessionRow, HistorySessionWrite, HistoryState, HistoryTextWrite,
} from './runtime-sessions.js';
export type {
  AgentInput, AgentPatch, AgentRecord, AskUserRecord, AutonomyRecord, BoardEventRecord, BoardInput, CreateWorkstreamInput, Mutation,
  OrchestrationState, RuntimeEdit, RepoInput, RepoRecord, SharedCommentRecord, SharedDocRecord, SharedWriteIntent, SwarmInput, SwarmPatch,
  SwarmRecord, TaskInput, TaskPatch, TaskRecord, WorkstreamPatch, WorkstreamRecord,
} from './runtime-orchestration.js';
export type { DeliveryRecoveryReport, OutboxIntentInput, OutboxRecord, ReceiptRecord, WakeRecord } from './runtime-delivery.js';

type Domain = 'app-state' | 'runtime';
type Access = { domain: Domain; write: boolean };

// Only an acknowledged authority write can lift a transient suspension. A model
// cache update, a successful read or a write to the other file proves nothing.
const appWrites = new Set<keyof AppState>([
  'saveSettings', 'saveWorkspace', 'saveSetup', 'trustSetup', 'saveProject', 'appendHistory',
  'beginFile', 'finishFile', 'initializeMemory', 'saveJournal', 'saveTidy', 'recoverTidy',
  'saveWidget', 'saveWidgetState', 'deleteWidgets', 'saveForgeSecret', 'deleteForgeSecret', 'saveForgeLink', 'saveForgeAlerts', 'saveForgeIssues',
]);
const historyWrites = new Set<keyof HistoryState>(['writeHistory', 'recoverHistory', 'forgetAttachments']);
const orchestrationWrites = new Set<keyof OrchestrationState>([
  'commitRuntime', 'recoverRuntime', 'updateRepo', 'discardUnstartedAgent', 'setSwarmBinding',
  'createWorkstream', 'updateWorkstream', 'deleteWorkstream', 'bindRepo', 'unbindRepo', 'setActiveWorkstream',
  'createAgent', 'updateAgent', 'markOutcomeUnknown', 'issueOutcomeInspection', 'clearOutcomeUnknown',
  'archiveAgent', 'restoreAgent', 'createSwarm', 'updateSwarm', 'createTask', 'updateTask', 'deleteTask',
  'appendBoardEvent', 'enqueueAskUser', 'settleAskUser', 'beginSharedWrite', 'finishSharedWrite',
  'abortSharedWrite', 'observeSharedEdit', 'deleteSharedDoc', 'addSharedComment', 'resolveSharedComment',
  'claimMutation', 'settleMutation', 'pruneReceipts', 'pruneDelivery', 'recordWake', 'claimWakes', 'settleWakes',
  'confirmWakes', 'dropWakes', 'beginOutbox', 'claimOutbox', 'settleOutbox', 'resolveOutboxReview',
  'recoverDelivery', 'sweepDelivery',
]);

function authorityAccess(cmd: Command): Access | undefined {
  switch (cmd.type) {
    case 'application':
      if (['readModels', 'saveModels', 'clearModels'].includes(cmd.call.method)) return;
      return { domain: 'app-state', write: appWrites.has(cmd.call.method) };
    case 'runtime': return { domain: 'runtime', write: historyWrites.has(cmd.call.method) };
    case 'orchestration': return { domain: 'runtime', write: orchestrationWrites.has(cmd.call.method) };
  }
}

/**
 * Puts both databases back to the pre-upgrade snapshot of an unfinished upgrade, in a worker of its
 * own that holds the Profile lock only for this call. The Profile must not be open.
 */
export async function rollbackUpgrade(directory: string, options: { closeTimeoutMs?: number; worker?: () => Worker } = {}) {
  const worker = options.worker?.() ?? new Worker(new URL('./worker.js', import.meta.url));
  let exitCode: number | undefined;
  const exited = new Promise<void>(resolve => worker.once('exit', code => { exitCode = code; resolve(); }));
  const call = <T>(id: number, cmd: Command) => new Promise<T>((resolve, reject) => {
    if (exitCode !== undefined) { reject(new StorageError('INTERNAL', `SQLite worker exited (${exitCode})`)); return; }
    const done = () => { worker.off('message', onMessage); worker.off('error', onError); worker.off('exit', onExit); };
    const onMessage = (message: { id: number; value?: T; error?: { code: StorageError['code']; message: string } }) => {
      if (message.id !== id) return;
      done();
      if (message.error) reject(Object.assign(new StorageError(message.error.code, message.error.message), message.error));
      else resolve(message.value as T);
    };
    const onError = (err: Error) => { done(); reject(new StorageError('INTERNAL', err.message)); };
    // A worker that dies never answers: fail the request instead of waiting forever.
    const onExit = (code: number) => { done(); reject(new StorageError('INTERNAL', `SQLite worker exited (${code})`)); };
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
    worker.postMessage({ id, cmd });
  });
  try {
    return await call<Awaited<ReturnType<Profile['rollbackUpgrade']>>>(1, { type: 'rollbackUpgrade', directory });
  } finally {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), options.closeTimeoutMs ?? 10_000); });
    const closed = (async () => {
      if (exitCode === undefined) await call<void>(2, { type: 'close' }).catch(() => undefined);
      await exited;
    })();
    if (await Promise.race([closed, deadline]) === 'timeout') {
      process.emitWarning('SQLite rollback worker did not exit; terminating it');
      worker.unref();
      await worker.terminate().catch(() => undefined);
    }
    clearTimeout(timer);
  }
}

export const REQUEST_TIMEOUTS = {
  /** Ordinary reads and writes. */
  default: 30_000,
  /** Online snapshots and startup recovery passes over the whole database. */
  long: 120_000,
  /** Opening may run a verified restore or a schema upgrade. */
  open: 10 * 60_000,
} as const;

export interface OpenProfileOptions {
  /** Per-request timeouts (ms); tests shorten them. `close` keeps its own deadline. */
  timeouts?: Partial<Record<keyof typeof REQUEST_TIMEOUTS, number>>;
  /** Test seam: a worker speaking the same protocol. */
  worker?: () => Worker;
}

const LONG_METHODS = /^(?:recover|sweep|prune)/;

function requestTimeout(cmd: Command, timeouts: Record<keyof typeof REQUEST_TIMEOUTS, number>): number | null {
  switch (cmd.type) {
    case 'close': return null;
    case 'open': return timeouts.open;
    case 'snapshot': case 'snapshotReferences': return timeouts.long;
    case 'application': case 'runtime': case 'orchestration':
      return LONG_METHODS.test(String(cmd.call.method)) ? timeouts.long : timeouts.default;
    default: return timeouts.default;
  }
}

/** Main-process API. No SQL or arbitrary callbacks cross the worker boundary. */
export async function openProfile(directory: string, restoreFrom?: string, options: OpenProfileOptions = {}) {
  const worker = options.worker?.() ?? new Worker(new URL('./worker.js', import.meta.url));
  const timeouts = { ...REQUEST_TIMEOUTS, ...options.timeouts };
  const unavailable = new Map<Domain, 'transient' | 'corrupt'>();
  const pending = new Map<number, {
    type: Command['type']; access?: Access; timer?: NodeJS.Timeout; resolve(value: unknown): void; reject(error: Error): void;
  }>();
  let search: SearchPort | undefined;
  let onWait: ((type: Command['type'], ms: number) => void) | undefined;
  let next = 0;
  let failure: Error | undefined;
  let closing: Promise<void> | undefined;
  const fatalListeners = new Set<(error: Error) => void>();
  let fatalNotified = false;
  function fail(err: Error) {
    void search?.close();
    const first = !failure;
    failure ??= err;
    for (const request of pending.values()) {
      if (request.timer) clearTimeout(request.timer);
      request.reject(failure);
    }
    pending.clear();
    // An exit the app asked for is not a failure anyone needs to hear about.
    if (first && !closing) notifyFatal(failure);
  }
  function notifyFatal(error: Error) {
    if (fatalNotified) return;
    fatalNotified = true;
    runtimeLog.error('sqlite', 'SQLite worker failed; storage is unavailable until restart', error);
    for (const listener of fatalListeners) {
      try { listener(error); } catch { /* a listener must not break failure handling */ }
    }
  }
  worker.on('error', err => fail(new StorageError('INTERNAL', err.message)));
  const exited = new Promise<void>(resolve => worker.once('exit', code => {
    if (code !== 0 || !closing || pending.size) {
      fail(new StorageError('INTERNAL', `SQLite worker exited (${code})`));
    }
    resolve();
  }));
  worker.on('message', ({ id, value, error, waitMs }) => {
    const request = pending.get(id);
    pending.delete(id);
    if (request?.timer) clearTimeout(request.timer);
    if (request?.access) {
      const { domain, write } = request.access;
      const paused = unavailable.size > 0;
      if (error?.code === 'CORRUPT') unavailable.set(domain, 'corrupt');
      else if (write && unavailable.get(domain) !== 'corrupt') {
        if (!error) unavailable.delete(domain);
        else if (['DISK_FULL', 'IO', 'PERMISSION'].includes(error.code)) unavailable.set(domain, 'transient');
      }
      if (paused !== (unavailable.size > 0)) void search?.pause(!paused).catch(() => {});
    }
    if (request && waitMs !== undefined) onWait?.(request.type, waitMs);
    if (error) request?.reject(Object.assign(new StorageError(error.code, error.message), error));
    else request?.resolve(value);
  });
  function send<T>(cmd: Command): Promise<T> {
    if (failure || (closing && cmd.type !== 'close')) return Promise.reject(failure ?? new StorageError('CLOSED', 'Profile closing'));
    return new Promise((resolve, reject) => {
      const id = ++next;
      const limit = requestTimeout(cmd, timeouts);
      const timer = limit === null ? undefined : setTimeout(() => {
        if (!pending.delete(id)) return;
        const method = 'call' in cmd ? `${cmd.type}.${String(cmd.call.method)}` : cmd.type;
        runtimeLog.warn('sqlite', `SQLite request ${method} timed out after ${limit}ms`, { pending: pending.size });
        // The worker may still finish it; its late answer is ignored and the caller sees an unknown outcome.
        reject(new StorageError('TIMEOUT', `SQLite request ${method} timed out after ${limit}ms`));
      }, limit);
      timer?.unref?.();
      pending.set(id, { type: cmd.type, access: authorityAccess(cmd), timer, resolve: value => resolve(value as T), reject });
      try { worker.postMessage({ id, cmd, sent: onWait ? performance.now() : undefined }); }
      catch (err) { pending.delete(id); if (timer) clearTimeout(timer); reject(err); }
    });
  }
  function close(timeoutMs = 10_000) {
    if (closing) return closing;
    // Keep the exclusive Profile lock until the last search handle has exited.
    const drain = (search ? search.close().then(() => send<void>({ type: 'close' })) : send<void>({ type: 'close' })).finally(() => exited);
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
      readForgeSecrets: operation('readForgeSecrets'), saveForgeSecret: operation('saveForgeSecret'), deleteForgeSecret: operation('deleteForgeSecret'),
      readForgeLinks: operation('readForgeLinks'), saveForgeLink: operation('saveForgeLink'),
      readForgeAlerts: operation('readForgeAlerts'), saveForgeAlerts: operation('saveForgeAlerts'),
      readForgeIssues: operation('readForgeIssues'), saveForgeIssues: operation('saveForgeIssues'),
      readWorkspace: operation('readWorkspace'), saveWorkspace: operation('saveWorkspace'),
      readSetup: operation('readSetup'), saveSetup: operation('saveSetup'), trustSetup: operation('trustSetup'),
      projects: operation('projects'), saveProject: operation('saveProject'),
      history: operation('history'), appendHistory: operation('appendHistory'), pendingFiles: operation('pendingFiles'),
      beginFile: operation('beginFile'), finishFile: operation('finishFile'),
      readSalvage: operation('readSalvage'), readJournal: operation('readJournal'),
      initializeMemory: operation('initializeMemory'), saveJournal: operation('saveJournal'),
      readTidy: operation('readTidy'), saveTidy: operation('saveTidy'), recoverTidy: operation('recoverTidy'),
      readAgentModels: operation('readAgentModels'), saveAgentModels: operation('saveAgentModels'),
      readObjectives: operation('readObjectives'), saveObjective: operation('saveObjective'),
      readTrust: operation('readTrust'), saveTrust: operation('saveTrust'),
      readDeliveries: operation('readDeliveries'), saveDeliveries: operation('saveDeliveries'),
      saveWorkstreamTemplate: operation('saveWorkstreamTemplate'),
      readWidgets: operation('readWidgets'), readWidgetHtml: operation('readWidgetHtml'), readWidgetState: operation('readWidgetState'),
      readWidgetVersion: operation('readWidgetVersion'),
      saveWidget: operation('saveWidget'), saveWidgetState: operation('saveWidgetState'), deleteWidgets: operation('deleteWidgets'),
      clearModels: operation('clearModels'), readModels: operation('readModels'), saveModels: input => unavailable.size ? Promise.resolve() : operation('saveModels')(input),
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
    const orchestrationOperation = <K extends keyof OrchestrationState>(method: K) => (...args: Parameters<OrchestrationState[K]>) =>
      send<Awaited<ReturnType<OrchestrationState[K]>>>({ type: 'orchestration', call: { method, args } as OrchestrationCall });
    const orchestration: OrchestrationState = {
      commitRuntime: orchestrationOperation('commitRuntime'), recoverRuntime: orchestrationOperation('recoverRuntime'),
      updateRepo: orchestrationOperation('updateRepo'), discardUnstartedAgent: orchestrationOperation('discardUnstartedAgent'),
      setSwarmBinding: orchestrationOperation('setSwarmBinding'), swarmTail: orchestrationOperation('swarmTail'),
      createWorkstream: orchestrationOperation('createWorkstream'), updateWorkstream: orchestrationOperation('updateWorkstream'),
      deleteWorkstream: orchestrationOperation('deleteWorkstream'), bindRepo: orchestrationOperation('bindRepo'),
      unbindRepo: orchestrationOperation('unbindRepo'), setActiveWorkstream: orchestrationOperation('setActiveWorkstream'),
      appMeta: orchestrationOperation('appMeta'), getWorkstream: orchestrationOperation('getWorkstream'),
      listWorkstreams: orchestrationOperation('listWorkstreams'),
      createAgent: orchestrationOperation('createAgent'), updateAgent: orchestrationOperation('updateAgent'),
      markOutcomeUnknown: orchestrationOperation('markOutcomeUnknown'), issueOutcomeInspection: orchestrationOperation('issueOutcomeInspection'),
      clearOutcomeUnknown: orchestrationOperation('clearOutcomeUnknown'), archiveAgent: orchestrationOperation('archiveAgent'),
      restoreAgent: orchestrationOperation('restoreAgent'), getAgent: orchestrationOperation('getAgent'), listAgents: orchestrationOperation('listAgents'),
      createSwarm: orchestrationOperation('createSwarm'), updateSwarm: orchestrationOperation('updateSwarm'),
      getSwarm: orchestrationOperation('getSwarm'), listSwarms: orchestrationOperation('listSwarms'),
      createTask: orchestrationOperation('createTask'), updateTask: orchestrationOperation('updateTask'),
      deleteTask: orchestrationOperation('deleteTask'), getTask: orchestrationOperation('getTask'), listTasks: orchestrationOperation('listTasks'),
      appendBoardEvent: orchestrationOperation('appendBoardEvent'), boardPage: orchestrationOperation('boardPage'),
      enqueueAskUser: orchestrationOperation('enqueueAskUser'), settleAskUser: orchestrationOperation('settleAskUser'),
      listAskUser: orchestrationOperation('listAskUser'),
      beginSharedWrite: orchestrationOperation('beginSharedWrite'), finishSharedWrite: orchestrationOperation('finishSharedWrite'),
      abortSharedWrite: orchestrationOperation('abortSharedWrite'), pendingSharedWrites: orchestrationOperation('pendingSharedWrites'),
      sharedConflicts: orchestrationOperation('sharedConflicts'), getSharedDoc: orchestrationOperation('getSharedDoc'),
      observeSharedEdit: orchestrationOperation('observeSharedEdit'), deleteSharedDoc: orchestrationOperation('deleteSharedDoc'),
      listSharedDocs: orchestrationOperation('listSharedDocs'), addSharedComment: orchestrationOperation('addSharedComment'),
      resolveSharedComment: orchestrationOperation('resolveSharedComment'), sharedComment: orchestrationOperation('sharedComment'),
      listSharedComments: orchestrationOperation('listSharedComments'),
      orchestrationRevisions: orchestrationOperation('orchestrationRevisions'), receipt: orchestrationOperation('receipt'),
      claimMutation: orchestrationOperation('claimMutation'), settleMutation: orchestrationOperation('settleMutation'),
      mutationReceipt: orchestrationOperation('mutationReceipt'), pruneReceipts: orchestrationOperation('pruneReceipts'),
      pruneDelivery: orchestrationOperation('pruneDelivery'),
      recordWake: orchestrationOperation('recordWake'), claimWakes: orchestrationOperation('claimWakes'),
      settleWakes: orchestrationOperation('settleWakes'), confirmWakes: orchestrationOperation('confirmWakes'),
      dropWakes: orchestrationOperation('dropWakes'), pendingWakes: orchestrationOperation('pendingWakes'),
      listWakes: orchestrationOperation('listWakes'), beginOutbox: orchestrationOperation('beginOutbox'),
      claimOutbox: orchestrationOperation('claimOutbox'), settleOutbox: orchestrationOperation('settleOutbox'),
      resolveOutboxReview: orchestrationOperation('resolveOutboxReview'), getOutbox: orchestrationOperation('getOutbox'),
      listOutbox: orchestrationOperation('listOutbox'), recoverDelivery: orchestrationOperation('recoverDelivery'),
      sweepDelivery: orchestrationOperation('sweepDelivery'), deliveryEpoch: orchestrationOperation('deliveryEpoch'),
    };
    return {
      ...info, close, appState, history, orchestration,
      observeQueue(listener?: typeof onWait) { onWait = listener; },
      /** Called once if the worker dies or errors while the Profile is open (not on a requested close). */
      onFatalFailure(listener: (error: Error) => void): () => void {
        fatalListeners.add(listener);
        if (fatalNotified && failure) queueMicrotask(() => { try { listener(failure!); } catch { /* ignore */ } });
        return () => { fatalListeners.delete(listener); };
      },
      startSearch(options: Partial<Omit<SearchOptions, 'root' | 'profile'>> = {}) {
        if (closing || failure || info.readOnly) throw new StorageError('READ_ONLY', 'Profile unavailable');
        if (!search) {
          search = startSearch({ secrets: [], ...options, root: directory, profile: info.profileId });
          if (unavailable.size) void search.pause(true).catch(() => {});
        }
        return search;
      },
      probe: () => send<ReturnType<Profile['probe']>>({ type: 'probe' }),
      snapshot: (destination: string) => send<void>({ type: 'snapshot', destination }),
      snapshotReferences: (source: string) => send<ReturnType<Profile['snapshotReferences']>>({ type: 'snapshotReferences', source }),
    };
  } catch (err) {
    await close().catch(() => undefined);
    throw err;
  }
}
