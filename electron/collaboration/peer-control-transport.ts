import { createHash, randomUUID } from 'node:crypto';
import type { DevicePeerManager } from './device-peer-manager.js';
import { validPeerEnvelope, type HubEntity, type MailboxEntry, type PeerEnvelope, type PeerEnvelopeKind } from './protocol.js';
import type { CollaborationState } from './state.js';
import type { PeerWorkerRuntime } from './peer-worker-runtime.js';

export type { PeerEnvelope } from './protocol.js';

const MAILBOX_LIMIT = 256 * 1024;
const DIRECT_LIMIT = 512 * 1024;
const RETRY = 5_000;
const RELEASED_HISTORY_LIMIT = 200;
const ARCHIVED_SCOPE_LIMIT = 4096;
type BusinessKind = Exclude<PeerEnvelopeKind, 'envelope.ack'>;

export interface PeerCapabilities {
  acceptingTasks: boolean;
  availableSlots: number;
  maxSlots: number;
  headlessWorkers?: boolean;
  workstreamWorker?: boolean;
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
  sendMailbox(envelope: PeerEnvelope): Promise<void>;
  pollMailbox(after: number): Promise<{ messages: MailboxEntry[]; cursor: number; hasMore: boolean }>;
  acknowledgeMailbox(cursors: number[]): Promise<void>;
}

type Enqueue = (toDeviceId: string, scope: string, kind: BusinessKind, payload: Record<string, unknown>) => number;
type Apply = (draft: PeerControlState, envelope: PeerEnvelope) => boolean;
const sequenceKey = (peer: string, scope: string) => JSON.stringify([peer, scope]);
export const peerTaskScope = (taskId: string, attemptId: string) => 'task:' + taskId + ':' + attemptId;
// An empty dispatch.control is already consumed and acknowledged without applying a task command.
export function skipPeerControl(envelope: PeerEnvelope): PeerEnvelope {
  return { ...envelope, id: randomUUID(), payload: {}, encryptedPayload: undefined };
}

const empty = (): PeerControlState => ({
  peerOutbox: [], nextSeq: {}, appliedSeq: {}, tasks: {}, approvals: {}, capabilities: {}, commands: {},
});

function pruneReleasedTasks(draft: PeerControlState, localDeviceId: string) {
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

  async transaction<T>(mutate: (draft: PeerControlState, ctx: PeerControlContext, enqueue: Enqueue) => T): Promise<T> {
    const ctx = this.context();
    if (!ctx || this.closed) throw new Error('协作身份已改变');
    let result!: T;
    await this.update(ctx, draft => {
      result = mutate(draft, ctx, (toDeviceId, scope, kind, payload) => {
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
      });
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
      } catch {
        this.lastPoll = undefined;
        this.kick(RETRY);
      }
    });
  }

  private receive(run: () => Promise<void>) {
    if (this.closed || this.receiving >= 64) return;
    this.receiving++;
    void run().catch(() => this.kick(RETRY)).finally(() => { this.receiving--; });
  }

  private update(ctx: PeerControlContext, mutate: (draft: PeerControlState) => void) {
    return this.state.updateDevice(ctx.key, device => {
      if (!device || this.closed || this.context()?.key !== ctx.key) throw new Error('协作身份已改变');
      const draft = device.peerControl ??= empty();
      mutate(draft);
      pruneReleasedTasks(draft, ctx.deviceId);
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
        await this.update(ctx, draft => { draft.peerOutbox = draft.peerOutbox.filter(item => !matches(item)); });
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
      for (const handler of this.handlers) changed = handler(draft, envelope) || changed;
      draft.appliedSeq[key] = envelope.seq;
    });
    if (!accepted) return false;
    if (changed) this.changed();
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
      if (this.jobs.size >= 8 || ctx.isRevoked?.(item.toDeviceId) || !ctx.acceptsPeer(item.toDeviceId) || this.jobs.has(item.id) ||
          (this.retryAfter.get(item.id) ?? 0) > now) continue;
      this.jobs.add(item.id);
      void this.deliver(ctx, item).catch(() => {}).finally(() => {
        this.jobs.delete(item.id);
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
      if (index !== -1) draft.peerOutbox[index] = skipPeerControl(envelope);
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
        void this.peer.sendControl(envelope.toDeviceId, Buffer.from(JSON.stringify(envelope))).catch(() => finish(false));
      });
      if (delivered) return;
    }
    current = this.deliveryContext(ctx, envelope);
    if (!current) return;
    if (current.canSend?.(envelope) === false) return this.skipQueuedControl(ctx, envelope);
    await current.sendMailbox(envelope);
  }

  private async poll(ctx: PeerControlContext) {
    let cursor = 0;
    do {
      const page = await ctx.pollMailbox(cursor);
      const burned: number[] = [];
      for (const entry of page.messages) if (await this.accept(entry.envelope, ctx)) burned.push(entry.cursor);
      if (burned.length) await ctx.acknowledgeMailbox(burned);
      if (!page.hasMore) return;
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
