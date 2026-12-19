import { readFileSync, rmdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The product name people see. `productName` in electron-builder.json must match. */
export const APP_NAME = 'AhaStudio';
/** Reverse-domain application ID; `appId` in electron-builder.json must match. Windows keys shortcuts and notifications by it. */
export const APP_ID = 'com.ahastudio.desktop';
/** Lower-case identifier for protocol client info, hook names and the folder in the person's home directory. */
export const APP_SLUG = 'ahastudio';
/** Folder under the OS application-data directory, configured apart from APP_ID so each is checked on its own. */
export const APP_DATA_DIR_NAME = 'AhaStudio';
/** Development runs keep their own folder so they never open the installed app's Profile. */
export const DEV_APP_DATA_DIR_NAME = 'AhaStudio-dev';

export interface UserDataInputs {
  /** `app.getPath('appData')`. */
  appData: string;
  /** `app.getPath('userData')` before AhaStudio changes it. */
  current: string;
  /** `<appData>/<app name>`: what Electron picks when nobody chose a folder. */
  electronDefault: string;
  packaged: boolean;
  /** The process was started with `--user-data-dir`. */
  explicitSwitch: boolean;
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * The userData root. A folder someone chose (`--user-data-dir`, or an earlier `app.setPath` in a test
 * harness) wins; otherwise packaged builds use the AhaStudio folder and development runs their own.
 */
export function resolveUserDataDir(inputs: UserDataInputs): string {
  if (inputs.explicitSwitch || !samePath(inputs.current, inputs.electronDefault)) return inputs.current;
  return join(inputs.appData, inputs.packaged ? APP_DATA_DIR_NAME : DEV_APP_DATA_DIR_NAME);
}

/**
 * Reading `app.getPath('userData')` creates Electron's default folder (`<appData>/<package name>`) on the spot.
 * When that read created it and AhaStudio settled elsewhere, the empty folder is removed: otherwise Linux keeps a stray
 * `ahastudio` next to `AhaStudio`, and on case-insensitive file systems `AhaStudio` lands in it with the wrong case.
 * `rmdirSync` refuses a folder that holds anything, so nothing written there is ever lost.
 */
export function discardUnusedDefaultDir(electronDefault: string, existedBefore: boolean, chosen: string): void {
  if (existedBefore || resolve(chosen) === resolve(electronDefault)) return;
  try {
    rmdirSync(electronDefault);
  } catch {
    // Missing or not empty: leave it as it is.
  }
}

let cachedVersion: string | undefined;

/** `version` from the app's package.json, readable without Electron (headless drivers, tests). */
export function appVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version?: unknown };
    cachedVersion = typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0';
  } catch {
    cachedVersion = '0.0.0';
  }
  return cachedVersion;
}

/** The `clientInfo` AhaStudio announces to Codex app-server and ACP agents. */
export function appClientInfo(): { name: string; title: string; version: string } {
  return { name: APP_SLUG, title: APP_NAME, version: appVersion() };
}
