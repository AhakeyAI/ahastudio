// Run with Node after build:electron. Exercise early quit, then real main/preload against a blank
// local page so no CLI, remote content, or real renderer workspace is launched.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(root, '.sqlite-p1-smoke-'));
const home = join(dir, 'home');
const data = join(dir, 'data');
try {
  for (const folder of [home, data, join(dir, 'dist')]) mkdirSync(folder, { mode: 0o700 });
  cpSync(join(root, 'dist-electron'), join(dir, 'dist-electron'), { recursive: true });
  writeFileSync(join(data, 'settings.json'), '{invalid-legacy');
  writeFileSync(join(dir, 'dist/index.html'), '<!doctype html><title>SQLite IPC smoke</title>');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'aha-sqlite-p1-probe', type: 'module', main: 'boot.mjs' }));
  writeFileSync(join(dir, 'boot.mjs'), `
    import { app, dialog } from 'electron';
    import { Worker } from 'node:worker_threads';
    import assert from 'node:assert/strict';
    app.setPath('home', process.env.HOME);
    app.setPath('appData', process.env.HOME);
    app.setPath('userData', ${JSON.stringify(data)});
    app.setPath('sessionData', ${JSON.stringify(data)});
    app.disableHardwareAcceleration();
    dialog.showErrorBox = (title, text) => { console.error(title, text); app.exit(2); };
    // A fresh or valid existing Profile needs no startup dialog.
    dialog.showMessageBox = dialog.showOpenDialog = async options => {
      console.error('unexpected startup dialog', options?.message, options?.detail);
      app.exit(4);
    };
    // Observe the real worker close, not just a process exit that also frees OS locks.
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...args) {
      const cmd = message?.cmd;
      if (cmd?.type === 'close') this.once('exit', code => console.log('P1 worker closed', code));
      if (process.env.P1_WRITE === 'drain' && cmd?.call?.method === 'saveSettings') {
        console.log('P1 quit during accepted IPC');
        app.quit();
      }
      const result = post.call(this, message, ...args);
      if (process.env.P1_WRITE === 'early' && cmd?.call?.method === 'readWorkspace') {
        console.log('P1 early quit');
        app.quit();
      }
      return result;
    };
    app.once('browser-window-created', (_, win) => {
      if (process.env.P1_WRITE === 'early') app.exit(3);
      win.hide();
      win.webContents.once('did-finish-load', async () => {
        try {
          const call = (method, arg) => win.webContents.executeJavaScript('window.vibeMeet.' + method + '(' + (JSON.stringify(arg) ?? '') + ')');
          if (process.env.P1_WRITE === 'drain') {
            await call('uiPreferences.set', { handheldMode: 'desktop' });
            return;
          }
          if (process.env.P1_WRITE === 'yes') {
            assert.ok((await call('uiPreferences.set', { handheldMode: 'handheld' })).ok);
            assert.ok((await call('voiceInput.set', { voicePolishApiKey: 'synthetic-test-key' })).ok);
            assert.ok((await call('workspaceState.set', { version: 1, activeWindowId: 'p1', windows: [{ id: 'p1', title: 'test', type: 'activity' }] })).ok);
          }
          assert.equal((await call('uiPreferences.get')).handheldMode, process.env.P1_WRITE === 'yes' ? 'handheld' : 'desktop');
          assert.equal((await call('voiceInput.get')).voicePolishApiKeyConfigured, true);
          assert.equal((await call('workspaceState.get')).state.windows[0].id, 'p1');
          console.log('P1 IPC OK');
          app.quit();
        } catch (err) { console.error(err); app.exit(1); }
      });
    });
    const { localTools } = await import('./dist-electron/local-tools/service.js');
    localTools.systemLocations = false;
    localTools.npmProbe = 'done';
    await import('./dist-electron/main.js');
  `);
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'VITE_DEV_SERVER_URL', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME']) delete env[key];
  if (process.platform !== 'win32') env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  const args = [dir, `--user-data-dir=${data}`];
  if (process.platform === 'darwin') args.push('--use-mock-keychain');
  for (const phase of ['early', 'yes', 'drain', 'no']) {
    const child = spawnSync(electron, args, { cwd: root, env: { ...env, P1_WRITE: phase }, timeout: 30000, killSignal: 'SIGKILL', encoding: 'utf8' });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr);
    const marker = { early: /P1 early quit/, drain: /P1 quit during accepted IPC/ }[phase] ?? /P1 IPC OK/;
    assert.match(child.stdout, marker, child.stderr);
    assert.match(child.stdout, /P1 worker closed 0/, child.stderr);
    assert.doesNotMatch(child.stderr, /unexpected startup dialog/);
  }
  for (const file of ['profile.json', 'app-state.db', 'runtime.db']) assert.ok(existsSync(join(data, 'profiles/default', file)));
  assert.equal(readFileSync(join(data, 'settings.json'), 'utf8'), '{invalid-legacy', 'a retired settings.json is never touched');
  for (const name of ['workspace-state.json', 'worktree-setup', 'project-brain', 'sqlite-preview']) assert.ok(!existsSync(join(data, name)), name);
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
console.log('P1 Electron early quit / IPC write / drain / restart OK');
