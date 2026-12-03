import { useState, useSyncExternalStore } from 'react';
import { orchestrationClient } from '../lib/orchestration-client';
import type { OrchestrationPersistenceHealth } from '../types';

function messageFor(health: OrchestrationPersistenceHealth): string {
  if (health.status === 'read_only' && health.readOnlyReason === 'newer_snapshot') {
    if (health.historyAvailable === false) {
      return `编排状态来自更新版本的 AhaStation（v${health.snapshotVersion ?? '?'}，当前支持 v${health.supportedVersion}），已进入只读模式；该文件与当前版本不兼容，无法显示历史。请升级到最新版本。`;
    }
    return `编排状态来自更新版本的 AhaStation（v${health.snapshotVersion ?? '?'}，当前支持 v${health.supportedVersion}），已进入只读模式：可以查看历史，不能派发或修改。请升级到最新版本。`;
  }
  if (health.status === 'read_only' && health.readOnlyReason === 'migration_failed') {
    return '编排状态升级失败，已进入只读模式，原文件未改动。';
  }
  if (health.status === 'write_failed') {
    return '编排状态写入磁盘失败，最近的改动可能在重启后丢失。请检查磁盘空间或权限。';
  }
  if (health.status === 'recovered_from_backup') {
    return '编排状态主文件损坏，已从备份恢复。';
  }
  if (health.readOnlyReason === 'state_unreadable' || health.status === 'state_unreadable') {
    return '编排状态与备份均无法读取。已停止写入，请检查文件或从备份恢复后重启。';
  }
  return '';
}

export function OrchestrationPersistenceBanner() {
  const snapshot = useSyncExternalStore(
    (listener) => orchestrationClient.subscribe(listener),
    () => orchestrationClient.getSnapshot(),
  );
  const [dismissedStatus, setDismissedStatus] = useState<string | null>(null);
  const health = snapshot.persistenceHealth;
  if (!health || health.status === 'ok') return null;
  const dismissible = health.status === 'recovered_from_backup' || health.status === 'state_unreadable';
  if (dismissible && dismissedStatus === health.status) return null;
  const message = messageFor(health);
  if (!message) return null;

  return (
    <div
      className={`orchestration-persistence-banner orchestration-persistence-banner--${health.status}`}
      role="alert"
      title={health.detail ?? undefined}
    >
      <span>{message}</span>
      {dismissible && (
        <button type="button" aria-label="关闭提示" onClick={() => setDismissedStatus(health.status)}>
          ×
        </button>
      )}
    </div>
  );
}
