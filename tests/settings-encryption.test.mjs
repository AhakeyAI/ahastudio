import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { app, safeStorage } from 'electron';
import { getSettings, updateSettings } from '../dist-electron/store.js';

test('secret updates fail without safeStorage encryption and never enter the cache as plaintext', (t) => {
  const original = safeStorage.isEncryptionAvailable;
  safeStorage.isEncryptionAvailable = () => false;
  t.after(() => { safeStorage.isEncryptionAvailable = original; });

  assert.throws(
    () => updateSettings({ voicePolishApiKey: 'must-not-be-plaintext' }),
    /encryption/i,
  );
  assert.equal(getSettings().voicePolishApiKey, undefined);

  const file = join(app.getPath('userData'), 'settings.json');
  assert.equal(existsSync(file), false);
});

test('a failed settings write leaves the last accepted value in memory', () => {
  const file = join(app.getPath('userData'), 'settings.json');
  mkdirSync(file);
  try {
    assert.throws(() => updateSettings({ handheldMode: 'handheld' }));
    assert.equal(getSettings().handheldMode, undefined);
  } finally {
    rmdirSync(file);
  }
  assert.equal(updateSettings({ handheldMode: 'desktop' }).handheldMode, 'desktop');
});
