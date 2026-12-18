import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { SearchPort } from '../persistence/sqlite/client.js';

export function registerProfileSearchIpc(deps: {
  isPersonSender(id: number): boolean;
  search: SearchPort;
  clearModels(): Promise<void>;
}) {
  let query: AbortController | undefined;
  let maintaining = false;
  const channels = ['profile-search:query', 'profile-search:cancel', 'profile-search:usage', 'profile-search:maintain'];
  const handlers = [
    async (input: unknown) => {
      if (typeof input !== 'string' || input.length > 256 || !input.trim()) throw new Error('请输入 1–256 个字符');
      query?.abort();
      const current = query = new AbortController();
      try { return await deps.search.query(input, current.signal); }
      finally { if (query === current) query = undefined; }
    },
    async () => { query?.abort(); return true; },
    () => deps.search.status(),
    async (action: unknown) => {
      if (maintaining) throw new Error('维护进行中');
      if (action !== 'rebuild' && action !== 'clear-cache') throw new Error('无效的维护操作');
      maintaining = true;
      try {
        if (action === 'rebuild') return await deps.search.rebuild();
        await deps.clearModels();
        return await deps.search.status();
      } finally { maintaining = false; }
    },
  ];
  channels.forEach((name, i) => ipcMain.handle(name, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !deps.isPersonSender(event.sender.id)) {
      return { ok: false, error: 'permission_denied' };
    }
    const handler = handlers[i];
    if (args.length !== handler.length) return { ok: false, error: 'invalid_argument' };
    try { return { ok: true, value: await handler(args[0]) }; }
    catch (err) {
      const message = err instanceof Error ? err.message : '';
      return { ok: false, error: /^[\u4e00-\u9fff]/.test(message) ? message : '操作未完成，请重试。' };
    }
  }));
  return () => {
    query?.abort();
    for (const name of channels) ipcMain.removeHandler(name);
  };
}
