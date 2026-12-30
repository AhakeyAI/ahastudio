import { dialog, type BrowserWindow } from 'electron';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { listSubdirs } from '../dir-list.js';
import type { IpcContext } from './context.js';
import { createIpcGuard, mainWindowSenderPolicy, type SenderPolicy } from './validators.js';

const MAX_PATH_LENGTH = 4096;

// A room picker may list the three conventional build entry names for the
// last confirmed directory. This is not a grant to read or serve their bytes.
const pickedFolders = new WeakMap<BrowserWindow, { root: string; identity: string }>();
async function folderIdentity(root: string) {
  const s = await stat(root, { bigint: true });
  return s.isDirectory() && s.ino && (await realpath(root)) === root
    ? [s.dev, s.ino, s.birthtimeNs].join('.') : '';
}
export async function verifyPickedFolder(ctx: IpcContext, path: string) {
  const win = ctx.liveWindow();
  if (!win) throw Error('主窗口已关闭');
  const picked = pickedFolders.get(win);
  if (!picked?.identity || picked.root !== path || picked.identity !== (await folderIdentity(path).catch(() => '')) ||
      win !== ctx.liveWindow() || pickedFolders.get(win) !== picked)
    throw Error('所选目录已变化，请重新选择文件夹。');
}

export interface DialogIpcOptions {
  /** Defaults to the main window's top frame. */
  authorize?: SenderPolicy;
}

export function registerDialogIpc(ctx: IpcContext, options: DialogIpcOptions = {}): void {
  const ipc = createIpcGuard(options.authorize ?? mainWindowSenderPolicy(() => {
    const win = ctx.liveWindow();
    return win && !win.isDestroyed() ? win.webContents.id : null;
  }));
  ipc.handle('dialog:pick-cwd', async () => {
    const win = ctx.liveWindow();
    if (!win) return null;
    pickedFolders.delete(win);
    const res = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: homedir(),
    });
    if (res.canceled || !res.filePaths[0] || ctx.liveWindow() !== win) return null;
    const picked = res.filePaths[0];
    try {
      const root = await realpath(picked);
      const identity = await folderIdentity(root);
      pickedFolders.set(win, { root, identity });
    } catch { /* Keep the normal picker result. Room preflight will reject a stale path. */ }
    return picked;
  });

  // Picks a folder path to reference in chat context without changing workspace cwd or grants.
  ipc.handle('dialog:pick-folder', async (_event, payload) => {
    const win = ctx.liveWindow();
    if (!win) return null;
    const rawPath =
      typeof payload === 'object' && payload !== null
        ? (payload as { defaultPath?: unknown }).defaultPath
        : null;
    const defaultPath =
      typeof rawPath === 'string' && rawPath.length > 0 && rawPath.length <= MAX_PATH_LENGTH
        ? rawPath
        : ctx.getCurrentCwd() ?? homedir();
    const res = await dialog.showOpenDialog(win, {
      title: '选择文件夹',
      properties: ['openDirectory'],
      defaultPath,
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  // Choosing a directory in the in-app picker completes the selection.
  ipc.handle('dialog:confirm-cwd', async (_event, payload) => {
    const picked =
      typeof payload === 'object' && payload !== null
        ? (payload as { path?: unknown }).path
        : null;
    if (typeof picked !== 'string' || picked.length === 0 || picked.length > MAX_PATH_LENGTH) {
      return null;
    }
    return ctx.liveWindow() ? picked : null;
  });

  // A folder dropped from the OS must be an existing absolute directory.
  ipc.handle('dialog:add-dropped-folder', async (_event, payload) => {
    const raw =
      typeof payload === 'object' && payload !== null
        ? (payload as { path?: unknown }).path
        : null;
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_PATH_LENGTH || !isAbsolute(raw)) {
      return { ok: false, reason: 'invalid' };
    }
    const target = resolve(raw);
    try {
      if (!(await stat(target)).isDirectory()) return { ok: false, reason: 'not-directory' };
    } catch {
      return { ok: false, reason: 'missing' };
    }
    return ctx.liveWindow() ? { ok: true, path: target } : { ok: false, reason: 'cancelled' };
  });

  // Directory listing for the in-app picker: subdirectories only, sorted by
  // name; dot-prefixed entries hidden unless showHidden. A null/omitted path
  // starts at the home directory.
  ipc.handle('dialog:list-dir', async (_event, payload) => {
    const raw =
      typeof payload === 'object' && payload !== null
        ? (payload as { path?: unknown; showHidden?: unknown })
        : {};
    if (raw.path !== undefined && raw.path !== null && typeof raw.path !== 'string') {
      return { ok: false, error: '无效的路径' };
    }
    const path = typeof raw.path === 'string' ? raw.path : null;
    if (path !== null && (path.length === 0 || path.length > MAX_PATH_LENGTH)) {
      return { ok: false, error: '无效的路径' };
    }
    const showHidden = raw.showHidden === true;
    const target = resolve(path ?? homedir());
    try {
      const entries = await listSubdirs(target, showHidden);
      const parent = dirname(target);
      return {
        ok: true,
        path: target,
        parent: parent === target ? null : parent,
        entries,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return {
        ok: false,
        error: code === 'EACCES' || code === 'EPERM' ? '没有权限访问该目录' : '无法读取该目录',
      };
    }
  });
}
