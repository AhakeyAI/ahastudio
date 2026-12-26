import { createHash, randomUUID } from 'node:crypto';
import type { DevicePeerManager } from './device-peer-manager.js';
import { validPeerEnvelope, type HubEntity, type MailboxEntry, type PeerEnvelope, type PeerEnvelopeKind } from './protocol.js';
import type { CollaborationState } from './state.js';
import type { PeerWorkerRuntime } from './peer-worker-runtime.js';

export type { PeerEnvelope } from './protocol.js';

const MAILBOX_LIMIT = 256 * 1024;
const DIRECT_LIMIT = 512 * 1024;
const RETRY = 5_000;
export const HUB_PROGRESS_MS = 5_000;
const HUB_PROGRESS_BYTES = 4096;
const RELEASED_HISTORY_LIMIT = 200;
const ARCHIVED_SCOPE_LIMIT = 4096;
type BusinessKind = Exclude<PeerEnvelopeKind, 'envelope.ack'>;

export interface PeerCapabilities {
  acceptingTasks: boolean;
  availableSlots: number;
  maxSlots: number;
  headlessWorkers?: boolean;
  workstreamWorker?: boolean;
  localToolsOnly?: boolean;
  resultRetry?: boolean;
}

export interface PeerTerminalWatch {
  taskId: string;
  attemptId: string;
  terminalId: string;
  peerDeviceId: string;
  streamId: string;
}

export interface PeerControlState {
  peerOutbox: PeerEnvelope[];
  nextSeq: Record<string, number>;
  appliedSeq: Record<string, number>;
  tasks: Record<string, HubEntity>;
  approvals: Record<string, HubEntity>;
  capabilities: Record<string, PeerCapabilities>;
  commands: Record<string, { digest: string; entityId: string }>;
  terminalWatches?: Record<string, PeerTerminalWatch>;
  archivedScopes?: string[];
  workerRuntime?: Record<string, PeerWorkerRuntime>;
}

export interface PeerControlContext {
  key: string;
  deviceId: string;
  accountScope: string;
  generation?: number;
  acceptsPeer(deviceId: string): boolean;
  isRevoked?(deviceId: string): boolean;
  canSend?(envelope: PeerEnvelope): boolean;
  canForgetTask?(task: HubEntity): Promise<boolean>;
  sendMailbox(envelope: PeerEnvelope): Promise<void>;
  pollMailbox(after: number): Promise<{ messages: MailboxEntry[]; cursor: number; hasMore: boolean }>;
  acknowledgeMailbox(cursors: number[]): Promise<void>;
}

export type Enqueue = (toDeviceId: string, scope: string, kind: BusinessKind, payload: Record<string, unknown>) => number;
type Apply = (draft: PeerControlState, envelope: PeerEnvelope, enqueue: Enqueue) => boolean;
const sequenceKey = (peer: string, scope: string) => JSON.stringify([peer, scope]);
export const peerTaskScope = (taskId: string, attemptId: string) => 'task:' + taskId + ':' + attemptId;
// An empty dispatch.control is already consumed and acknowledged without applying a task command.
export function skipPeerControl(envelope: PeerEnvelope): PeerEnvelope {
  return { ...envelope, id: randomUUID(), payload: {}, encryptedPayload: undefined };
}

// Keep the original scope and sequence even when a direct copy may already have arrived.
function mailboxProgress(envelope: PeerEnvelope, throttled: boolean): PeerEnvelope | undefined {
  const p = envelope.payload;
  if (envelope.kind !== 'worker.timeline.sync' || p?.format !== 'snapshot' || p.summary ||
      !Array.isArray(p.turns)) return;
  const turn = p.turns.at(-1);
  if (turn && turn.status !== 'running') return;
  const next = skipPeerControl(envelope);
  const approval = turn?.items.findLast((item: { kind: string; status: string }) =>
    item.kind === 'approval' && item.status === 'pending');
  if (throttled && !approval) return next;
  const message = turn?.items.findLast((item: { kind: string }) => item.kind === 'message');
  const summary = turn && { ...turn, prompt: turn.prompt.slice(0, 160), attachments: undefined,
    itemsTrimmed: true, items: approval ? [{ ...approval, input: approval.input?.slice(0, 256) }]
      : message ? [{ ...message, text: message.text.slice(-640) }] : [] };
  next.payload = { ...p, summary: true, turns: summary ? [summary] : [] };
  if (Buffer.byteLength(JSON.stringify(next)) > HUB_PROGRESS_BYTES && summary) summary.items = [];
  if (Buffer.byteLength(JSON.stringify(next)) > HUB_PROGRESS_BYTES) next.payload = {};
  return next;
}

const empty = (): PeerControlState => ({
  peerOutbox: [], nextSeq: {}, appliedSeq: {}, tasks: {}, approvals: {}, capabilities: {}, commands: {},
});

async function pruneReleasedTasks(draft: PeerControlState, ctx: PeerControlContext) {
  const localDeviceId = ctx.deviceId;
  const released = Object.values(draft.tasks).filter(task => task.status === 'released');
  if (released.length <= RELEASED_HISTORY_LIMIT) return;
  released.sort((a, b) => Number(b.releasedAt ?? b.createdAt) - Number(a.releasedAt ?? a.createdAt) ||
    a.id.localeCompare(b.id));
  const pending = new Set(draft.peerOutbox.map(item => item.scope));
  const archived = draft.archivedScopes ??= [];
  const removed = new Set<string>();
  for (const task of released.slice(RELEASED_HISTORY_LIMIT)) {
    const scope = peerTaskScope(task.id, String(task.attemptId));
    if (pending.has(scope)) continue;
    if (task.sourceDeviceId === localDeviceId && ctx.canForgetTask && !await ctx.canForgetTask(task)) continue;
    const peer = String(task.sourceDeviceId === localDeviceId ? task.targetDeviceId : task.sourceDeviceId);
    const key = sequenceKey(peer, scope);
    archived.push(key);
    delete draft.nextSeq[key];
    delete draft.appliedSeq[key];
    delete draft.tasks[task.id];
    if (draft.workerRuntime) delete draft.workerRuntime[task.id];
    removed.add(task.id);
  }
  if (!removed.size) return;
  draft.archivedScopes = archived.slice(-ARCHIVED_SCOPE_LIMIT);
  for (const [id, watch] of Object.entries(draft.terminalWatches ?? {})) {
    if (removed.has(watch.taskId)) delete draft.terminalWatches![id];
  }
  for (const [id, approval] of Object.entries(draft.approvals)) {
    if (!removed.has(String(approval.taskId))) continue;
    delete draft.approvals[id];
    removed.add(id);
  }
  for (const [id, command] of Object.entries(draft.commands)) {
    if (removed.has(command.entityId)) delete draft.commands[id];
  }
}

/** Durable, ordered per sender/peer/scope. Mailbox storage is only a delivery fallback. */
export class PeerControlTransport {
  private readonly jobs = new Set<string>();
  private readonly retryAfter = new Map<string, number>();
  private readonly waiting = new Map<string, (result: boolean) => void>();
  private readonly handlers = new Set<Apply>();
  private readonly committed = new Set<(envelope: PeerEnvelope) => void>();
  private readonly subscriptions: (() => void)[];
  private timer?: ReturnType<typeof setTimeout>;
  private polling?: Promise<void>;
  private pruning?: Promise<void>;
  private lastPoll?: string;
  private receiving = 0;
  private readonly progressUntil = new Map<string, number>();
  readonly traffic = { directBytes: 0, mailboxBytes: 0, directAcks: 0, fallbacks: 0, summaries: 0, timelineRecoveries: 0 };
  private closed = false;

  constructor(
    private readonly state: CollaborationState,
    private readonly peer: Pick<DevicePeerManager, 'getPeerPath' | 'sendControl' | 'onControl' | 'onPeerPathChange'>,
    private readonly context: () => PeerControlContext | undefined,
    private readonly changed: () => void,
    private readonly ackTimeout = 2_000,
  ) {
    this.subscriptions = [
      peer.onControl((id, bytes) => {
        if (bytes.byteLength > DIRECT_LIMIT) return;
        this.receive(async () => {
          let value: unknown;
          try { value = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return; }
          if (validPeerEnvelope(value) && value.fromDeviceId === id) await this.accept(value);
        });
      }),
      peer.onPeerPathChange(() => this.kick()),
    ];
  }

  get data(): PeerControlState | undefined {
    const context = this.context();
    return context && this.state.device(context.key)?.peerControl;
  }

  onEnvelope(apply: Apply) {
    this.handlers.add(apply);
    return () => { this.handlers.delete(apply); };
  }

  onCommittedEnvelope(listener: (envelope: PeerEnvelope) => void) {
    this.committed.add(listener);
    return () => { this.committed.delete(listener); };
  }

  sendEnvelope(toDeviceId: string, scope: string, kind: BusinessKind, payload: Record<string, unknown>) {
    return this.transaction((_state, _context, enqueue) => enqueue(toDeviceId, scope, kind, payload));
  }

  private enqueueFor(ctx: PeerControlContext, draft: PeerControlState): Enqueue {
    return (toDeviceId, scope, kind, payload) => {
      if (!ctx.acceptsPeer(toDeviceId) || toDeviceId === ctx.deviceId) throw new Error('设备不支持当前协作协议');
      if (draft.peerOutbox.length >= 512) throw new Error('跨设备待发队列已满');
      const key = sequenceKey(toDeviceId, scope);
      const envelope: PeerEnvelope = { v: 1, id: randomUUID(), fromDeviceId: ctx.deviceId, toDeviceId,
        accountScope: ctx.accountScope, scope, seq: (draft.nextSeq[key] ?? 0) + 1,
        sentAt: Date.now(), kind, payload };
      if (!validPeerEnvelope(envelope) || Buffer.byteLength(JSON.stringify(envelope)) > MAILBOX_LIMIT) {
        throw new Error('信封格式无效或超过信箱容量');
      }
      draft.nextSeq[key] = envelope.seq;
      draft.peerOutbox.push(envelope);
      return envelope.seq;
    };
  }

  async transaction<T>(mutate: (draft: PeerControlState, ctx: PeerControlContext, enqueue: Enqueue) => T): Promise<T> {
    const ctx = this.context();
    if (!ctx || this.closed) throw new Error('协作身份已改变');
    let result!: T;
    await this.update(ctx, draft => {
      result = mutate(draft, ctx, this.enqueueFor(ctx, draft));
    });
    this.changed();
    this.kick();
    return result;
  }

  receiveMailbox(entry: MailboxEntry) {
    this.receive(async () => {
      const ctx = this.context();
      if (ctx?.generation === undefined) return;
      try {
        if (await this.accept(entry.envelope, ctx)) await ctx.acknowledgeMailbox([entry.cursor]);
        else { this.lastPoll = undefined; this.kick(RETRY); }
      } catch {
        this.lastPoll = undefined;
        this.kick(RETRY);
      }
    });
  }

  private receive(run: () => Promise<void>) {
    if (this.closed) return;
    if (this.receiving >= 64) { this.lastPoll = undefined; this.kick(RETRY); return; }
    this.receiving++;
    void run().catch(() => this.kick(RETRY)).finally(() => { this.receiving--; });
  }

  private update(ctx: PeerControlContext, mutate: (draft: PeerControlState) => void) {
    return this.state.updateDevice(ctx.key, async device => {
      if (!device || this.closed || this.context()?.key !== ctx.key) throw new Error('协作身份已改变');
      const draft = device.peerControl ??= empty();
      mutate(draft);
      await pruneReleasedTasks(draft, ctx);
      if (this.closed || this.context()?.key !== ctx.key) throw new Error('协作身份已改变');
      return device;
    });
  }

  private async accept(envelope: PeerEnvelope, ctx = this.context()) {
    if (!ctx || this.closed) return false;
    if (envelope.toDeviceId !== ctx.deviceId || envelope.accountScope !== ctx.accountScope ||
        envelope.fromDeviceId === ctx.deviceId || !ctx.acceptsPeer(envelope.fromDeviceId)) return true;
    // M2 decryption is reserved. Do not acknowledge ciphertext that this release cannot apply.
    if (!envelope.payload) return false;
    if (envelope.kind === 'envelope.ack') {
      const ackId = envelope.payload.ackId;
      if (typeof ackId !== 'string' || envelope.payload.peerSeq !== envelope.seq) return true;
      const matches = (item: PeerEnvelope) => item.id === ackId && item.toDeviceId === envelope.fromDeviceId &&
        item.scope === envelope.scope && item.seq === envelope.seq;
      if (this.data?.peerOutbox.some(matches)) {
        await this.update(ctx, draft => {
          const sent = draft.peerOutbox.find(matches);
          if (!sent) return;
          draft.peerOutbox = draft.peerOutbox.filter(item => !matches(item));
          // The original direct offer may have arrived without its ACK. Reuse the
          // tombstone's freed slot to order a stop even when the outbox was full.
          if (sent.kind !== 'dispatch.offer' || Object.keys(sent.payload ?? {}).length) return;
          const [, taskId, attemptId] = sent.scope.split(':');
          const task = draft.tasks[taskId];
          if (!task?.stopRequested || task.attemptId !== attemptId || task.targetDeviceId !== sent.toDeviceId) return;
          const command = { protocol: 2, action: 'task.control', requestId: randomUUID(),
            payload: { taskId, attemptId, operation: 'stop' } };
          this.enqueueFor(ctx, draft)(sent.toDeviceId, sent.scope, 'dispatch.control',
            { taskId, attemptId, command, at: Date.now() });
        });
        this.waiting.get(ackId)?.(true);
        this.retryAfter.delete(ackId);
        this.kick();
      }
      return true;
    }
    const key = sequenceKey(envelope.fromDeviceId, envelope.scope);
    let accepted = false;
    let changed = false;
    let fresh = false;
    let queued = false;
    await this.update(ctx, draft => {
      if (!this.context()?.acceptsPeer(envelope.fromDeviceId)) return;
      if (draft.archivedScopes?.includes(key)) {
        // A delayed copy can be acknowledged without recreating the released task or its cursor.
        accepted = true;
        return;
      }
      const last = draft.appliedSeq[key] ?? 0;
      if (envelope.seq > last + 1) return; // A gap is retried, never advanced or acknowledged.
      accepted = true;
      if (envelope.seq <= last) return;
      fresh = true;
      const taskId = String(envelope.payload?.taskId);
      const recovering = envelope.kind === 'worker.timeline.sync' && draft.workerRuntime?.[taskId]?.summary;
      const count = draft.peerOutbox.length;
      const enqueue = this.enqueueFor(ctx, draft);
      for (const handler of this.handlers) changed = handler(draft, envelope, enqueue) || changed;
      queued = draft.peerOutbox.length > count;
      if (recovering && !draft.workerRuntime?.[taskId]?.summary) this.traffic.timelineRecoveries++;
      draft.appliedSeq[key] = envelope.seq;
    });
    if (!accepted) return false;
    if (changed) this.changed();
    if (queued) this.kick();
    if (this.context()?.key !== ctx.key) return false;
    if (fresh) for (const listener of this.committed) listener(envelope);
    const ack: PeerEnvelope = {
      v: 1, id: 'ack:' + createHash('sha256').update(envelope.id).digest('hex'),
      fromDeviceId: ctx.deviceId, toDeviceId: envelope.fromDeviceId, accountScope: ctx.accountScope,
      sentAt: envelope.sentAt, scope: envelope.scope, seq: envelope.seq, kind: 'envelope.ack',
      payload: { ackId: envelope.id, peerSeq: envelope.seq },
    };
    if (this.peer.getPeerPath(ack.toDeviceId) !== 'hub-ws-relay') {
      try { await this.peer.sendControl(ack.toDeviceId, Buffer.from(JSON.stringify(ack))); return true; }
      catch { /* The peer's route changed; the ACK can use its mailbox. */ }
    }
    await ctx.sendMailbox(ack);
    return true;
  }

  kick(delay = 0) {
    if (this.closed) return;
    if (delay && this.timer) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; this.pump(); }, delay);
    this.timer.unref?.();
  }

  private pump() {
    const ctx = this.context();
    if (this.closed || ctx?.generation === undefined) return;
    const outbox = this.data?.peerOutbox ?? [];
    const queued = new Set(outbox.map(item => item.id));
    for (const id of this.retryAfter.keys()) if (!queued.has(id)) this.retryAfter.delete(id);
    if (!this.pruning && outbox.some(item => ctx.isRevoked?.(item.toDeviceId))) {
      const removed: string[] = [];
      this.pruning = this.update(ctx, draft => {
        const current = this.context();
        draft.peerOutbox = draft.peerOutbox.filter(item => {
          if (!current?.isRevoked?.(item.toDeviceId)) return true;
          removed.push(item.id);
          return false;
        });
      }).then(() => {
        for (const id of removed) {
          this.waiting.get(id)?.(false);
          this.retryAfter.delete(id);
        }
        this.kick();
      }, () => this.kick(RETRY)).finally(() => { this.pruning = undefined; });
    }
    const connectionKey = JSON.stringify([ctx.key, ctx.generation]);
    if (!this.polling && this.lastPoll !== connectionKey) {
      this.polling = this.poll(ctx).then(() => { this.lastPoll = connectionKey; },
        () => { this.kick(RETRY); }).finally(() => {
        this.polling = undefined;
        if (this.context()?.generation !== ctx.generation || this.context()?.key !== ctx.key) this.kick();
      });
    }
    const heads = new Set<string>();
    const now = Date.now();
    for (const item of outbox) {
      const scope = sequenceKey(item.toDeviceId, item.scope);
      if (heads.has(scope)) continue;
      heads.add(scope);
      if (this.jobs.size >= 8 || ctx.isRevoked?.(item.toDeviceId) || !ctx.acceptsPeer(item.toDeviceId) || this.jobs.has(scope) ||
          (this.retryAfter.get(item.id) ?? 0) > now) continue;
      this.jobs.add(scope);
      void this.deliver(ctx, item).catch(() => {}).finally(() => {
        this.jobs.delete(scope);
        this.kick();
      });
    }
    if (outbox.some(item => ctx.acceptsPeer(item.toDeviceId))) this.kick(RETRY);
  }

  private deliveryContext(ctx: PeerControlContext, envelope: PeerEnvelope) {
    const current = this.context();
    if (!this.closed && current?.generation === ctx.generation && current?.key === ctx.key &&
        current.acceptsPeer(envelope.toDeviceId) && !current.isRevoked?.(envelope.toDeviceId) &&
        this.data?.peerOutbox.some(item => item.id === envelope.id)) return current;
  }

  private async skipQueuedControl(ctx: PeerControlContext, envelope: PeerEnvelope) {
    await this.update(ctx, draft => {
      const index = draft.peerOutbox.findIndex(item => item.id === envelope.id);
      if (index === -1) return;
      draft.peerOutbox[index] = skipPeerControl(envelope);
      const task = draft.tasks[String(envelope.payload?.taskId)];
      if (!task || task.attemptId !== envelope.payload?.attemptId || task.sourceDeviceId !== ctx.deviceId) return;
      if (envelope.kind === 'dispatch.offer') task.stopRequested = true;
      const command = envelope.payload?.command as { requestId?: string; payload?: { operation?: string } } | undefined;
      if (command?.payload?.operation === 'supplement' && Array.isArray(task.pendingFollowups)) {
        task.pendingFollowups = task.pendingFollowups.filter(row => row.delivered || row.id !== command.requestId);
      }
    });
    this.retryAfter.delete(envelope.id);
  }

  private async deliver(ctx: PeerControlContext, envelope: PeerEnvelope) {
    this.retryAfter.set(envelope.id, Date.now() + RETRY);
    const direct = this.peer.getPeerPath(envelope.toDeviceId) !== 'hub-ws-relay';
    let current = this.deliveryContext(ctx, envelope);
    if (!current) return;
    if (current.canSend?.(envelope) === false) return this.skipQueuedControl(ctx, envelope);
    if (direct) {
      const delivered = await new Promise<boolean>(resolve => {
        const finish = (value: boolean) => {
          if (this.waiting.get(envelope.id) !== finish) return;
          clearTimeout(timer);
          this.waiting.delete(envelope.id);
          resolve(value);
        };
        const timer = setTimeout(() => finish(false), this.ackTimeout);
        this.waiting.set(envelope.id, finish);
        const bytes = Buffer.from(JSON.stringify(envelope));
        void this.peer.sendControl(envelope.toDeviceId, bytes).then(() => {
          this.traffic.directBytes += bytes.length;
        }, () => finish(false));
      });
      if (delivered) { this.traffic.directAcks++; return; }
      this.traffic.fallbacks++;
    }
    current = this.deliveryContext(ctx, envelope);
    if (!current) return;
    if (current.canSend?.(envelope) === false) return this.skipQueuedControl(ctx, envelope);
    const key = sequenceKey(envelope.toDeviceId, envelope.scope);
    const compact = mailboxProgress(envelope, (this.progressUntil.get(key) ?? 0) > Date.now());
    if (compact) {
      // Persist the replacement so mailbox retries never change a previously uploaded ID.
      await this.update(ctx, draft => {
        const index = draft.peerOutbox.findIndex(item => item.id === envelope.id);
        if (index >= 0) draft.peerOutbox[index] = compact;
      });
      this.retryAfter.delete(envelope.id);
      if (!this.deliveryContext(ctx, compact)) return;
      envelope = compact;
      this.retryAfter.set(compact.id, Date.now() + RETRY);
    }
    await current.sendMailbox(envelope);
    this.traffic.mailboxBytes += Buffer.byteLength(JSON.stringify(envelope));
    if (envelope.payload?.summary) {
      this.traffic.summaries++;
      for (const [scope, until] of this.progressUntil) if (until <= Date.now()) this.progressUntil.delete(scope);
      this.progressUntil.set(key, Date.now() + HUB_PROGRESS_MS);
    }
  }

  private async poll(ctx: PeerControlContext) {
    let cursor = 0;
    let gap = false;
    do {
      const page = await ctx.pollMailbox(cursor);
      const burned: number[] = [];
      for (const entry of page.messages) {
        if (await this.accept(entry.envelope, ctx)) burned.push(entry.cursor);
        else gap = true;
      }
      if (burned.length) await ctx.acknowledgeMailbox(burned);
      if (!page.hasMore) {
        if (gap) throw new Error('信箱顺序缺口，等待补齐。');
        return;
      }
      cursor = page.cursor;
    } while (!this.closed && this.context()?.generation === ctx.generation && this.context()?.key === ctx.key);
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const stop of this.subscriptions) stop();
    for (const finish of this.waiting.values()) finish(false);
    await this.polling;
    await this.pruning;
  }
}
