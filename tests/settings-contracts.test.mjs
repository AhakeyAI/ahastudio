import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { ipcMain } from 'electron';
import ts from 'typescript';
import * as desktopIpc from '../dist-electron/ipc/desktop.js';
import * as settingsIpc from '../dist-electron/ipc/settings.js';
import * as settingsWindow from '../dist-electron/ipc/settings-window.js';
import * as localCli from '../dist-electron/local-cli.js';
import { agentScheduling } from '../dist-electron/orchestration/orchestration-settings.js';

const sectionsSource = readFileSync(new URL('../src/lib/settings-sections.ts', import.meta.url), 'utf8');
const sections = await import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(sectionsSource, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
}).outputText).toString('base64')}`);

test('agent permission IPC denies every sender when no trust callback is configured', async () => {
  const handlers = new Map();
  const original = ipcMain.handle;
  ipcMain.handle = (channel, handler) => handlers.set(channel, handler);
  try {
    settingsIpc.registerSettingsIpc();
    for (const channel of ['settings:get-agent-permissions', 'settings:set-agent-permissions']) {
      const result = await handlers.get(channel)({ sender: { id: 99 } }, {});
      assert.equal(result.ok, false, channel);
      assert.match(result.error, /not an authorized/);
    }
  } finally {
    ipcMain.handle = original;
  }
});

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
  assert.equal(sections.SETTINGS_SECTIONS.length, 12);
  for (const { id: section } of sections.SETTINGS_SECTIONS) {
    assert.equal(settingsWindow.normalizeSettingsSection(section), section);
  }
  for (const section of ['backends-unconfigured', 'voice', '', null, 42]) {
    assert.equal(settingsWindow.normalizeSettingsSection(section), null);
  }
});

test('settings search ranks the setting itself first and covers other names for it', () => {
  const first = (query) => sections.searchSettings(query)[0];
  assert.equal(first('字号').settingId, 'terminal-font-size');
  assert.equal(first('更新渠道').settingId, 'update-channel');
  assert.equal(first('权限').section, 'agent-defaults');
  assert.equal(first('CODEX').section, 'cli-agents');
  assert.deepEqual(sections.searchSettings('   '), []);
  assert.deepEqual(sections.searchSettings('不存在的设置'), []);
});

test('every searchable setting exists on a settings page', () => {
  const dir = new URL('../src/components/', import.meta.url);
  const source = readdirSync(dir).filter((name) => name.endsWith('.tsx'))
    .map((name) => readFileSync(new URL(name, dir), 'utf8')).join('\n');
  for (const { settingId } of sections.SETTINGS_SEARCH_ENTRIES) {
    if (settingId) assert.match(source, new RegExp(`(?:settingId|data-setting-id)="${settingId}"`), settingId);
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

test('orchestration settings validation preserves valid preferences', () => {
  assert.equal(typeof settingsIpc.buildOrchestrationSettingsUpdate, 'function');
  const updated = settingsIpc.buildOrchestrationSettingsUpdate({
    swarmAutoTeam: false,
    workstreamAutoTeam: false,
    swarmAutoCleanup: false,
  });
  assert.equal(settingsIpc.buildOrchestrationSettingsUpdate({ workstreamsEnabled: false }).ok, false);
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.settings, {
    workstreamAutoTeam: false,
    swarmAutoCleanup: false,
  });
  const reenabled = settingsIpc.buildOrchestrationSettingsUpdate(
    { swarmAutoTeam: true, workstreamAutoTeam: true, swarmAutoCleanup: true },
    updated.settings,
  );
  assert.equal(reenabled.ok, true);
  // Only departures from the defaults are stored: plain conversations default off, Workstreams on.
  assert.deepEqual(reenabled.settings, { swarmAutoTeam: true });
  assert.equal(settingsIpc.buildOrchestrationSettingsUpdate({ workstreamAutoTeam: 'no' }).ok, false);

  assert.equal(settingsIpc.buildOrchestrationSettingsUpdate({ swarmAutoTeam: 'no' }).ok, false);
  assert.equal(settingsIpc.buildOrchestrationSettingsUpdate({ workstreamsEnabled: 1 }).ok, false);
  assert.equal(settingsIpc.buildOrchestrationSettingsUpdate({ confirmBeforeDispatch: 'always-ui' }).ok, false);
  assert.equal(settingsIpc.buildOrchestrationSettingsUpdate({ unknownField: 1 }).ok, false);
});

test('the plain-conversation and Workstream auto-team switches never move each other', () => {
  const build = settingsIpc.buildOrchestrationSettingsUpdate;
  // On and off again used to leave `swarmAutoTeam: false` behind, which switched Workstreams off too.
  const on = build({ swarmAutoTeam: true }, {});
  assert.deepEqual(on.settings, { swarmAutoTeam: true });
  assert.deepEqual(build({ swarmAutoTeam: false }, on.settings).settings, {});
  assert.deepEqual(build({ workstreamAutoTeam: false }, on.settings).settings, { swarmAutoTeam: true, workstreamAutoTeam: false });
  // A `false` saved before the split keeps Workstreams off until the person turns their own switch on.
  const legacy = { swarmAutoTeam: false };
  assert.deepEqual(build({ swarmAutoTeam: true }, legacy).settings, { swarmAutoTeam: true, workstreamAutoTeam: false });
  assert.deepEqual(build({ workstreamAutoTeam: true }, legacy).settings, {});
});

test('agent scheduling settings accept bounded integers and store only non-default values', () => {
  const build = settingsIpc.buildOrchestrationSettingsUpdate;
  const updated = build({ maxRunningAgents: 8, maxRunningAgentsPerCli: 0, agentStallWarningMinutes: 10 });
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.settings, { maxRunningAgents: 8, maxRunningAgentsPerCli: 0 });
  assert.deepEqual(build({ maxRunningAgents: 4 }, updated.settings).settings, { maxRunningAgentsPerCli: 0 });
  // Four per CLI is the default; two is a choice of the person's own and is kept.
  assert.equal(agentScheduling({}).maxRunningAgentsPerCli, 4);
  assert.deepEqual(build({ maxRunningAgentsPerCli: 4 }).settings, {});
  assert.deepEqual(build({ maxRunningAgentsPerCli: 2 }).settings, { maxRunningAgentsPerCli: 2 });
  assert.equal(agentScheduling({ maxRunningAgentsPerCli: 2 }).maxRunningAgentsPerCli, 2);
  for (const patch of [{ maxRunningAgents: -1 }, { maxRunningAgents: 1.5 }, { maxRunningAgentsPerCli: 99 }, { agentStallWarningMinutes: '10' }]) {
    assert.equal(build(patch).ok, false);
  }
});
