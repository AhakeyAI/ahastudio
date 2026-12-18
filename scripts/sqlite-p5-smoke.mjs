// Real Electron main + preload + production renderer. No real userData or agent quota.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import electron from 'electron';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(root,'.sqlite-p5-smoke-'));
const home = join(dir,'home');
const data = join(dir,'data');
try {
  for (const folder of [home,data]) mkdirSync(folder, { mode: 0o700 });
  for (const name of ['dist-electron','dist']) cpSync(join(root,name),join(dir,name), { recursive:true });
  const p = await openProfile(join(data,'sqlite-preview','profiles','default'));
  try {
    await p.orchestration.createTask({ workstreamId:'ws_default', title:'修复数据库迁移失败', at: 1 });
  } finally { await p.close(); }
  writeFileSync(join(dir,'package.json'), JSON.stringify({ name:'aha-sqlite-p5-probe',type:'module',main:'boot.mjs' }));
  writeFileSync(join(dir,'boot.mjs'), `
    import { app, dialog } from 'electron';
    import { Worker } from 'node:worker_threads';
    import { writeFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    app.setPath('userData', ${JSON.stringify(data)});
    app.setPath('sessionData', ${JSON.stringify(data)});
    app.disableHardwareAcceleration();
    dialog.showErrorBox = (title, text) => { console.error(title, text); app.exit(2); };
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(message, ...args) {
      if (message?.cmd?.type === 'close') this.once('exit', code => console.log('worker closed', code));
      return post.call(this, message, ...args);
    };
    app.once('browser-window-created', (_, win) => {
      win.hide();
      win.webContents.once('did-finish-load', async () => {
        try {
          const js = code => win.webContents.executeJavaScript(code);
          const result = await js(${JSON.stringify('(' + exercise.toString() + ')()')});
          assert.ok(result.app > 0 && result.runtime > 0 && result.search > 0 && result.free > 0 && result.rebuilds >= 2);
          if (process.env.P5_CAPTURE) writeFileSync(process.env.P5_CAPTURE, (await win.webContents.capturePage()).toPNG());
          console.log('P5 renderer OK',process.versions.electron,process.versions.node,JSON.stringify(result));
          app.quit();
        } catch (err) { console.error(err); app.exit(1); }
      });
    });
    await import('./dist-electron/main.js');
  `);
  const env = { ...process.env, HOME:home, USERPROFILE:home, APPDATA:home, LOCALAPPDATA:home };
  for (const key of ['ELECTRON_RUN_AS_NODE','VITE_DEV_SERVER_URL','CLAUDE_CONFIG_DIR','CODEX_HOME','GEMINI_CLI_HOME']) delete env[key];
  const child = spawnSync(electron, [dir], { cwd:dir, env, timeout:45000, encoding:'utf8' });
  if (child.error) throw child.error;
  assert.equal(child.status,0,child.stdout + child.stderr);
  assert.match(child.stdout,/P5 renderer OK/);
  assert.equal(child.stdout.match(/worker closed 0/g)?.length,2,child.stdout + child.stderr);
  console.log(child.stdout);
} finally { await rm(dir,{ recursive:true, force:true, maxRetries:8, retryDelay:150 }); }

async function exercise() {
  const wait = async fn => {
    for (let i=0; i<150; i++) {
      const value = fn();
      if (value) return value;
      await new Promise(r=>setTimeout(r,100));
    }
    throw new Error('UI timeout ' + fn.toString() + ' ' + document.body.innerText.slice(0,500));
  };
  const click = async text => (await wait(() => [...document.querySelectorAll('button')].find(b => !b.disabled && b.textContent.trim() === text))).click();
  (await wait(() => document.querySelector('button[aria-label="全局搜索与存储"]'))).click();
  const input = await wait(() => document.querySelector('input[aria-label="搜索历史"]'));
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'迁移');
  input.dispatchEvent(new Event('input',{ bubbles:true }));
  await wait(() => document.querySelector('.profile-search-list article')?.innerText.includes('修复数据库迁移失败'));
  await click('存储');
  await wait(() => document.querySelector('.profile-search dl')?.innerText.includes('磁盘可用'));
  await click('重建索引');
  await wait(() => document.body.innerText.includes('索引已重建'));
  await wait(() => document.querySelector('.profile-search-list article')?.innerText.includes('修复数据库迁移失败'));
  const api = window.vibeMeet.profileSearch;
  if ((await api.query('数据库')).value?.hits.length !== 1) throw new Error('query after rebuild failed');
  return (await api.usage()).value;
}
