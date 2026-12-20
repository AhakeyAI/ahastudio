import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  APP_DATA_DIR_NAME, APP_ID, APP_NAME, APP_SLUG, DEV_APP_DATA_DIR_NAME, appClientInfo, appVersion, discardUnusedDefaultDir,
  fallbackAppDataDir, resolveBootstrapUserData, resolveUserDataDir,
} from '../dist-electron/app-identity.js';

const builder = JSON.parse(readFileSync('electron-builder.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));

test('one product identity across packaging config, package metadata and runtime constants', () => {
  assert.equal(APP_NAME, 'AhaStudio');
  assert.equal(builder.productName, APP_NAME);
  assert.equal(builder.appId, APP_ID);
  assert.equal(APP_ID, 'com.ahastudio.desktop');
  assert.equal(pkg.name, APP_SLUG);
  assert.equal(lock.name, APP_SLUG);
  assert.equal(lock.packages[''].name, APP_SLUG);
  assert.equal(APP_DATA_DIR_NAME, 'AhaStudio');
  assert.notEqual(DEV_APP_DATA_DIR_NAME, APP_DATA_DIR_NAME);
});

test('protocol client info carries the package version instead of a hard-coded one', () => {
  assert.equal(appVersion(), pkg.version);
  assert.deepEqual(appClientInfo(), { name: 'ahastudio', title: 'AhaStudio', version: pkg.version });
});

test('userData resolves to the AhaStudio folder unless someone chose one', () => {
  const appData = join('C:', 'Users', 'me', 'AppData', 'Roaming');
  const electronDefault = join(appData, 'ahastudio');
  const base = { appData, current: electronDefault, electronDefault, explicitSwitch: false };

  assert.equal(resolveUserDataDir({ ...base, packaged: true }), join(appData, 'AhaStudio'));
  assert.equal(resolveUserDataDir({ ...base, packaged: false }), join(appData, 'AhaStudio-dev'));

  const chosen = join('D:', 'tmp', 'aha-smoke', 'userData');
  // `--user-data-dir` wins, whether or not Electron already reports it.
  assert.equal(resolveUserDataDir({ ...base, packaged: true, explicitSwitch: true }), electronDefault);
  assert.equal(resolveUserDataDir({ ...base, packaged: true, current: chosen, explicitSwitch: true }), chosen);
  // A harness that called app.setPath('userData') before loading main keeps its folder.
  assert.equal(resolveUserDataDir({ ...base, packaged: false, current: chosen }), chosen);
});

test('an empty default folder that only the userData read created is removed; anything else stays', () => {
  const root = mkdtempSync(join(tmpdir(), 'aha-identity-'));
  try {
    const def = join(root, 'ahastudio');
    const target = join(root, 'AhaStudio-dev');

    mkdirSync(def);
    discardUnusedDefaultDir(def, false, target);
    assert.equal(existsSync(def), false);

    mkdirSync(def);
    discardUnusedDefaultDir(def, true, target);
    assert.equal(existsSync(def), true, 'a folder that existed before the read is kept');

    discardUnusedDefaultDir(def, false, def);
    assert.equal(existsSync(def), true, 'the chosen folder itself is kept');

    writeFileSync(join(def, 'keep.txt'), 'x');
    discardUnusedDefaultDir(def, false, target);
    assert.equal(existsSync(join(def, 'keep.txt')), true, 'a folder with content is never removed');

    assert.doesNotThrow(() => discardUnusedDefaultDir(join(root, 'missing'), false, target));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fallbackAppDataDir resolves platform-specific roots without throwing when OS env is incomplete', () => {
  assert.equal(
    fallbackAppDataDir({ platform: 'win32', env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, homeDir: 'C:\\Users\\me' }),
    'C:\\Users\\me\\AppData\\Roaming',
  );
  assert.equal(
    fallbackAppDataDir({ platform: 'win32', env: { USERPROFILE: 'C:\\Users\\me' }, homeDir: '' }),
    join('C:\\Users\\me', 'AppData', 'Roaming'),
  );
  assert.equal(
    fallbackAppDataDir({ platform: 'win32', env: {}, homeDir: 'C:\\Users\\me' }),
    join('C:\\Users\\me', 'AppData', 'Roaming'),
  );
  assert.equal(
    fallbackAppDataDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, homeDir: '' }),
    'C:\\Users\\me\\AppData\\Local',
  );
  assert.equal(
    fallbackAppDataDir({ platform: 'win32', env: {}, homeDir: '', tempDir: 'C:\\Temp' }),
    join('C:\\Temp', APP_SLUG),
  );
  assert.equal(
    fallbackAppDataDir({ platform: 'darwin', env: {}, homeDir: '/Users/me' }),
    join('/Users/me', 'Library', 'Application Support'),
  );
  assert.equal(
    fallbackAppDataDir({ platform: 'linux', env: { XDG_CONFIG_HOME: '/home/me/.cfg' }, homeDir: '/home/me' }),
    '/home/me/.cfg',
  );
  assert.equal(
    fallbackAppDataDir({ platform: 'linux', env: {}, homeDir: '/home/me' }),
    join('/home/me', '.config'),
  );
});

test('resolveBootstrapUserData survives app.getPath("appData") and userData failures', () => {
  const throwingApi = {
    getPath(name) {
      throw new Error(`Failed to get '${name}' path`);
    },
    getName: () => 'ahastudio',
    isPackaged: false,
    commandLine: {
      hasSwitch: () => false,
      getSwitchValue: () => '',
    },
  };
  const fallback = resolveBootstrapUserData(throwingApi, {
    platform: 'win32',
    env: { USERPROFILE: 'C:\\Users\\me' },
    homeDir: '',
  });
  assert.equal(fallback.userDataRoot, join('C:\\Users\\me', 'AppData', 'Roaming', DEV_APP_DATA_DIR_NAME));
  assert.equal(fallback.electronDefault, null);
  assert.equal(fallback.electronDefaultExisted, true);

  const explicitApi = {
    getPath(name) {
      if (name === 'appData') throw new Error("Failed to get 'appData' path");
      return join('D:', 'custom-profile');
    },
    getName: () => 'ahastudio',
    isPackaged: true,
    commandLine: {
      hasSwitch: (flag) => flag === 'user-data-dir',
      getSwitchValue: (flag) => (flag === 'user-data-dir' ? join('D:', 'custom-profile') : ''),
    },
  };
  const explicit = resolveBootstrapUserData(explicitApi, { platform: 'win32', env: {}, homeDir: '' });
  assert.equal(explicit.userDataRoot, join('D:', 'custom-profile'));
  assert.equal(explicit.electronDefault, null);

  const explicitBothThrowApi = {
    getPath(name) {
      throw new Error(`Failed to get '${name}' path`);
    },
    getName: () => 'ahastudio',
    isPackaged: true,
    commandLine: {
      hasSwitch: (flag) => flag === 'user-data-dir',
      getSwitchValue: (flag) => (flag === 'user-data-dir' ? join('D:', 'switch-profile') : ''),
    },
  };
  assert.equal(
    resolveBootstrapUserData(explicitBothThrowApi, { platform: 'win32', env: {}, homeDir: '' }).userDataRoot,
    join('D:', 'switch-profile'),
  );
});
