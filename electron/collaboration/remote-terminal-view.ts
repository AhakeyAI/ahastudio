import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { HubEntity } from './protocol.js';
import { HubHttpError } from './connection.js';
import type { CollaborationService, CollaborationStatus } from './service.js';
import type { OrchestrationDispatchLocationFields } from '../orchestration/dispatch-location-types.js';

const cursor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const pageSchema = z.object({
  dispatchId: z.string().min(1).max(80),
  takenOver: z.boolean(),
  frames: z.array(z.object({
    offset: cursor, sequence: cursor, afterSequence: cursor.nullable(),
    kind: z.enum(['snapshot', 'output']),
    data: z.string().max(700_000).base64(),
  })).max(64),
});

type StreamPage = z.infer<typeof pageSchema>;
export type RemoteTerminalPage =
  | (StreamPage & { state: 'waiting' | 'streaming' })
  | { state: 'reconnecting' }
  | { state: 'closed'; code: string };

interface Route {
  taskId: string;
  attemptId: string;
  terminalId: string;
  subscriptionId: string;
}

function accountKey(status: CollaborationStatus): string {
  return JSON.stringify([status.account?.hubUrl, status.account?.ownerId, status.deviceId]);
}

/** Reads a single A-side proxy for one account and one attempt. */
export class RemoteTerminalViewer {
  private readonly taskId: string;
  private readonly attemptId: string;
  private readonly account: string;
  private readonly signal = new AbortController();
  private route?: Route;
  private generation?: number;
  private subscribed = false;
  private offset = 0;
  private sequence: number | null = null;
  private pending?: Promise<RemoteTerminalPage>;
  private closed?: string;

  constructor(private readonly collaboration: CollaborationService, proxy: OrchestrationDispatchLocationFields) {
    if (proxy.executionLocation !== 'remote' || !proxy.hubTaskId || !proxy.attemptId) {
      throw new Error('远端任务尚无可查看的执行。');
    }
    this.taskId = proxy.hubTaskId;
    this.attemptId = proxy.attemptId;
    this.account = accountKey(collaboration.getStatus());
  }

  read(): Promise<RemoteTerminalPage> {
    if (!this.pending) this.pending = this.readPage().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async readPage(): Promise<RemoteTerminalPage> {
    if (this.closed) return { state: 'closed', code: this.closed };
    const status = this.collaboration.getStatus();
    if (accountKey(status) !== this.account) return this.end('AUTH_INVALID');
    if (!status.connected || status.generation === undefined) return { state: 'reconnecting' };
    const task = this.collaboration.getTask(this.taskId);
    if (!task) return this.end('STREAM_UNAVAILABLE');
    if (task.sourceDeviceId !== status.deviceId) return this.end('STREAM_FORBIDDEN');
    if (task.attemptId !== this.attemptId) return this.end('STALE_STREAM_BINDING');
    if (typeof task.dispatchTerminalId !== 'string') {
      if (task.stopReason === 'authorization-revoked') return this.end('STREAM_REVOKED');
      if (task.releaseRequested || task.exitConfirmed ||
          ['stopped', 'released', 'failed', 'rejected'].includes(String(task.status))) return this.end('STREAM_CLOSED');
      return this.waiting(task);
    }
    if (!this.route || this.generation !== status.generation) {
      this.route = { taskId: this.taskId, attemptId: this.attemptId, terminalId: task.dispatchTerminalId,
        subscriptionId: randomUUID().replaceAll('-', '') };
      this.generation = status.generation;
      this.offset = 0;
      this.subscribed = false;
    }
    try {
      if (!this.subscribed) {
        await this.collaboration.dispatchStream({
          operation: 'subscribe', ...this.route, afterSequence: this.sequence,
        }, this.signal.signal);
        this.subscribed = true;
      }
      const raw = await this.collaboration.dispatchStream({
        operation: 'read', ...this.route, offset: this.offset,
      }, this.signal.signal);
      const result = pageSchema.safeParse(raw);
      if (!result.success) return this.end('STREAM_PROTOCOL_ERROR');
      const { frames } = result.data;
      let offset = this.offset;
      let sequence = this.sequence;
      for (const frame of frames) {
        if (frame.offset !== offset + 1 ||
            (frame.kind === 'snapshot' ? frame.afterSequence !== null :
              sequence === null || frame.afterSequence !== sequence || frame.sequence <= sequence)) {
          return this.end('STREAM_PROTOCOL_ERROR');
        }
        offset = frame.offset;
        sequence = frame.sequence;
      }
      this.offset = offset;
      this.sequence = sequence;
      return { ...result.data, state: sequence === null ? 'waiting' : 'streaming' };
    } catch (error) {
      if (this.closed) return { state: 'closed', code: this.closed };
      if (error instanceof HubHttpError) {
        const { code, status: httpStatus } = error;
        if (code === 'SUBSCRIPTION_CLOSED' || code === 'STREAM_CURSOR_INVALID') {
          await this.dropRoute();
          if (code === 'STREAM_CURSOR_INVALID') this.sequence = null;
        } else if (code === 'STREAM_UNAVAILABLE') {
          return this.waiting(task);
        } else if (httpStatus >= 400 && httpStatus < 500 &&
            httpStatus !== 408 && httpStatus !== 429 && code !== 'CONNECTION_GENERATION_CHANGED') {
          return this.end(code ?? 'STREAM_UNAVAILABLE');
        }
      }
      return { state: 'reconnecting' };
    }
  }

  private waiting(task: HubEntity): RemoteTerminalPage {
    return { state: 'waiting', frames: [], dispatchId: String(task.remoteDispatchId ?? ''), takenOver: task.takenOver === true };
  }

  private end(code: string): RemoteTerminalPage {
    this.closed = code;
    void this.close();
    return { state: 'closed', code };
  }

  private async dropRoute(): Promise<void> {
    const route = this.route;
    this.route = undefined;
    const status = this.collaboration.getStatus();
    if (route && status.connected && status.generation === this.generation && this.account === accountKey(status)) {
      await this.collaboration.dispatchStream({
        operation: 'close', ...route,
      }, AbortSignal.timeout(1000)).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.closed ??= 'SUBSCRIPTION_CLOSED';
    this.signal.abort();
    await this.dropRoute();
  }
}
