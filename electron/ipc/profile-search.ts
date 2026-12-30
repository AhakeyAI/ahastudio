import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type { SearchPort } from '../persistence/sqlite/client.js';
import { isStateIpcStopping, IPC_REJECTION_MESSAGES, trackStateWrite } from './validators.js';

export function registerProfileSearchIpc(deps: {
  isPersonSender(id: number): boolean;
  search: SearchPort;
  scope?: () => { verify(): void; filter?: import('../persistence/board-access.js').SearchScope };
  clearModels(): Promise<void>;
}) {
  let query: AbortController | undefined;
  let maintaining = false;
  const channels: Array<{ name: string; args: z.ZodType<unknown[]>; write?: boolean; run: (input: never) => Promise<unknown> | unknown }> = [
    {
      name: 'profile-search:query',
      // The length rule below keeps its own Chinese message; the schema only caps the payload.
      args: z.tuple([z.string().max(4_096)]),
      run: async (input: string) => {
        if (input.length > 256 || !input.trim()) throw new Error('请输入 1–256 个字符');
        query?.abort();
        const current = query = new AbortController();
        try {
          const scope = deps.scope?.();
          const result = await deps.search.query(input, current.signal, scope?.filter);
          scope?.verify();
          return result;
        }
        finally { if (query === current) query = undefined; }
      },
    },
    { name: 'profile-search:cancel', args: z.tuple([]), run: async () => { query?.abort(); return true; } },
    { name: 'profile-search:usage', args: z.tuple([]), run: () => deps.search.status() },
    {
      name: 'profile-search:maintain',
      args: z.tuple([z.enum(['rebuild', 'clear-cache'])]),
      write: true,
      run: async (action: 'rebuild' | 'clear-cache') => {
        if (maintaining) throw new Error('维护进行中');
        maintaining = true;
        try {
          if (action === 'rebuild') return await deps.search.rebuild();
          await deps.clearModels();
          return await deps.search.status();
        } finally { maintaining = false; }
      },
    },
  ];
  for (const channel of channels) {
    ipcMain.handle(channel.name, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !deps.isPersonSender(event.sender.id)) {
        return { ok: false, error: 'permission_denied' };
      }
      if (channel.write && isStateIpcStopping()) return { ok: false, error: IPC_REJECTION_MESSAGES.stopping };
      const parsed = channel.args.safeParse(args);
      if (!parsed.success) return { ok: false, error: 'invalid_argument' };
      const run = async () => (channel.run as (input?: unknown) => unknown)(parsed.data[0]);
      try { return { ok: true, value: await (channel.write ? trackStateWrite(run) : run()) }; }
      catch (err) {
        const message = err instanceof Error ? err.message : '';
        return { ok: false, error: /^[\u4e00-\u9fff]/.test(message) ? message : '操作未完成，请重试。' };
      }
    });
  }
  return () => {
    query?.abort();
    for (const { name } of channels) ipcMain.removeHandler(name);
  };
}
