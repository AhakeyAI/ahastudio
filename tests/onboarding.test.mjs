// B3 first-run onboarding: the guide opens by itself only when this run created the Profile, and
// how it ended is kept in the V3 settings document. Real temp Profiles, real settings writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ipcMain, webContents } from 'electron';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { createProfileBackup } from '../dist-electron/persistence/profile-backup.js';
import { describeStartup, restoreAtStartup, startProfile } from '../dist-electron/persistence/profile-startup.js';
import { getSettings, installSettings, updateSettings } from '../dist-electron/store.js';
import { createOnboardingHost, normalizeOnboardingRecord } from '../dist-electron/onboarding.js';
import { registerOnboardingIpc } from '../dist-electron/ipc/onboarding.js';

function tempRoot(t, prefix = 'aha-b3-onboarding-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  return root;
}

const startWith = (root, create = false) => startProfile({
  profilesRoot: join(root, 'profiles'), profileRoot: join(root, 'profiles', 'default'), open: openProfile, create,
});

/** One app run: open (or create) the Profile, install its settings, and wire the host like main.ts does. */
async function run(root, { create = false, now = () => 1_000 } = {}) {
  const result = await startWith(root, create);
  if (result.kind !== 'opened') return { result };
  await installSettings(result.profile.appState);
  const host = createOnboardingHost({ read: () => getSettings().onboarding, write: (record) => updateSettings({ onboarding: record }), now });
  if (result.created) await host.profileCreated();
  return { result, host, close: () => result.profile.close() };
}

test('first start text: welcome title, what the local workspace is, and that no project or repository is created', () => {
  const text = describeStartup('first-start');
  assert.equal(text.title, '欢迎使用 AhaStudio');
  assert.match(text.message, /欢迎使用 AhaStudio/);
  assert.match(text.detail, /设置.*对话.*任务/);
  assert.match(text.detail, /不会.*代码项目.*Git 仓库/);
  assert.match(text.detail, /备份/);
});

test('fresh install: only the run that created the Profile opens the guide; a later run never forces it', async (t) => {
  const root = tempRoot(t);
  const first = await startWith(root);
  assert.equal(first.kind, 'first-start', 'nothing exists until the person chooses');
  assert.deepEqual(readdirSync(root), []);

  const created = await run(root, { create: true });
  assert.equal(created.result.created, true);
  assert.deepEqual(created.host.snapshot(), { autoShow: true, status: 'pending' });
  assert.deepEqual(created.host.takeInitialSnapshot(), { autoShow: true, status: 'pending' });
  assert.deepEqual(created.host.takeInitialSnapshot(), { autoShow: false, status: 'pending' });
  await created.close();

  // Mid-exit: the person quit with the guide open. The next start opens the existing Profile.
  const again = await run(root, { create: true });
  assert.equal(again.result.created, false, 'create on a non-empty Profile does not count as creating it');
  assert.deepEqual(again.host.snapshot(), { autoShow: false, status: 'pending' });
  await again.close();
});

test('skip and completion are kept in the settings document and survive a restart; completion is never undone', async (t) => {
  const root = tempRoot(t);
  const created = await run(root, { create: true, now: () => 5_000 });
  const skipped = await created.host.report('skipped');
  assert.deepEqual(skipped, { autoShow: false, status: 'skipped' });
  assert.deepEqual(getSettings().onboarding, { status: 'skipped', at: 5_000, outcome: 'skipped' });
  await created.close();

  const next = await run(root);
  assert.deepEqual(next.host.snapshot(), { autoShow: false, status: 'skipped' });
  // Starting work from the reopened quick start later still records completion.
  assert.deepEqual(await next.host.report('chat'), { autoShow: false, status: 'completed' });
  assert.equal(getSettings().onboarding.outcome, 'chat');
  assert.deepEqual(await next.host.report('skipped'), { autoShow: false, status: 'completed' }, 'a skip never overwrites completion');
  assert.deepEqual(await next.host.report('terminal'), { autoShow: false, status: 'completed' });
  assert.equal(getSettings().onboarding.outcome, 'chat', 'the first completion stays');
  await next.close();

  const third = await run(root);
  assert.deepEqual(getSettings().onboarding, { status: 'completed', at: 1_000, outcome: 'chat' });
  assert.deepEqual(third.host.snapshot(), { autoShow: false, status: 'completed' });
  await third.close();
});

test('dismissing (Esc / close) stops the guide for this run only and writes nothing', async (t) => {
  const root = tempRoot(t);
  const created = await run(root, { create: true });
  const before = structuredClone(getSettings().onboarding);
  assert.deepEqual(await created.host.report('dismissed'), { autoShow: false, status: 'pending' });
  assert.deepEqual(getSettings().onboarding, before);
  await created.close();
});

test('an existing Profile never opens the guide, even with no record at all (older builds)', async (t) => {
  const root = tempRoot(t);
  const created = await startWith(root, true);
  await created.profile.close();
  const opened = await run(root, { create: true });
  assert.equal(opened.result.created, false);
  assert.equal(getSettings().onboarding, undefined, 'nothing is written for a Profile this run did not create');
  assert.deepEqual(opened.host.snapshot(), { autoShow: false, status: null });
  await opened.close();
});

test('a Profile restored from a backup into an empty directory does not open the guide', async (t) => {
  const source = tempRoot(t);
  const made = await startWith(source, true);
  const dir = join(source, 'profiles', 'default');
  try {
    await createProfileBackup(made.profile, { profileRoot: dir, backupsRoot: join(source, 'backups') });
  } finally { await made.profile.close(); }
  const generation = join(source, 'backups', readdirSync(join(source, 'backups')).find((name) => !name.startsWith('.')));

  const target = tempRoot(t);
  assert.equal((await startWith(target)).kind, 'first-start');
  await restoreAtStartup({ generationDir: generation, profilesRoot: join(target, 'profiles'), profileRoot: join(target, 'profiles', 'default'), openProfile });
  const restored = await run(target, { create: true });
  assert.equal(restored.result.created, false);
  assert.deepEqual(restored.host.snapshot(), { autoShow: false, status: null });
  await restored.close();
});

test('a missing database refuses to start and reports no creation, with or without create', async (t) => {
  const root = tempRoot(t);
  const made = await startWith(root, true);
  await made.profile.close();
  rmSync(join(root, 'profiles', 'default', 'runtime.db'));
  for (const create of [false, true]) {
    const result = await startWith(root, create);
    assert.equal(result.kind, 'failed');
    assert.equal('created' in result, false);
  }
});

test('stored records are normalized; malformed ones are dropped rather than guessed', () => {
  assert.equal(normalizeOnboardingRecord(null), null);
  assert.equal(normalizeOnboardingRecord({ status: 'done' }), null);
  assert.equal(normalizeOnboardingRecord(['pending']), null);
  assert.deepEqual(normalizeOnboardingRecord({ status: 'pending', at: -4 }), { status: 'pending', at: 0 });
  assert.deepEqual(normalizeOnboardingRecord({ status: 'completed', at: 3, outcome: 'chat', extra: 1 }), { status: 'completed', at: 3, outcome: 'chat' });
  assert.deepEqual(normalizeOnboardingRecord({ status: 'skipped', at: 3, outcome: 'nonsense' }), { status: 'skipped', at: 3 });
});

test('a write failure while recording the first start leaves the guide closed instead of throwing at start-up', async () => {
  const host = createOnboardingHost({ read: () => undefined, write: async () => { throw new Error('disk full'); } });
  await assert.rejects(host.profileCreated(), /disk full/);
  assert.deepEqual(host.snapshot(), { autoShow: false, status: null });
});

test('reports are serialized: concurrent outcomes never interleave writes', async () => {
  let stored;
  const writes = [];
  const host = createOnboardingHost({
    read: () => stored,
    write: async (record) => { writes.push(record.status); await new Promise((r) => setTimeout(r, 5)); stored = record; },
  });
  await host.profileCreated();
  await Promise.all([host.report('chat'), host.report('skipped'), host.report('terminal')]);
  assert.deepEqual(writes, ['pending', 'completed']);
  assert.equal(stored.outcome, 'chat');
});

test('ipc: only the main window reads or reports; the input is strictly validated; changes go to the main window only', async (t) => {
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, fn) => handlers.set(channel, fn));
  const sent = [];
  t.mock.method(webContents, 'getAllWebContents', () => [7, 9].map((id) => ({ id, send: (channel, payload) => sent.push({ id, channel, payload }) })));
  let stored;
  const host = createOnboardingHost({ read: () => stored, write: async (record) => { stored = record; } });
  await host.profileCreated();
  registerOnboardingIpc({ host, isMainWindow: (id) => id === 7 });
  const call = (channel, payload, sender = 7) => handlers.get(channel)({ sender: { id: sender } }, payload);

  const settingsWindow = await call('onboarding:get', {}, 9);
  assert.equal(settingsWindow.ok, false, 'the settings window never drives onboarding');
  assert.equal((await call('onboarding:report', { outcome: 'skipped' }, 9)).ok, false);
  assert.equal(stored.status, 'pending');

  assert.deepEqual(await call('onboarding:get', {}), { ok: true, autoShow: true, status: 'pending' });
  assert.deepEqual(await call('onboarding:get', {}), { ok: true, autoShow: false, status: 'pending' }, 'reload while open');
  assert.equal((await call('onboarding:get', { autoShow: true })).ok, false, 'unknown fields are refused');
  assert.equal((await call('onboarding:report', { outcome: 'completed' })).ok, false);
  assert.equal((await call('onboarding:report', { outcome: 'chat', at: 1 })).ok, false);
  assert.equal(stored.status, 'pending');

  assert.deepEqual(await call('onboarding:report', { outcome: 'workstream' }), { ok: true, autoShow: false, status: 'completed' });
  assert.deepEqual(sent, [{ id: 7, channel: 'onboarding:changed', payload: { autoShow: false, status: 'completed' } }]);
});
