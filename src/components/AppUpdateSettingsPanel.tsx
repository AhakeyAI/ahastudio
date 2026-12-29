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
import { SettingsGroup, SettingsPage, SettingsRow, SettingsSwitchRow } from './settings/SettingsLayout';
import { Badge, Button, Segmented, SpinnerFrame } from './ui';

const CHANNELS = [{ value: 'stable', label: '稳定版' }, { value: 'beta', label: '测试版' }] as const;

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

  if (!snapshot) {
    return (
      <SettingsPage title="应用更新">
        {loaded && <p className="settings-empty">当前环境未启用应用更新接口。</p>}
      </SettingsPage>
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
      case 'installing': return '正在备份工作区，随后重启安装…';
      case 'error': return snapshot.lastError ? updateErrorPhaseLabel(snapshot.lastError.phase) : '更新出现错误';
      default: return '还没有检查过新版本';
    }
  })();

  const recovery = snapshot.recoveryNotice;
  const update = snapshot.availableUpdate;
  const progress = snapshot.progress;

  return (
    <SettingsPage title="应用更新" className="app-update-panel">
      {recovery && (
        <div
          className="settings-notice"
          data-tone={recovery.kind === 'install-failed-reverted' ? 'warning' : 'success'}
          role={recovery.kind === 'install-failed-reverted' ? 'alert' : 'status'}
        >
          {recovery.kind === 'install-failed-reverted'
            ? <AlertTriangle size={14} aria-hidden="true" />
            : <CheckCircle2 size={14} aria-hidden="true" />}
          <span><strong>{recovery.message}</strong>{recovery.detail}</span>
          <Button variant="ghost" size="icon" aria-label="关闭更新提示" onClick={() => void appUpdateClient.dismissRecovery()}>
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
      )}

      {(error || localNotice) && (
        <div className="settings-notice" data-tone="danger" role="alert">{localNotice ?? error}</div>
      )}

      <SettingsGroup settingId="check-update">
        <div className="settings-about">
          <img src="./icon-96.png" width={48} height={48} alt="" />
          <div>
            <strong>
              AhaStudio {snapshot.currentVersion}
              <Badge tone={snapshot.currentChannel === 'beta' ? 'warning' : 'neutral'}>{updateChannelLabel(snapshot.currentChannel)}</Badge>
            </strong>
            <span className="app-update-status-text" role="status">{statusLine}</span>
            <small>
              更新源：{snapshot.feedSourceLabel}
              {snapshot.lastCheckedAt ? ` · 上次检查：${new Date(snapshot.lastCheckedAt).toLocaleString()}` : ''}
            </small>
          </div>
          <Button variant="outline" size="sm" disabled={!canCheck} onClick={() => void handleCheck()}>
            <SpinnerFrame spinning={isChecking}><RefreshCw size={13} aria-hidden="true" /></SpinnerFrame>
            {isChecking ? '检查中…' : '检查更新'}
          </Button>
        </div>
      </SettingsGroup>

      {(update || snapshot.lastError) && (
        <SettingsGroup title={update ? '新版本' : '更新出错'}>
        <div className="app-update-release">
          {update && (
            <>
              <div className="app-update-release-header">
                <div className="app-update-version-row">
                  <strong>v{update.version}</strong>
                  <Badge tone={update.isPrerelease ? 'warning' : 'info'}>
                    {updateChannelLabel(update.channel)}
                  </Badge>
                  {update.verified && (
                    <Badge tone="success">
                      <ShieldCheck size={12} aria-hidden />
                      来源与 SHA-512 已校验
                    </Badge>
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
                <div className="app-update-progress-fill" style={{ transform: `scaleX(${Math.max(0.02, Math.min(1, progress.percent / 100))})` }} />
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
        </div>
        </SettingsGroup>
      )}

      <SettingsGroup
        title="更新方式"
        footer="只接受官方 GitHub Releases 的安装包，下载后和重启前都会校验 SHA-512。每次安装前自动备份整个工作区；如果更新失败，原版本仍可启动，也可以在启动恢复页或「全局搜索 › 存储」中恢复备份。"
      >
        <SettingsRow
          settingId="update-channel"
          title="更新渠道"
          description="稳定版只接收正式版本；测试版可以提前体验，之后会平滑升级到正式版。切回稳定版不会自动降级。"
        >
          <Segmented
            aria-label="更新渠道"
            value={snapshot.settings.channel}
            options={CHANNELS.map((option) => ({ ...option, disabled: !canSwitchChannel }))}
            onValueChange={(channel) => void handleChannelChange(channel)}
          />
        </SettingsRow>
        <SettingsSwitchRow
          settingId="auto-check"
          title="自动检查更新"
          description="启动后在后台检查，不会打断操作，也不会强制重启。"
          checked={snapshot.settings.autoCheck}
          disabled={actionBusy}
          onCheckedChange={(autoCheck) => void runAction(async () => { await appUpdateClient.setSettings({ autoCheck }); })}
        />
        <SettingsSwitchRow
          settingId="auto-download"
          title="自动下载更新"
          description="在后台下载并校验，安装仍需你确认重启。"
          checked={snapshot.settings.autoDownload}
          disabled={actionBusy}
          onCheckedChange={(autoDownload) => void runAction(async () => { await appUpdateClient.setSettings({ autoDownload }); })}
        />
      </SettingsGroup>
    </SettingsPage>
  );
}
