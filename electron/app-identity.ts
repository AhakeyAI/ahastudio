import { existsSync, readFileSync, rmdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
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

export interface AppDataFallbackInputs {
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
  tempDir?: string;
}

/**
 * Fallback application-data root when Electron's `app.getPath('appData')` throws (for example on
 * Windows when `APPDATA` / `USERPROFILE` is stripped from a child environment or KnownFolder lookup fails).
 */
export function fallbackAppDataDir(inputs: AppDataFallbackInputs = {}): string {
  const platform = inputs.platform ?? process.platform;
  const env = inputs.env ?? process.env;
  const resolveHome = (): string => {
    if (inputs.homeDir !== undefined) return inputs.homeDir;
    try {
      return homedir();
    } catch {
      return '';
    }
  };
  const home = resolveHome();
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim();
    if (appData) return appData;
    const profile = env.USERPROFILE?.trim() || home;
    if (profile) return join(profile, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) return localAppData;
  } else if (platform === 'darwin') {
    if (home) return join(home, 'Library', 'Application Support');
  } else {
    const xdg = env.XDG_CONFIG_HOME?.trim();
    if (xdg) return xdg;
    if (home) return join(home, '.config');
  }
  return join(inputs.tempDir ?? tmpdir(), APP_SLUG);
}

export interface BootstrapUserDataAppApi {
  getPath(name: 'appData' | 'userData'): string;
  getName(): string;
  isPackaged: boolean;
  commandLine: {
    hasSwitch(name: string): boolean;
    getSwitchValue?(name: string): string;
  };
}

export interface BootstrapUserDataResult {
  userDataRoot: string;
  electronDefault: string | null;
  electronDefaultExisted: boolean;
}

/**
 * Resolves the startup `userData` directory safely without crashing when `app.getPath('appData')`
 * or `app.getPath('userData')` fails, while preserving `existsSync` checks before Electron creates
 * its default directory on the first `userData` read.
 */
export function resolveBootstrapUserData(
  api: BootstrapUserDataAppApi,
  fallbackInputs?: AppDataFallbackInputs,
): BootstrapUserDataResult {
  const explicitSwitch = api.commandLine.hasSwitch('user-data-dir');
  const explicitValue = explicitSwitch ? api.commandLine.getSwitchValue?.('user-data-dir')?.trim() ?? '' : '';

  let electronAppData: string | null = null;
  try {
    electronAppData = api.getPath('appData') || null;
  } catch {
    electronAppData = null;
  }

  const effectiveAppData = electronAppData ?? fallbackAppDataDir(fallbackInputs);
  const electronDefault = electronAppData ? join(electronAppData, api.getName()) : null;
  // Probe before reading `userData`, which creates Electron's default folder on demand.
  const electronDefaultExisted = electronDefault ? existsSync(electronDefault) : true;

  let currentUserData: string | null = null;
  try {
    currentUserData = api.getPath('userData') || null;
  } catch {
    currentUserData = null;
  }

  const effectiveDefault = electronDefault ?? join(effectiveAppData, api.getName());
  if (explicitSwitch) {
    const userDataRoot = currentUserData
      || explicitValue
      || join(effectiveAppData, api.isPackaged ? APP_DATA_DIR_NAME : DEV_APP_DATA_DIR_NAME);
    return { userDataRoot, electronDefault, electronDefaultExisted };
  }

  const userDataRoot = resolveUserDataDir({
    appData: effectiveAppData,
    current: currentUserData ?? effectiveDefault,
    electronDefault: effectiveDefault,
    packaged: api.isPackaged,
    explicitSwitch: false,
  });
  return { userDataRoot, electronDefault, electronDefaultExisted };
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
