import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { safeStorage } from 'electron';
import { getSettings, installSettings, updateSettings } from '../dist-electron/store.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';

test('settings refuse to persist before the Profile is open', async () => {
  const fresh = await import('../dist-electron/store.js?before-profile');
  assert.deepEqual(fresh.getSettings(), { schemaVersion: 2 });
  await assert.rejects(fresh.updateSettings({ handheldMode: 'desktop' }), /not open/);
  assert.equal(fresh.getSettings().handheldMode, undefined);
});

test('secret updates fail without safeStorage encryption; a failed write keeps the last accepted value', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-settings-'));
  let profile = await openProfile(join(dir, 'profile'));
  t.after(async () => {
    await profile.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  await installSettings(profile.appState);

  const original = safeStorage.isEncryptionAvailable;
  safeStorage.isEncryptionAvailable = () => false;
  try {
    await assert.rejects(updateSettings({ voicePolishApiKey: 'must-not-be-plaintext' }), /encryption/i);
  } finally {
    safeStorage.isEncryptionAvailable = original;
  }
  assert.equal(getSettings().voicePolishApiKey, undefined);
  const stored = await profile.appState.readSettings();
  assert.doesNotMatch(JSON.stringify(stored), /must-not-be-plaintext/);

  assert.equal((await updateSettings({ handheldMode: 'desktop' })).handheldMode, 'desktop');
  await profile.close();
  await assert.rejects(updateSettings({ handheldMode: 'handheld' }));
  assert.equal(getSettings().handheldMode, 'desktop');

  profile = await openProfile(join(dir, 'profile'));
  await installSettings(profile.appState);
  assert.equal(getSettings().handheldMode, 'desktop');
});
