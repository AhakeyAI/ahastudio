import { ipcMain, type BrowserWindow, type Session } from 'electron';

/**
 * AhaKey hardware voice button: a USB HID composite device (keyboard fallback + vendor collection)
 * wired to an internal USB port. Only its vendor collection is opened, by the trusted renderer over
 * WebHID; every other HID device stays denied. Keep these IDs in sync with
 * `src/lib/voice-button-protocol.ts` and `docs/hardware-voice-button.md`.
 */
export const VOICE_BUTTON_VENDOR_ID = 0x1a86;
/** Engineering PID used until the production PID is allocated; see the hardware spec. */
export const VOICE_BUTTON_PRODUCT_ID = 0xfe5a;

export function isVoiceButtonDevice(device: { vendorId?: number; productId?: number } | null | undefined): boolean {
  return device?.vendorId === VOICE_BUTTON_VENDOR_ID && device?.productId === VOICE_BUTTON_PRODUCT_ID;
}

export interface VoiceButtonPermissionOptions {
  isTrustedOrigin: (origin: string) => boolean;
}

/** Grants WebHID access to the voice button for the app's own pages and nothing else. */
export function installVoiceButtonPermissions(target: Session, options: VoiceButtonPermissionOptions): void {
  target.setDevicePermissionHandler((details) =>
    details.deviceType === 'hid' &&
    options.isTrustedOrigin(details.origin) &&
    isVoiceButtonDevice(details.device as { vendorId?: number; productId?: number }));

  target.on('select-hid-device', (event, details, callback) => {
    event.preventDefault();
    const trusted = details.frame ? options.isTrustedOrigin(details.frame.url) : false;
    callback(trusted ? details.deviceList.find(isVoiceButtonDevice)?.deviceId ?? '' : '');
  });
}

/** Shows, restores and focuses the main window, including one hidden to the tray. */
export function revealWindow(win: BrowserWindow | null): boolean {
  if (!win || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  return true;
}

export function registerVoiceButtonIpc(options: {
  mainWindow: () => BrowserWindow | null;
  isTrustedSender: (url: string) => boolean;
}): () => void {
  ipcMain.handle('voice-button:reveal', (event) => {
    if (!options.isTrustedSender(event.sender.getURL())) return { ok: false };
    return { ok: revealWindow(options.mainWindow()) };
  });
  return () => ipcMain.removeHandler('voice-button:reveal');
}
