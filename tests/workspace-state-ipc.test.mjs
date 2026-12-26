import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveRuntimeCwd } from '../dist-electron/orchestration/codex-runtime-diagnostics.js';
import { installWorkspaceState } from '../dist-electron/persistence/workspace-state-store.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { ipcMain } from 'electron';
import { registerShellPtyIpc } from '../dist-electron/ipc/shell-pty.js';

test('workspace state IPC keeps the layout in app-state.db and rejects payloads outside the schema', async (t) => {
  const userData = await mkdtemp(join(tmpdir(), 'aha-ws-ipc-'));
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, fn) => handlers.set(channel, fn));
  const contents = Object.assign(new EventEmitter(), { id: 7, send() {} });
  registerShellPtyIpc({
    liveWindow: () => ({ webContents: contents }),
    getCurrentCwd: () => undefined,
    userDataDir: () => userData,
  });
  const call = (name, payload) => handlers.get(`workspace-state:${name}`)({ sender: { id: 7 } }, payload);
  const valid = {
    version: 1,
    windows: [{ id: 'activity-default', type: 'activity', title: '工作区' }],
    activeWindowId: 'activity-default',
  };

  // Before the Profile is open there is no layout store and nothing is written anywhere.
  assert.deepEqual(await call('get', {}), { ok: true, state: null });
  assert.deepEqual(await call('set', valid), { ok: true });
  assert.deepEqual(await readdir(userData), []);

  let profile = await openProfile(join(userData, 'profile'));
  t.after(async () => {
    await profile.close();
    await rm(userData, { recursive: true, force: true, maxRetries: 4 });
  });
  await installWorkspaceState(profile.appState);
  assert.deepEqual(await call('get', {}), { ok: true, state: null });
  assert.deepEqual(await call('set', valid), { ok: true });
  assert.deepEqual(await call('get', {}), { ok: true, state: valid });

  const rejected = await call('set', { ...valid, windows: [{ ...valid.windows[0], unknownField: 1 }] });
  assert.equal(rejected.ok, false, 'a payload outside the schema is reported, not silently accepted');

  await profile.close();
  profile = await openProfile(join(userData, 'profile'));
  await installWorkspaceState(profile.appState);
  assert.deepEqual(await call('get', {}), { ok: true, state: valid }, 'a rejected save leaves the stored state intact');
  assert.deepEqual((await readdir(userData)).sort(), ['profile']);
});

test('runtime diagnostics use home when the saved layout cannot be read', () => {
  const home = tmpdir();
  assert.equal(resolveRuntimeCwd({ read() { throw new SyntaxError('broken'); } }, home), home);
  assert.equal(resolveRuntimeCwd({ read: () => ({ windows: [{ id: 'a', cwd: home }], activeWindowId: 'a' }) }, '/nowhere'), home);
});
