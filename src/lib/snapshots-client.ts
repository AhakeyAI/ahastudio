import type { SnapshotApi } from '../types';

export function snapshotsClient(): SnapshotApi {
  const api = window.vibeMeet.snapshots;
  if (!api) throw new Error('版本快照服务不可用');
  return api;
}

export async function checked<T extends { ok: boolean; error?: string; code?: string }>(request: Promise<T>) {
  const reply = await request;
  if (!reply.ok) {
    if (reply.code === 'workspace_write_locked' || reply.error?.includes('workspace_write_locked')) {
      throw new Error(reply.code === 'workspace_write_locked' && reply.error ? reply.error : '目录正由 Agent 写入，请等待任务结束或先暂停写入，再重试。');
    }
    throw new Error(reply.error || '快照操作失败');
  }
  return reply as Extract<T, { ok: true }>;
}
