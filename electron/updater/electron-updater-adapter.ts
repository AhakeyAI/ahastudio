import type { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { AppUpdater, ProgressInfo, UpdateDownloadedEvent } from 'electron-updater';
import type { CancellationToken as RuntimeCancellationToken, UpdateInfo } from 'builder-util-runtime';
import type {
  BackendDownloadResult,
  BackendUpdateInfo,
  UpdaterBackend,
  UpdaterBackendCallbacks,
} from './app-updater-service.js';
import {
  TRUSTED_GITHUB_OWNER,
  TRUSTED_GITHUB_REPO,
  resolveLocalTestFeedUrl,
} from './update-security.js';
import type { UpdateChannel } from './update-types.js';

const require = createRequire(import.meta.url);

export interface ElectronUpdaterAdapterOptions {
  isPackaged: boolean;
  resourcesPath: string;
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
}

function toBackendUpdateInfo(info: UpdateInfo, resolvedSourceUrl?: string | null): BackendUpdateInfo {
  return {
    version: info.version,
    releaseName: info.releaseName ?? null,
    releaseDate: info.releaseDate ?? null,
    releaseNotes: info.releaseNotes ?? null,
    path: info.path ?? null,
    sha512: info.sha512 ?? null,
    files: Array.isArray(info.files)
      ? info.files.map((f) => ({
          url: f.url,
          ...(typeof f.sha512 === 'string' ? { sha512: f.sha512 } : {}),
          ...(typeof f.size === 'number' ? { size: f.size } : {}),
        }))
      : [],
    sourceUrl: resolvedSourceUrl ?? null,
  };
}

function resolveFeedSupport(opts: ElectronUpdaterAdapterOptions): {
  supported: boolean;
  unsupportedReason: string | null;
  localFeedUrl: string | null;
  feedSourceLabel: string;
} {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const localFeedUrl = resolveLocalTestFeedUrl(env.AHA_UPDATE_FEED_URL);

  if (localFeedUrl) {
    return {
      supported: true,
      unsupportedReason: null,
      localFeedUrl,
      feedSourceLabel: `本地测试更新源 (${localFeedUrl})`,
    };
  }

  if (!opts.isPackaged) {
    return {
      supported: false,
      unsupportedReason: '开发模式下无法执行应用安装包更新，请在打包后的正式版本中使用。',
      localFeedUrl: null,
      feedSourceLabel: `GitHub Releases (${TRUSTED_GITHUB_OWNER}/${TRUSTED_GITHUB_REPO})`,
    };
  }

  if (platform === 'linux' && !env.APPIMAGE) {
    return {
      supported: false,
      unsupportedReason: '当前 Linux 运行环境不是 AppImage，无法执行应用内自动更新，请使用 AppImage 安装包。',
      localFeedUrl: null,
      feedSourceLabel: `GitHub Releases (${TRUSTED_GITHUB_OWNER}/${TRUSTED_GITHUB_REPO})`,
    };
  }

  const updateConfigPath = join(opts.resourcesPath, 'app-update.yml');
  if (!existsSync(updateConfigPath)) {
    return {
      supported: false,
      unsupportedReason: '当前安装包缺少更新配置（app-update.yml），请重新下载官方安装包。',
      localFeedUrl: null,
      feedSourceLabel: `GitHub Releases (${TRUSTED_GITHUB_OWNER}/${TRUSTED_GITHUB_REPO})`,
    };
  }

  return {
    supported: true,
    unsupportedReason: null,
    localFeedUrl: null,
    feedSourceLabel: `GitHub Releases (${TRUSTED_GITHUB_OWNER}/${TRUSTED_GITHUB_REPO})`,
  };
}

/** electron-updater reports some failures by event and returns void even on failure.
 * Do not treat that return as a successful handoff. A missing quit must also recover. */
export function waitForInstallerHandoff(
  updater: Pick<EventEmitter, 'once' | 'off'>,
  lifecycle: Pick<EventEmitter, 'once' | 'off'>,
  start: () => void,
  timeoutMs = 90_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      updater.off('error', failed);
      lifecycle.off('will-quit', quitting);
    };
    const failed = (error: unknown) => { cleanup(); reject(error); };
    const quitting = () => { cleanup(); resolve(); };
    const timer = setTimeout(() => failed(new Error('安装程序未能启动或应用未能退出')), timeoutMs);
    updater.once('error', failed);
    lifecycle.once('will-quit', quitting);
    try { start(); } catch (error) { failed(error); }
  });
}

/**
 * Production backend wrapping `electron-updater`'s `autoUpdater`.
 * Enforces `autoDownload = false`, `autoInstallOnAppQuit = false`,
 * `disableWebInstaller = true`, and `allowDowngrade = false` on every channel switch.
 */
export function createElectronUpdaterBackend(opts: ElectronUpdaterAdapterOptions): UpdaterBackend {
  const support = resolveFeedSupport(opts);

  if (!support.supported) {
    return {
      supported: false,
      unsupportedReason: support.unsupportedReason,
      feedSourceLabel: support.feedSourceLabel,
      allowedLocalFeedUrl: null,
      configure() {},
      async checkForUpdates() {
        return { available: false, info: null, sourceUrl: null };
      },
      async downloadUpdate() {
        throw new Error(support.unsupportedReason ?? '当前环境不支持应用更新');
      },
      cancelDownload() {},
      quitAndInstall() {
        throw new Error(support.unsupportedReason ?? '当前环境不支持应用更新');
      },
    };
  }

  const { autoUpdater } = require('electron-updater') as { autoUpdater: AppUpdater };
  const { CancellationToken } = require('builder-util-runtime') as {
    CancellationToken: new () => RuntimeCancellationToken;
  };

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.autoRunAppAfterInstall = true;
  autoUpdater.disableWebInstaller = true;
  autoUpdater.disableDifferentialDownload = false;
  autoUpdater.fullChangelog = false;
  if (support.localFeedUrl && !opts.isPackaged) {
    autoUpdater.forceDevUpdateConfig = true;
  }
  // Keep logging structured without leaking sensitive data.
  autoUpdater.logger = {
    info: (msg: unknown) => console.info('[app-update]', msg),
    warn: (msg: unknown) => console.warn('[app-update]', msg),
    error: (msg: unknown) => console.error('[app-update]', msg),
    debug: () => {},
  };

  let activeCancellationToken: RuntimeCancellationToken | null = null;
  let lastCheckedInfo: UpdateInfo | null = null;
  let activeChannel: UpdateChannel = 'stable';

  const applyChannelConfig = (channel: UpdateChannel) => {
    activeChannel = channel;
    const builderChannel = channel === 'beta' ? 'beta' : 'latest';
    autoUpdater.channel = builderChannel;
    autoUpdater.allowPrerelease = channel === 'beta';
    // `channel` and `allowPrerelease` setters flip `allowDowngrade = true` internally;
    // reset it explicitly to protect V3 SQLite schema forward-safety.
    autoUpdater.allowDowngrade = false;

    if (support.localFeedUrl) {
      autoUpdater.setFeedURL({
        provider: 'generic',
        url: support.localFeedUrl,
        channel: builderChannel,
      });
    } else {
      autoUpdater.setFeedURL({
        provider: 'github',
        owner: TRUSTED_GITHUB_OWNER,
        repo: TRUSTED_GITHUB_REPO,
        releaseType: 'release',
        channel: builderChannel,
      });
    }
  };

  const resolveSourceUrl = (info: UpdateInfo | null): string | null => {
    if (!info) return null;
    const primary = Array.isArray(info.files) && info.files.length > 0 ? info.files[0]?.url : info.path;
    if (!primary) return null;
    if (/^https?:\/\//i.test(primary)) return primary;
    if (support.localFeedUrl) {
      return `${support.localFeedUrl}/${primary.replace(/^\/+/, '')}`;
    }
    const tag = (info as UpdateInfo & { tag?: string }).tag ?? `v${info.version}`;
    return `https://github.com/${TRUSTED_GITHUB_OWNER}/${TRUSTED_GITHUB_REPO}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(primary)}`;
  };

  return {
    supported: true,
    unsupportedReason: null,
    feedSourceLabel: support.feedSourceLabel,
    allowedLocalFeedUrl: support.localFeedUrl,

    configure({ channel }) {
      applyChannelConfig(channel);
    },

    async checkForUpdates() {
      applyChannelConfig(activeChannel);
      const result = await autoUpdater.checkForUpdates();
      if (!result) {
        lastCheckedInfo = null;
        return { available: false, info: null, sourceUrl: null };
      }
      if (!result.isUpdateAvailable) {
        lastCheckedInfo = null;
        return { available: false, info: null, sourceUrl: null };
      }
      lastCheckedInfo = result.updateInfo;
      const sourceUrl = resolveSourceUrl(result.updateInfo);
      return {
        available: true,
        info: toBackendUpdateInfo(result.updateInfo, sourceUrl),
        sourceUrl,
      };
    },

    async downloadUpdate(callbacks: UpdaterBackendCallbacks): Promise<BackendDownloadResult> {
      const token = new CancellationToken();
      activeCancellationToken = token;

      const downloadedRef: { event: UpdateDownloadedEvent | null } = { event: null };
      const onProgress = (info: ProgressInfo) => {
        callbacks.onProgress({
          percent: info.percent,
          bytesPerSecond: info.bytesPerSecond,
          transferred: info.transferred,
          total: info.total,
        });
      };
      const onDownloaded = (event: UpdateDownloadedEvent) => {
        downloadedRef.event = event;
      };

      autoUpdater.on('download-progress', onProgress);
      autoUpdater.on('update-downloaded', onDownloaded);
      try {
        const files = await autoUpdater.downloadUpdate(token);
        const downloadedEvent = downloadedRef.event;
        const filePath = downloadedEvent?.downloadedFile ?? files[0];
        if (!filePath) {
          throw new Error('更新下载完成但未返回安装包路径');
        }
        const info: UpdateInfo | null = downloadedEvent ?? lastCheckedInfo;
        if (!info) {
          throw new Error('更新下载完成但缺少版本元数据');
        }
        const sourceUrl = resolveSourceUrl(info);
        return {
          filePath,
          info: toBackendUpdateInfo(info, sourceUrl),
          sourceUrl,
        };
      } finally {
        autoUpdater.off('download-progress', onProgress);
        autoUpdater.off('update-downloaded', onDownloaded);
        if (activeCancellationToken === token) activeCancellationToken = null;
      }
    },

    cancelDownload() {
      if (activeCancellationToken) {
        activeCancellationToken.cancel();
        activeCancellationToken = null;
      }
    },

    quitAndInstall(isSilent: boolean, isForceRunAfter: boolean) {
      const { app } = require('electron') as typeof import('electron');
      return waitForInstallerHandoff(autoUpdater, app, () => autoUpdater.quitAndInstall(isSilent, isForceRunAfter));
    },
  };
}
