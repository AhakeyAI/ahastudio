import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { app, safeStorage } from 'electron';
import { getSettings } from '../dist-electron/store.js';

test('v1 settings migrate voice polish secrets and remove obsolete broadcast preferences', () => {
  const userData = app.getPath('userData');
  mkdirSync(userData, { recursive: true });
  const file = join(userData, 'settings.json');
  const legacy = {
    authMode: 'apikey',
    anthropicApiKeyEncrypted: safeStorage.encryptString('legacy-secret').toString('base64'),
    anthropicBaseUrl: 'https://legacy.example.test',
    anthropicModel: 'legacy-model',
    voicePolishEnabled: true,
    handheldMode: 'handheld',
    voiceLockEnabled: true,
    collaboration: { hubUrl: 'https://hub.example.test', ownerId: 'saved-owner', enabled: true },
    xfyunAsr: { appId: 'xf-app', apiKey: 'xf-key', apiSecret: 'xf-secret' },
    selectedVoiceName: 'Tingting',
    voiceGuidanceDismissed: true,
    speechFilterMode: 'off',
    reportModeEnabled: true,
    uiFontScale: 1.2,
  };
  writeFileSync(file, JSON.stringify(legacy), 'utf8');

  const migrated = getSettings();
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.voicePolishApiKey, 'legacy-secret');
  assert.equal(migrated.voicePolishBaseUrl, 'https://legacy.example.test');
  assert.equal(migrated.voicePolishModel, 'legacy-model');
  assert.equal(migrated.voicePolishEnabled, true);
  assert.equal(migrated.handheldMode, 'handheld');
  assert.equal(migrated.voiceLockEnabled, true);
  assert.deepEqual(migrated.xfyunAsr, legacy.xfyunAsr);
  assert.deepEqual(migrated.collaboration, legacy.collaboration);
  for (const removed of [
    'authMode', 'anthropicApiKeyEncrypted', 'anthropicBaseUrl', 'anthropicModel',
    'selectedVoiceName', 'voiceGuidanceDismissed', 'speechFilterMode',
    'reportModeEnabled', 'uiFontScale',
  ]) {
    assert.equal(Object.hasOwn(migrated, removed), false, `${removed} must not survive migration`);
  }

  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.schemaVersion, 2);
  assert.deepEqual(disk.collaboration, legacy.collaboration);
  assert.equal(disk.voicePolishApiKey, undefined);
  assert.equal(typeof disk.voicePolishApiKeyEncrypted, 'string');
  assert.equal(disk.xfyunAsr, undefined);
  assert.equal(typeof disk.xfyunAsrEncrypted, 'string');
  const backup = JSON.parse(readFileSync(join(userData, 'settings.json.v1.bak'), 'utf8'));
  assert.equal(backup.xfyunAsr, undefined);
  assert.deepEqual(JSON.parse(safeStorage.decryptString(Buffer.from(backup.xfyunAsrEncrypted, 'base64'))), legacy.xfyunAsr);
  assert.equal(backup.anthropicApiKeyEncrypted, legacy.anthropicApiKeyEncrypted);
  assert.equal(backup.selectedVoiceName, legacy.selectedVoiceName);
});

test('migration is idempotent when v2 settings are loaded again', () => {
  const migrated = getSettings();
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(existsSync(join(app.getPath('userData'), 'settings.json.v1.bak')), true);
});

test('a corrupted legacy backup does not block loading healthy v2 settings', async () => {
  const userData = app.getPath('userData');
  const backup = join(userData, 'settings.json.v1.bak');
  writeFileSync(backup, '{corrupt json', 'utf8');
  const freshStore = await import('../dist-electron/store.js?corrupt-bak');
  const loaded = freshStore.getSettings();
  assert.equal(loaded.schemaVersion, 2);
  assert.equal(loaded.voicePolishApiKey, 'legacy-secret');
  assert.deepEqual(loaded.collaboration, { hubUrl: 'https://hub.example.test', ownerId: 'saved-owner', enabled: true });
  assert.equal(readFileSync(backup, 'utf8'), '{corrupt json');
});

test('healthy settings load when backup encryption is unavailable', async (t) => {
  const dir = app.getPath('userData');
  mkdirSync(dir, { recursive: true });
  const settings = { schemaVersion: 2, handheldMode: 'desktop',
    collaboration: { hubUrl: 'https://hub.example.test', ownerId: 'saved-owner', enabled: false } };
  const backup = join(dir, 'settings.json.v1.bak');
  const legacy = JSON.stringify({ anthropicApiKey: 'fixture-key' });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
  writeFileSync(backup, legacy);
  t.mock.method(safeStorage, 'isEncryptionAvailable', () => false);
  const store = await import('../dist-electron/store.js?backup-encryption');
  assert.deepEqual(store.getSettings(), settings);
  assert.equal(readFileSync(backup, 'utf8'), legacy);
});
