// Hidden Electron smoke for the real preload, IPC handlers and React command row.
// Synthetic command stream and in-page clipboard sink. Run after build:electron.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import electron from 'electron';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(root, '.timeline-smoke-'));
try {
  await build({
    stdin: { resolveDir: root, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { TimelineHistoryContext } from './src/components/agent-session/timeline-history.tsx';
      import { WorkItemRow } from './src/components/agent-session/SessionWorkLog.tsx';
      import { applyWorkerTimelinePatch } from './src/lib/worker-timeline-model.ts';
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
      const root = createRoot(document.getElementById('root'));
      let state = null;
      const renderState = () => {
        window.item = state.turns.at(-1).items[0];
        const history = { readText: async input => {
          const response = await window.vibeMeet.agentSessions.timelineText({ ...input, id: state.workerHandle });
          if (!response.ok) throw new Error(response.error);
          return response.text;
        } };
        root.render(<TimelineHistoryContext.Provider value={history}>
          <WorkItemRow key={state.turns.at(-1).key} item={window.item} turnKey={state.turns.at(-1).key} />
        </TimelineHistoryContext.Provider>);
      };
      window.renderTurn = (workerHandle, turn) => {
        state = { ...(state ?? { workerHandle, seq: 999999 }), workerHandle, turns: [turn] };
        renderState();
      };
      window.vibeMeet.agentSessions.onTimelinePatch(patch => {
        const apply = () => {
          state = applyWorkerTimelinePatch(state, patch);
          renderState();
        };
        if (window.delayNextPatchMs > 0) {
          const ms = window.delayNextPatchMs;
          window.delayNextPatchMs = 0;
          window.delayedPatchQueued = true;
          setTimeout(apply, ms);
          return;
        }
        apply();
      });
    ` },
    bundle: true, jsx: 'automatic', format: 'esm', outfile: join(dir, 'ui.js'),
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  writeFileSync(join(dir, 'index.html'), '<div id="root"></div><script type="module" src="./ui.js"></script>');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'aha-timeline-smoke', type: 'module', main: 'main.mjs' }));
  writeFileSync(join(dir, 'main.mjs'), `
    import assert from 'node:assert/strict';
    import { app, BrowserWindow } from 'electron';
    import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
    import { TimelineJournal } from '../dist-electron/agent-runtime/timeline-journal.js';
    import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
    import { LiveCommandOutputs } from '../dist-electron/orchestration/worker-timeline.js';
    import { registerAgentSessionsIpc } from '../dist-electron/ipc/agent-sessions.js';
    import { resolve } from 'node:path';
    app.setPath('userData', process.cwd());
    app.disableHardwareAcceleration();
    void app.whenReady().then(run).catch(error => { console.error(error); app.exit(1); });
    async function run() {
      const win = new BrowserWindow({ show: false, webPreferences: {
        contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: resolve('../dist-electron/preload.cjs'),
      } });
      let profile = await openProfile(resolve('profile'));
      const journal = new TimelineJournal({ port: { writeHistory: batch => profile.history.writeHistory(batch) } });
      const manager = new AgentSessionManager({ history: {
        journal, port: { historyText: input => profile.history.historyText(input) }, sessions: [],
      } });
      const ipc = registerAgentSessionsIpc({ liveWindow: () => win, liveCommandOutputs: new LiveCommandOutputs() }, manager);
      await win.loadFile('index.html');
      const { timeline } = manager.track({ id: 'agent-session-00000000-0000-4000-8000-000000000001', provider: 'codex', createdAt: 1, providerSessionId: null });
      const js = code => win.webContents.executeJavaScript(code);
      const wait = async code => {
        for (let i = 0; i < 150; i++) {
          if (await js(code)) return;
          await new Promise(r => setTimeout(r, 20));
        }
        throw new Error('Timed out: ' + code + ' ' + await js('document.body.innerText.slice(0,120)'));
      };
      timeline.beginTurn({ dispatchId: 'd', prompt: 'run' });
      const output = 'FIRST' + '汉'.repeat(12000) + 'LAST';
      timeline.apply({ type: 'item', item: { kind: 'command', id: 'cmd', command: 'npm run build', output, status: 'running' } });
      const append = delta => timeline.apply({ type: 'delta', kind: 'command', id: 'cmd', field: 'output', delta });
      await wait('window.item?.liveOutput?.preview && document.querySelector(".asv-row-act") !== null');
      await js('document.querySelector(".asv-row-act").click()');
      await wait('window.copied?.endsWith("FIRST" + "汉".repeat(12000) + "LAST")');
      const toggle = () => js('document.querySelector(".asv-row-trigger").click()');
      await toggle();
      await wait('document.querySelector(".asv-term-out")?.textContent.startsWith("FIRST")');
      append('MORE');
      await wait('window.item?.liveOutput?.preview === false && document.querySelector(".asv-term-out")?.textContent.endsWith("MORE")');
      await toggle();
      await wait('!document.querySelector(".asv-term-out")');
      await js('new Promise(resolve => setTimeout(resolve, 60))');
      append('END');
      await wait('window.item.liveOutput?.preview && window.item.output.endsWith("END")');
      timeline.completeTurn({ status: 'completed' });
      await wait('!window.item.liveOutput && window.item.output.startsWith("FIRST") && window.item.output.endsWith("MOREEND")');
      await toggle();
      await wait('document.querySelector(".asv-term-out")?.textContent.endsWith("MOREEND")');
      timeline.beginTurn({ dispatchId: 'large', prompt: 'run' });
      timeline.apply({ type: 'item', item: { kind: 'command', id: 'cmd', command: 'npm run build', status: 'running' } });
      append('BEGIN' + 'x'.repeat(320000) + 'DONE');
      timeline.completeTurn({ status: 'completed' });
      await wait('window.item.fullText?.output === 320009 && document.querySelector(".asv-row-act") !== null');
      await journal.flush();
      await profile.close();
      profile = await openProfile(resolve('profile'));
      await js('document.querySelector(".asv-row-act").click()');
      await wait('window.copied?.endsWith("BEGIN" + "x".repeat(320000) + "DONE")');
      // Regression: an already-expanded command crossing 2,048 chars must not shrink or flash loading.
      timeline.beginTurn({ dispatchId: 'grow', prompt: 'run' });
      timeline.apply({ type: 'item', item: { kind: 'command', id: 'cmd', command: 'npm run grow', output: 'HEAD\\n' + 'a'.repeat(400), status: 'running' } });
      await wait('window.item?.command === "npm run grow" && !window.item.liveOutput');
      await toggle();
      await wait('document.querySelector(".asv-term-out")?.textContent.startsWith("HEAD")');
      await js(\`(() => {
        window.sawHeadDrop = false;
        window.sawLoadingNote = false;
        const target = document.querySelector(".asv-shell-detail");
        window.__obs = new MutationObserver(() => {
          const out = document.querySelector(".asv-term-out")?.textContent ?? "";
          if (!out.startsWith("HEAD")) window.sawHeadDrop = true;
          if (target.textContent.includes("正在加载实时输出")) window.sawLoadingNote = true;
        });
        window.__obs.observe(target, { childList: true, subtree: true, characterData: true });
      })()\`);
      append('b'.repeat(4000) + 'TAIL');
      await wait('document.querySelector(".asv-term-out")?.textContent.endsWith("TAIL")');
      append('!');
      await wait('window.item?.liveOutput?.preview === false && document.querySelector(".asv-term-out")?.textContent.endsWith("TAIL!")');
      assert.equal(await js('window.__obs.disconnect(); window.sawHeadDrop || window.sawLoadingNote'), false);
      timeline.completeTurn({ status: 'completed' });
      await wait('!window.item?.liveOutput && window.item?.status === "completed"');
      // Regression: copy clicked in the race after main forgot the token on completion still copies full output.
      timeline.beginTurn({ dispatchId: 'race', prompt: 'run' });
      timeline.apply({ type: 'item', item: { kind: 'command', id: 'cmd', command: 'npm run race', output: 'RACE_A' + 'r'.repeat(4000) + 'RACE_B', status: 'running' } });
      await wait('window.item?.command === "npm run race" && window.item?.liveOutput?.preview === true');
      await js('window.copied = null; window.delayNextPatchMs = 10; window.delayedPatchQueued = false');
      timeline.completeTurn({ status: 'completed' });
      await wait('window.delayedPatchQueued === true');
      await js('document.querySelector(".asv-row-act").click()');
      await wait('window.copied?.endsWith("RACE_A" + "r".repeat(4000) + "RACE_B")');
      // Regression: crash-recovered oversized command (session_blobs shorter than fullText.output) still copies.
      timeline.beginTurn({ dispatchId: 'crash', prompt: 'run' });
      timeline.apply({ type: 'item', item: { kind: 'command', id: 'cmd', command: 'npm run crash', status: 'running' } });
      const crashBody = 'CRASH_HEAD' + 'z'.repeat(80000) + 'TAIL_HOLD';
      append(crashBody);
      await wait('window.item?.command === "npm run crash" && window.item?.fullText?.output === ' + crashBody.length);
      await journal.flush();
      await profile.close();
      profile = await openProfile(resolve('profile'));
      await profile.history.recoverHistory({ now: Date.now() });
      const page = await profile.history.historyPage({ sessionId: 'agent-session-00000000-0000-4000-8000-000000000001' });
      const recoveredTurn = page.turns.find(t => t.dispatchId === 'crash');
      const storedText = await profile.history.historyText({ sessionId: 'agent-session-00000000-0000-4000-8000-000000000001', turnKey: recoveredTurn.key, itemId: 'cmd', field: 'output' });
      assert.ok(storedText.total > 0 && storedText.total < recoveredTurn.items[0].fullText.output);
      await js('window.copied = null; window.renderTurn(' + JSON.stringify('agent-session-00000000-0000-4000-8000-000000000001') + ', ' + JSON.stringify(recoveredTurn) + ')');
      await wait('window.item?.status === "failed" && window.item?.command === "npm run crash"');
      await js('document.querySelector(".asv-row-act").click()');
      await wait('window.copied === ' + JSON.stringify('npm run crash' + String.fromCharCode(10) + storedText.text));
      ipc.dispose();
      await manager.dispose();
      await journal.close();
      await profile.close();
      console.log('Timeline UI OK', process.versions.electron);
      app.exit(0);
    }
  `);
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [dir], { cwd: dir, env, timeout: 30000, encoding: 'utf8' });
  if (result.error) throw new Error(result.stdout + result.stderr, { cause: result.error });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Timeline UI OK/);
  console.log(result.stdout.trim());
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
