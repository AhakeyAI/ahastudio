import type { CollaborationService } from './service.js';
import type { HubEntity } from './protocol.js';
import type { RemoteSwarmDispatch } from './remote-swarm-dispatch.js';

const ended = new Set(['stopped', 'released', 'failed', 'rejected', 'reconcile']);

export function outgoingTask(service: CollaborationService, taskId: string): HubEntity | undefined {
  const deviceId = service.getStatus().deviceId;
  const task = service.getTask(taskId);
  return deviceId && task?.sourceDeviceId === deviceId && typeof task.targetDeviceId === 'string' ? task : undefined;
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

export function listOutgoingTasks(service: CollaborationService, importStatus?: RemoteSwarmDispatch['importStatus']) {
  return (service.getSnapshot()?.entities.task ?? []).flatMap(row => {
    const task = outgoingTask(service, row.id);
    if (!task || typeof task.projectId !== 'string' ||
        (!task.remoteDispatchId && !['received', 'failed', 'rejected', 'released'].includes(String(task.status)))) return [];
    const grant = service.configuration.getProjectGrant(task.projectId);
    if (!grant?.authorized) return [];
    const deviceId = String(task.targetDeviceId);
    return [{
      dispatchId: task.id, taskId: task.id, deviceId, name: service.getDeviceMetricsName(deviceId) ?? '远端设备',
      title: String(task.taskTitle ?? task.agentId ?? '远端 Worker'), projectRoot: grant.mount.path,
      status: String(task.status),
      error: (task.dispatchFailure as { message?: string } | undefined)?.message ??
        (task.deliveryError as { message?: string } | undefined)?.message,
      result: importStatus?.(task.id),
      ended: ended.has(String(task.status)), released: task.status === 'released',
      canRelease: task.status === 'snapshot-ready' || (ended.has(String(task.status)) && !!task.receivedAt),
      mode: (task.dispatchTerminalId ? 'pty' : 'headless') as 'pty' | 'headless',
    }];
  });
}
