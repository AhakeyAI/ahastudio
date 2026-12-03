import type { OrchestrationDispatchRecord, OrchestrationMessageRecord, OrchestrationTaskRecord } from './orchestration-types.js';

export const REMOTE_DISPATCH_ISSUE_LABELS = {
  dispatch: '远端派发失败',
  execution: '远端执行失败',
  push: '成果推送失败',
  pull: '成果拉取或核对失败',
  reconcile: '远端执行待核对',
} as const;

export type RemoteDispatchIssueKind = keyof typeof REMOTE_DISPATCH_ISSUE_LABELS;

interface RemoteDispatchIssueDetails {
  kind: RemoteDispatchIssueKind;
  targetDeviceId: string;
  deviceName: string;
  agentId: string;
  dispatchId?: string;
  taskId?: string;
  taskTitle?: string;
}

export interface RemoteDispatchIssue extends RemoteDispatchIssueDetails {
  id: string;
  runId: string;
  boardSeq?: number;
  createdAt: string;
  label: string;
  message: string;
}

export function isRemoteDispatchFailure(row: OrchestrationDispatchRecord): boolean {
  return row.executionLocation === 'remote' && row.stage !== 'stopped' &&
    row.lastFailureReason !== 'worker_stopped' && row.lastFailureReason !== 'worker_released' &&
    row.lastFailureReason !== 'REQUEST_CANCELLED' && (row.status === 'failed' || row.status === 'circuit_broken');
}

export function collectRemoteDispatchIssues(
  dispatches: readonly OrchestrationDispatchRecord[],
  messages: readonly OrchestrationMessageRecord[],
  tasks: readonly OrchestrationTaskRecord[],
): RemoteDispatchIssue[] {
  const titles = new Map(tasks.map(task => [task.id, task.taskTitle?.trim() || task.spec.split('\n', 1)[0]?.trim()]));
  const postsByIssue = new Map<string, RemoteDispatchIssue>();
  const preflight = new Map<string, RemoteDispatchIssue>();
  for (const post of messages) {
    if (post.fromHandle !== 'system' || post.type !== 'status' || post.kind !== 'report' || !post.payload) continue;
    let details: RemoteDispatchIssueDetails | undefined;
    try { details = JSON.parse(post.payload)?.remoteDispatchIssue; } catch { continue; }
    if (!details || !Object.hasOwn(REMOTE_DISPATCH_ISSUE_LABELS, details.kind) ||
        typeof details.targetDeviceId !== 'string' || typeof details.deviceName !== 'string' || typeof details.agentId !== 'string') {
      continue;
    }
    const issue = {
      ...details, id: post.id, runId: post.runId, boardSeq: post.boardSeq, createdAt: post.createdAt,
      label: REMOTE_DISPATCH_ISSUE_LABELS[details.kind], message: post.body,
    };
    if (details.dispatchId) {
      const key = details.dispatchId + ':' + details.kind;
      const previous = postsByIssue.get(key);
      if (!previous || (previous.boardSeq ?? 0) < (post.boardSeq ?? 0)) postsByIssue.set(key, issue);
    } else {
      const key = JSON.stringify([issue.runId, issue.taskId, issue.taskTitle, issue.targetDeviceId, issue.agentId, issue.message]);
      const previous = preflight.get(key);
      if (!previous || (previous.boardSeq ?? 0) < (post.boardSeq ?? 0)) preflight.set(key, issue);
    }
  }

  const tasksWithDispatch = new Set(dispatches.filter(row => row.executionLocation === 'remote').map(row => row.taskId));
  const issues = [...preflight.values()].filter(issue => !issue.taskId || !tasksWithDispatch.has(issue.taskId));
  for (const row of dispatches) {
    if (row.executionLocation !== 'remote' || row.releasedAt || row.remoteState === 'released') continue;
    const add = (kind: RemoteDispatchIssueKind, message?: string | null) => {
      const id = row.id + ':' + kind;
      const post = postsByIssue.get(id);
      issues.push({
        id, runId: row.runId, dispatchId: row.id, taskId: row.taskId, taskTitle: titles.get(row.taskId), kind,
        label: REMOTE_DISPATCH_ISSUE_LABELS[kind], targetDeviceId: row.targetDeviceId ?? '',
        deviceName: post?.deviceName || row.targetDeviceId || '远端设备',
        agentId: post?.agentId || row.cliId || 'Agent',
        message: message || post?.message || row.lastFailureReason || REMOTE_DISPATCH_ISSUE_LABELS[kind],
        boardSeq: post?.boardSeq, createdAt: post?.createdAt ?? row.updatedAt,
      });
    };
    if (isRemoteDispatchFailure(row)) {
      add(row.hubTaskId ? 'execution' : 'dispatch', row.failureSummary);
    }
    if (row.remoteDeliveryError) add('push', row.remoteDeliveryError);
    if (row.remoteResultError) add('pull', row.remoteResultError);
    if (row.remoteReconcileError) add('reconcile', row.remoteReconcileError);
  }
  return issues.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || (b.boardSeq ?? 0) - (a.boardSeq ?? 0));
}
