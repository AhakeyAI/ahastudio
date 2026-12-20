import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  EMPTY_BUSY_WORK,
  defaultChannelForVersion,
  formatReleaseNotes,
  parseAppUpdateSettingsPatch,
  type AppUpdateSettings,
  type AppUpdateSettingsPatch,
  type AppUpdateSnapshot,
  type BusyWorkSummary,
  type UpdateBackupInfo,
  type UpdateChannel,
  type UpdateErrorPhase,
  type UpdateProgress,
  type UpdateRecoveryNotice,
  type UpdateReleaseInfo,
  type UpdateStatus,
} from './update-types.js';
import {
  validateUpdateCandidate,
  validateUpdateSourceUrl,
  verifyDownloadedInstaller,
  type VerifyInstallerInput,
  type VerifyInstallerSuccess,
  type ValidationFailure,
} from './update-security.js';
import {
  acknowledgeUpdateAttempt,
  reconcileUpdateAttemptOnStartup,
  writeUpdateAttempt,
} from './update-attempt-store.js';

export interface BackendUpdateInfo {
  version: string;
  releaseName?: string | null;
  releaseDate?: string | null;
  releaseNotes?: string | Array<{ version?: string; note?: string | null }> | null;
  path?: string | null;
  sha512?: string | null;
  files?: ReadonlyArray<{ url: string; sha512?: string; size?: number }>;
  /** Resolved source URL if known by the backend. */
  sourceUrl?: string | null;
}

export interface BackendDownloadResult {
  filePath: string;
  info: BackendUpdateInfo;
  sourceUrl?: string | null;
}

export interface UpdaterBackendCallbacks {
  onProgress: (progress: UpdateProgress) => void;
}

export interface UpdaterBackend {
  readonly supported: boolean;
  readonly unsupportedReason: string | null;
  readonly feedSourceLabel: string;
  readonly allowedLocalFeedUrl: string | null;
  configure(opts: { channel: UpdateChannel }): void;
  checkForUpdates(): Promise<{ available: boolean; info: BackendUpdateInfo | null; sourceUrl?: string | null }>;
  downloadUpdate(callbacks: UpdaterBackendCallbacks): Promise<BackendDownloadResult>;
  cancelDownload(): void;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void | Promise<void>;
}

export interface AppUpdaterServiceDeps {
  currentVersion: string;
  backend: UpdaterBackend;
  updateStatePath: string;
  platform?: NodeJS.Platform;
  currentExecutablePath?: string | null;
  getSettings: () => AppUpdateSettings;
  saveSettings: (next: AppUpdateSettings) => Promise<AppUpdateSettings>;
  inspectBusyWork: () => BusyWorkSummary;
  createPreUpdateBackup: () => Promise<UpdateBackupInfo>;
  confirmForceInstall: (busyWork: BusyWorkSummary, targetVersion: string) => Promise<boolean>;
  prepareForQuitAndInstall: () => Promise<void>;
  /** Called if `quitAndInstall` fails after `prepareForQuitAndInstall` has already closed the runtime. */
  onQuitAndInstallFailed?: (error: unknown) => void;
  verifyInstaller?: (input: VerifyInstallerInput) => Promise<VerifyInstallerSuccess | ValidationFailure>;
  removeFile?: (filePath: string) => Promise<void>;
  /** Silent install on Windows NSIS + force relaunch after update. */
  silentInstall?: boolean;
  /** Whether NSIS auto-relaunches after silent install (default true; test harness may disable to preserve --user-data-dir). */
  forceRunAfterInstall?: boolean;
  startupCheckDelayMs?: number;
  periodicCheckIntervalMs?: number;
  idlePollIntervalMs?: number;
  now?: () => number;
}

export type InstallUpdateResult =
  | { ok: true; installing: true; backup: UpdateBackupInfo }
  | { ok: false; blockedByBusy: true; busyWork: BusyWorkSummary; error: string }
  | { ok: false; canceled: true; error: string }
  | { ok: false; error: string };

const DEFAULT_STARTUP_DELAY_MS = 15_000;
const DEFAULT_PERIODIC_INTERVAL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_IDLE_POLL_MS = 2_500;

export class AppUpdaterService {
  private readonly deps: AppUpdaterServiceDeps;
  private readonly listeners = new Set<(snapshot: AppUpdateSnapshot) => void>();
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;

  private status: UpdateStatus;
  private availableUpdate: UpdateReleaseInfo | null = null;
  private downloadedFilePath: string | null = null;
  private progress: UpdateProgress | null = null;
  private busyWork: BusyWorkSummary = EMPTY_BUSY_WORK;
  private deferredInstall = false;
  private lastCheckedAt: number | null = null;
  private lastError: AppUpdateSnapshot['lastError'] = null;
  private preUpdateBackup: UpdateBackupInfo | null = null;
  private recoveryNotice: UpdateRecoveryNotice | null = null;

  private inFlightCheck: Promise<AppUpdateSnapshot> | null = null;
  private inFlightDownload: Promise<AppUpdateSnapshot> | null = null;
  private channelGeneration = 0;
  private savingSettings = false;
  private installInFlight = false;
  private downloadCanceled = false;
  private disposed = false;

  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private idlePollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: AppUpdaterServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.platform = deps.platform ?? process.platform;
    this.status = deps.backend.supported ? 'idle' : 'unsupported';

    const reconciled = reconcileUpdateAttemptOnStartup(
      deps.updateStatePath,
      deps.currentVersion,
      this.now(),
    );
    this.recoveryNotice = reconciled.recoveryNotice;

    if (deps.backend.supported) {
      deps.backend.configure({ channel: deps.getSettings().channel });
    }
    this.refreshBusyWork(false);
  }

  start(): void {
    if (this.disposed || !this.deps.backend.supported) return;
    const startupDelay = this.deps.startupCheckDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
    const periodicInterval = this.deps.periodicCheckIntervalMs ?? DEFAULT_PERIODIC_INTERVAL_MS;

    if (startupDelay >= 0) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        if (!this.disposed && this.deps.getSettings().autoCheck) {
          void this.checkForUpdates({ manual: false }).catch(() => {});
        }
      }, startupDelay);
      this.startupTimer.unref?.();
    }

    if (periodicInterval > 0) {
      this.periodicTimer = setInterval(() => {
        if (this.disposed || !this.deps.getSettings().autoCheck) return;
        if (this.status === 'downloading' || this.status === 'downloaded' || this.status === 'waiting-for-idle' || this.status === 'installing') {
          return;
        }
        void this.checkForUpdates({ manual: false }).catch(() => {});
      }, periodicInterval);
      this.periodicTimer.unref?.();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    if (this.idlePollTimer) clearInterval(this.idlePollTimer);
    this.startupTimer = null;
    this.periodicTimer = null;
    this.idlePollTimer = null;
    this.listeners.clear();
  }

  subscribe(listener: (snapshot: AppUpdateSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSnapshot(): AppUpdateSnapshot {
    this.refreshBusyWork(false);
    return {
      supported: this.deps.backend.supported,
      unsupportedReason: this.deps.backend.unsupportedReason,
      currentVersion: this.deps.currentVersion,
      currentChannel: defaultChannelForVersion(this.deps.currentVersion),
      settings: this.deps.getSettings(),
      status: this.status,
      availableUpdate: this.availableUpdate ? { ...this.availableUpdate } : null,
      progress: this.progress ? { ...this.progress } : null,
      busyWork: { ...this.busyWork, items: [...this.busyWork.items] },
      deferredInstall: this.deferredInstall,
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.lastError ? { ...this.lastError } : null,
      preUpdateBackup: this.preUpdateBackup ? { ...this.preUpdateBackup } : null,
      recoveryNotice: this.recoveryNotice ? { ...this.recoveryNotice } : null,
      feedSourceLabel: this.deps.backend.feedSourceLabel,
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener(snap);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  private setError(phase: UpdateErrorPhase, message: string, retryable = true): void {
    this.status = 'error';
    this.progress = null;
    this.deferredInstall = false;
    this.stopIdlePoll();
    this.lastError = { phase, message, retryable, at: this.now() };
    this.emit();
  }

  refreshBusyWork(shouldEmit = true): BusyWorkSummary {
    try {
      this.busyWork = this.deps.inspectBusyWork();
    } catch {
      this.busyWork = { ...EMPTY_BUSY_WORK, busy: true, unavailable: true };
    }
    if (shouldEmit) this.emit();
    return this.busyWork;
  }

  notifyActivityChanged(): void {
    if (this.disposed) return;
    const prevBusy = this.busyWork.busy;
    const prevCount = this.busyWork.items.length;
    const unknown = this.busyWork.unavailable;
    const next = this.refreshBusyWork(false);
    if (unknown !== next.unavailable || next.busy !== prevBusy || next.items.length !== prevCount) {
      this.emit();
    }
    if (this.deferredInstall && !next.busy && !this.installInFlight && this.status === 'waiting-for-idle') {
      void this.installUpdate({ force: false }).catch(() => {});
    }
  }

  dismissRecoveryNotice(): AppUpdateSnapshot {
    this.recoveryNotice = null;
    acknowledgeUpdateAttempt(this.deps.updateStatePath);
    this.emit();
    return this.getSnapshot();
  }

  async updateSettings(patch: AppUpdateSettingsPatch): Promise<{ ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string }> {
    const current = this.deps.getSettings();
    const parsed = parseAppUpdateSettingsPatch(patch, current);
    if (!parsed.ok) return parsed;

    const channelChanged = parsed.settings.channel !== current.channel;
    if (this.savingSettings || this.installInFlight || (channelChanged && this.inFlightDownload)) {
      return { ok: false, error: '更新操作尚未完成，请稍后再试。' };
    }
    if (channelChanged && (this.status === 'downloading' || this.status === 'installing')) {
      return { ok: false, error: '正在下载或安装更新，请完成后再切换更新渠道' };
    }

    this.savingSettings = true;
    let saved: AppUpdateSettings;
    try {
      saved = await this.deps.saveSettings(parsed.settings);
    } finally {
      this.savingSettings = false;
    }
    if (this.deps.backend.supported) {
      this.deps.backend.configure({ channel: saved.channel });
    }
    if (channelChanged) {
      this.channelGeneration++;
      this.availableUpdate = null;
      this.downloadedFilePath = null;
      this.progress = null;
      this.deferredInstall = false;
      this.lastError = null;
      this.stopIdlePoll();
      if (this.deps.backend.supported) {
        this.status = 'idle';
      }
    }
    this.emit();
    return { ok: true, snapshot: this.getSnapshot() };
  }

  async checkForUpdates(opts: { manual?: boolean } = {}): Promise<AppUpdateSnapshot> {
    if (!this.deps.backend.supported) {
      return this.getSnapshot();
    }
    if (this.installInFlight || this.savingSettings || this.disposed) return this.getSnapshot();
    if (this.inFlightCheck) return this.inFlightCheck;
    if (this.status === 'downloading' || this.status === 'verifying' || this.status === 'installing') {
      return this.getSnapshot();
    }

    const run = this.runCheckForUpdates(Boolean(opts.manual)).finally(() => {
      this.inFlightCheck = null;
    });
    this.inFlightCheck = run;
    return run;
  }

  private async runCheckForUpdates(manual: boolean): Promise<AppUpdateSnapshot> {
    const settings = this.deps.getSettings();
    this.deps.backend.configure({ channel: settings.channel });

    const generation = this.channelGeneration;
    const stale = () => this.disposed || generation !== this.channelGeneration || settings.channel !== this.deps.getSettings().channel;
    const prevStatus = this.status;
    this.status = 'checking';
    this.lastError = null;
    this.emit();

    try {
      const result = await this.deps.backend.checkForUpdates();
      if (stale()) return this.getSnapshot();
      this.lastCheckedAt = this.now();

      if (!result.available || !result.info) {
        // Keep an already-downloaded verified update intact if re-check fails to find newer.
        if (this.downloadedFilePath && this.availableUpdate?.verified) {
          this.status = this.deferredInstall ? 'waiting-for-idle' : 'downloaded';
        } else {
          this.availableUpdate = null;
          this.status = 'not-available';
        }
        this.emit();
        return this.getSnapshot();
      }

      const info = result.info;
      const candidateCheck = validateUpdateCandidate({
        currentVersion: this.deps.currentVersion,
        candidateVersion: info.version,
        channel: settings.channel,
      });

      if (!candidateCheck.ok) {
        if (candidateCheck.code === 'NOT_NEWER') {
          this.availableUpdate = null;
          this.status = 'not-available';
          this.emit();
          return this.getSnapshot();
        }
        // Channel isolation violation or malformed version: refuse explicitly.
        this.availableUpdate = null;
        this.setError('check', candidateCheck.reason, true);
        return this.getSnapshot();
      }

      const primaryFile = this.selectPrimaryFile(info);
      const sourceToValidate = result.sourceUrl ?? info.sourceUrl ?? primaryFile?.url ?? info.path ?? '';
      if (sourceToValidate) {
        const sourceCheck = validateUpdateSourceUrl(sourceToValidate, {
          allowedLocalFeedUrl: this.deps.backend.allowedLocalFeedUrl,
        });
        if (!sourceCheck.ok) {
          this.availableUpdate = null;
          this.setError('verify', sourceCheck.reason, true);
          return this.getSnapshot();
        }
      }

      const alreadyDownloadedSameVersion =
        this.downloadedFilePath !== null &&
        this.availableUpdate?.verified === true &&
        this.availableUpdate.version === candidateCheck.version;

      this.availableUpdate = {
        version: candidateCheck.version,
        channel: candidateCheck.isPrerelease ? 'beta' : 'stable',
        isPrerelease: candidateCheck.isPrerelease,
        releaseName: info.releaseName ?? `AhaStudio v${candidateCheck.version}`,
        releaseDate: info.releaseDate ?? null,
        releaseNotes: formatReleaseNotes(info.releaseNotes),
        sha512: primaryFile?.sha512 ?? info.sha512 ?? null,
        sizeBytes: typeof primaryFile?.size === 'number' && Number.isFinite(primaryFile.size) ? primaryFile.size : null,
        sourceUrl: result.sourceUrl ?? info.sourceUrl ?? primaryFile?.url ?? info.path ?? null,
        verified: alreadyDownloadedSameVersion,
        signatureStatus: alreadyDownloadedSameVersion ? (this.availableUpdate?.signatureStatus ?? 'unverified') : 'unverified',
      };

      if (alreadyDownloadedSameVersion) {
        this.status = this.deferredInstall ? 'waiting-for-idle' : 'downloaded';
        this.emit();
        return this.getSnapshot();
      }

      this.downloadedFilePath = null;
      this.status = 'available';
      this.emit();

      if (!manual && settings.autoDownload) {
        return await this.downloadUpdate();
      }
      return this.getSnapshot();
    } catch (error) {
      if (stale()) return this.getSnapshot();
      this.lastCheckedAt = this.now();
      const message = this.formatErrorMessage('检查更新失败', error);
      // Preserve an already verified downloaded build if a background check failed offline.
      if (!manual && prevStatus === 'downloaded' && this.downloadedFilePath && this.availableUpdate?.verified) {
        this.status = 'downloaded';
        this.emit();
        return this.getSnapshot();
      }
      this.setError('check', message, true);
      return this.getSnapshot();
    }
  }

  async downloadUpdate(): Promise<AppUpdateSnapshot> {
    if (!this.deps.backend.supported) return this.getSnapshot();
    if (this.installInFlight || this.savingSettings || this.disposed || this.status === 'checking') return this.getSnapshot();
    if (this.inFlightDownload) return this.inFlightDownload;

    // If the user hits retry after a check/download failure and no update metadata is cached, re-check first.
    if (!this.availableUpdate) {
      const checked = await this.checkForUpdates({ manual: true });
      if (checked.status !== 'available' && checked.status !== 'downloaded') {
        return checked;
      }
      if (checked.status === 'downloaded') return checked;
    }

    if (this.inFlightDownload) return this.inFlightDownload;
    if (!this.availableUpdate || !this.candidateAllowed(this.availableUpdate.version) || this.savingSettings) return this.getSnapshot();
    const run = this.runDownloadUpdate().finally(() => {
      this.inFlightDownload = null;
    });
    this.inFlightDownload = run;
    return run;
  }

  private async runDownloadUpdate(): Promise<AppUpdateSnapshot> {
    if (!this.availableUpdate) return this.getSnapshot();

    this.downloadCanceled = false;
    this.downloadedFilePath = null;
    this.lastError = null;
    this.progress = { percent: 0, bytesPerSecond: 0, transferred: 0, total: this.availableUpdate.sizeBytes ?? 0 };
    this.status = 'downloading';
    this.emit();

    let lastProgressEmit = 0;
    try {
      const downloaded = await this.deps.backend.downloadUpdate({
        onProgress: (progress) => {
          this.progress = {
            percent: Math.max(0, Math.min(100, Number.isFinite(progress.percent) ? progress.percent : 0)),
            bytesPerSecond: Math.max(0, Number.isFinite(progress.bytesPerSecond) ? progress.bytesPerSecond : 0),
            transferred: Math.max(0, Number.isFinite(progress.transferred) ? progress.transferred : 0),
            total: Math.max(0, Number.isFinite(progress.total) ? progress.total : 0),
          };
          const t = this.now();
          if (t - lastProgressEmit >= 120 || this.progress.percent >= 100) {
            lastProgressEmit = t;
            this.emit();
          }
        },
      });

      if (this.downloadCanceled) {
        this.status = this.availableUpdate ? 'available' : 'idle';
        this.progress = null;
        this.emit();
        return this.getSnapshot();
      }

      // Independent post-download source & integrity verification.
      this.status = 'verifying';
      this.progress = {
        percent: 100,
        bytesPerSecond: 0,
        transferred: this.progress?.total ?? this.availableUpdate.sizeBytes ?? 0,
        total: this.progress?.total ?? this.availableUpdate.sizeBytes ?? 0,
      };
      this.emit();

      if (downloaded.info.version !== this.availableUpdate.version || !this.candidateAllowed(downloaded.info.version)) {
        await this.discardInvalidDownload(downloaded.filePath);
        this.availableUpdate = null;
        this.setError('check', '下载版本与当前渠道或检查结果不一致，请重新检查。');
        return this.getSnapshot();
      }
      const primaryFile = this.selectPrimaryFile(downloaded.info);
      const sourceUrl = downloaded.sourceUrl ?? downloaded.info.sourceUrl ?? this.availableUpdate.sourceUrl ?? primaryFile?.url ?? downloaded.info.path ?? '';
      if (sourceUrl) {
        const sourceCheck = validateUpdateSourceUrl(sourceUrl, {
          allowedLocalFeedUrl: this.deps.backend.allowedLocalFeedUrl,
        });
        if (!sourceCheck.ok) {
          await this.discardInvalidDownload(downloaded.filePath);
          this.setError('verify', sourceCheck.reason, true);
          return this.getSnapshot();
        }
      }

      const expectedSha512 = this.availableUpdate.sha512 ?? primaryFile?.sha512 ?? downloaded.info.sha512 ?? null;
      const expectedSize = this.availableUpdate.sizeBytes ?? primaryFile?.size ?? null;

      const verify = this.deps.verifyInstaller ?? verifyDownloadedInstaller;
      const verification = await verify({
        filePath: downloaded.filePath,
        expectedSha512,
        expectedSize,
        platform: this.platform,
        currentExecutablePath: this.deps.currentExecutablePath ?? null,
      });

      if (!verification.ok) {
        await this.discardInvalidDownload(downloaded.filePath);
        this.setError('verify', verification.reason, true);
        return this.getSnapshot();
      }

      this.downloadedFilePath = downloaded.filePath;
      this.availableUpdate = {
        ...this.availableUpdate,
        sha512: verification.sha512,
        sizeBytes: verification.sizeBytes,
        sourceUrl: sourceUrl || this.availableUpdate.sourceUrl,
        verified: true,
        signatureStatus: verification.signatureStatus,
      };
      this.progress = null;
      this.status = 'downloaded';
      this.refreshBusyWork(false);
      this.emit();
      return this.getSnapshot();
    } catch (error) {
      if (this.downloadCanceled || this.isCancellationError(error)) {
        this.status = this.availableUpdate ? 'available' : 'idle';
        this.progress = null;
        this.emit();
        return this.getSnapshot();
      }
      const message = this.formatErrorMessage('下载更新失败', error);
      this.setError('download', message, true);
      return this.getSnapshot();
    }
  }

  cancelDownload(): AppUpdateSnapshot {
    if (this.status !== 'downloading') return this.getSnapshot();
    this.downloadCanceled = true;
    try {
      this.deps.backend.cancelDownload();
    } catch {
      // Ignore cancellation cleanup failures.
    }
    this.status = this.availableUpdate ? 'available' : 'idle';
    this.progress = null;
    this.emit();
    return this.getSnapshot();
  }

  scheduleInstallWhenIdle(): { ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string } {
    if (this.installInFlight || this.savingSettings || this.inFlightCheck || !this.availableUpdate?.verified || !this.downloadedFilePath) {
      return { ok: false, error: '尚未完成更新包下载与校验' };
    }
    this.refreshBusyWork(false);
    this.deferredInstall = true;
    this.status = 'waiting-for-idle';
    this.emit();
    this.startIdlePoll();
    if (!this.busyWork.busy) {
      void this.installUpdate({ force: false }).catch(() => {});
    }
    return { ok: true, snapshot: this.getSnapshot() };
  }

  cancelDeferredInstall(): AppUpdateSnapshot {
    this.deferredInstall = false;
    this.stopIdlePoll();
    if (this.status === 'waiting-for-idle') {
      this.status = this.availableUpdate?.verified && this.downloadedFilePath ? 'downloaded' : 'idle';
    }
    this.emit();
    return this.getSnapshot();
  }

  private candidateAllowed(version: string): boolean {
    return validateUpdateCandidate({
      currentVersion: this.deps.currentVersion, candidateVersion: version, channel: this.deps.getSettings().channel,
    }).ok;
  }

  async installUpdate(opts: { force?: boolean } = {}): Promise<InstallUpdateResult> {
    if (this.installInFlight || this.savingSettings || this.inFlightCheck || this.inFlightDownload || this.disposed) {
      return { ok: false, error: '正在处理更新请求，请稍候' };
    }
    const update = this.availableUpdate;
    const filePath = this.downloadedFilePath;
    if (!update?.verified || !filePath || !this.candidateAllowed(update.version)) {
      return { ok: false, error: '当前渠道没有已通过校验的更新安装包' };
    }

    // Claim the request synchronously, including the native confirmation dialog.
    this.installInFlight = true;
    const deferred = this.deferredInstall;
    let handedOff = false;
    let phase: UpdateErrorPhase = 'install';
    const blocked = (busyWork: BusyWorkSummary): InstallUpdateResult => {
      this.status = deferred && this.deferredInstall ? 'waiting-for-idle' : 'downloaded';
      if (this.status === 'waiting-for-idle') this.startIdlePoll();
      this.emit();
      return {
        ok: false, blockedByBusy: true, busyWork,
        error: busyWork.unavailable ? '暂时无法确认运行状态，已暂停安装，请稍后重试。' : '仍有工作正在运行，请等待完成或重新确认后再安装。',
      };
    };
    try {
      const initial = this.refreshBusyWork(false);
      if (initial.unavailable || (initial.busy && !opts.force)) return blocked(initial);
      const approved = new Set(initial.items.map(item => item.kind + ':' + item.id));
      if (initial.busy && !await this.deps.confirmForceInstall(initial, update.version)) {
        return { ok: false, canceled: true, error: '已取消安装，正在运行的任务保持不变' };
      }
      const checkActivity = (): InstallUpdateResult | null => {
        if (this.disposed || !this.candidateAllowed(update.version)) {
          return { ok: false, error: '应用正在退出或更新渠道已改变，已停止安装' };
        }
        const current = this.refreshBusyWork(false);
        if (current.unavailable || (current.busy && (!opts.force || !initial.busy || !current.items.length ||
            current.items.some(item => !approved.has(item.kind + ':' + item.id))))) return blocked(current);
        return null;
      };

      this.stopIdlePoll();
      this.lastError = null;
      this.status = 'installing';
      this.emit();
      phase = 'verify';
      const verify = this.deps.verifyInstaller ?? verifyDownloadedInstaller;
      const verified = await verify({
        filePath, expectedSha512: update.sha512, expectedSize: update.sizeBytes, platform: this.platform,
        currentExecutablePath: this.deps.currentExecutablePath ?? null,
      });
      if (!verified.ok) {
        await this.discardInvalidDownload(filePath);
        throw new Error(verified.reason);
      }
      const afterVerify = checkActivity();
      if (afterVerify) return afterVerify;

      phase = 'backup';
      const backup = await this.deps.createPreUpdateBackup();
      if (!backup.complete) throw new Error('更新前备份不完整，请先完成当前写入后重试');
      this.preUpdateBackup = backup;
      phase = 'install';
      const attempt = {
        attemptId: randomUUID(), status: 'installing' as const, fromVersion: this.deps.currentVersion,
        toVersion: update.version, channel: this.deps.getSettings().channel, backupId: backup.id,
        backupCreatedAt: backup.createdAt, installerSha512: update.sha512, startedAt: this.now(), acknowledged: false,
      };
      // No yield between the last snapshot, durable intent and closing IPC admission.
      const afterBackup = checkActivity();
      if (afterBackup) return afterBackup;
      writeUpdateAttempt(this.deps.updateStatePath, attempt);
      this.deferredInstall = false;
      try {
        await this.deps.prepareForQuitAndInstall();
        await this.deps.backend.quitAndInstall(this.deps.silentInstall ?? true, this.deps.forceRunAfterInstall ?? true);
        handedOff = true;
        return { ok: true, installing: true, backup };
      } catch (error) {
        const message = this.formatErrorMessage('更新交接失败，将重新启动原版本', error);
        try {
          writeUpdateAttempt(this.deps.updateStatePath, {
            ...attempt, status: 'failed', finishedAt: this.now(), error: message,
          });
        } catch {
          // The durable installing record also reconciles to failed on the original version.
        }
        this.deps.onQuitAndInstallFailed?.(error);
        this.setError('install', message, false);
        return { ok: false, error: message };
      }
    } catch (error) {
      if (phase === 'verify') {
        this.downloadedFilePath = null;
        this.availableUpdate = { ...update, verified: false };
      }
      const prefix = phase === 'verify' ? '更新包复验失败' : phase === 'backup' ? '更新前 V3 工作区备份失败，已中止安装以保护数据' : '无法准备安装更新';
      const message = this.formatErrorMessage(prefix, error);
      this.setError(phase, message);
      return { ok: false, error: message };
    } finally {
      if (!handedOff) this.installInFlight = false;
    }
  }

  private startIdlePoll(): void {
    this.stopIdlePoll();
    const interval = this.deps.idlePollIntervalMs ?? DEFAULT_IDLE_POLL_MS;
    this.idlePollTimer = setInterval(() => {
      if (this.disposed || !this.deferredInstall) {
        this.stopIdlePoll();
        return;
      }
      this.notifyActivityChanged();
    }, interval);
    this.idlePollTimer.unref?.();
  }

  private stopIdlePoll(): void {
    if (this.idlePollTimer) {
      clearInterval(this.idlePollTimer);
      this.idlePollTimer = null;
    }
  }

  private selectPrimaryFile(info: BackendUpdateInfo): { url: string; sha512?: string; size?: number } | null {
    const files = info.files ?? [];
    if (files.length === 0) return null;
    if (this.platform === 'win32') {
      return files.find((f) => /\.exe$/i.test(f.url)) ?? files[0] ?? null;
    }
    if (this.platform === 'darwin') {
      return files.find((f) => /\.zip$/i.test(f.url)) ?? files[0] ?? null;
    }
    return files.find((f) => /\.AppImage$/i.test(f.url)) ?? files[0] ?? null;
  }

  private async discardInvalidDownload(filePath: string): Promise<void> {
    const remove = this.deps.removeFile ?? ((p: string) => rm(p, { force: true }));
    try {
      await remove(filePath);
    } catch {
      // Best-effort removal of unverified artifact.
    }
  }

  private isCancellationError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const name = (error as { name?: unknown }).name;
    const message = (error as { message?: unknown }).message;
    return name === 'CancellationError' || (typeof message === 'string' && /cancel/i.test(message));
  }

  private formatErrorMessage(prefix: string, error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error ?? '');
    const firstLine = raw.split(/\r?\n/)[0]?.trim() || '未知错误';
    if (firstLine.includes(prefix)) return firstLine;
    return `${prefix}：${firstLine}`;
  }
}
