// Run with Electron after build:electron. Session IPC is real; unrelated desktop services are stubbed.
const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const root = mkdtempSync(join(tmpdir(), 'aha-steer-ui-'));
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.once('quit', () => { try { rmSync(root, { recursive: true, force: true }); } catch {} });
app.whenReady().then(async () => {
  const { createServer } = await import('vite');
  const { AgentSessionManager } = await import('../../dist-electron/orchestration/agent-session-manager.js');
  const { CodexAppServerPilot } = await import('../../dist-electron/orchestration/codex-app-server-pilot.js');
  const { registerAgentSessionsIpc } = await import('../../dist-electron/ipc/agent-sessions.js');
  let scenario = 'normal';
  const native = process.argv.includes('--native') ? await require('./native-steer-model.cjs').nativeSteerModel(root) : null;
  const manager = new AgentSessionManager({
    launch: native?.launch ?? ((_id, cwd, events) => new CodexAppServerPilot(spawn(process.execPath,
      [join(__dirname, 'mock-codex-app-server.mjs'), scenario, join(root, 'trace.jsonl')],
      { cwd, stdio: 'pipe', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }), events, 2000, [], null)),
  });
  const server = await createServer({ server: { port: 0, host: '127.0.0.1' }, logLevel: 'error' });
  const win = new BrowserWindow({ show: false, webPreferences: { preload: join(__dirname, '../../electron/preload.cjs') } });
  const ipc = registerAgentSessionsIpc({ liveWindow: () => win, getCurrentCwd: () => root }, manager);
  ipcMain.handle('theme:set-source', () => {});
  ipcMain.handle('workspace-state:get', () => ({ ok: true, state: null }));
  ipcMain.handle('agent:list-statuses', () => ({ ok: true, statuses: [], hookPort: null }));
  ipcMain.handle('orchestration:get-snapshot', () => ({ ok: false, error: 'No fixture run' }));
  ipcMain.handle('settings:get-orchestration', () => ({}));
  const evaluate = code => win.webContents.executeJavaScript(code);
  const button = `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '立即引导')`;
  async function until(code) {
    for (let i = 0; i < 150; i++) {
      if (await evaluate(code)) return;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw Error(`Missing ${code}\n${await evaluate('document.body.innerText')}`);
  }
  async function type(text) {
    await evaluate("document.querySelector('textarea').focus()");
    await win.webContents.insertText(text);
    await until(`document.querySelector('textarea').value === ${JSON.stringify(text)}`);
  }
  try {
    await server.listen();
    for (scenario of native ? ['pi', 'claude-tool', 'claude-stop'] : ['normal', 'steer-rejected']) {
      native?.reset(scenario);
      const { id } = await manager.create({ cwd: root, policy: 'read-only',
        ...(native ? { provider: scenario === 'pi' ? 'pi' : 'claude' } : {}) });
      assert.equal((await manager.send(id, { text: native?.prompt ?? 'WAIT_FOR_INTERRUPT' })).status, 'accepted');
      if (native) {
        for (let i = 0; i < 180 && !native.requests; i++) await new Promise(r => setTimeout(r, 100));
        assert.equal(native.requests, 1, `first local Messages request (${scenario})`);
      }
      await win.loadURL(`http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/steer-session.html?id=${id}`);
      await until(`${button}?.disabled`);
      if (scenario === 'normal') {
        await type('下一轮再做');
        await evaluate(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
        await until(`document.querySelector('textarea').value === ''`);
      }
      await type('先核对边界条件');
      await evaluate(`${button}.click()`);
      if (native) {
        await until(`document.querySelector('#notice').textContent.includes('已送达')`);
        await until(`!(${button})`);
        assert.equal(native.sawCorrection, true, `${scenario}: guidance appears in actual second model input`);
        assert.equal(manager.getTimeline(id).turns.length, 1);
        assert.equal(manager.getTimeline(id).turns[0].status, 'completed');
        assert.equal(native.requests, 2);
        console.log(`PASS ${scenario}: 1 application turn, 2 model calls, correction reached second call`);
        await manager.close(id);
        continue;
      } else if (scenario === 'normal') {
        await until(`document.querySelector('#notice').textContent.includes('已送达') && document.querySelector('textarea').value === ''`);
        assert.equal(manager.list().find(s => s.id === id).queued.length, 1);
        await until(`document.body.innerText.includes('追加指令') && document.body.innerText.includes('先核对边界条件')`);
      } else {
        await until(`document.querySelector('#notice').textContent.includes('未接受')`);
        assert.equal(await evaluate("document.querySelector('textarea').value"), '先核对边界条件');
      }
      await manager.interrupt(id);
      await until(`!(${button})`);
    }
    if (!native) console.log('PASS: Enter queues, steering reaches the same turn, rejection preserves draft, idle hides steering');
  } finally {
    native?.close(); ipc.dispose(); await manager.dispose(); win.destroy(); await server.close();
  }
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
