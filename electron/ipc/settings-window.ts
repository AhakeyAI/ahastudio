// settings-window.ts — opens settings as a standalone BrowserWindow, separate
// from the main app. The settings window loads the same renderer HTML with a
// ?view=settings query param, which makes main.tsx render SettingsWindow
// instead of the full App. Background is opaque (solid color, no glass).

import { BrowserWindow, app, shell, nativeTheme } from 'electron';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { themeBackgroundColor } from '../renderer-security.js';
import { runtimeLog } from '../diagnostics/runtime-logger.js';
import { createIpcGuard, type SenderPolicy } from './validators.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let settingsWindow: BrowserWindow | null = null;
export const getSettingsWindow = () => (
  settingsWindow && !settingsWindow.isDestroyed() && !settingsWindow.webContents.isDestroyed()
    ? settingsWindow
    : null
);
export const settingsWindowSenderId = () => getSettingsWindow()?.webContents.id ?? null;

/** Same ids as `SettingsSection` in src/types.ts. */
export const SETTINGS_SECTION_IDS = [
  'appearance', 'terminal', 'voice-input',
  'cli-agents', 'agent-defaults', 'collaboration', 'memory', 'environment', 'hooks',
  'forge', 'updates', 'about',
] as const;
export type SettingsSection = typeof SETTINGS_SECTION_IDS[number];

export function normalizeSettingsSection(value: unknown): SettingsSection | null {
  return SETTINGS_SECTION_IDS.find((id) => id === value) ?? null;
}

function getThemeBackgroundColor(): string {
  return themeBackgroundColor(nativeTheme.shouldUseDarkColors);
}

function createSettingsWindow(focus?: SettingsSection | null): BrowserWindow {
  const dev = !app.isPackaged && !!process.env.VITE_DEV_SERVER_URL;

  const win = new BrowserWindow({
    width: 680,
    height: 780,
    title: '设置',
    backgroundColor: getThemeBackgroundColor(),
    transparent: false,
    titleBarStyle: 'default',
    resizable: true,
    minimizable: true,
    maximizable: false,
    fullscreenable: false,
    webPreferences: {
      preload: join(__dirname, '..', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const onThemeUpdated = () => {
    if (!win.isDestroyed()) {
      win.setBackgroundColor(getThemeBackgroundColor());
    }
  };
  nativeTheme.on('updated', onThemeUpdated);

  win.on('closed', () => {
    nativeTheme.removeListener('updated', onThemeUpdated);
    settingsWindow = null;
  });

  // Inject the same CSP as the main window so the settings renderer can load
  // Vite HMR in dev and run safely in production.
  const devOrigin = dev ? new URL(process.env.VITE_DEV_SERVER_URL!).origin : '';
  const devWsOrigin = dev ? devOrigin.replace(/^http/, 'ws') : '';
  const csp = dev
    ? [
        `default-src 'self' ${devOrigin}`,
        `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${devOrigin}`,
        `style-src 'self' 'unsafe-inline' ${devOrigin}`,
        `img-src 'self' data: blob: ${devOrigin}`,
        `media-src 'self' blob: data: ${devOrigin}`,
        `font-src 'self' data: ${devOrigin}`,
        `connect-src 'self' ${devOrigin} ${devWsOrigin}`,
        `worker-src 'self' blob:`,
        `frame-src blob:`,
        `object-src 'none'`,
        `base-uri 'self'`,
      ].join('; ')
    : [
        `default-src 'self'`,
        `script-src 'self' 'wasm-unsafe-eval'`,
        `style-src 'self' 'unsafe-inline'`,
        `img-src 'self' data: blob:`,
        `media-src 'self' blob: data:`,
        `font-src 'self' data:`,
        `connect-src 'self'`,
        `worker-src 'self' blob:`,
        `frame-src blob:`,
        `object-src 'none'`,
        `base-uri 'self'`,
      ].join('; ');

  win.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
        'X-Content-Type-Options': ['nosniff'],
      },
    });
  });

  // External links → OS browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        void shell.openExternal(url);
      }
    } catch { /* ignore unparseable URLs */ }
    return { action: 'deny' };
  });

  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (code === -3) return; // ERR_ABORTED: a newer navigation replaced this one.
    runtimeLog.warn('settings-window', 'load failed', { code, description: desc, url, isMainFrame });
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    runtimeLog.error('settings-window', 'renderer process gone', { reason: details.reason, exitCode: details.exitCode });
  });

  if (dev) {
    const sep = process.env.VITE_DEV_SERVER_URL!.includes('?') ? '&' : '?';
    const focusQ = focus ? `&focus=${encodeURIComponent(focus)}` : '';
    win.loadURL(`${process.env.VITE_DEV_SERVER_URL}${sep}view=settings${focusQ}`).catch((err) => {
      console.error('[settings-window] loadURL error:', err);
    });
  } else {
    // Same origin as the main window (app://bundle), so both windows share localStorage and its
    // `storage` events: launch defaults and appearance stay in sync between them.
    const query = new URLSearchParams({ view: 'settings' });
    if (focus) query.set('focus', focus);
    win.loadURL(`app://bundle/index.html?${query.toString()}`).catch((err) => {
      console.error('[settings-window] loadURL error:', err);
    });
  }

  return win;
}

export interface SettingsWindowIpcOptions {
  /** Which senders may open or close the settings window; without it every sender is refused. */
  authorize?: SenderPolicy;
}

export function registerSettingsWindowIpc(options: SettingsWindowIpcOptions = {}): void {
  const ipc = createIpcGuard(options.authorize);
  ipc.handle('settings:open-window', (_e, payload?: { focus?: unknown }) => {
    const focus = normalizeSettingsSection(payload?.focus);
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.focus();
      if (focus) {
        settingsWindow.webContents.send('settings:focus-section', { section: focus });
      }
      return { ok: true };
    }
    settingsWindow = createSettingsWindow(focus);
    return { ok: true };
  });

  ipc.handle('settings:close-window', () => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.close();
    }
    return { ok: true };
  });
}

/** Close the settings window during app shutdown. Called from before-quit. */
export function closeSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.close();
  }
}
