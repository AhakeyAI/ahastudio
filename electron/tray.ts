import { existsSync } from 'node:fs';
import { app, Menu, nativeImage, Tray, type BrowserWindow } from 'electron';
import { revealWindow } from './voice-button.js';

export interface AppTrayOptions {
  mainWindow: () => BrowserWindow | null;
  /** First existing file wins; the packaged app ships the renderer's icon under dist/. */
  iconCandidates: string[];
}

export interface AppTray {
  /** Closing the main window hides it here instead of quitting, unless the app is quitting. */
  attach: (win: BrowserWindow) => void;
  dispose: () => void;
}

/**
 * Keeps AhaStudio resident after its window is closed so the hardware voice button can bring it
 * back. Quitting goes through the tray menu (or the platform quit shortcut), which runs the normal
 * `before-quit` shutdown.
 */
export function createAppTray(options: AppTrayOptions): AppTray {
  let quitting = false;
  let hintShown = false;
  const onBeforeQuit = () => { quitting = true; };
  app.on('before-quit', onBeforeQuit);

  const iconPath = options.iconCandidates.find((candidate) => existsSync(candidate));
  const image = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  const size = process.platform === 'darwin' ? 18 : 16;
  const tray = new Tray(image.isEmpty() ? image : image.resize({ width: size, height: size }));
  tray.setToolTip('AhaStudio');
  const show = () => { revealWindow(options.mainWindow()); };
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 AhaStudio', click: show },
    { type: 'separator' },
    { label: '退出 AhaStudio', click: () => app.quit() },
  ]));
  tray.on('click', show);

  return {
    attach(win) {
      win.on('close', (event) => {
        if (quitting) return;
        event.preventDefault();
        win.hide();
        if (!hintShown && process.platform === 'win32') {
          hintShown = true;
          tray.displayBalloon({
            title: 'AhaStudio 仍在后台运行',
            content: '按硬件语音键或点击托盘图标即可唤起；右键托盘图标可退出。',
          });
        }
      });
    },
    dispose() {
      app.removeListener('before-quit', onBeforeQuit);
      if (!tray.isDestroyed()) tray.destroy();
    },
  };
}
