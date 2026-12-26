// Hidden Electron with real preload, IPC, React stage and composers. Synthetic drivers only.
// Optional arguments: renderer source checkout and matching compiled Electron directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import electron from 'electron';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(root, '.phase2-smoke-'));
try {
  await build({
    stdin: { resolveDir: resolve(process.argv[2] ?? root), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { Profiler, memo } from 'react';
      import { AgentSessionView } from './src/components/AgentSessionView';
      import { SwarmMemberSessionView } from './src/components/swarm/SwarmMemberSessionView';
      import { RetainedStageHost } from './src/components/workspace/RetainedStageHost';
      import { timelineSnapshotStore as store } from './src/lib/timeline-snapshot-store';
      import { agentSessionClient as client } from './src/lib/agent-session-client';
      const root = createRoot(document.getElementById('root'));
      const wins = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, type: 'agent-session', title: id,
        workerId: 'agent-session-00000000-0000-4000-8000-' + String(i).padStart(12, '0') }));
      window.commits = {};
      window.detail = i => store.getState(wins[i].workerId).timeline;
      window.summary = i => store.getActivity ? store.getActivity(wins[i].workerId) : window.detail(i);
      window.info = i => client.getSnapshot().find(s => s.id === wins[i].workerId);
      for (const win of wins) (store.openActivity ?? store.open).call(store, win.workerId);
      const Tab = memo(AgentSessionView);
      window.show = (primary, secondary = null) => root.render(
        <RetainedStageHost items={wins} activeId={primary} secondaryId={secondary} overlayOpen={false}
          renderItem={(win, {hidden, interactive}) =>
            <Profiler id={win.id} onRender={id => window.commits[id] = (window.commits[id] || 0) + 1}>
              <Tab win={win} hidden={hidden} interactive={interactive} />
            </Profiler>
          } />
      );
      window.show('a');
      window.showMember = kind => {
        const member = { id: 'm1', cwd: 'C:/demo', name: 'test', brief: 'task', handle: 'test', title: 'test', state: 'working',
          status: 'running', cliId: 'pi', timelineHandle: 'swarm:m1', pendingPermissions: [], grantRequests: [] };
        const props = kind === 'swarm' ? { member, detail: { session: { id: 'team' } } }
          : { workstreamAgent: { workstreamId: 'ws', agent: member } };
        root.render(<SwarmMemberSessionView key={kind} {...props} onBackToSwarm={() => {}} />);
      };
    ` },
    bundle: true, jsx: 'automatic', format: 'esm', outfile: join(dir, 'ui.js'),
    loader: { '.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl' },
    // Use the development build on both sides so Profiler records subtree commits.
    define: { 'process.env.NODE_ENV': '"development"' },
  });
  writeFileSync(join(dir, 'index.html'), '<link rel="stylesheet" href="ui.css"><style>.workspace-stage-slot{height:480px;width:760px}.agent-session-view{height:100%;display:flex;flex-direction:column}.asv-turn-slot{min-height:110px}</style><div id="root"></div><script type="module" src="./ui.js"></script>');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'aha-phase2-smoke', type: 'module', main: 'main.mjs' }));
  writeFileSync(join(dir, 'main.mjs'), `
    import { app, BrowserWindow, ipcMain } from 'electron';
    import { pathToFileURL } from 'node:url';
    import { resolve } from 'node:path';
    import assert from 'node:assert/strict';
    import { setTimeout as delay } from 'node:timers/promises';
    const dist = ${JSON.stringify(resolve(process.argv[3] ?? 'dist-electron'))};
    app.setPath('userData', process.cwd());
    app.disableHardwareAcceleration();
    void app.whenReady().then(run).catch(error => { console.error(error); app.exit(1); });
    async function run() {
      const mod = file => import(pathToFileURL(resolve(dist, file + '.js')).href);
      const { AgentSessionManager } = await mod('orchestration/agent-session-manager');
      const { driverCapabilities } = await mod('agent-drivers/driver-capabilities');
      const { registerAgentSessionsIpc } = await mod('ipc/agent-sessions');
      const win = new BrowserWindow({ show: false, webPreferences: {
        contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: resolve(dist, 'preload.cjs'),
      } });
      ipcMain.handle('git:status', () => ({ ok: true, entries: [] }));
      ipcMain.handle('git:diff', () => ({ ok: true, diff: '' }));
      ipcMain.handle('theme:set-source', () => {});
      ipcMain.handle('workspace-state:get', () => null);
      ipcMain.handle('memory:overview', () => ({ ok: false }));
      win.webContents.on('console-message', event => {
        if (event.level === 'error') console.error(event.message.slice(0, 400));
      });
      const manager = new AgentSessionManager({});
      const watches = new Set();
      const ipc = registerAgentSessionsIpc({ liveWindow: () => win, timelineWatches: watches }, manager);
      const sessions = [0,1,2,3].map(i => manager.track({
        id: 'agent-session-00000000-0000-4000-8000-' + String(i).padStart(12, '0'), provider: 'pi',
        title: 'Sample', cwd: process.cwd(), policy: 'read-only', permission: { permissionMode: 'ask', readOnly: true },
        network: false, providerSessionId: null, pendingQuestions: [], queued: [], status: 'running',
        capabilities: driverCapabilities('pi'), createdAt: 1,
      }));
      for (const {timeline} of sessions) {
        for (let i = 0; i < 12; i++) {
          timeline.beginTurn({ dispatchId: 'd' + i, prompt: 'row ' + i });
          timeline.completeTurn({ status: 'completed' });
        }
        timeline.beginTurn({ dispatchId: 'live', prompt: 'stream' });
      }
      const js = code => win.webContents.executeJavaScript(code);
      const wait = async code => {
        for (let i = 0; i < 160; i++) {
          if (await js(code)) return;
          await delay(25);
        }
        throw new Error('timeout ' + code + ' ' + await js('document.body.innerText.slice(0,300)'));
      };
      await win.loadFile('index.html');
      await wait('window.info?.(0) && window.detail(0)?.turns.length===13 && document.querySelector("textarea")!==null');
      const gated = await js('!!window.vibeMeet.agentSessions.watchTimeline');
      if (${!process.argv[2]}) assert.ok(gated, 'missing timeline subscription API');
      await js(\`window.slot = id => document.querySelector('[data-stage-tab="' + id + '"]');
        window.box = () => slot('a').querySelector('textarea');
        window.scroller = () => slot('a').querySelector('.asv-scroll');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(box(),'保留我的草稿');
        box().dispatchEvent(new Event('input',{bubbles:true}));\`);
      await wait('box().value==="保留我的草稿" && scroller().scrollHeight>900');
      await delay(120);
      await js('scroller().scrollTop = scroller().scrollHeight');
      await delay(100);
      await js('scroller().scrollTop = 220');
      await wait('!!slot("a").querySelector(".asv-to-bottom")');
      await delay(100);
      const top = await js('scroller().scrollTop');
      assert.ok(top > 100);
      for (const id of ['b','c','d','b']) {
        await js('show("' + id + '")');
        await wait('slot("' + id + '")?.querySelector(".asv-turn-list")!==null && !!slot("' + id + '")?.querySelector(".asv-turn-list")');
        await delay(80);
      }
      if (gated) assert.deepEqual([...watches], [sessions[1].info.id]);
      await js('window.commits = {}');
      const delta = (i, text) => sessions[i].timeline.apply({ type: 'delta', id: 'reply', kind: 'message', field: 'text', delta: text });
      for (let k = 0; k < 12; k++) {
        for (let i = 0; i < 4; i++) delta(i, 'text' + k + ' ');
        await delay(75);
      }
      await delay(200);
      const commits = await js('window.commits');
      if (gated) {
        assert.equal(await js('window.detail(0).turns.at(-1).items.length'), 0);
        assert.ok(commits.b > 0);
        assert.ok((commits.a ?? 0) + (commits.c ?? 0) + (commits.d ?? 0) < 12, JSON.stringify(commits));
      }
      const approval = { approvalId: 'check', dispatchId: 'live', method: 'm', tool: 'test', status: 'pending' };
      sessions[0].timeline.upsertApproval(approval);
      await wait('summary(0)?.turns.at(-1).items.some(x=>x.status==="pending")');
      sessions[0].timeline.upsertApproval({ ...approval, status: 'approved' });
      sessions[2].timeline.completeTurn({ status: 'completed' });
      await wait('summary(2)?.turns.at(-1).status==="completed"');
      await js('show("a","b")');
      await wait('detail(0)?.turns.at(-1).items[0]?.text?.includes("text11") && !!slot("a").querySelector(".asv-turn-list")');
      await delay(150);
      assert.equal(await js('box().value'), '保留我的草稿');
      const restored = await js('scroller().scrollTop');
      assert.ok(Math.abs(top-restored) <= 3, 'scroll ' + top + ' -> ' + restored);
      if (gated) assert.equal(watches.size, 2);
      delta(0, 'left'); delta(1, 'right');
      await wait('detail(0).turns.at(-1).items[0].text.endsWith("left") && detail(1).turns.at(-1).items[0].text.endsWith("right")');
      if (gated) {
        const { WorkerTimeline, WorkerTimelinePatchCoalescer } = await mod('orchestration/worker-timeline');
        for (const kind of ['workstream', 'swarm']) {
          const handle = kind + ':m1';
          const channel = kind === 'swarm' ? 'swarm:member-timeline' : 'workstream:agent-timeline';
          const batch = new WorkerTimelinePatchCoalescer(patch => win.webContents.send(channel + '-patch', patch), 40, undefined, watches);
          const tl = new WorkerTimeline({ workerHandle: handle, cliId: 'pi', model: null, readOnly: false, onPatch: c => batch.push(c) });
          tl.beginTurn({ dispatchId: 'turn', prompt: 'start-' + kind });
          ipcMain.handle(channel, () => ({ ok: true, timeline: tl.snapshot() }));
          await js('showMember("' + kind + '")');
          await wait('document.body.innerText.includes("start-' + kind + '")');
          assert.deepEqual([...watches], [handle]);
          tl.apply({ type: 'delta', id: 'reply', kind: 'message', field: 'text', delta: 'visible-' + kind });
          await wait('document.body.innerText.includes("visible-' + kind + '")');
          await js('document.querySelectorAll(".swarm-ms-tabs button")[1].click()');
          await delay(120);
          assert.equal(watches.size, 0);
          tl.apply({ type: 'delta', id: 'reply', kind: 'message', field: 'text', delta: ' catchup-' + kind });
          await js('document.querySelectorAll(".swarm-ms-tabs button")[0].click()');
          await wait('document.body.innerText.includes("catchup-' + kind + '")');
          batch.dispose();
        }
      }
      console.log('Phase2 UI OK', JSON.stringify({ gated, commits, top, restored, version: process.versions.electron }));
      ipc.dispose();
      app.exit(0);
    }
  `);
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [dir], { cwd: dir, env, timeout: 40000, encoding: 'utf8' });
  if (result.error) throw new Error(result.stdout + result.stderr, { cause: result.error });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Phase2 UI OK/);
  console.log(result.stdout.trim());
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
