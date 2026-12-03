import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveRuntimeCwd } from '../dist-electron/orchestration/codex-runtime-diagnostics.js';
import { WorkspaceStateStore } from '../dist-electron/persistence/workspace-state-store.js';
import { ipcMain } from 'electron';
import { registerShellPtyIpc } from '../dist-electron/ipc/shell-pty.js';

test('workspace state IPC hands the renderer only a schema-valid state and reports rejected saves', async (t) => {
  const userData = await mkdtemp(join(tmpdir(), 'aha-ws-ipc-'));
  const file = join(userData, 'workspace-state.json');
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, fn) => handlers.set(channel, fn));
  const warn = t.mock.method(console, 'warn', () => {});
  const contents = Object.assign(new EventEmitter(), { id: 7, send() {} });
  registerShellPtyIpc({
    liveWindow: () => ({ webContents: contents }),
    getCurrentCwd: () => undefined,
    userDataDir: () => userData,
  });
  const call = (name, payload) => handlers.get(`workspace-state:${name}`)({ sender: { id: 7 } }, payload);

  // A hand-edited or older file must not reach the renderer as if it were valid.
  await writeFile(file, JSON.stringify({ version: 1, windows: 'not-an-array', activeWindowId: null }));
  assert.equal((await call('get', {})).ok, false);
  assert.equal(warn.mock.callCount(), 1, 'the ignored state is logged');

  const valid = {
    version: 1,
    windows: [{ id: 'activity-default', type: 'activity', title: '工作区' }],
    activeWindowId: 'activity-default',
  };
  assert.equal((await call('set', valid)).ok, false);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).windows, 'not-an-array');
  await unlink(file);
  assert.deepEqual(await call('get', {}), { ok: true, state: null });
  assert.deepEqual(await call('set', valid), { ok: true });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), valid);
  assert.deepEqual(await call('get', {}), { ok: true, state: valid });

  const rejected = await call('set', { ...valid, windows: [{ ...valid.windows[0], unknownField: 1 }] });
  assert.equal(rejected.ok, false, 'a payload outside the schema is reported, not silently accepted');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), valid, 'a rejected save leaves the stored state intact');
});

test('runtime diagnostics use home when the saved layout is corrupt', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aha-runtime-layout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'workspace-state.json');
  await writeFile(file, '{broken');
  const store = new WorkspaceStateStore(() => file);
  assert.equal(resolveRuntimeCwd(store, dir), dir);
  assert.throws(() => store.read(), SyntaxError);
  assert.equal(await readFile(file, 'utf8'), '{broken');
});
