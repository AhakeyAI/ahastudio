import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { toFailure, type ForgeService } from '../forge/forge-service.js';
import type { ForgeFailure } from '../forge/forge-types.js';
import { fromTopFrame, senderIdOf } from './validators.js';

export type ForgeReply<T> = { ok: true; value: T } | { ok: false; failure: ForgeFailure };

export interface ForgeIpcDeps {
  service: Pick<ForgeService, 'hostStatus' | 'saveToken' | 'deleteToken' | 'branchStatus'>;
  isMainWindow(webContentsId: number): boolean;
  /** The main window or the standalone settings window. */
  isAppWindow(webContentsId: number): boolean;
  /** A saved credential changed; views showing GitHub data read it again. */
  credentialsChanged(): void;
}

const HOST = z.string().min(1).max(255);

/** Person-only. A token goes in through `save-token` and never comes back out. */
export function registerForgeIpc({ service, isMainWindow, isAppWindow, credentialsChanged }: ForgeIpcDeps): () => void {
  const channels: string[] = [];
  const handle = <T extends z.ZodTypeAny>(
    channel: string, allowed: (id: number) => boolean, schema: T, run: (input: z.infer<T>) => Promise<unknown>,
  ) => {
    channels.push(channel);
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, raw: unknown): Promise<ForgeReply<unknown>> => {
      const sender = senderIdOf(event);
      if (sender === null || !fromTopFrame(event) || !allowed(sender)) {
        return { ok: false, failure: { code: 'forbidden', message: '没有权限执行该操作' } };
      }
      const input = schema.safeParse(raw);
      if (!input.success) return { ok: false, failure: { code: 'bad_response', message: '请求参数无效' } };
      try {
        return { ok: true, value: await run(input.data) };
      } catch (error) {
        return { ok: false, failure: toFailure(error) };
      }
    });
  };
  handle('forge:host-status', isAppWindow, z.object({ host: HOST }).strict(), ({ host }) => service.hostStatus(host));
  handle('forge:save-token', isAppWindow, z.object({ host: HOST, token: z.string().max(4096) }).strict(), async ({ host, token }) => {
    const account = await service.saveToken(host, token);
    credentialsChanged();
    return account;
  });
  handle('forge:delete-token', isAppWindow, z.object({ host: HOST }).strict(), async ({ host }) => {
    await service.deleteToken(host);
    credentialsChanged();
  });
  handle('forge:branch-status', isMainWindow, z.object({ cwd: z.string().min(1).max(4096) }).strict(), ({ cwd }) => service.branchStatus(cwd));
  return () => { for (const channel of channels) ipcMain.removeHandler(channel); };
}
