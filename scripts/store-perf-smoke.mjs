// Hidden Electron 45 React <Profiler> smoke for Item #2:
// Measures actual React commit counts on TerminalSettingsPanel, StageTabBar, SwarmSessionDock,
// WorkstreamAskUserCard, and 30 mounted TaskChips in SessionMarkdown, plus Swarm LRU cache bounds.
// Optional argument: source checkout path (e.g. ../perf-phase2 for baseline comparison).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import electron from 'electron';

const root = fileURLToPath(new URL('../', import.meta.url));
const sourceRoot = resolve(process.argv[2] ?? root);
const isCurrent = sourceRoot === resolve(root);
const dir = mkdtempSync(join(root, '.store-smoke-'));

try {
  await build({
    stdin: {
      resolveDir: sourceRoot,
      loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { Profiler } from 'react';
        import { TooltipProvider } from './src/components/ui';
        import { TerminalSettingsPanel } from './src/components/TerminalSettingsPanel';
        import { StageTabBar } from './src/components/StageTabBar';
        import { SwarmSessionDock } from './src/components/swarm/SwarmSessionDock';
        import { WorkstreamAskUserCard } from './src/components/workstream/WorkstreamAskUserCard';
        import { WorkstreamSidebarSwitcher } from './src/components/workstream/WorkstreamSidebarSwitcher';
        import { SessionMarkdown } from './src/components/agent-session/SessionMarkdown';
        import { terminalSessionStore } from './src/lib/terminal-session-store';
        import { swarmClient } from './src/lib/swarm-client';
        import { workstreamClient, WorkstreamScopeContext } from './src/lib/workstream-client';

        // Deterministic mocked transports for workstream, swarm, and agentSessions.
        const at = '2026-12-23T10:00:00.000Z';
        const swarmIds = Array.from({ length: 12 }, (_, i) => 'sw_' + i);
        const swarmSeq = new Map(swarmIds.map((id) => [id, 1]));
        const swarmListeners = new Set();
        const wsListeners = new Set();
        const wsTasks = {
          ws_0: Array.from({ length: 30 }, (_, i) => ({
            id: 'TASK-' + (i + 1), workstreamId: 'ws_0', title: 'Task ' + (i + 1), status: 'todo',
            notes: '', executionMode: 'standalone', repoId: 'r1', assigneeAgentId: null, deliveryTarget: 'none',
            links: [], fields: {}, createdBySessionId: null, createdAt: at, updatedAt: at, completedAt: null,
          })),
          ws_1: [{
            id: 'TASK-1', workstreamId: 'ws_1', title: 'Other Task', status: 'todo',
            notes: '', executionMode: 'standalone', repoId: 'r2', assigneeAgentId: null, deliveryTarget: 'none',
            links: [], fields: {}, createdBySessionId: null, createdAt: at, updatedAt: at, completedAt: null,
          }],
        };
        let wsTick = 0;
        const makeWsSnap = (activeId) => ({
          workstreams: [
            { id: 'ws_0', title: 'WS Zero', goal: '', status: 'active', isDefault: true, orchestratorCwd: '/repo/0', repos: [], swarmSessionIds: [], createdAt: at, updatedAt: at },
            { id: 'ws_1', title: 'WS One', goal: '', status: 'active', isDefault: false, orchestratorCwd: '/repo/1', repos: [], swarmSessionIds: [], createdAt: at, updatedAt: at },
          ],
          activeWorkstreamId: activeId,
          defaultWorkstreamId: 'ws_0',
          summaries: {
            ws_0: { openTasks: 30, runningAgents: 1, pendingAsks: 0, readOnly: false },
            ws_1: { openTasks: 1, runningAgents: 1, pendingAsks: 0, readOnly: false },
          },
          tasks: wsTasks[activeId].map((t) => ({ ...t })),
          unreadableTasks: [],
          agents: [{ id: 'a-' + (++wsTick), workstreamId: activeId, handle: 'dev', title: 'Dev', role: 'task-agent', cliId: 'codex', status: 'running', archived: false, pendingPermissions: [] }],
          askUserQueue: [],
          docs: [],
          docComments: [],
          swarms: {},
          permissionRequests: [],
          orchestratorSessionId: null,
          readOnly: false,
          persistenceHealth: null,
        });

        window.vibeMeet = {
          setThemeSource: async () => ({ shouldUseDarkColors: true }),
          agentSessions: {
            list: async () => ({ ok: true, sessions: [] }),
            onChanged: () => () => {},
          },
          swarm: {
            list: async () => ({
              ok: true,
              swarms: swarmIds.map((id) => ({
                id, mode: 'swarm', phase: 'executing', title: 'Swarm ' + id, objective: 'Goal',
                repoRootPath: '/repo/' + id, coordinatorSessionId: null, memberCount: 2, activeCount: 2,
                lastSeq: swarmSeq.get(id), createdAt: at, updatedAt: at,
              })),
            }),
            snapshot: async ({ swarmId, since }) => {
              const head = swarmSeq.get(swarmId) ?? 1;
              const posts = [];
              for (let seq = Math.max(1, since + 1); seq <= head; seq += 1) {
                posts.push({
                  seq, swarmId, channel: 'main', from: 'dev', text: 'post #' + seq,
                  mentions: [], channelMentions: [], refs: [], isDone: false, createdAt: at,
                });
              }
              return {
                ok: true,
                snapshot: {
                  session: {
                    id: swarmId, mode: 'swarm', phase: 'executing', title: 'Swarm ' + swarmId, objective: 'Goal',
                    repoRootPath: '/repo/' + swarmId, targetBranch: 'main', channels: [{ name: 'main' }],
                    budget: { maxTurnsWarning: 200, totalTurns: head, startedAt: at, warnedAt: null },
                    nextSeq: head + 1, lastSeq: head, plan: null, createdAt: at, updatedAt: at,
                  },
                  members: [],
                  posts,
                  since,
                  readOnly: false,
                },
              };
            },
            onChanged: (cb) => { swarmListeners.add(cb); return () => swarmListeners.delete(cb); },
          },
          workstream: {
            snapshot: async ({ workstreamId } = {}) => ({ ok: true, snapshot: makeWsSnap(workstreamId ?? 'ws_0') }),
            setActive: async () => ({ ok: true }),
            onEvent: (cb) => { wsListeners.add(cb); return () => wsListeners.delete(cb); },
          },
        };

        const chipsMarkdown = Array.from({ length: 30 }, (_, i) => 'TASK-' + (i + 1)).join(' ');
        const stageWindows = [
          { id: 'term-0', type: 'terminal', title: 'Active Shell', localCliId: 'shell', shellId: 'default' },
          { id: 'term-1', type: 'terminal', title: 'BG Shell', localCliId: 'shell', shellId: 'default' },
        ];

        window.commits = {};
        const count = (id) => { window.commits[id] = (window.commits[id] || 0) + 1; };

        const rootEl = createRoot(document.getElementById('root'));
        rootEl.render(
          <TooltipProvider>
            <Profiler id="appearance" onRender={() => count('appearance')}>
              <TerminalSettingsPanel />
            </Profiler>
            <Profiler id="tabbar" onRender={() => count('tabbar')}>
              <StageTabBar
                windows={stageWindows}
                activeWindowId="term-0"
                onSelect={() => {}}
                onClose={() => {}}
                onCreate={() => {}}
              />
            </Profiler>
            <Profiler id="swarmDock" onRender={() => count('swarmDock')}>
              <SwarmSessionDock sessionId="s-coord" swarmId="sw_0" />
            </Profiler>
            <Profiler id="sidebarWs" onRender={() => count('sidebarWs')}>
              <WorkstreamSidebarSwitcher
                onOpenOrchestrator={() => {}}
                onCreateWorkstream={() => {}}
              />
            </Profiler>
            <WorkstreamScopeContext.Provider value="ws_0">
              <Profiler id="askCard" onRender={() => count('askCard')}>
                <WorkstreamAskUserCard workstreamId="ws_0" />
              </Profiler>
              <Profiler id="chips" onRender={() => count('chips')}>
                <SessionMarkdown text={chipsMarkdown} />
              </Profiler>
            </WorkstreamScopeContext.Provider>
          </TooltipProvider>
        );

        // Attach 2 deterministic mock terminal sessions via terminalSessionStore.
        const termEmitters = {};
        const hiddenHost = document.createElement('div');
        hiddenHost.style.width = '600px';
        hiddenHost.style.height = '400px';
        document.body.appendChild(hiddenHost);
        for (const id of ['term-0', 'term-1']) {
          const dataCbs = new Set();
          let seq = 0;
          const s = terminalSessionStore.acquire(id, {
            expectedPtyId: id,
            attach: async () => ({ ok: true, ptyId: id, replay: '' }),
            input() {}, resize() {}, dispose: async () => {},
            onData: (cb) => { dataCbs.add(cb); return () => dataCbs.delete(cb); },
            onExit: () => () => {},
          });
          s.mount(hiddenHost);
          termEmitters[id] = (str) => {
            seq += 1;
            const bytes = new TextEncoder().encode(str);
            let bin = '';
            for (const b of bytes) bin += String.fromCharCode(b);
            const b64 = btoa(bin);
            for (const cb of dataCbs) cb({ ptyId: id, data: b64, sequence: seq });
          };
        }

        const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
        window.runScenario = async () => {
          await tick(120);
          await workstreamClient.refresh();
          await workstreamClient.refreshSpace('ws_0');
          const unwatchWs1 = workstreamClient.watchSpace('ws_1');
          await workstreamClient.refreshSpace('ws_1');
          await swarmClient.refresh('sw_0');
          await tick(80);

          window.commits = {};

          // 1. Terminal OSC title + OSC 133 command burst (20 async frames across 2 terminals).
          for (let i = 0; i < 20; i += 1) {
            termEmitters['term-0']('\\x1b]0;title-' + i + '\\x07\\x1b]133;C\\x07\\x1b]133;D;0\\x07');
            termEmitters['term-1']('\\x1b]0;bg-' + i + '\\x07\\x1b]133;C\\x07\\x1b]133;D;0\\x07');
            await tick(5);
          }
          await tick(40);
          const afterOsc = { ...window.commits };

          // Verify positive reactivity: fontSize wakes appearance, OSC 7 cwd wakes tabbar.
          terminalSessionStore.setFontSize(16);
          termEmitters['term-0']('\\x1b]7;file://localhost/tmp/new-cwd\\x07');
          await tick(40);
          const appearanceReacted = (window.commits.appearance || 0) > (afterOsc.appearance || 0);
          const tabbarReacted = (window.commits.tabbar || 0) > (afterOsc.tabbar || 0);

          // 2. Unrelated Swarm sw_1 gets 30 post updates while SwarmSessionDock watches sw_0.
          window.commits = {};
          const unwatchSw1 = swarmClient.watch('sw_1');
          await swarmClient.refresh('sw_1');
          for (let i = 2; i <= 31; i += 1) {
            swarmSeq.set('sw_1', i);
            await swarmClient.refresh('sw_1');
          }
          await tick(40);
          const dockCommitsOnOtherSwarm = window.commits.swarmDock || 0;
          unwatchSw1();

          // Visit 12 Swarms sequentially (sw_0 stays watched by SwarmSessionDock).
          for (const id of swarmIds.slice(1)) {
            const u = swarmClient.watch(id);
            await swarmClient.refresh(id);
            u();
          }
          await tick(40);
          const swarmCachedCount = Object.keys(swarmClient.getSnapshot().details).length;

          // Verify SwarmSessionDock still reacts to sw_0 updates.
          const dockBeforeOwn = window.commits.swarmDock || 0;
          swarmSeq.set('sw_0', 2);
          await swarmClient.refresh('sw_0');
          await tick(40);
          const dockReactedToOwn = (window.commits.swarmDock || 0) > dockBeforeOwn;

          // 3. Workstream background space refreshes + same-space non-task refreshes + 1 task status update.
          window.commits = {};
          for (let i = 0; i < 20; i += 1) {
            await workstreamClient.refreshSpace('ws_1');
          }
          await tick(40);
          const afterBgWs = {
            sidebarWs: window.commits.sidebarWs || 0,
            askCard: window.commits.askCard || 0,
            chips: window.commits.chips || 0,
          };

          window.commits = {};
          for (let i = 0; i < 20; i += 1) {
            await workstreamClient.refresh();
          }
          await tick(40);
          const afterSameWsAgent = { askCard: window.commits.askCard || 0, chips: window.commits.chips || 0 };

          window.commits = {};
          wsTasks.ws_0[0].status = 'in_review';
          await workstreamClient.refresh();
          await tick(40);
          const afterOneTaskChange = { chips: window.commits.chips || 0 };
          const task1Chip = [...document.querySelectorAll('.ws-inline-chip')].find((el) => el.textContent?.trim() === 'TASK-1');
          const task1Title = task1Chip?.getAttribute('title') || '';

          unwatchWs1();
          return {
            afterOsc: { appearance: afterOsc.appearance || 0, tabbar: afterOsc.tabbar || 0 },
            appearanceReacted,
            tabbarReacted,
            dockCommitsOnOtherSwarm,
            dockReactedToOwn,
            swarmCachedCount,
            afterBgWs,
            afterSameWsAgent,
            afterOneTaskChange,
            task1Title,
            task1HasStatus: task1Title.includes('待审阅') && task1Title.includes('Task 1'),
          };
        };
      `,
    },
    bundle: true,
    jsx: 'automatic',
    format: 'esm',
    outfile: join(dir, 'ui.js'),
    loader: { '.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' },
  });

  writeFileSync(join(dir, 'index.html'), '<div id="root"></div><script type="module" src="./ui.js"></script>');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'aha-store-smoke', type: 'module', main: 'main.mjs' }));
  writeFileSync(join(dir, 'main.mjs'), `
    import { app, BrowserWindow } from 'electron';
    app.setPath('userData', process.cwd());
    app.disableHardwareAcceleration();
    void app.whenReady().then(async () => {
      const win = new BrowserWindow({
        show: false,
        webPreferences: { contextIsolation: false, nodeIntegration: false, backgroundThrottling: false },
      });
      win.webContents.on('console-message', (ev) => {
        if (ev.level === 'error') console.error('[console]', ev.message.slice(0, 400));
      });
      await win.loadFile('index.html');
      const stats = await win.webContents.executeJavaScript('window.runScenario()');
      console.log('STORE UI OK ' + JSON.stringify(stats));
      app.exit(0);
    }).catch((err) => { console.error(err); app.exit(1); });
  `);

  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [dir], { cwd: dir, env, timeout: 45000, encoding: 'utf8' });
  if (result.error) throw new Error(result.stdout + result.stderr, { cause: result.error });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const line = result.stdout.split(/\r?\n/).find((l) => l.startsWith('STORE UI OK '));
  assert.ok(line, result.stdout + result.stderr);
  const stats = JSON.parse(line.slice('STORE UI OK '.length));

  // Verify functional reactivity on both versions, and strict isolation invariants on current.
  assert.equal(stats.appearanceReacted, true, 'TerminalSettingsPanel must still react to fontSize');
  assert.equal(stats.tabbarReacted, true, 'StageTabBar must still react to OSC 7 cwd');
  assert.equal(stats.dockReactedToOwn, true, 'SwarmSessionDock must still react to own swarm updates');
  assert.equal(stats.task1HasStatus, true, 'TaskChip must still show updated status');

  if (isCurrent) {
    assert.equal(stats.afterOsc.appearance, 0, 'appearance viewer gets 0 commits on OSC burst');
    assert.equal(stats.afterOsc.tabbar, 0, 'StageTabBar gets 0 commits on title/OSC133 burst');
    assert.equal(stats.dockCommitsOnOtherSwarm, 0, 'SwarmSessionDock gets 0 commits on unrelated swarm updates');
    assert.ok(stats.swarmCachedCount <= 8, 'Swarm detail cache stays bounded <= 8: ' + stats.swarmCachedCount);
    assert.equal(stats.afterBgWs.sidebarWs, 0, 'WorkstreamSidebarSwitcher gets 0 commits on unrelated ws_1 refresh');
    assert.equal(stats.afterBgWs.askCard, 0, 'WorkstreamAskUserCard gets 0 commits on unrelated ws_1 refresh');
    assert.equal(stats.afterBgWs.chips, 0, '30 TaskChips get 0 commits on unrelated ws_1 refresh');
    assert.equal(stats.afterSameWsAgent.chips, 0, '30 TaskChips get 0 commits on non-task ws_0 refreshes');
    assert.equal(stats.afterOneTaskChange.chips, 1, 'Only the single changed TaskChip commits when 1 of 30 tasks changes');
  }

  console.log(JSON.stringify({ sourceRoot, isCurrent, stats }, null, 2));
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
