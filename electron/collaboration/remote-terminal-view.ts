import { randomUUID } from 'node:crypto';
import { HubHttpError, type StreamNotice } from './connection.js';
import type { CollaborationService, CollaborationStatus } from './service.js';
import { flowPayload, FrameType, type PeerDataChannel, type PeerDataFrame, type TransportPathKind } from './peer-data-channel.js';
import type { RemoteDispatchLocation } from './types.js';

export interface RemoteTerminalFrame {
  kind: 'snapshot' | 'output' | 'resize';
  sequence: string;
  data: string;
  cols?: number;
  rows?: number;
}
export type RemoteTerminalPage =
  | { state: 'waiting' | 'streaming'; dispatchId: string; takenOver: boolean; streamId?: string;
      transportPath?: TransportPathKind; transportDetail?: string; frames: RemoteTerminalFrame[] }
  | { state: 'reconnecting' }
  | { state: 'closed'; code: string };

function accountKey(status: CollaborationStatus): string {
  return JSON.stringify([status.account?.hubUrl, status.account?.ownerId, status.deviceId]);
}

/** Push-based view of one dispatch attempt. ACKs follow actual rendering. */
export class RemoteTerminalViewer {
  private readonly taskId: string;
  private readonly attemptId: string;
  private readonly account: string;
  private readonly peerDeviceId?: string;
  private generation?: number;
  private subscriptionId?: string;
  private terminalId?: string;
  private pending?: Promise<unknown>;
  private channel?: PeerDataChannel;
  private peerView?: { streamId: string; terminalId: string };
  private stopRelayAvailability?: () => void;
  private outgoing = 0n;
  private received = 0n;
  private applied = 0n;
  private closed = false;
  private lastStatus?: string;
  private readonly cleanup: Array<() => void> = [];

  constructor(private readonly collaboration: CollaborationService, proxy: RemoteDispatchLocation,
    private readonly notify: (page: RemoteTerminalPage) => void) {
    if (proxy.executionLocation !== 'remote' || !proxy.hubTaskId || !proxy.attemptId) {
      throw new Error('远端任务尚无可查看的执行。');
    }
    this.taskId = proxy.hubTaskId;
    this.attemptId = proxy.attemptId;
    this.account = accountKey(collaboration.getStatus());
    this.peerDeviceId = proxy.targetDeviceId;
    this.cleanup.push(collaboration.subscribe(() => this.update()),
      collaboration.onWebRtcDiagnostics(peerId => {
        if (peerId === this.peerDeviceId) this.update();
      }),
      collaboration.onStreamNotice(notice => this.notice(notice)));
    queueMicrotask(() => this.update());
  }

  private emit(page: RemoteTerminalPage) {
    if (page.state === 'streaming' && page.transportPath && this.peerDeviceId) {
      page = { ...page, transportDetail: this.collaboration.getWebRtcTransportDetail(this.peerDeviceId, page.transportPath) };
    }
    const key = JSON.stringify(page);
    if (page.state === 'streaming' && page.frames.length) this.notify(page);
    else if (key !== this.lastStatus) this.notify(page);
    this.lastStatus = key;
  }

  private update() {
    if (this.closed) return;
    const status = this.collaboration.getStatus();
    if (accountKey(status) !== this.account) return this.end('AUTH_INVALID');
    if (!status.connected || status.generation === undefined) {
      this.detach();
      this.subscriptionId = undefined;
      this.emit({ state: 'reconnecting' });
      return;
    }
    if (!this.collaboration.supportsStream()) return this.end('STREAM_UPGRADE_REQUIRED');
    const task = this.collaboration.getTask(this.taskId);
    if (!task) return this.end('STREAM_UNAVAILABLE');
    if (task.sourceDeviceId !== status.deviceId) return this.end('STREAM_FORBIDDEN');
    if (task.attemptId !== this.attemptId) return this.end('STALE_STREAM_BINDING');
    if (task.stopReason === 'authorization-revoked') return this.end('STREAM_REVOKED');
    if (task.releaseRequested || task.exitConfirmed ||
        ['stopped', 'released', 'failed', 'rejected'].includes(String(task.status))) return this.end('STREAM_CLOSED');
    this.emit({ state: this.received > 0n ? 'streaming' : 'waiting', dispatchId: String(task.remoteDispatchId ?? ''),
      takenOver: task.takenOver === true, streamId: this.channel?.streamId,
      transportPath: this.received > 0n ? this.channel?.activePath : undefined, frames: [] });
    if (typeof task.dispatchTerminalId !== 'string') return;
    if (task.transport === 'peer') {
      if (typeof task.targetDeviceId === 'string') this.bindPeer(task.targetDeviceId, task.dispatchTerminalId);
      return;
    }
    if (this.subscriptionId && this.terminalId !== task.dispatchTerminalId) return this.end('STALE_STREAM_BINDING');
    if (this.pending || this.subscriptionId && this.generation === status.generation) return;
    this.terminalId = task.dispatchTerminalId;
    this.generation = status.generation;
    const subscriptionId = this.subscriptionId = randomUUID().replaceAll('-', '');
    this.pending = this.collaboration.streamCommand('stream.subscribe', {
      subscriptionId, taskId: this.taskId, attemptId: this.attemptId, terminalId: this.terminalId,
    }).catch(error => {
      if (this.closed || this.subscriptionId !== subscriptionId) return;
      this.subscriptionId = undefined;
      if (error instanceof HubHttpError && error.code === 'CONNECTION_GENERATION_CHANGED') return;
      this.end(error instanceof HubHttpError ? error.code ?? 'STREAM_UNAVAILABLE' : 'STREAM_UNAVAILABLE');
    }).finally(() => {
      this.pending = undefined;
      if (!this.closed && this.collaboration.getStatus().generation !== this.generation) this.update();
    });
  }

  private notice(notice: StreamNotice) {
    if (this.closed || !('subscriptionId' in notice) || notice.subscriptionId !== this.subscriptionId) return;
    if (notice.type === 'stream_closed') this.end(notice.code);
    if (notice.type === 'stream_route') {
      if (notice.streamId) this.bind(notice.streamId);
      else { this.detach(); this.emit({ state: 'reconnecting' }); }
    }
  }

  private detach() {
    this.stopRelayAvailability?.();
    this.stopRelayAvailability = undefined;
    void this.channel?.close();
    this.channel = undefined;
    this.received = this.applied = this.outgoing = 0n;
  }

  private bind(streamId: string) {
    if (this.channel?.streamId === streamId || this.closed) return;
    this.detach();
    const peer = this.collaboration.getTask(this.taskId)?.targetDeviceId;
    if (typeof peer !== 'string') return this.end('STREAM_UNAVAILABLE');
    let transport;
    try { transport = this.collaboration.openPeerChannel(streamId, peer, 'initiator'); }
    catch { this.emit({ state: 'reconnecting' }); return; }
    const { relay, channel } = transport;
    this.channel = channel;
    relay.onError(error => this.end(error.code));
    channel.onFrame(frame => this.deliver(frame));
    channel.onPathChange(transportPath => {
      if (this.channel !== channel || this.received === 0n) return;
      const task = this.collaboration.getTask(this.taskId);
      this.emit({ state: 'streaming', streamId, dispatchId: String(task?.remoteDispatchId ?? ''),
        takenOver: task?.takenOver === true, transportPath, frames: [] });
    });
    channel.onAvailability(ready => {
      if (this.channel !== channel) return;
      if (ready) this.ack();
      else this.emit({ state: 'reconnecting' });
    });
    this.stopRelayAvailability = relay.onAvailability(ready => {
      if (this.channel === channel && ready && this.outgoing > 0n && channel.activePath !== 'hub-ws-relay') {
        // The Hub needs a fresh ACK on the replacement relay socket while direct stays active.
        this.ack(relay);
      }
    });
  }

  private bindPeer(peerId: string, terminalId: string) {
    if (this.channel || this.pending) return;
    const previous = this.peerView;
    const streamId = randomUUID().replaceAll('-', '');
    this.pending = this.collaboration.connectPeerTerminal(peerId, streamId).then(async channel => {
      if (!channel) { this.emit({ state: 'reconnecting' }); return; }
      if (this.closed || accountKey(this.collaboration.getStatus()) !== this.account) {
        await channel.close();
        return;
      }
      if (previous) await this.stopPeerView(previous);
      if (this.closed) { await channel.close(); return; }
      this.peerView = { streamId, terminalId };
      this.channel = channel;
      channel.onFrame(frame => this.deliver(frame));
      channel.onAvailability(ready => {
        if (!ready && this.channel === channel) {
          this.detach();
          this.emit({ state: 'reconnecting' });
        }
      });
      await this.collaboration.watchPeerTerminal(this.taskId, this.attemptId, terminalId, streamId, true);
    }).catch(() => {
      if (this.channel?.streamId === streamId) this.detach();
      if (!this.closed) this.emit({ state: 'reconnecting' });
    }).finally(() => { this.pending = undefined; });
  }

  private stopPeerView(view: { streamId: string; terminalId: string }) {
    return this.collaboration.watchPeerTerminal(this.taskId, this.attemptId, view.terminalId, view.streamId, false)
      .catch(() => undefined);
  }

  private deliver(frame: PeerDataFrame) {
    const body = Buffer.from(frame.payload);
    let next: RemoteTerminalFrame;
    if (frame.frameType === FrameType.SNAPSHOT || frame.frameType === FrameType.RESIZE) {
      const header = frame.frameType === FrameType.SNAPSHOT ? 5 : 4;
      if (body.length < header || (header === 4 && body.length !== 4)) return this.end('STREAM_PROTOCOL_ERROR');
      const cols = body.readUInt16BE(), rows = body.readUInt16BE(2);
      if (!cols || !rows || cols > 500 || rows > 500 || (header === 5 && body[4]! > 1)) {
        return this.end('STREAM_PROTOCOL_ERROR');
      }
      next = { kind: header === 5 ? 'snapshot' : 'resize', cols, rows,
        sequence: String(frame.sequence), data: body.subarray(header).toString('base64') };
    } else if (frame.frameType === FrameType.OUTPUT && this.received > 0n) {
      next = { kind: 'output', sequence: String(frame.sequence), data: body.toString('base64') };
    } else return this.end('STREAM_PROTOCOL_ERROR');
    this.received = frame.sequence;
    const task = this.collaboration.getTask(this.taskId);
    this.emit({ state: 'streaming', streamId: frame.streamId, dispatchId: String(task?.remoteDispatchId ?? ''),
      takenOver: task?.takenOver === true, transportPath: this.channel?.activePath, frames: [next] });
  }

  acknowledge(streamId: string, sequence: string) {
    if (this.channel?.streamId !== streamId || !/^\d{1,20}$/.test(sequence)) return;
    const cursor = BigInt(sequence);
    if (cursor > this.received || cursor <= this.applied) return;
    this.applied = cursor;
    this.ack();
  }

  private ack(channel: PeerDataChannel | undefined = this.channel) {
    if (!channel) return;
    void channel.send({ streamId: channel.streamId, frameType: FrameType.ACK_FLOW,
      sequence: ++this.outgoing, payload: flowPayload(this.applied) }).catch(() => {});
  }

  private end(code: string) {
    this.emit({ state: 'closed', code });
    void this.close();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.cleanup) stop();
    this.detach();
    await this.pending;
    const status = this.collaboration.getStatus();
    if (this.peerView && accountKey(status) === this.account) await this.stopPeerView(this.peerView);
    if (this.subscriptionId && status.connected && status.generation === this.generation &&
        accountKey(status) === this.account) {
      await this.collaboration.streamCommand('stream.unsubscribe', { subscriptionId: this.subscriptionId }).catch(() => {});
    }
  }
}
