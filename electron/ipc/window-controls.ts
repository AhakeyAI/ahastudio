// window-controls.ts: renderer-drawn window buttons for the frameless main window, plus the
// persisted canvas colors used as the native backgroundColor (no white/black flash on start).

import { BrowserWindow, nativeTheme, type IpcMainInvokeEvent } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeCanvasColors, resolveCanvasBackground, type CanvasColors } from '../window-chrome.js';
import { createIpcGuard, mainWindowSenderPolicy, type SenderPolicy } from './validators.js';

const CANVAS_FILE = 'window-canvas.json';

export function readSavedCanvasColors(bootstrapDir: string): CanvasColors | null {
  try {
    const file = join(bootstrapDir, CANVAS_FILE);
    if (!existsSync(file)) return null;
    return normalizeCanvasColors(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

export interface WindowControlsDeps {
  mainWindow: () => BrowserWindow | null;
  /** The Profile's `bootstrap/`: small first-frame caches that may be discarded. */
  bootstrapDir: () => string;
  /** Sender gate in front of the frame checks; defaults to the main window's top frame. */
  authorize?: SenderPolicy;
}

export function registerWindowControlsIpc(deps: WindowControlsDeps): { canvasColor: (dark: boolean) => string; attach: (win: BrowserWindow) => void } {
  let saved = readSavedCanvasColors(deps.bootstrapDir());
  const ipc = createIpcGuard(deps.authorize ?? mainWindowSenderPolicy(() => {
    const win = deps.mainWindow();
    return win && !win.isDestroyed() ? win.webContents.id : null;
  }));

  // Only the main window's own renderer may drive its frame.
  const ownWindow = (event: IpcMainInvokeEvent): BrowserWindow | null => {
    const win = deps.mainWindow();
    if (!win || win.isDestroyed() || event.sender.id !== win.webContents.id) return null;
    return win;
  };

  ipc.handle('window:minimize', (event) => {
    ownWindow(event)?.minimize();
    return { ok: true };
  });
  ipc.handle('window:toggle-maximize', (event) => {
    const win = ownWindow(event);
    if (!win) return { ok: false };
    if (win.isFullScreen()) win.setFullScreen(false);
    else if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return { ok: true };
  });
  ipc.handle('window:close', (event) => {
    // close() (not destroy) so the normal before-quit / close handlers run.
    ownWindow(event)?.close();
    return { ok: true };
  });
  ipc.handle('window:is-maximized', (event) => {
    const win = ownWindow(event);
    return Boolean(win && (win.isMaximized() || win.isFullScreen()));
  });
  ipc.handle('window:set-canvas-colors', (event: IpcMainInvokeEvent, value: unknown) => {
    const win = ownWindow(event);
    if (!win) return { ok: false, error: 'not the main window' };
    const colors = normalizeCanvasColors(value);
    if (!colors) return { ok: false, error: 'invalid canvas colors' };
    saved = colors;
    try {
      mkdirSync(deps.bootstrapDir(), { recursive: true });
      writeFileSync(join(deps.bootstrapDir(), CANVAS_FILE), JSON.stringify(colors), 'utf8');
    } catch (error) {
      console.warn('[window-chrome] could not persist canvas colors:', error);
    }
    win.setBackgroundColor(resolveCanvasBackground(nativeTheme.shouldUseDarkColors, saved));
    return { ok: true };
  });

  return {
    canvasColor: (dark) => resolveCanvasBackground(dark, saved),
    attach: (win) => {
      const send = () => {
        if (!win.isDestroyed()) win.webContents.send('window:maximized-changed', win.isMaximized() || win.isFullScreen());
      };
      win.on('maximize', send);
      win.on('unmaximize', send);
      win.on('enter-full-screen', send);
      win.on('leave-full-screen', send);
    },
  };
}
