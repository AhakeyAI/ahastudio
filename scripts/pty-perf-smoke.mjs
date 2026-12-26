// Hidden Electron 45 with real preload, registerShellPtyIpc, RetainedStageHost,
// ShellTerminal and @xterm/xterm. Uses a mocked PtyHost for deterministic bursts.
// Optional arguments: renderer source checkout and matching compiled dist-electron directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import electron from 'electron';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(root, '.pty-smoke-'));
try {
  await build({
    stdin: {
      resolveDir: resolve(process.argv[2] ?? root),
      loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { Profiler, memo } from 'react';
        import { ShellTerminal } from './src/components/ShellTerminal';
        import { RetainedStageHost } from './src/components/workspace/RetainedStageHost';
        import { terminalSessionStore } from './src/lib/terminal-session-store';

        const root = createRoot(document.getElementById('root'));
        const wins = ['a', 'b', 'c'].map((id) => ({ id, type: 'terminal', title: id }));
        window.commits = {};
        window.readBuffer = (id) => {
          const state = terminalSessionStore.getState(id);
          const session = window.__sessions?.[id];
          if (!session) return { state, text: '' };
          const buf = session.terminal.buffer.active;
          const lines = [];
          for (let i = 0; i < buf.length; i++) {
            const line = buf.getLine(i)?.translateToString(true);
            if (line) lines.push(line);
          }
          return { state, text: lines.join('\\n') };
        };
        const origAcquire = terminalSessionStore.acquire.bind(terminalSessionStore);
        window.__sessions = {};
        terminalSessionStore.acquire = (id, transport) => {
          const s = origAcquire(id, transport);
          window.__sessions[id] = s;
          return s;
        };
        const Tab = memo(function Tab({ win, hidden }) {
          return <ShellTerminal terminalId={win.id} stageHidden={hidden} isActivePane={!hidden} />;
        });
        window.show = (primary, secondary = null) => root.render(
          <RetainedStageHost
            items={wins}
            activeId={primary}
            secondaryId={secondary}
            overlayOpen={false}
            renderItem={(win, { hidden }) => (
              <Profiler id={win.id} onRender={(id) => { window.commits[id] = (window.commits[id] || 0) + 1; }}>
                <Tab win={win} hidden={hidden} />
              </Profiler>
            )}
          />
        );
        window.show('a');
      `,
    },
    bundle: true,
    jsx: 'automatic',
    format: 'esm',
    outfile: join(dir, 'ui.js'),
    loader: { '.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' },
  });
  writeFileSync(join(dir, 'index.html'), '<link rel="stylesheet" href="ui.css"><style>.workspace-stage-slot{height:480px;width:760px}.shell-terminal{height:100%}</style><div id="root"></div><script type="module" src="./ui.js"></script>');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'aha-pty-smoke', type: 'module', main: 'main.mjs' }));
  writeFileSync(join(dir, 'main.mjs'), `
    import { app, BrowserWindow, ipcMain } from 'electron';
    import { pathToFileURL } from 'node:url';
    import { resolve } from 'node:path';
    import assert from 'node:assert/strict';
    import { setTimeout as delay } from 'node:timers/promises';

    const dist = ${JSON.stringify(resolve(process.argv[3] ?? 'dist-electron'))};
    app.setPath('userData', process.cwd());
    app.disableHardwareAcceleration();
    void app.whenReady().then(run).catch((error) => { console.error(error); app.exit(1); });

    async function run() {
      const mod = (file) => import(pathToFileURL(resolve(dist, file + '.js')).href);
      const { registerShellPtyIpc } = await mod('ipc/shell-pty');
      const { getPtyHost } = await mod('pty-host');
      const { AgentStatusStore } = await mod('agent/agent-status-store');

      const host = getPtyHost();
      const emitters = new Map();
      host.spawn = () => 9001;
      host.onData = (id, cb) => { emitters.set(id, cb); return () => emitters.delete(id); };
      host.onExit = () => () => {};
      host.replayBuffer = () => Buffer.alloc(0);
      host.resize = () => true;
      host.kill = (id) => { emitters.delete(id); return true; };

      const win = new BrowserWindow({
        show: false,
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          backgroundThrottling: false,
          preload: resolve(dist, 'preload.cjs'),
        },
      });
      ipcMain.handle('theme:set-source', () => ({ shouldUseDarkColors: true }));
      win.webContents.on('console-message', (event) => {
        if (event.level === 'error') console.error(event.message.slice(0, 400));
      });

      const ipcStats = { visible: 0, hidden: 0, binary: 0, restores: 0 };
      const origSend = win.webContents.send.bind(win.webContents);
      win.webContents.send = (channel, payload) => {
        if (channel === 'shell-pty:data') {
          if (payload.data instanceof Uint8Array) ipcStats.binary += 1;
          if (payload.ptyId === 'local-b') ipcStats.visible += 1;
          else ipcStats.hidden += 1;
        } else if (channel === 'shell-pty:restore') {
          ipcStats.restores += 1;
        }
        return origSend(channel, payload);
      };

      const ptyWatches = new Set();
      const statusStore = new AgentStatusStore();
      const ctrl = registerShellPtyIpc({
        ptyWatches,
        agentStatusStore: statusStore,
        getCurrentCwd: () => process.cwd(),
        liveWindow: () => win,
      });

      const js = (code) => win.webContents.executeJavaScript(code);
      const wait = async (code) => {
        for (let i = 0; i < 160; i++) {
          if (await js(code)) return;
          await delay(25);
        }
        throw new Error('timeout: ' + code);
      };

      await win.loadFile('index.html');
      const gated = await js('!!window.vibeMeet.shellPty.watch');
      if (${!process.argv[2]}) assert.ok(gated, 'missing shellPty.watch API');

      // Mount all 3 terminal tabs into RetainedStageHost, ending with b active (a and c hidden).
      for (const id of ['a', 'b', 'c', 'b']) {
        await js('show("' + id + '")');
        await wait('window.__sessions?.["' + id + '"]?.getSnapshot().phase === "running"');
        await delay(50);
      }
      if (gated) assert.deepEqual([...ptyWatches], ['local-b']);

      // Reset counters before concurrent burst.
      ipcStats.visible = ipcStats.hidden = ipcStats.binary = ipcStats.restores = 0;
      await js('window.commits = {}');

      // Visible b: 200 small chunks; hidden a: 150 small chunks (~18 KiB <= 256 KiB); hidden c: 600 x 1 KiB flood (> 256 KiB).
      for (let i = 0; i < 200; i++) {
        emitters.get('local-b')(i === 199 ? 'B-END-199\\r\\n' : ('b-line-' + i + ' ' + 'x'.repeat(80) + '\\r\\n'));
        if (i < 150) {
          emitters.get('local-a')(i === 149 ? 'A-END-149\\r\\n' : ('a-line-' + i + ' ' + 'y'.repeat(100) + '\\r\\n'));
        }
        if (i % 50 === 49) await delay(22);
      }
      const floodLine = ('c-flood-' + 'z'.repeat(1010)).slice(0, 1022) + '\\r\\n';
      for (let i = 0; i < 600; i++) {
        emitters.get('local-c')(i === 599 ? 'C-END-599\\r\\n' : floodLine);
      }
      await delay(80);

      await wait('readBuffer("b").text.includes("B-END-199")');
      const burstStats = { ...ipcStats };
      const commits = await js('window.commits');

      // Main-process tracker saw hidden outputs in real time.
      assert.match(ctrl.tracker.captureTail('local-a', 4000, 40), /A-END-149/);
      assert.match(ctrl.tracker.captureTail('local-c', 4000, 40), /C-END-599/);

      if (gated) {
        assert.equal(burstStats.hidden, 0, 'hidden terminals received zero data IPC');
        assert.ok(burstStats.visible > 0 && burstStats.visible <= 20, 'visible PTY coalesced frames: ' + burstStats.visible);
        assert.equal(burstStats.binary, burstStats.visible, 'all data IPC frames are binary Uint8Array');
        assert.equal((commits.a ?? 0) + (commits.c ?? 0), 0, 'zero React commits on hidden terminals');
      }

      // Reveal small-burst hidden tab a: flushes raw bytes directly without restore.
      const restoresBeforeA = ipcStats.restores;
      await js('show("a")');
      await wait('readBuffer("a").text.includes("A-END-149")');
      if (gated) assert.equal(ipcStats.restores, restoresBeforeA, 'small hidden buffer flushed without restore');

      // Reveal flooded hidden tab c: recovers cleanly via authoritative screenSnapshot restore.
      await js('show("c")');
      await wait('readBuffer("c").text.includes("C-END-599")');
      if (gated) assert.equal(ipcStats.restores, restoresBeforeA + 1, 'flooded hidden tab recovered via restore');

      // Split view (a + b): both watched and receive live coalesced output simultaneously.
      await js('show("a", "b")');
      await delay(60);
      if (gated) assert.equal(ptyWatches.size, 2);
      emitters.get('local-a')('SPLIT-A-LIVE\\r\\n');
      emitters.get('local-b')('SPLIT-B-LIVE\\r\\n');
      await wait('readBuffer("a").text.includes("SPLIT-A-LIVE") && readBuffer("b").text.includes("SPLIT-B-LIVE")');

      console.log('PTY UI OK', JSON.stringify({ gated, burstStats, commits, version: process.versions.electron }));
      ctrl.dispose?.();
      app.exit(0);
    }
  `);
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [dir], { cwd: dir, env, timeout: 40000, encoding: 'utf8' });
  if (result.error) throw new Error(result.stdout + result.stderr, { cause: result.error });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /PTY UI OK/);
  console.log(result.stdout.trim());
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
