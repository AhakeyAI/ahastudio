import assert from 'node:assert/strict';
import test from 'node:test';
import { ipcMain } from 'electron';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CollaborationConfiguration } from '../dist-electron/collaboration/configuration.js';
import { registerCollaborationIpc } from '../dist-electron/ipc/collaboration.js';
import * as desktopIpc from '../dist-electron/ipc/desktop.js';
import * as settingsIpc from '../dist-electron/ipc/settings.js';
import * as settingsWindow from '../dist-electron/ipc/settings-window.js';
import * as settingsMigration from '../dist-electron/settings-migration.js';
import * as localCli from '../dist-electron/local-cli.js';

test('UI preference validation keeps handheld mode out of voice preferences', () => {
  assert.equal(typeof desktopIpc.buildUiPreferencesUpdate, 'function');
  assert.deepEqual(
    desktopIpc.buildUiPreferencesUpdate({ handheldMode: 'desktop' }),
    { ok: true, next: { handheldMode: 'desktop' } },
  );
  assert.equal(desktopIpc.buildUiPreferencesUpdate({ handheldMode: 'tablet' }).ok, false);
  assert.equal(desktopIpc.buildUiPreferencesUpdate(null).ok, false);
});

test('settings deep links accept only real sections', () => {
  assert.equal(typeof settingsWindow.normalizeSettingsSection, 'function');
  for (const section of ['appearance', 'terminal', 'voice-input', 'cli-agents']) {
    assert.equal(settingsWindow.normalizeSettingsSection(section), section);
  }
  for (const section of ['backends-unconfigured', 'voice', '', null, 42]) {
    assert.equal(settingsWindow.normalizeSettingsSection(section), null);
  }
});

test('CLI inventory includes unsupported or uninstalled entries with detection state', () => {
  assert.equal(typeof localCli.listLocalCliInventory, 'function');
  const inventory = localCli.listLocalCliInventory();
  assert.deepEqual(
    inventory.map(entry => entry.id),
    ['codex', 'claude', 'opencode', 'qoder', 'kimi', 'qwen', 'pi', 'antigravity', 'grok', 'gemini'],
  );
  for (const entry of inventory) {
    assert.equal(typeof entry.label, 'string');
    assert.equal(typeof entry.command, 'string');
    assert.equal(entry.installed, entry.binaryPath !== null);
    if (!entry.installed) assert.equal(entry.binaryPath, null);
  }
});

test('orchestration settings validation and v2 migration preserve valid preferences', () => {
  assert.equal(typeof settingsIpc.buildOrchestrationSettingsUpdate, 'function');
  const updated = settingsIpc.buildOrchestrationSettingsUpdate({
    confirmBeforeDispatch: 'always-ui',
    defaultWorktree: false,
    peerMessagingMode: 'hub-only',
    agentProfiles: { gemini: { enabled: true, specialty: '调研与文档' } },
  });
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.settings, {
    confirmBeforeDispatch: 'always-ui',
    defaultWorktree: false,
    defaultCrossDevice: false,
    peerMessagingMode: 'hub-only',
    agentProfiles: { gemini: { enabled: true, specialty: '调研与文档' } },
  });
  assert.equal(settingsIpc.buildOrchestrationSettingsUpdate({ confirmBeforeDispatch: 'invalid' }).ok, false);
  assert.equal(settingsIpc.buildOrchestrationSettingsUpdate({ peerMessagingMode: 'invalid' }).ok, false);
  assert.equal(settingsIpc.buildOrchestrationSettingsUpdate({ unknownField: 1 }).ok, false);

  const migrated = settingsMigration.migrateSettings({
    schemaVersion: 2,
    orchestration: updated.settings,
  });
  assert.equal(migrated.changed, false);
  assert.deepEqual(migrated.settings.orchestration, updated.settings);
});

test('collaboration settings actions only accept the main and current settings windows', async (t) => {
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, handler) => handlers.set(channel, handler));
  const saved = [];
  const deviceUpdates = [];
  const registered = [];
  const service = {
    getStatus: () => ({ connected: true }),
    registerAccount: async (...input) => {
      registered.push(input);
      return { recoveryCode: 'test-code' };
    },
    configuration: {
      getDeviceConfig: () => undefined,
      listProjects: () => [],
      getAutoPrepare: () => saved.at(-1),
      configureAutoPrepare: async (input) => { saved.push(input); },
      configureDevice: async (...input) => { deviceUpdates.push(input); },
    },
  };
  let settingsId = 22;
  registerCollaborationIpc(service, () => undefined, () => 11, () => settingsId);
  const actions = [
    ['configure-device', { acceptingTasks: true }, deviceUpdates],
    ['configure-auto-prepare', { enabled: true, directory: 'repo-cache', allowRemotePush: true, allowOriginApproval: false }, saved],
    ['register-account', { hubUrl: 'https://example.invalid', login: 'test-account', password: 'fixture-password' }, registered],
  ];
  for (const [channel, payload, calls] of actions) {
    const invoke = (id) => handlers.get('collaboration:' + channel)({ sender: { id } }, payload);
    settingsId = 22;
    await assert.rejects(invoke(33), /设置窗口/);
    assert.equal(calls.length, 0);
    await invoke(22);
    settingsId = null;
    await assert.rejects(invoke(22), /设置窗口/);
    assert.equal(calls.length, 1);
    await invoke(11);
    assert.equal(calls.length, 2);
  }
});

test('the accepting switch saves device and auto-prepare policy together without requiring GitHub login', async () => {
  let device = { config: { acceptingTasks: false, maxConcurrency: 3, agents: [] },
    projects: { revoked: { authorized: false } } };
  let writes = 0;
  let changes = 0;
  const configuration = new CollaborationConfiguration({
    device: () => device,
    async updateDevice(_key, change) { writes += 1; device = change(device); },
  }, () => ({ key: 'fixture' }), () => [], () => { changes += 1; }, () => assert.fail('check GitHub during preparation'));
  assert.equal(configuration.getAutoPrepare().allowOriginApproval, true);
  await configuration.configureDevice(true);
  assert.equal(writes, 1);
  assert.equal(device.config.acceptingTasks, true);
  assert.equal(device.config.maxConcurrency, 3);
  assert.deepEqual(device.autoPrepare, {
    enabled: true, directory: join(homedir(), 'AhaStation', 'repos'),
    allowRemotePush: true, allowOriginApproval: true, revision: 1,
  });
  assert.equal(device.projects.revoked.authorized, false);
  await configuration.configureDevice(false);
  assert.equal(writes, 2);
  assert.equal(device.config.acceptingTasks, false);
  assert.equal(device.autoPrepare.enabled, false);
  assert.equal(device.autoPrepare.revision, 2);
  assert.equal(changes, 2);
});

test('startup migration enables default auto-prepare for legacy accepting devices while preserving custom settings', async () => {
  const defaultDir = join(homedir(), 'AhaStation', 'repos');
  const devices = {
    legacyMissing: { config: { acceptingTasks: true, maxConcurrency: 2, agents: [] } },
    legacyDefaultDir: {
      config: { acceptingTasks: true, maxConcurrency: 2, agents: [] },
      autoPrepare: { enabled: true, directory: defaultDir, allowRemotePush: true, allowOriginApproval: false, revision: 2 },
    },
    customDir: {
      config: { acceptingTasks: true, maxConcurrency: 2, agents: [] },
      autoPrepare: { enabled: true, directory: join(homedir(), 'custom-repos'), allowRemotePush: true, allowOriginApproval: false, revision: 2 },
    },
    notAccepting: { config: { acceptingTasks: false, maxConcurrency: 2, agents: [] } },
  };
  let writes = 0;
  let changes = 0;
  const configuration = new CollaborationConfiguration({
    device: (key) => devices[key],
    async updateDevice(key, change) { writes += 1; devices[key] = change(devices[key]); },
  }, () => ({ key: 'legacyMissing' }), () => [], () => { changes += 1; }, () => assert.fail('must not call gh'));

  assert.equal(await configuration.ensureAcceptingAutoPrepare('legacyMissing'), true);
  assert.deepEqual(devices.legacyMissing.autoPrepare, {
    enabled: true, directory: defaultDir, allowRemotePush: true, allowOriginApproval: true, revision: 1,
  });
  assert.equal(changes, 1);
  assert.equal(await configuration.ensureAcceptingAutoPrepare('legacyMissing'), false);

  assert.equal(await configuration.ensureAcceptingAutoPrepare('legacyDefaultDir'), true);
  assert.deepEqual(devices.legacyDefaultDir.autoPrepare, {
    enabled: true, directory: defaultDir, allowRemotePush: true, allowOriginApproval: true, revision: 3,
  });

  assert.equal(await configuration.ensureAcceptingAutoPrepare('customDir'), false);
  assert.equal(devices.customDir.autoPrepare.allowOriginApproval, false);
  assert.equal(await configuration.ensureAcceptingAutoPrepare('notAccepting'), false);
  assert.equal(devices.notAccepting.autoPrepare, undefined);
  assert.equal(writes, 2);
});
