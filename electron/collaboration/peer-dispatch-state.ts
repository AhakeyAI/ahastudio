import { createHash, randomUUID } from 'node:crypto';
import { HubHttpError } from './connection.js';
import type { LocalDevice } from './state.js';
import { peerTaskScope, skipPeerControl, type Enqueue, type PeerCapabilities, type PeerControlState, type PeerControlTransport } from './peer-control-transport.js';
import { assertHubCommand, commandContent, isSupplementCommand, type HubCommand, type HubEntity, type PeerEnvelope } from './protocol.js';

type DispatchCommand = { command: HubCommand; taskId: string; attemptId: string; at: number; acceptedSnapshot?: string };
const terminal = new Set(['stopped', 'released', 'failed', 'rejected']);
export const occupiesPeerSlot = (row: HubEntity) => !terminal.has(String(row.status)) && !(row.status === 'offered' && row.stopRequested);
const scopeFor = (task: DispatchCommand) => peerTaskScope(task.taskId, task.attemptId);
const kindFor = (command: HubCommand) => {
  switch (command.action) {
    case 'dispatch.create': return 'dispatch.offer';
    case 'task.receipt': return 'dispatch.receipt';
    case 'dispatch.cancel': case 'task.control': return 'dispatch.control';
    case 'task.event': return command.payload.dispatchMessage ? 'dispatch.message' : 'dispatch.state';
    case 'approval.request': case 'approval.decide': case 'approval.observed': return 'dispatch.approval';
    default: return undefined;
  }
};

export function peerSupplement(envelope: PeerEnvelope): DispatchCommand | undefined {
  if (envelope.kind !== 'dispatch.control') return;
  const payload = envelope.payload as Partial<DispatchCommand> | undefined;
  if (payload?.command && isSupplementCommand(payload.command)) {
    return payload as DispatchCommand;
  }
}

export function discardProjectSupplements(device: LocalDevice, projectId: string) {
  const peer = device.peerControl;
  if (!peer) return;
  peer.peerOutbox = peer.peerOutbox.map(envelope => {
    const supplement = peerSupplement(envelope);
    if (!supplement && envelope.kind !== 'dispatch.offer' && envelope.kind !== 'worker.runtime.reply') return envelope;
    const task = peer.tasks[String(envelope.payload?.taskId)];
    if (envelope.fromDeviceId !== device.deviceId || task?.projectId !== projectId ||
        task.attemptId !== envelope.payload?.attemptId) return envelope;
    if (envelope.kind === 'dispatch.offer') task.stopRequested = true;
    if (supplement && Array.isArray(task.pendingFollowups)) {
      task.pendingFollowups = task.pendingFollowups.filter(row => row.delivered || row.id !== supplement.command.requestId);
    }
    return skipPeerControl(envelope);
  });
}

function reject(code: string, status = 409): never { throw new HubHttpError(status, code); }
function digest(command: HubCommand) {
  return createHash('sha256').update(commandContent(command)).digest('hex');
}

export function peerTaskSlots(tasks: Iterable<HubEntity>, targetDeviceId: string) {
  return Array.from(tasks).filter(row => row.targetDeviceId === targetDeviceId && occupiesPeerSlot(row)).length;
}

function entityFor(draft: PeerControlState, command: HubCommand) {
  const p = command.payload;
  if (command.action === 'dispatch.cancel') {
    return Object.values(draft.tasks).find(task => task.requestId === p.requestId);
  }
  if (typeof p.taskId === 'string') return draft.tasks[p.taskId];
  const approval = typeof p.approvalId === 'string' && draft.approvals[p.approvalId];
  return approval ? draft.tasks[String(approval.taskId)] : undefined;
}

export function getPeerDispatch(data: PeerControlState | undefined, command: HubCommand) {
  return data && kindFor(command) ? entityFor(data, command) : undefined;
}

function snapshotProof(task: HubEntity) {
  const oid = Array.isArray(task.snapshots) && task.snapshots.at(-1)?.snapshotOid;
  if (oid && task.snapshotReceiptId && Number.isSafeInteger(task.snapshotRound)) {
    return JSON.stringify([task.id, task.attemptId, task.snapshotRound, task.snapshotReceiptId, oid]);
  }
}

export function queuePeerDispatch(transport: PeerControlTransport, command: HubCommand, authorize?: (task: HubEntity) => void) {
  const kind = kindFor(command);
  if (!kind) throw new Error('无效的跨设备任务操作');
  return transport.transaction((draft, ctx, enqueue) => {
    const key = JSON.stringify([ctx.deviceId, command.requestId]);
    const prior = draft.commands[key];
    if (prior) {
      if (prior.digest !== digest(command)) reject('REQUEST_ID_CONTENT_CONFLICT');
      return draft.approvals[prior.entityId] ?? draft.tasks[prior.entityId]!;
    }
    const task = entityFor(draft, command);
    if (command.action !== 'dispatch.create' && !task) reject('TASK_NOT_FOUND', 404);
    if (task) authorize?.(task);
    const target = task ? String(task.sourceDeviceId === ctx.deviceId ? task.targetDeviceId : task.sourceDeviceId) :
      String(command.payload.targetDeviceId);
    const input: DispatchCommand = { command, taskId: task?.id ?? randomUUID(),
      attemptId: task ? String(task.attemptId) : randomUUID(), at: Date.now() };
    if (task && command.action === 'task.control' && command.payload.operation === 'release') {
      input.acceptedSnapshot = snapshotProof(task);
    }
    const result = apply(draft, input, ctx.deviceId, target);
    enqueue(target, scopeFor(input), kind, input);
    return result;
  });
}

export function pendingDelivery(task: HubEntity | undefined): string | undefined {
  if (task?.transport !== 'peer' || task.status !== 'running' || task.stopRequested || task.releaseRequested) return;
  const failure = task.deliveryError as { code?: string; attempts?: number; lastAttemptAt?: number } | undefined;
  if (failure?.code !== 'RESULT_DELIVERY_FAILED' && failure?.code !== 'RESULT_NEEDS_DIRECT') return;
  return JSON.stringify([task.projectId, task.bindingRevision, task.deliveryReceiptId, failure.lastAttemptAt, failure.attempts]);
}

export function applyPeerDispatch(draft: PeerControlState, envelope: PeerEnvelope, enqueue: Enqueue): boolean {
  if (!envelope.payload) return false;
  // Only a fresh first envelope reaches this handler. Persist rejection with the cursor so a
  // delayed original offer cannot start a worker, even if the receiver restarts before sending.
  if (envelope.kind === 'dispatch.offer' && envelope.seq === 1 && !Object.keys(envelope.payload).length) {
    const [prefix, taskId, attemptId, extra] = envelope.scope.split(':');
    if (prefix !== 'task' || !taskId || !attemptId || extra !== undefined || draft.tasks[taskId]) return false;
    const command: HubCommand = { protocol: 2, action: 'task.event', requestId: randomUUID(),
      payload: { taskId, attemptId, status: 'rejected' } };
    try { assertHubCommand(command); } catch { return false; }
    enqueue(envelope.fromDeviceId, envelope.scope, 'dispatch.state', { taskId, attemptId, command, at: Date.now() });
    return true;
  }
  if (envelope.kind === 'device.capabilities') {
    const p = envelope.payload as Partial<PeerCapabilities>;
    if (envelope.scope !== 'device' || typeof p.acceptingTasks !== 'boolean' ||
        !Number.isSafeInteger(p.maxSlots) || p.maxSlots! < 1 || p.maxSlots! > 64 ||
        !Number.isSafeInteger(p.availableSlots) || p.availableSlots! < 0 || p.availableSlots! > p.maxSlots!) return false;
    draft.capabilities[envelope.fromDeviceId] = { acceptingTasks: p.acceptingTasks,
      availableSlots: p.availableSlots!, maxSlots: p.maxSlots!, headlessWorkers: p.headlessWorkers === true,
      localToolsOnly: p.localToolsOnly === true,
      workstreamWorker: p.workstreamWorker === true, resultRetry: p.resultRetry === true };
    return true;
  }
  // Host control only. A retry belongs to exactly one failed settlement, never the next turn.
  if (envelope.kind === 'dispatch.control' && envelope.payload.resultRetry !== undefined) {
    const { taskId, attemptId, resultRetry } = envelope.payload;
    if (typeof taskId !== 'string' || typeof attemptId !== 'string' || typeof resultRetry !== 'string' ||
        envelope.scope !== peerTaskScope(taskId, attemptId)) return false;
    const task = draft.tasks[taskId];
    if (!task || task.sourceDeviceId !== envelope.fromDeviceId || task.targetDeviceId !== envelope.toDeviceId ||
        task.attemptId !== attemptId || pendingDelivery(task) !== resultRetry || task.retryRequested) return false;
    task.retryRequested = true;
    return true;
  }
  if (envelope.kind === 'dispatch.control' && envelope.payload.terminalWatch === true) {
    const { taskId, attemptId, terminalId, streamId, enabled } = envelope.payload;
    if (typeof taskId !== 'string' || typeof attemptId !== 'string' || typeof terminalId !== 'string' ||
        typeof streamId !== 'string' || !/^[0-9a-f]{32}$/.test(streamId) || typeof enabled !== 'boolean' ||
        envelope.scope !== peerTaskScope(taskId, attemptId)) return false;
    const task = draft.tasks[taskId];
    if (!task || task.sourceDeviceId !== envelope.fromDeviceId || task.targetDeviceId !== envelope.toDeviceId ||
        task.attemptId !== attemptId || task.dispatchTerminalId !== terminalId) return false;
    const watches = draft.terminalWatches ??= {};
    if (!enabled) {
      delete watches[streamId];
      return true;
    }
    if (!occupiesPeerSlot(task) || task.stopRequested || task.releaseRequested ||
        Object.values(watches).filter(item => item.taskId === taskId).length >= 4) return false;
    watches[streamId] = { taskId, attemptId, terminalId, streamId, peerDeviceId: envelope.fromDeviceId };
    return true;
  }
  const input = envelope.payload as Partial<DispatchCommand>;
  if (typeof input.taskId !== 'string' || typeof input.attemptId !== 'string' ||
      !Number.isSafeInteger(input.at) || envelope.scope !== scopeFor(input as DispatchCommand)) return false;
  try { assertHubCommand(input.command); } catch { return false; }
  if (kindFor(input.command) !== envelope.kind) return false;
  try {
    apply(draft, input as DispatchCommand, envelope.fromDeviceId, envelope.toDeviceId);
    return true;
  } catch (error) {
    if (!(error instanceof HubHttpError)) throw error;
    // Opposite directions can cross (for example stop and running); retain the local authority.
    return false;
  }
}

function apply(draft: PeerControlState, input: DispatchCommand, actor: string, peer: string): HubEntity {
  const { command, taskId, attemptId, at } = input;
  const { action, payload: p } = command;
  const key = JSON.stringify([actor, command.requestId]);
  const fingerprint = digest(command);
  const previous = draft.commands[key];
  if (previous) {
    if (previous.digest !== fingerprint) reject('REQUEST_ID_CONTENT_CONFLICT');
    return draft.approvals[previous.entityId] ?? draft.tasks[previous.entityId]!;
  }
  let result: HubEntity;
  if (action === 'dispatch.create') {
    if (draft.tasks[taskId] || p.targetDeviceId !== peer || actor === peer) reject('DISPATCH_ID_CONFLICT', 403);
    result = { ...p, id: taskId, revision: 1, requestId: command.requestId, sourceDeviceId: actor,
      targetDeviceId: peer, attemptId, status: 'offered', transport: 'peer', resource: 'repository',
      createdAt: at, output: [], pendingFollowups: [], dispatchMessages: [], snapshots: [] };
    draft.tasks[taskId] = result;
  } else {
    const task = draft.tasks[taskId];
    if (!task || task.attemptId !== attemptId || entityFor(draft, command)?.id !== taskId ||
        (action === 'task.control' && p.attemptId !== attemptId)) reject('OBSOLETE_ATTEMPT');
    const origin = task.sourceDeviceId === actor && task.targetDeviceId === peer;
    const executor = task.targetDeviceId === actor && task.sourceDeviceId === peer;
    const originOnly = ['task.control', 'approval.decide', 'dispatch.cancel'].includes(action);
    if (originOnly ? !origin : !executor) reject('DISPATCH_FORBIDDEN', 403);
    if (action.startsWith('approval.')) {
      result = approval(draft, task, action, p, at);
      draft.approvals[result.id] = result;
    } else {
      if (task.status === 'released') return task;
      result = { ...task, revision: task.revision + 1 };
      if (action === 'dispatch.cancel' || action === 'task.control') {
        control(result, command);
        if (p.operation === 'release') {
          result.snapshotAccepted = !!input.acceptedSnapshot && input.acceptedSnapshot === snapshotProof(task);
        }
      }
      else if (action === 'task.receipt') {
        if (task.status !== 'offered') reject('DISPATCH_NOT_OFFERED');
        Object.assign(result, { status: 'received', receivedAt: at, bindingRevision: p.bindingRevision });
      } else event(result, p, at, command.requestId);
      draft.tasks[taskId] = result;
      if (result.stopRequested || result.releaseRequested || terminal.has(String(result.status))) {
        for (const [id, item] of Object.entries(draft.terminalWatches ?? {})) {
          if (item.taskId === taskId) delete draft.terminalWatches![id];
        }
      }
    }
  }
  draft.commands[key] = { digest: fingerprint, entityId: result.id };
  return result;
}

function control(task: HubEntity, { action, requestId, payload: p }: HubCommand): void {
  const op = action === 'dispatch.cancel' ? 'stop' : p.operation;
  if (op === 'stop') {
    task.stopRequested = true;
    task.stopReason ??= 'requested';
    return;
  }
  if (op === 'release') {
    if (!task.receivedAt) reject('DISPATCH_NOT_RECEIVED');
    task.releaseRequested = true;
    return;
  }
  if (op !== 'supplement') reject('DISPATCH_CONTROL_UNSUPPORTED', 400);
  if (!['running', 'snapshot-ready'].includes(String(task.status)) || task.stopRequested || task.releaseRequested) {
    reject('DISPATCH_STOPPING');
  }
  if (task.takenOver) reject('CONTROL_TAKEN_OVER');
  if ((p.controlEpoch ?? 0) !== (task.controlEpoch ?? 0)) reject('CONTROL_EPOCH_OBSOLETE');
  const messages = task.dispatchMessages as Record<string, unknown>[];
  if (p.replyTo && !messages.some(msg => msg.id === p.replyTo && msg.kind === 'question' &&
      msg.attemptId === task.attemptId)) reject('QUESTION_NOT_FOUND');
  task.pendingFollowups = [...(task.pendingFollowups as unknown[]), {
    id: requestId, text: p.text, delivered: false, replyTo: p.replyTo,
    reworkAttemptId: task.attemptId, controlEpoch: p.controlEpoch ?? 0,
  }];
}

function event(task: HubEntity, p: Record<string, unknown>, at: number, requestId: string): void {
  const status = String(p.status);
  const followups = task.pendingFollowups as Array<Record<string, unknown>>;
  const delivered = p.deliveredFollowupIds as string[] | undefined;
  if (!['running', 'reconcile', 'stopped', 'stop-unconfirmed', 'released', 'snapshot-ready', 'failed', 'rejected'].includes(status)) {
    reject('DISPATCH_STATUS_UNSUPPORTED', 400);
  }
  if (terminal.has(String(task.status)) && status !== 'released') reject('DISPATCH_SETTLED');
  if (status === 'rejected' ? task.status !== 'offered' :
      !task.receivedAt && !(status === 'stopped' && task.stopRequested)) reject('DISPATCH_NOT_OFFERED');
  if (['failed', 'stopped', 'released'].includes(status) && p.exitConfirmed !== true) reject('EXIT_UNCONFIRMED');
  if (status === 'released' && !task.releaseRequested) reject('RELEASE_NOT_REQUESTED');
  if ((task.stopRequested || task.releaseRequested) && ['running', 'snapshot-ready', 'reconcile'].includes(status)) {
    reject('DISPATCH_STOPPING');
  }
  if (p.previousRemoteDispatchId && (p.previousRemoteDispatchId !== task.remoteDispatchId || !delivered?.length) ||
      p.remoteDispatchId && task.remoteDispatchId && p.remoteDispatchId !== task.remoteDispatchId &&
      !p.previousRemoteDispatchId) reject('REMOTE_DISPATCH_ID_CONFLICT');
  if (status === 'running' && task.status === 'snapshot-ready' && !delivered?.length) reject('SUPPLEMENT_REQUIRED');
  if (delivered) {
    if (status !== 'running' || !delivered.every(id => followups.some(row =>
      row.id === id && row.reworkAttemptId === task.attemptId))) reject('FOLLOWUP_NOT_PENDING');
    task.pendingFollowups = followups.map(row => delivered.includes(String(row.id)) ? { ...row, delivered: true } : row);
  }
  if (p.dispatchControl) {
    const next = p.dispatchControl as Record<string, unknown>;
    if (task.status !== 'running' || next.dispatchId !== task.remoteDispatchId ||
        next.bindingRevision !== task.bindingRevision || Number(next.controlEpoch) <= Number(task.controlEpoch ?? 0)) {
      reject('CONTROL_EPOCH_OBSOLETE');
    }
    task.controlEpoch = next.controlEpoch;
    task.takenOver = next.takenOver;
  }
  if (p.dispatchTerminalId) {
    if (status !== 'running' || p.remoteDispatchId !== task.remoteDispatchId ||
        (task.dispatchTerminalId && p.dispatchTerminalId !== task.dispatchTerminalId)) reject('STALE_STREAM_BINDING');
    task.dispatchTerminalId = p.dispatchTerminalId;
  }
  if (p.dispatchMessage) {
    const message = p.dispatchMessage as Record<string, unknown>;
    if (p.remoteDispatchId !== task.remoteDispatchId) reject('REMOTE_DISPATCH_ID_CONFLICT');
    const messages = task.dispatchMessages as Record<string, unknown>[];
    if (!messages.some(row => row.id === message.id)) {
      task.dispatchMessages = [...messages, { ...message, attemptId: task.attemptId, dispatchId: task.remoteDispatchId,
        createdAt: at }].slice(-128);
    }
  }
  if (status === 'snapshot-ready') {
    if (p.baseCommit !== task.baseCommit || !['running', 'snapshot-ready'].includes(String(task.status))) reject('SNAPSHOT_NOT_READY');
    const snapshots = task.snapshots as Record<string, unknown>[];
    // Keep the most recent settlement last even when a turn restores an older tree.
    task.snapshots = [...snapshots.filter(row => row.snapshotOid !== p.snapshotOid),
      { attemptId: task.attemptId, snapshotOid: p.snapshotOid, baseCommit: p.baseCommit, branch: p.branch }].slice(-32);
    delete task.snapshotAccepted;
    task.snapshotReceiptId = requestId;
    task.snapshotRound = followups.filter(row => row.delivered).length;
    delete task.deliveryError;
  }
  if (status === 'stopped' && !task.stopRequested) {
    task.stopReason = task.status === 'stop-unconfirmed' ? 'executor-stopped' : 'authorization-revoked';
  }
  if (p.exitConfirmed === true) task.exitConfirmed = true;
  if (status === 'released') {
    task.releasedAt = at;
    if (Array.isArray(p.residualBranches)) task.residualBranches = p.residualBranches;
  }
  if (p.remoteDispatchId) task.remoteDispatchId = p.remoteDispatchId;
  if ('dispatchInputPrompt' in p) task.dispatchInputPrompt = p.dispatchInputPrompt;
  if (p.dispatchFailure) task.dispatchFailure = p.dispatchFailure;
  if (p.deliveryError || status !== 'running') delete task.retryRequested;
  if (p.deliveryError) {
    task.deliveryError = p.deliveryError;
    task.deliveryReceiptId = requestId;
  }
  if (p.output) task.output = [...(task.output as unknown[]), p.output].slice(-16);
  task.status = status;
}

function approval(draft: PeerControlState, task: HubEntity, action: string, p: Record<string, unknown>, at: number): HubEntity {
  const id = String(p.approvalId);
  const prior = draft.approvals[id];
  const valid = task.status === 'running' && !task.takenOver && !task.stopRequested && !task.releaseRequested;
  if (action === 'approval.request') {
    if (!valid || p.dispatchId !== task.remoteDispatchId || p.bindingRevision !== task.bindingRevision ||
        p.controlEpoch !== (task.controlEpoch ?? 0) || Number(p.deadlineAt) <= at ||
        Number(p.deadlineAt) - at > 100_000 || prior) reject('APPROVAL_STALE');
    return { ...p, id, revision: 1, sourceDeviceId: task.sourceDeviceId, targetDeviceId: task.targetDeviceId };
  }
  if (!prior) reject('APPROVAL_STALE');
  if (action === 'approval.observed') {
    return { ...prior, revision: prior.revision + 1, effectiveDecision: p.decision, invalidated: true };
  }
  if (!valid || prior.decision || prior.invalidated || at >= Number(prior.deadlineAt) ||
      prior.dispatchId !== task.remoteDispatchId || prior.controlEpoch !== (task.controlEpoch ?? 0) ||
      prior.bindingRevision !== task.bindingRevision) reject('APPROVAL_STALE');
  return { ...prior, revision: prior.revision + 1, decision: p.decision };
}
