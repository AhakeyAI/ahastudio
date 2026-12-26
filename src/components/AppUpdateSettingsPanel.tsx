import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  appUpdateClient,
  describeBusyWork,
  formatUpdateBytes,
  formatUpdateSpeed,
  updateChannelLabel,
  updateErrorPhaseLabel,
} from '../lib/app-update-client';
import type { AppUpdateChannel } from '../types';
import { Button } from './ui';

export function AppUpdateSettingsPanel() {
  const { loaded, snapshot, error } = useSyncExternalStore(
    appUpdateClient.subscribe,
    appUpdateClient.getSnapshot,
  );
  const [actionBusy, setActionBusy] = useState(false);
  const [localNotice, setLocalNotice] = useState<string | null>(null);

  useEffect(() => {
    void appUpdateClient.load();
  }, []);

  if (!loaded && !snapshot) {
    return (
      <div className="settings-panel">
        <div className="settings-panel-heading">
          <h2>应用更新</h2>
          <p>正在加载更新状态…</p>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="settings-panel">
        <div className="settings-panel-heading">
          <h2>应用更新</h2>
          <p>当前环境未启用应用更新接口。</p>
        </div>
      </div>
    );
  }

  const runAction = async (fn: () => Promise<void>) => {
    setActionBusy(true);
    setLocalNotice(null);
    try {
      await fn();
    } catch (cause) {
      setLocalNotice(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setActionBusy(false);
    }
  };

  const handleCheck = () => runAction(async () => {
    await appUpdateClient.check();
  });

  const handleDownload = () => runAction(async () => {
    await appUpdateClient.download();
  });

  const handleCancelDownload = () => runAction(async () => {
    await appUpdateClient.cancelDownload();
  });

  const handleInstall = (force: boolean) => runAction(async () => {
    const res = await appUpdateClient.install({ force });
    if (!res.ok) {
      setLocalNotice(res.error);
    }
  });

  const handleScheduleIdle = () => runAction(async () => {
    await appUpdateClient.scheduleInstallWhenIdle();
  });

  const handleCancelDeferred = () => runAction(async () => {
    await appUpdateClient.cancelDeferredInstall();
  });

  const handleChannelChange = (channel: AppUpdateChannel) => runAction(async () => {
    await appUpdateClient.setSettings({ channel });
  });

  const isChecking = snapshot.status === 'checking';
  const isDownloading = snapshot.status === 'downloading';
  const isVerifying = snapshot.status === 'verifying';
  const isDownloaded = snapshot.status === 'downloaded';
  const isWaitingIdle = snapshot.status === 'waiting-for-idle';
  const isInstalling = snapshot.status === 'installing';
  const canCheck = snapshot.supported && !isChecking && !isDownloading && !isVerifying && !isInstalling && !actionBusy;
  const canSwitchChannel = !isDownloading && !isVerifying && !isInstalling && !actionBusy;

  const statusLine = (() => {
    if (!snapshot.supported) return snapshot.unsupportedReason ?? '当前环境不支持自动更新';
    switch (snapshot.status) {
      case 'checking': return '正在检查新版本…';
      case 'available': return `发现新版本 v${snapshot.availableUpdate?.version ?? ''}`;
      case 'not-available': return `当前已是${updateChannelLabel(snapshot.settings.channel)}渠道的最新版本`;
      case 'downloading': return `正在下载 v${snapshot.availableUpdate?.version ?? ''}…`;
      case 'verifying': return '正在校验安装包来源与 SHA-512 完整性…';
      case 'downloaded': return `v${snapshot.availableUpdate?.version ?? ''} 已下载并完成校验，等待重启安装`;
      case 'waiting-for-idle': return `已计划在当前任务完成后自动备份并安装 v${snapshot.availableUpdate?.version ?? ''}`;
      case 'installing': return '正在执行更新前 V3 工作区备份并重启安装…';
      case 'error': return snapshot.lastError ? updateErrorPhaseLabel(snapshot.lastError.phase) : '更新出现错误';
      default: return '可随时手动检查更新，或开启启动后后台自动检查';
    }
  })();

  const recovery = snapshot.recoveryNotice;
  const update = snapshot.availableUpdate;
  const progress = snapshot.progress;

  return (
    <div className="settings-panel app-update-panel">
      <div className="settings-panel-heading">
        <h2>应用更新</h2>
        <p>检查与安装 AhaStudio 新版本，隔离稳定版与测试版渠道，并在安装前自动备份 V3 工作区数据。</p>
      </div>

      {recovery && (
        <section
          className={`settings-card app-update-recovery ${recovery.kind === 'install-failed-reverted' ? 'is-warning' : 'is-success'}`}
          role={recovery.kind === 'install-failed-reverted' ? 'alert' : 'status'}
        >
          <div className="app-update-recovery-header">
            <div className="app-update-recovery-title">
              {recovery.kind === 'install-failed-reverted'
                ? <AlertTriangle size={15} aria-hidden />
                : <CheckCircle2 size={15} aria-hidden />}
              <strong>{recovery.message}</strong>
            </div>
            <button
              type="button"
              className="settings-icon-button"
              aria-label="关闭更新提示"
              onClick={() => void appUpdateClient.dismissRecovery()}
            >
              <X size={14} />
            </button>
          </div>
          <p>{recovery.detail}</p>
          {recovery.kind === 'install-failed-reverted' && (
            <div className="app-update-actions">
              <Button size="sm" variant="outline" disabled={!canCheck} onClick={() => void handleCheck()}>
                <RefreshCw size={13} aria-hidden />
                重新检查更新
              </Button>
            </div>
          )}
        </section>
      )}

      {(error || localNotice) && (
        <div className="settings-error" role="alert">
          {localNotice ?? error}
        </div>
      )}

      <section className="settings-card">
        <div className="settings-heading-with-action">
          <div>
            <div className="app-update-version-row">
              <h3>当前版本 v{snapshot.currentVersion}</h3>
              <span className={`app-update-pill ${snapshot.currentChannel === 'beta' ? 'is-beta' : 'is-stable'}`}>
                {updateChannelLabel(snapshot.currentChannel)}构建
              </span>
            </div>
            <p className="app-update-status-text">{statusLine}</p>
            <p className="app-update-meta">
              更新源：{snapshot.feedSourceLabel}
              {snapshot.lastCheckedAt ? ` · 上次检查：${new Date(snapshot.lastCheckedAt).toLocaleString()}` : ''}
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={!canCheck}
            onClick={() => void handleCheck()}
          >
            <RefreshCw size={13} className={isChecking ? 'app-update-spin' : undefined} aria-hidden />
            {isChecking ? '检查中…' : '检查更新'}
          </Button>
        </div>
      </section>

      {(update || snapshot.lastError) && (
        <section className="settings-card app-update-release-card">
          {update && (
            <>
              <div className="app-update-release-header">
                <div className="app-update-version-row">
                  <h3>最新版本 v{update.version}</h3>
                  <span className={`app-update-pill ${update.isPrerelease ? 'is-beta' : 'is-stable'}`}>
                    {updateChannelLabel(update.channel)}
                  </span>
                  {update.verified && (
                    <span className="app-update-pill is-verified">
                      <ShieldCheck size={12} aria-hidden />
                      来源与 SHA-512 已校验
                    </span>
                  )}
                </div>
                <div className="app-update-meta">
                  {update.releaseDate ? `发布时间：${new Date(update.releaseDate).toLocaleString()}` : null}
                  {update.releaseDate && update.sizeBytes ? ' · ' : null}
                  {update.sizeBytes ? `安装包大小：${formatUpdateBytes(update.sizeBytes)}` : null}
                </div>
              </div>

              <div className="app-update-notes-block">
                <div className="app-update-notes-label">更新说明</div>
                <pre className="app-update-notes">{update.releaseNotes || '该版本未附带详细更新说明。'}</pre>
              </div>
            </>
          )}

          {(isDownloading || isVerifying) && progress && (
            <div className="app-update-progress-wrap" aria-live="polite">
              <div className="app-update-progress-meta">
                <span>
                  {isVerifying
                    ? '正在校验安装包来源与 SHA-512 摘要…'
                    : `${Math.round(progress.percent)}% · ${formatUpdateBytes(progress.transferred)} / ${formatUpdateBytes(progress.total)}`}
                </span>
                {!isVerifying && <span>{formatUpdateSpeed(progress.bytesPerSecond)}</span>}
              </div>
              <div className="app-update-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress.percent)}>
                <div className="app-update-progress-fill" style={{ width: `${Math.max(2, Math.min(100, progress.percent))}%` }} />
              </div>
            </div>
          )}

          {snapshot.lastError && (
            <div className="app-update-error-box" role="alert">
              <strong>{updateErrorPhaseLabel(snapshot.lastError.phase)}</strong>
              <p>{snapshot.lastError.message}</p>
            </div>
          )}

          {(isDownloaded || isWaitingIdle) && snapshot.busyWork.busy && (
            <div className="app-update-busy-box" role="status">
              <div className="app-update-busy-title">
                <Clock size={14} aria-hidden />
                <strong>{describeBusyWork(snapshot.busyWork)}，已避免强制重启</strong>
              </div>
              <ul className="app-update-busy-list">
                {snapshot.busyWork.items.slice(0, 6).map((item) => (
                  <li key={`${item.kind}:${item.id}`}>
                    <span>{item.label}</span>
                    {item.detail && <small>{item.detail}</small>}
                  </li>
                ))}
                {snapshot.busyWork.items.length > 6 && (
                  <li className="app-update-busy-more">另有 {snapshot.busyWork.items.length - 6} 项正在运行…</li>
                )}
              </ul>
            </div>
          )}

          <div className="app-update-actions">
            {snapshot.status === 'available' && (
              <Button size="sm" variant="default" disabled={actionBusy} onClick={() => void handleDownload()}>
                <Download size={13} aria-hidden />
                下载更新
              </Button>
            )}

            {isDownloading && (
              <Button size="sm" variant="outline" onClick={() => void handleCancelDownload()}>
                取消下载
              </Button>
            )}

            {snapshot.status === 'error' && snapshot.lastError?.retryable && (
              <>
                {snapshot.lastError.phase === 'download' || snapshot.lastError.phase === 'verify' ? (
                  <Button size="sm" variant="default" disabled={actionBusy} onClick={() => void handleDownload()}>
                    <RotateCcw size={13} aria-hidden />
                    重试下载
                  </Button>
                ) : snapshot.lastError.phase === 'backup' || snapshot.lastError.phase === 'install' ? (
                  <Button size="sm" variant="default" disabled={actionBusy} onClick={() => void handleInstall(false)}>
                    <RotateCcw size={13} aria-hidden />
                    重试备份并安装
                  </Button>
                ) : (
                  <Button size="sm" variant="default" disabled={!canCheck} onClick={() => void handleCheck()}>
                    <RotateCcw size={13} aria-hidden />
                    重试检查
                  </Button>
                )}
              </>
            )}

            {isDownloaded && !snapshot.busyWork.busy && (
              <Button size="sm" variant="default" disabled={actionBusy} onClick={() => void handleInstall(false)}>
                备份并重启安装
              </Button>
            )}

            {isDownloaded && snapshot.busyWork.busy && (
              <>
                <Button size="sm" variant="default" disabled={actionBusy} onClick={() => void handleScheduleIdle()}>
                  <Clock size={13} aria-hidden />
                  等待空闲后自动安装
                </Button>
                <Button size="sm" variant="outline" disabled={actionBusy || snapshot.busyWork.unavailable} onClick={() => void handleInstall(true)}>
                  停止任务并立即安装…
                </Button>
              </>
            )}

            {isWaitingIdle && (
              <>
                <Button size="sm" variant="outline" disabled={actionBusy} onClick={() => void handleCancelDeferred()}>
                  取消等待安装
                </Button>
                <Button size="sm" variant="ghost" disabled={actionBusy || snapshot.busyWork.unavailable} onClick={() => void handleInstall(true)}>
                  停止任务并立即安装…
                </Button>
              </>
            )}
          </div>
        </section>
      )}

      <section className="settings-card">
        <div className="settings-row">
          <div>
            <h3>更新渠道</h3>
            <p>
              稳定版仅接收正式版本，严格隔离测试版；测试版可体验 beta 预览并平滑升级至后续正式版。切换回稳定版时不会自动降级，以保护 V3 数据库格式。
            </p>
          </div>
          <div className="settings-segmented" role="group" aria-label="更新渠道">
            {([
              ['stable', '稳定版'],
              ['beta', '测试版'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                disabled={!canSwitchChannel}
                aria-pressed={snapshot.settings.channel === value}
                className={snapshot.settings.channel === value ? 'is-active' : undefined}
                onClick={() => void handleChannelChange(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="app-update-toggles">
          <label className="settings-checkbox-row">
            <input
              type="checkbox"
              disabled={actionBusy}
              checked={snapshot.settings.autoCheck}
              onChange={(event) => void runAction(async () => {
                await appUpdateClient.setSettings({ autoCheck: event.target.checked });
              })}
            />
            <span>启动后在后台自动检查更新（不会打断当前操作或强制重启）</span>
          </label>
          <label className="settings-checkbox-row">
            <input
              type="checkbox"
              disabled={actionBusy}
              checked={snapshot.settings.autoDownload}
              onChange={(event) => void runAction(async () => {
                await appUpdateClient.setSettings({ autoDownload: event.target.checked });
              })}
            />
            <span>后台发现新版本后自动下载并通过 SHA-512 校验（下载完成后仍需你确认重启安装）</span>
          </label>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-card-title">
          <h3>安全校验与 V3 数据保护</h3>
          <p>
            仅接受来自官方 GitHub Releases 的更新包，下载完成和重启前均执行 SHA-512 与文件格式校验（签名版本同时核验发布者签名）。
            每次重启安装前会自动创建完整的 V3 工作区备份（数据库、记忆、Shared Space 与附件）；若更新或数据库升级失败，原版本仍可启动，也可在启动恢复页或「全局搜索 › 存储」中一键恢复。
          </p>
        </div>
      </section>
    </div>
  );
}
