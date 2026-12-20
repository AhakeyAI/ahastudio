import type {
  AppUpdateApi,
  AppUpdateBusyWorkSummary,
  AppUpdateErrorPhase,
  AppUpdateInstallResult,
  AppUpdateSettingsPatch,
  AppUpdateSnapshot,
} from '../types';

export interface AppUpdateClientState {
  loaded: boolean;
  snapshot: AppUpdateSnapshot | null;
  error: string | null;
}

export function formatUpdateBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exp;
  return `${value.toFixed(exp === 0 ? 0 : 1)} ${units[exp]}`;
}

export function formatUpdateSpeed(bytesPerSecond: number | null | undefined): string {
  if (typeof bytesPerSecond !== 'number' || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0 B/s';
  return `${formatUpdateBytes(bytesPerSecond)}/s`;
}

export function updateChannelLabel(channel: 'stable' | 'beta'): string {
  return channel === 'beta' ? '测试版' : '稳定版';
}

export function updateErrorPhaseLabel(phase: AppUpdateErrorPhase): string {
  switch (phase) {
    case 'check': return '检查更新失败';
    case 'download': return '下载更新失败';
    case 'verify': return '安装包来源或完整性校验失败';
    case 'backup': return '更新前数据备份失败';
    case 'install': return '重启安装失败';
  }
}

export function describeBusyWork(summary: AppUpdateBusyWorkSummary | null | undefined): string {
  if (summary?.unavailable) return '暂时无法确认运行状态，请稍后重试';
  if (!summary || !summary.busy) return '当前空闲，可安全重启安装';
  const parts: string[] = [];
  if (summary.agents > 0) parts.push(`${summary.agents} 个运行中的 Agent`);
  if (summary.terminals > 0) parts.push(`${summary.terminals} 个活动终端`);
  if (summary.tasks > 0) parts.push(`${summary.tasks} 个进行中的任务`);
  if (summary.backgroundJobs > 0) parts.push(`${summary.backgroundJobs} 个后台任务`);
  return `当前有 ${parts.join('、')}`;
}

export function updateBadgeLabel(snapshot: AppUpdateSnapshot | null): string | null {
  if (!snapshot) return null;
  if (snapshot.status === 'downloaded' || snapshot.status === 'waiting-for-idle') return '待重启';
  if (snapshot.status === 'downloading' || snapshot.status === 'verifying') return '下载中';
  if (snapshot.status === 'available') return '有更新';
  if (snapshot.recoveryNotice?.kind === 'install-failed-reverted') return '需处理';
  return null;
}

class AppUpdateClient {
  private state: AppUpdateClientState = { loaded: false, snapshot: null, error: null };
  private listeners = new Set<() => void>();
  private subscribedIpc = false;
  private loadingPromise: Promise<AppUpdateClientState> | null = null;

  private api(): AppUpdateApi | undefined {
    return typeof window !== 'undefined' ? window.vibeMeet?.appUpdate : undefined;
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Ignore subscriber failure.
      }
    }
  }

  private ensureIpcSubscription(): void {
    if (this.subscribedIpc) return;
    const api = this.api();
    if (!api?.onChanged) return;
    this.subscribedIpc = true;
    api.onChanged((snapshot) => {
      this.state = { loaded: true, snapshot, error: null };
      this.emit();
    });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.ensureIpcSubscription();
    this.listeners.add(listener);
    if (!this.state.loaded && !this.loadingPromise) {
      void this.load();
    }
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): AppUpdateClientState => this.state;

  async load(): Promise<AppUpdateClientState> {
    this.ensureIpcSubscription();
    const api = this.api();
    if (!api) {
      this.state = { loaded: true, snapshot: null, error: null };
      this.emit();
      return this.state;
    }
    if (this.loadingPromise) return this.loadingPromise;
    this.loadingPromise = api.getState()
      .then((res) => {
        if (res.ok) {
          this.state = { loaded: true, snapshot: res.snapshot, error: null };
        } else {
          this.state = { loaded: true, snapshot: this.state.snapshot, error: res.error };
        }
        this.emit();
        return this.state;
      })
      .catch((error) => {
        this.state = {
          loaded: true,
          snapshot: this.state.snapshot,
          error: error instanceof Error ? error.message : String(error),
        };
        this.emit();
        return this.state;
      })
      .finally(() => {
        this.loadingPromise = null;
      });
    return this.loadingPromise;
  }

  private applyResult(res: { ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string }): boolean {
    if (res.ok) {
      this.state = { loaded: true, snapshot: res.snapshot, error: null };
      this.emit();
      return true;
    }
    this.state = { ...this.state, loaded: true, error: res.error };
    this.emit();
    return false;
  }

  async check(): Promise<boolean> {
    const api = this.api();
    if (!api) return false;
    return this.applyResult(await api.check());
  }

  async download(): Promise<boolean> {
    const api = this.api();
    if (!api) return false;
    return this.applyResult(await api.download());
  }

  async cancelDownload(): Promise<boolean> {
    const api = this.api();
    if (!api) return false;
    return this.applyResult(await api.cancelDownload());
  }

  async install(opts?: { force?: boolean }): Promise<AppUpdateInstallResult> {
    const api = this.api();
    if (!api) return { ok: false, error: '当前环境不支持应用更新' };
    const result = await api.install(opts);
    if (!result.ok && 'busyWork' in result && result.busyWork && this.state.snapshot) {
      this.state = {
        ...this.state,
        snapshot: { ...this.state.snapshot, busyWork: result.busyWork },
        error: null,
      };
      this.emit();
    }
    return result;
  }

  async scheduleInstallWhenIdle(): Promise<boolean> {
    const api = this.api();
    if (!api) return false;
    return this.applyResult(await api.scheduleInstallWhenIdle());
  }

  async cancelDeferredInstall(): Promise<boolean> {
    const api = this.api();
    if (!api) return false;
    return this.applyResult(await api.cancelDeferredInstall());
  }

  async dismissRecovery(): Promise<boolean> {
    const api = this.api();
    if (!api) return false;
    return this.applyResult(await api.dismissRecovery());
  }

  async setSettings(patch: AppUpdateSettingsPatch): Promise<boolean> {
    const api = this.api();
    if (!api) return false;
    return this.applyResult(await api.setSettings(patch));
  }
}

export const appUpdateClient = new AppUpdateClient();
