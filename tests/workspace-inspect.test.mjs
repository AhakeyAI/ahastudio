import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, parse } from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspectWorkspaceDirectory } from '../dist-electron/git/workspace-inspect.js';

test('four workspace states, restrictions and zero-write inspection', async t => {
  const base = mkdtempSync(join(tmpdir(), 'aha-inspect-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const folder = join(base, 'folder'), repo = join(base, 'repo');
  mkdirSync(folder); mkdirSync(repo);
  assert.deepEqual(readdirSync(folder), []);
  assert.deepEqual((await inspectWorkspaceDirectory(folder)).kind, 'folder');
  assert.deepEqual(readdirSync(folder), []);
  assert.equal((await inspectWorkspaceDirectory(folder, { gitPath: null })).gitInstalled, false);
  assert.equal((await inspectWorkspaceDirectory(join(base, 'missing'))).code, 'not-found');
  assert.equal((await inspectWorkspaceDirectory(parse(base).root, { checkSelectable: true })).code, 'restricted-path');
  assert.equal((await inspectWorkspaceDirectory(homedir(), { checkSelectable: true })).code, 'restricted-path');
  assert.equal((await inspectWorkspaceDirectory(folder, { checkSelectable: true, userData: base })).code, 'restricted-path');
  symlinkSync(folder, join(base, 'link'));
  assert.equal((await inspectWorkspaceDirectory(join(base, 'link'))).code, 'symlink-unsafe');
  execFileSync('git', ['init', '-q', repo]);
  const unborn = await inspectWorkspaceDirectory(repo);
  assert.equal(unborn.gitState, 'unborn'); assert.equal(unborn.head, null);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'initial']);
  assert.equal((await inspectWorkspaceDirectory(repo)).gitState, 'ready');
  const dubious = await inspectWorkspaceDirectory(folder, { runGit: async () => ({ exitCode: 128, stderr: 'fatal: detected dubious ownership in repository', stdout: '', truncated: false }) });
  assert.equal(dubious.ok, false); assert.equal(dubious.code, 'dubious-ownership');
  const denied = await inspectWorkspaceDirectory(folder, { runGit: async () => ({ exitCode: 128, stderr: 'fatal: permission denied', stdout: '', truncated: false }) });
  assert.equal(denied.code, 'permission-denied');
  const corrupt = join(base, 'corrupt'); mkdirSync(corrupt); writeFileSync(join(corrupt, '.git'), 'garbage');
  const bad = await inspectWorkspaceDirectory(corrupt);
  assert.equal(bad.ok, false); assert.equal(bad.code, 'git-corrupt');
});

test('workspace IPC inspect and init use the real userData root while shell keeps runtime', async t => {
  const { ipcMain } = await import('electron');
  const { registerGitIpc } = await import('../dist-electron/ipc/git.js');
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  assert.match(source, /userDataDir: \(\) => paths\.runtime/);
  assert.match(source, /profileUserDataDir: \(\) => paths\.userData/);
  const base = mkdtempSync(join(tmpdir(), 'aha-inspect-ipc-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const userData = join(base, 'userdata'), outside = join(base, 'outside');
  mkdirSync(userData); mkdirSync(outside);
  const nested = join(userData, 'profiles'); mkdirSync(nested);
  const runtime = join(userData, 'runtime'); mkdirSync(runtime);
  const handlers = new Map();
  const previous = ipcMain.handle;
  ipcMain.handle = (channel, handler) => handlers.set(channel, handler);
  t.after(() => { ipcMain.handle = previous; });
  const refreshed = [];
  registerGitIpc({ liveWindow: () => ({ webContents: { id: 7, send() {} } }), getCurrentCwd: () => outside,
    userDataDir: () => runtime, profileUserDataDir: () => userData }, async (repo) => {
    refreshed.push(repo);
    if (refreshed.length === 2) throw Error('synthetic durable failure');
  });
  const invoke = (channel, cwd) => handlers.get(channel)({ sender: { id: 7 } }, channel === 'git:init' ? { cwd } : { cwd, checkSelectable: true });
  for (const path of [userData, nested, runtime]) {
    assert.equal((await invoke('workspace:inspect', path)).code, 'restricted-path');
    assert.equal((await invoke('git:init', path)).code, 'restricted-path');
    assert.equal(readdirSync(path).includes('.git'), false);
  }
  assert.equal((await invoke('workspace:inspect', outside)).ok, true);
  assert.equal(refreshed.length, 0);
  const initialized = await invoke('git:init', outside);
  assert.equal(initialized.gitState, 'unborn');
  assert.deepEqual(refreshed, [initialized]);
  assert.equal((await invoke('git:init', outside)).ok, false);
  assert.equal(refreshed.length, 1);
  const failed = join(base, 'nosync');
  mkdirSync(failed);
  const sync = await invoke('git:init', failed);
  assert.equal(sync.ok, false);
  assert.match(sync.error, /已初始化.*重新探测/);
  assert.equal((await invoke('workspace:inspect', failed)).kind, 'git');
  assert.equal((await invoke('git:init', failed)).ok, false);
  assert.equal(refreshed.length, 2);
});

test('macOS /tmp alias is safe before realpath while an ordinary symlink remains blocked', async t => {
  if (process.platform !== 'darwin') return t.skip('macOS alias only');
  const base = mkdtempSync('/tmp/aha-inspect-alias-');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const folder = join(base, 'folder'); mkdirSync(folder);
  assert.equal((await inspectWorkspaceDirectory(folder, { gitPath: null })).ok, true);
  symlinkSync(folder, join(base, 'link'));
  assert.equal((await inspectWorkspaceDirectory(join(base, 'link'), { gitPath: null })).code, 'symlink-unsafe');
});
