// Minimal stub of the parts of `electron` that the orchestrator's transitive
// imports touch at module load time. Tests that write settings receive an
// isolated userData directory rather than racing on a shared /tmp/settings.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let userData;
function testUserData() {
  if (!userData) {
    userData = mkdtempSync(join(tmpdir(), 'aha-test-userdata-'));
    process.once('exit', () => rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  }
  return userData;
}

const appListeners = new Map();
export const app = {
  getPath: name => name === 'userData' ? testUserData() : '/tmp',
  isPackaged: false,
  on: (event, listener) => { appListeners.set(event, [...(appListeners.get(event) ?? []), listener]); return app; },
  removeListener: (event, listener) => { appListeners.set(event, (appListeners.get(event) ?? []).filter((l) => l !== listener)); return app; },
  emit: (event, ...args) => { for (const listener of appListeners.get(event) ?? []) listener(...args); },
  quit: () => app.emit('before-quit', { preventDefault() {} }),
};
export const nativeImage = {
  createEmpty: () => ({ isEmpty: () => true, resize: () => nativeImage.createEmpty() }),
  createFromPath: () => nativeImage.createEmpty(),
};
export const Menu = { buildFromTemplate: (template) => ({ template }), setApplicationMenu: () => {} };
export class Tray {
  constructor(image) { this.image = image; this.listeners = {}; this.destroyed = false; }
  setToolTip(tip) { this.tip = tip; }
  setContextMenu(menu) { this.menu = menu; }
  on(event, listener) { this.listeners[event] = listener; }
  displayBalloon(options) { this.balloon = options; }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
}
export const ipcMain = { handle: () => {}, on: () => {} };
export const desktopCapturer = {};
export const systemPreferences = {
  getMediaAccessStatus: () => 'granted',
  askForMediaAccess: async () => true,
};
export const shell = {
  openExternal: async () => {},
  openPath: async () => '',
  showItemInFolder: () => {},
};
export const dialog = { showMessageBox: async () => ({ response: 1 }) };
export const BrowserWindow = class {
  static getFocusedWindow() { return null; }
};
export const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(`encrypted:${value}`, 'utf8'),
  decryptString: value => {
    const text = value.toString('utf8');
    if (!text.startsWith('encrypted:')) throw new Error('invalid encrypted test value');
    return text.slice('encrypted:'.length);
  },
};
export const screen = { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) };
export const nativeTheme = { shouldUseDarkColors: false, themeSource: 'system', on: () => {}, removeListener: () => {} };
export const webContents = { fromId: () => null, getAllWebContents: () => [] };
export const clipboard = {
  readText: async () => '',
  writeText: async () => {},
  has: async () => false,
};

export default { app, Menu, nativeImage, Tray, clipboard, ipcMain, dialog, desktopCapturer, systemPreferences, shell, BrowserWindow, safeStorage, screen, nativeTheme, webContents };
