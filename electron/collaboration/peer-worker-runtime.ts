import type { WorkerApprovalPayload, WorkerNativeQuestionPayload } from './worker-contract.js';
import type { WorkerTimelineSnapshot, WorkerTimelineTurn } from '../orchestration/worker-timeline.js';
import { peerTaskScope, type PeerControlState } from './peer-control-transport.js';
import type { HubEntity, PeerEnvelope } from './protocol.js';
import type { TransportPathKind } from './peer-data-channel.js';

export const PEER_TIMELINE_BYTES = 120 * 1024;

export type RuntimeKind = 'worker.timeline.sync' | 'worker.runtime.request' | 'worker.runtime.reply';
export type RuntimeReply =
  | { id: string; kind: 'approval'; allow: boolean }
  | { id: string; kind: 'question'; answers: Record<string, string[]> | null };

export interface RuntimeRequests {
  approvals: WorkerApprovalPayload[];
  questions: WorkerNativeQuestionPayload[];
}

export interface RemoteWorkerView extends RuntimeRequests {
  active?: boolean;
  timeline?: WorkerTimelineSnapshot;
  generation?: number;
  path: TransportPathKind;
  detail?: string;
}

export interface PeerWorkerRuntime extends RuntimeRequests {
  summary?: WorkerTimelineSnapshot;
  timeline?: WorkerTimelineSnapshot;
  sequence?: number;
  syncRequest?: { seq: number; afterSeq: number };
  replies?: RuntimeReply[];
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isRuntimeReply(value: unknown): value is RuntimeReply {
  if (!record(value) || typeof value.id !== 'string' || !value.id.length || value.id.length > 160) return false;
  if (value.kind === 'approval') return typeof value.allow === 'boolean';
  if (value.kind !== 'question') return false;
  if (value.answers === null) return true;
  return record(value.answers) && Object.entries(value.answers).length <= 32 &&
    Object.values(value.answers).every(row => Array.isArray(row) && row.length <= 16 &&
      row.every(answer => typeof answer === 'string' && answer.length <= 4096));
}

export function runtimeTarget(task: HubEntity, local: string, kind: RuntimeKind, payload: Record<string, unknown>) {
  if (task.transport !== 'peer' || task.status === 'released' || task.status === 'offered') return;
  const fromOrigin = kind === 'worker.runtime.reply' || kind === 'worker.timeline.sync' && payload.format === 'sync';
  const from = fromOrigin ? task.sourceDeviceId : task.targetDeviceId;
  const to = fromOrigin ? task.targetDeviceId : task.sourceDeviceId;
  return from === local && typeof to === 'string' && to !== local ? to : undefined;
}

function validTurn(value: unknown): value is WorkerTimelineTurn {
  return record(value) && typeof value.key === 'string' && typeof value.dispatchId === 'string' &&
    typeof value.prompt === 'string' && Number.isSafeInteger(value.generation) && typeof value.startedAt === 'number' &&
    ['running', 'completed', 'interrupted', 'failed'].includes(String(value.status)) && Array.isArray(value.items) &&
    value.items.every(item => record(item) && typeof item.id === 'string' && typeof item.kind === 'string');
}

export function applyPeerWorkerRuntime(draft: PeerControlState, envelope: PeerEnvelope): boolean {
  const { kind, payload } = envelope;
  if (!payload || (kind !== 'worker.timeline.sync' && kind !== 'worker.runtime.request' && kind !== 'worker.runtime.reply')) return false;
  const { taskId, attemptId } = payload;
  if (typeof taskId !== 'string' || typeof attemptId !== 'string' || envelope.scope !== peerTaskScope(taskId, attemptId)) return false;
  const task = draft.tasks[taskId];
  if (!task || task.attemptId !== attemptId || runtimeTarget(task, envelope.fromDeviceId, kind, payload) !== envelope.toDeviceId) return false;
  if (Buffer.byteLength(JSON.stringify(payload)) >= 128 * 1024) return false;
  const runtimes = draft.workerRuntime ??= {};
  const state = runtimes[taskId] ?? { approvals: [], questions: [] };
  if (kind === 'worker.runtime.request') {
    if (!Array.isArray(payload.approvals) || !Array.isArray(payload.questions) ||
        payload.approvals.length > 8 || payload.questions.length > 8 ||
        payload.approvals.some(row => !record(row) || row.status !== 'pending' || typeof row.approvalId !== 'string' ||
          typeof row.toolName !== 'string' || typeof row.createdAt !== 'string') ||
        payload.questions.some(row => !record(row) || row.status !== 'pending' || typeof row.requestId !== 'string' ||
          typeof row.createdAt !== 'string' || !Array.isArray(row.questions) ||
          row.questions.some(q => !record(q) || typeof q.id !== 'string' || typeof q.prompt !== 'string' ||
            typeof q.header !== 'string' || !Array.isArray(q.options) ||
            q.options.some(option => !record(option) || typeof option.label !== 'string' || typeof option.description !== 'string')))) return false;
    // Expiry is measured on receipt. Never compare clocks across devices.
    const createdAt = new Date().toISOString();
    state.approvals = payload.approvals.map(row => ({ ...row, createdAt }));
    state.questions = payload.questions.map(row => ({ ...row, createdAt }));
  } else if (kind === 'worker.runtime.reply') {
    const reply = payload.reply;
    if (!isRuntimeReply(reply) || task.releaseRequested || task.stopRequested) return false;
    state.replies = [...(state.replies ?? []).filter(row => row.id !== reply.id), reply].slice(-32);
  } else if (payload.format === 'sync') {
    if (!Number.isSafeInteger(payload.afterSeq) || Number(payload.afterSeq) < 0) return false;
    state.syncRequest = { seq: envelope.seq, afterSeq: Number(payload.afterSeq) };
  } else {
    const header = payload.header;
    if (!record(header) || typeof header.workerHandle !== 'string' || typeof header.cliId !== 'string' ||
        typeof header.alive !== 'boolean' || !Number.isSafeInteger(header.seq) ||
        !Array.isArray(payload.turns) || !payload.turns.every(validTurn)) return false;
    let turns = payload.turns as WorkerTimelineTurn[];
    if (payload.format === 'patch') {
      const prior = state.timeline;
      const order = payload.keys;
      if (!prior || state.sequence !== payload.afterSeq || prior.workerHandle !== header.workerHandle ||
          !Array.isArray(order) || !order.every(key => typeof key === 'string')) return false;
      const combined = new Map([...prior.turns, ...turns].map(turn => [turn.key, turn]));
      if (order.some(key => !combined.has(key))) return false;
      turns = order.map(key => combined.get(key)!);
    } else if (payload.format !== 'snapshot') return false;
    if (Buffer.byteLength(JSON.stringify(turns)) > PEER_TIMELINE_BYTES + 1024) return false;
    const snapshot = { ...header, turns } as unknown as WorkerTimelineSnapshot;
    if (payload.summary === true) {
      state.summary = snapshot;
      runtimes[taskId] = state;
      return true;
    }
    delete state.summary;
    state.timeline = snapshot;
    state.sequence = envelope.seq;
  }
  runtimes[taskId] = state;
  return true;
}

export function visibleTimeline(runtime?: PeerWorkerRuntime) {
  const full = runtime?.timeline;
  const summary = runtime?.summary;
  if (!summary) return full;
  if (!full) return summary;
  const turn = summary.turns.at(-1);
  if (!turn || summary.seq <= full.seq) return full;
  const prior = full.turns.at(-1);
  if (prior?.key !== turn.key) return { ...summary, turns: [...full.turns, turn] };
  const items = new Map(prior.items.map(item => [item.id, item]));
  for (const item of turn.items) {
    const old = items.get(item.id);
    if (old?.kind === 'message' && item.kind === 'message' && !item.text.startsWith(old.text)) {
      items.set(item.id, { ...item, text: old.text + '\n…\n' + item.text });
    } else items.set(item.id, item);
  }
  return { ...summary, turns: [...full.turns.slice(0, -1), { ...prior, items: [...items.values()], itemsTrimmed: true }] };
}
