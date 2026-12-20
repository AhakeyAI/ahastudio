import { useState, useSyncExternalStore } from 'react';
import { appUpdateClient, describeBusyWork } from '../lib/app-update-client';

/**
 * Non-blocking floating notification banner for application updates.
 * Never forces a restart: prompts the user to review, download, schedule after idle,
 * or inspect recovery guidance if a previous update failed.
 */
export function AppUpdateBanner({ onOpenUpdates }: { onOpenUpdates: () => void }) {
  const { snapshot } = useSyncExternalStore(
    appUpdateClient.subscribe,
    appUpdateClient.getSnapshot,
  );
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(new Set());

  if (!snapshot) return null;

  const dismiss = (key: string) => {
    setDismissedKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  // Priority 1: Failed previous update recovery notice.
  if (snapshot.recoveryNotice?.kind === 'install-failed-reverted') {
    const key = `recovery:${snapshot.recoveryNotice.at}`;
    if (!dismissedKeys.has(key)) {
      return (
        <div className="app-update-banner-stack">
          <div className="app-update-banner app-update-banner--warning" role="alert">
            <span>{snapshot.recoveryNotice.message}</span>
            <button type="button" className="app-update-banner-action" onClick={onOpenUpdates}>
              查看详情
            </button>
            <button
              type="button"
              className="app-update-banner-close"
              aria-label="关闭更新提示"
              onClick={() => {
                dismiss(key);
                void appUpdateClient.dismissRecovery();
              }}
            >
              ×
            </button>
          </div>
        </div>
      );
    }
  }

  // Priority 2: Waiting for idle to install.
  if (snapshot.status === 'waiting-for-idle' && snapshot.availableUpdate) {
    return (
      <div className="app-update-banner-stack">
        <div className="app-update-banner app-update-banner--info" role="status">
          <span>
            将在空闲后自动备份并安装 v{snapshot.availableUpdate.version}（{describeBusyWork(snapshot.busyWork)}）
          </span>
          <button type="button" className="app-update-banner-action" onClick={onOpenUpdates}>
            管理
          </button>
          <button
            type="button"
            className="app-update-banner-action"
            onClick={() => void appUpdateClient.cancelDeferredInstall()}
          >
            取消等待
          </button>
        </div>
      </div>
    );
  }

  // Priority 3: Downloaded and verified -> prompt to restart & install.
  if (snapshot.status === 'downloaded' && snapshot.availableUpdate) {
    const key = `downloaded:${snapshot.availableUpdate.version}`;
    if (!dismissedKeys.has(key)) {
      return (
        <div className="app-update-banner-stack">
          <div className="app-update-banner app-update-banner--ready" role="status">
            <span>
              AhaStudio v{snapshot.availableUpdate.version} 已下载并完成校验
              {snapshot.busyWork.busy ? `（${describeBusyWork(snapshot.busyWork)}）` : '，重启即可安装'}
            </span>
            {snapshot.busyWork.busy ? (
              <button type="button" className="app-update-banner-action is-primary" onClick={onOpenUpdates}>
                安排安装
              </button>
            ) : (
              <button
                type="button"
                className="app-update-banner-action is-primary"
                onClick={() => void appUpdateClient.install({ force: false })}
              >
                备份并重启安装
              </button>
            )}
            <button type="button" className="app-update-banner-action" onClick={onOpenUpdates}>
              更新说明
            </button>
            <button
              type="button"
              className="app-update-banner-close"
              aria-label="稍后提醒"
              onClick={() => dismiss(key)}
            >
              ×
            </button>
          </div>
        </div>
      );
    }
  }

  // Priority 4: New version found in background check.
  if (snapshot.status === 'available' && snapshot.availableUpdate) {
    const key = `available:${snapshot.availableUpdate.version}`;
    if (!dismissedKeys.has(key)) {
      return (
        <div className="app-update-banner-stack">
          <div className="app-update-banner app-update-banner--info" role="status">
            <span>发现 AhaStudio 新版本 v{snapshot.availableUpdate.version}</span>
            <button type="button" className="app-update-banner-action is-primary" onClick={onOpenUpdates}>
              查看与更新
            </button>
            <button
              type="button"
              className="app-update-banner-close"
              aria-label="忽略此提示"
              onClick={() => dismiss(key)}
            >
              ×
            </button>
          </div>
        </div>
      );
    }
  }

  return null;
}
