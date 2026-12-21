import { app, clipboard, nativeTheme, webContents } from 'electron';
import { release } from 'node:os';
import { APP_NAME } from '../app-identity.js';
import { requestMicrophoneAccess } from '../microphone-access.js';
import { createIpcGuard, type SenderPolicy } from './validators.js';
import { getSettings, updateSettings, type Settings } from '../store.js';

export interface UiPreferencesPatch {
  handheldMode?: 'auto' | 'desktop' | 'handheld';
}

export function buildUiPreferencesUpdate(
  patch: UiPreferencesPatch,
): { ok: true; next: Partial<Settings> } | { ok: false; error: string } {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    return { ok: false, error: 'UI preferences patch must be an object' };
  }
  for (const key of Object.keys(patch)) {
    if (key !== 'handheldMode') return { ok: false, error: `unknown UI preference: ${key}` };
  }
  if (!Object.prototype.hasOwnProperty.call(patch, 'handheldMode')) return { ok: true, next: {} };
  if (patch.handheldMode !== 'auto' && patch.handheldMode !== 'desktop' && patch.handheldMode !== 'handheld') {
    return { ok: false, error: 'invalid handheldMode' };
  }
  return { ok: true, next: { handheldMode: patch.handheldMode } };
}

export interface DesktopIpcOptions {
  /** Which senders may use these channels; without it every sender is refused. */
  authorize?: SenderPolicy;
}

export function registerDesktopIpc(options: DesktopIpcOptions = {}): void {
  const ipc = createIpcGuard(options.authorize);
  ipc.handle('app:version', () => app.getVersion());
  ipc.handle('app:info', () => ({
    name: APP_NAME,
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    os: `${process.platform} ${release()} ${process.arch}`,
  }));

  ipc.handle('clipboard:read', async () => {
    const [text, hasPng, hasJpeg] = await Promise.all([
      clipboard.readText().catch(() => ''),
      clipboard.has('image/png').catch(() => false),
      clipboard.has('image/jpeg').catch(() => false),
    ]);
    return { text, hasImage: hasPng || hasJpeg };
  });

  ipc.handle('clipboard:write-text', async (_event, text: string) => {
    await clipboard.writeText(text);
  });

  ipc.handle('app:relaunch', () => {
    app.relaunch();
    app.quit();
  });

  ipc.handle('mic:request-permission', async () => {
    return await requestMicrophoneAccess(true);
  });

  ipc.handle(
    'theme:set-source',
    (_event, source: 'system' | 'light' | 'dark') => {
      nativeTheme.themeSource = source;
      return { shouldUseDarkColors: nativeTheme.shouldUseDarkColors };
    },
    () => ({ shouldUseDarkColors: nativeTheme.shouldUseDarkColors }),
  );

  ipc.handle('settings:get-ui-preferences', () => ({
    handheldMode: getSettings().handheldMode ?? 'auto',
  }));

  ipc.handle('settings:set-ui-preferences', async (_event, patch: UiPreferencesPatch) => {
    const result = buildUiPreferencesUpdate(patch);
    if (!result.ok) return { ok: false, error: result.error };
    try {
      await updateSettings(result.next);
      for (const wc of webContents.getAllWebContents()) wc.send('settings:ui-preferences-changed');
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
