import { occupiesPeerSlot, pendingDelivery } from './peer-dispatch-state.js';
import type { CollaborationService } from './service.js';
import type { HubEntity } from './protocol.js';
import { safePublicationError } from './repository-creation.js';
import type { RemoteSwarmDispatch } from './remote-swarm-dispatch.js';

const ended = new Set(['stopped', 'released', 'failed', 'rejected']);

export function outgoingTask(service: CollaborationService, taskId: string): HubEntity | undefined {
  const deviceId = service.getStatus().deviceId;
  const task = service.getTask(taskId);
  return deviceId && task?.sourceDeviceId === deviceId && typeof task.targetDeviceId === 'string' &&
    service.ownsDispatch?.(task) !== false ? task : undefined;
}

export function canStopOutgoingTask(task: HubEntity): boolean {
  return typeof task.attemptId === 'string' && (task.receivedAt != null || task.status === 'offered') && task.exitConfirmed !== true &&
    !task.stopRequested && !task.releaseRequested && !['stopped', 'released', 'failed', 'rejected'].includes(String(task.status));
}

export function canReleaseOutgoingTask(task: HubEntity): boolean {
  return typeof task.attemptId === 'string' && task.receivedAt != null && task.exitConfirmed === true &&
    ['stopped', 'failed'].includes(String(task.status)) && !task.releaseRequested &&
    (!task.deliveryError || (task.status === 'stopped' && (task.deliveryError as { code?: string }).code === 'RESULT_RETAINED'));
}

export function assertOutgoingSupplement(service: CollaborationService, task: HubEntity): void {
  service.assertRemotePermission?.(task.requestId);
  if (task.deliveryError) throw new Error('请先完成上一轮成果回传。');
  if (!service.configuration.getProjectGrant(String(task.projectId))?.authorized) {
    throw new Error('共享项目授权已撤销，无法追问远端任务。');
  }
  if ((task.transport === 'peer' || task.taskContext) &&
      (task.agentId !== 'codex' || !service.supportsWorkstreamWorker(String(task.targetDeviceId)))) {
    throw new Error('无法确认对端的外发工具隔离。请升级执行设备并重新派发，仍可停止或保全旧任务。');
  }
  if (!['running', 'snapshot-ready'].includes(String(task.status)) || task.stopRequested || task.releaseRequested || task.takenOver) {
    throw new Error('远端任务当前不可接收追问。');
  }
}

export async function controlOutgoingTask(service: CollaborationService, taskId: string,
  operation: 'stop' | 'release' | 'supplement', requestId?: string, text?: string, expectedAttempt?: string,
) {
  const task = outgoingTask(service, taskId);
  if (!task || typeof task.attemptId !== 'string' || (expectedAttempt !== undefined && task.attemptId !== expectedAttempt)) {
    throw new Error('找不到此远端任务或任务尝试已变化。');
  }
  if (operation === 'supplement') assertOutgoingSupplement(service, task);
  if (operation === 'stop' && !canStopOutgoingTask(task)) throw new Error('远端任务当前无法请求停止。');
  if (operation === 'release' && !canReleaseOutgoingTask(task)) throw new Error('远端任务尚未确认进程退出或已请求释放。');
  await service.send('task.control', { taskId: task.id, attemptId: task.attemptId, operation,
    ...(operation === 'supplement' ? { text, controlEpoch: Number(task.controlEpoch ?? 0) } : {}) }, requestId);
}

export function outgoingLocation(service: CollaborationService, taskId: string) {
  const task = outgoingTask(service, taskId);
  if (!task || typeof task.attemptId !== 'string') return;
  return {
    executionLocation: 'remote' as const, hubTaskId: task.id, attemptId: task.attemptId,
    targetDeviceId: String(task.targetDeviceId),
    remoteDispatchId: typeof task.remoteDispatchId === 'string' ? task.remoteDispatchId : undefined,
  };
}

export function outgoingError(task: HubEntity | undefined, field: 'dispatchFailure' | 'deliveryError'): string | undefined {
  const message = (task?.[field] as { message?: unknown } | undefined)?.message;
  return typeof message === 'string' ? safePublicationError(message) || undefined : undefined;
}

export function receivedTaskState(task: HubEntity) {
  const occupied = occupiesPeerSlot(task);
  const releaseRequested = task.status !== 'released' && !!task.releaseRequested && !!task.exitConfirmed;
  const protectedResult = task.status !== 'released' && !!task.deliveryError;
  return { occupied, releaseRequested, protectedResult };
}

export function listOutgoingTasks(service: CollaborationService, importStatus?: RemoteSwarmDispatch['importStatus']) {
  if (service.getStatus().connected === false) return [];
  return (service.getSnapshot()?.entities.task ?? []).flatMap(row => {
    const task = outgoingTask(service, row.id);
    if (!task || typeof task.projectId !== 'string' ||
        (!task.remoteDispatchId && !['offered', 'received', 'reconcile', 'stop-unconfirmed', 'stopped', 'failed', 'rejected', 'released'].includes(String(task.status)))) return [];
    const grant = service.configuration.getProjectGrant(task.projectId);
    if (!grant) return [];
    const revoked = !grant.authorized;
    const source = service.getDispatchSource?.(task.requestId);
    const deviceId = String(task.targetDeviceId);
    const result = !revoked && ['snapshot-ready', 'stopped'].includes(String(task.status)) ? importStatus?.(task.id) : undefined;
    const code = (task.deliveryError as { code?: string })?.code;
    const pending = pendingDelivery(task);
    const path = service.getPeerPath?.(deviceId);
    const device = service.getSnapshot()?.entities.device?.find(row => row.id === deviceId);
    const offline = !ended.has(String(task.status)) && path === 'hub-ws-relay' && device?.online === false;
    const runtime = !revoked && task.status === 'running' ? service.getPeerWorkerRuntime?.(task.id) : undefined;
    const cutoff = Date.now() - 90_000;
    const attention = runtime?.approvals?.some(row => Date.parse(row.createdAt) > cutoff) ? 'approval' as const :
      runtime?.questions?.some(row => Date.parse(row.createdAt) > cutoff) ? 'question' as const : undefined;
    const canRequest = pending && !offline && service.supportsResultRetry?.(deviceId) &&
      (code !== 'RESULT_NEEDS_DIRECT' || service.getPeerPath(deviceId) !== 'hub-ws-relay');
    const latest = (task.snapshots as { snapshotOid: string }[] | undefined)?.at(-1);
    const recovery = revoked || task.releaseRequested ? undefined :
      canRequest ? { token: pending, label: '请求重传' } :
      result?.status === 'failed' && latest && ['snapshot-ready', 'stopped'].includes(String(task.status))
        ? { token: JSON.stringify([task.attemptId, latest.snapshotOid]), label: '重试本机导入' } : undefined;
    return [{
      dispatchId: task.id, taskId: task.id, deviceId, name: service.getDeviceMetricsName(deviceId) ?? '远端设备',
      title: String(task.taskTitle ?? task.agentId ?? '远端 Worker'), projectRoot: source?.mount.path ?? grant.mount.path,
      sourceRoot: source?.projectId === task.projectId ? source.mount.path : undefined,
      status: String(task.status), path, offline, attention, stopping: Boolean(task.stopRequested && !task.exitConfirmed),
      tooLarge: code === 'RESULT_TOO_LARGE', snapshotOid: result?.status === 'imported' ? latest?.snapshotOid : undefined,
      revoked,
      error: revoked ? '共享项目授权已撤销。' : outgoingError(task, 'dispatchFailure') ?? outgoingError(task, 'deliveryError'),
      ...receivedTaskState(task),
      hasOlderReviews: Array.isArray(task.snapshots) && task.snapshots.length > 1,
      result, recovery, pending: Boolean(pending), retained: task.status === 'stopped' && code === 'RESULT_RETAINED',
      ended: ended.has(String(task.status)), released: task.status === 'released',
      attemptId: String(task.attemptId), canStop: canStopOutgoingTask(task), canRelease: canReleaseOutgoingTask(task),
      mode: (task.dispatchTerminalId ? 'pty' : 'headless') as 'pty' | 'headless',
    }];
  });
}
