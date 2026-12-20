import { ipcMain, webContents, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type { AppUpdaterService } from '../updater/app-updater-service.js';
import type { AppUpdateSnapshot } from '../updater/update-types.js';
import { handleStateWrite } from './validators.js';

export interface RegisterAppUpdateIpcOptions {
  service: AppUpdaterService;
  isPersonSender: (webContentsId: number) => boolean;
}

const updateSettingsPatchSchema = z.object({
  channel: z.enum(['stable', 'beta']).optional(),
  autoCheck: z.boolean().optional(),
  autoDownload: z.boolean().optional(),
}).strict();

const installOptionsSchema = z.object({
  force: z.boolean().optional(),
}).strict();

/**
 * Person-only IPC bridge for the application updater. Both the main window and the
 * standalone settings window subscribe to `app-update:changed`.
 */
export function registerAppUpdateIpc(options: RegisterAppUpdateIpcOptions): () => void {
  const { service, isPersonSender } = options;

  const broadcast = (snapshot: AppUpdateSnapshot) => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.isDestroyed() && isPersonSender(wc.id)) {
        wc.send('app-update:changed', snapshot);
      }
    }
  };
  const unsubscribe = service.subscribe(broadcast);

  const denied = { ok: false as const, error: 'Sender is not an authorized application window' };
  const guard = <T>(
    fn: (event: IpcMainInvokeEvent, payload: unknown) => Promise<T> | T,
  ) => async (event: IpcMainInvokeEvent, payload?: unknown) => {
    if (!isPersonSender(event.sender.id)) return denied;
    try {
      return await fn(event, payload);
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const channels: string[] = [
    'app-update:get-state',
    'app-update:check',
    'app-update:download',
    'app-update:cancel-download',
    'app-update:install',
    'app-update:schedule-install-when-idle',
    'app-update:cancel-deferred-install',
    'app-update:dismiss-recovery',
    'app-update:set-settings',
  ];

  ipcMain.handle('app-update:get-state', guard(() => ({ ok: true as const, snapshot: service.getSnapshot() })));

  ipcMain.handle('app-update:check', guard(async () => ({
    ok: true as const,
    snapshot: await service.checkForUpdates({ manual: true }),
  })));

  ipcMain.handle('app-update:download', guard(async () => ({
    ok: true as const,
    snapshot: await service.downloadUpdate(),
  })));

  ipcMain.handle('app-update:cancel-download', guard(() => ({
    ok: true as const,
    snapshot: service.cancelDownload(),
  })));

  ipcMain.handle('app-update:install', guard(async (_event, rawPayload) => {
    const parsed = installOptionsSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) return { ok: false as const, error: 'Invalid IPC payload' };
    return await service.installUpdate({ force: parsed.data.force === true });
  }));

  ipcMain.handle('app-update:schedule-install-when-idle', guard(() => service.scheduleInstallWhenIdle()));

  ipcMain.handle('app-update:cancel-deferred-install', guard(() => ({
    ok: true as const,
    snapshot: service.cancelDeferredInstall(),
  })));

  ipcMain.handle('app-update:dismiss-recovery', guard(() => ({
    ok: true as const,
    snapshot: service.dismissRecoveryNotice(),
  })));

  handleStateWrite('app-update:set-settings', guard(async (_event, rawPayload) => {
    const parsed = updateSettingsPatchSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) return { ok: false as const, error: '无效的更新设置参数' };
    return await service.updateSettings(parsed.data);
  }));

  return () => {
    unsubscribe();
    for (const channel of channels) {
      ipcMain.removeHandler(channel);
    }
  };
}
