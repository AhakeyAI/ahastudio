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

export const app = {
  getPath: name => name === 'userData' ? testUserData() : '/tmp',
  isPackaged: false,
  setBadgeCount: () => true,
};
export const ipcMain = {
  handlers: new Map(), handle(channel,fn) { this.handlers.set(channel,fn); },
  removeHandler(channel) { this.handlers.delete(channel); }, on: () => {}, off: () => {}
};
export const desktopCapturer = {};
export const session = {};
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
  static fromWebContents() { return {}; }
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

export const nativeImage = {
  createFromDataURL: (url) => ({ isEmpty: () => !url }),
};
/** Records every notification so tests can inspect and click it. */
export class Notification {
  static instances = [];
  static isSupported() { return true; }
  constructor(options) {
    this.options = options;
    this.handlers = {};
    this.shown = false;
    Notification.instances.push(this);
  }
  on(event, fn) { this.handlers[event] = fn; }
  show() { this.shown = true; }
  close() { this.handlers.close?.(); }
}

export const WebContentsView = class {};
export default { app, clipboard, ipcMain, dialog, desktopCapturer, systemPreferences, shell, BrowserWindow, WebContentsView, safeStorage, screen, nativeTheme, webContents, nativeImage, Notification };
