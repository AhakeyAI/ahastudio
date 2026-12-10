import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { ensureMicrophoneAccess } from '../dist-electron/microphone-access.js';
import { validateMacSignature } from '../scripts/verify-macos-signing.mjs';

function deps(status, askResult = true) {
  const calls = { ask: 0, help: 0, settings: 0 };
  return {
    calls,
    value: {
      platform: 'darwin',
      getStatus: () => status,
      askForAccess: async () => { calls.ask += 1; return askResult; },
      showDeniedHelp: async () => { calls.help += 1; return true; },
      openSettings: async () => { calls.settings += 1; },
    },
  };
}

test('first macOS launch asks for native microphone access', async () => {
  const { calls, value } = deps('not-determined', true);
  assert.equal(await ensureMicrophoneAccess(value, false), true);
  assert.deepEqual(calls, { ask: 1, help: 0, settings: 0 });
});

test('previous denial shows native recovery help and opens Microphone settings', async () => {
  const { calls, value } = deps('denied');
  assert.equal(await ensureMicrophoneAccess(value, true), false);
  assert.deepEqual(calls, { ask: 0, help: 1, settings: 1 });
});

test('non-macOS does not invoke macOS permission APIs', async () => {
  const { calls, value } = deps('not-determined');
  value.platform = 'linux';
  assert.equal(await ensureMicrophoneAccess(value, true), true);
  assert.deepEqual(calls, { ask: 0, help: 0, settings: 0 });
});

test('macOS package declares microphone privacy and audio-input entitlement', async () => {
  const [entitlements, builderConfig, packageJson] = await Promise.all([
    readFile(new URL('../build/entitlements.mac.plist', import.meta.url), 'utf8'),
    readFile(new URL('../electron-builder.json', import.meta.url), 'utf8'),
    readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ]);

  assert.match(entitlements, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/);
  assert.doesNotMatch(entitlements, /com\.apple\.security\.device\.microphone/);

  const config = JSON.parse(builderConfig);
  assert.equal(typeof config.mac.extendInfo.NSMicrophoneUsageDescription, 'string');
  assert.ok(config.mac.extendInfo.NSMicrophoneUsageDescription.length > 0);
  assert.equal(config.mac.identity, undefined, 'release config must allow certificate discovery');
  const scripts = JSON.parse(packageJson).scripts;
  assert.match(scripts.dist, /dist-current-platform\.mjs/);
  assert.match(scripts['dist:dmg'], /build-mac-dmg\.mjs/);
});

test('macOS signing validation accepts ad-hoc local builds only when explicitly allowed', () => {
  const entitlements = '<key>com.apple.security.device.audio-input</key><true/>';
  const adhocDetails = 'Signature=adhoc\nTeamIdentifier=not set\n';
  assert.throws(
    () => validateMacSignature(adhocDetails, entitlements),
    /Developer ID TeamIdentifier/,
  );
  assert.doesNotThrow(() => validateMacSignature(adhocDetails, entitlements, { allowAdhoc: true }));

  const developerIdDetails = 'Authority=Developer ID Application: Example\nTeamIdentifier=TEAMID\n';
  assert.doesNotThrow(() => validateMacSignature(developerIdDetails, entitlements));
});
