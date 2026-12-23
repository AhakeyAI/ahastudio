// Hidden Electron 45 end-to-end smoke for Item #4:
// Mounts real useActivityFeed (6 live Workstreams, collapsed) + real WorkspaceRightPanel
// (on memory tab) + WorkstreamSidebarSwitcher, drives visible/hidden document states and
// single-Workstream host pushes, and measures actual gitDeliverySnapshot IPC calls,
// WorkspaceRightPanel React commits, and active polling timers on baseline vs current.
// Optional argument: source checkout path (e.g. ../perf-phase2).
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
const dir = mkdtempSync(join(root, '.git-poll-smoke-'));

try {
  await build({
    stdin: {
      resolveDir: sourceRoot,
      loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { Profiler, useState } from 'react';
        import { TooltipProvider } from './src/components/ui';
        import { useActivityFeed } from './src/hooks/useActivityFeed';
        import { WorkspaceRightPanel } from './src/components/WorkspaceRightPanel';
        import { WorkstreamSidebarSwitcher } from './src/components/workstream/WorkstreamSidebarSwitcher';

        window.commits = { rightPanel: 0 };
        const EMPTY_WORKTREE_ACTIONS = {
          onOpenWorktree: () => {}, onRemoveWorktree: () => {}, onOpenInExplorer: () => {}, onSwitchBranch: () => {},
        };

        function Harness() {
          const [tab, setTab] = useState('memory');
          useActivityFeed({ expanded: false, terminals: [], projects: ['/repo/0'] });
          return (
            <TooltipProvider>
              <WorkstreamSidebarSwitcher onOpenOrchestrator={() => {}} onCreateWorkstream={() => {}} />
              <Profiler id="rightPanel" onRender={() => { window.commits.rightPanel += 1; }}>
                <WorkspaceRightPanel
                  mode="workstream"
                  workstreamId="ws_0"
                  cwd="/repo/0"
                  tab={tab}
                  onTabChange={setTab}
                  width={360}
                  onWidthChange={() => {}}
                  commandSignal="0"
                  onNotify={() => {}}
                  onClose={() => {}}
                  worktreeActions={EMPTY_WORKTREE_ACTIONS}
                  agentTargets={[]}
                  onAgentPromptSent={() => {}}
                />
              </Profiler>
            </TooltipProvider>
          );
        }

        const rootEl = createRoot(document.getElementById('root'));
        window.addEventListener('error', (e) => console.error('PAGE_ERROR', e.message, e.error?.stack));
        rootEl.render(<Harness />);

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.runScenario = async () => {
          const probe = window.__pollProbe;
          // Wait for initial mount & 6 initial gitDeliverySnapshot reads to settle.
          await wait(350);
          const initialCalls = probe.gitDeliveryCalls.length;
          const intervalsOnMemoryTab = [...probe.activeIntervals.values()].sort((a, b) => a - b);

          // Push 1 (visible): ws_0 changes (no Git snapshot delta) -> wait 1.8s past 1.5s debounce.
          probe.gitDeliveryCalls.length = 0;
          window.commits.rightPanel = 0;
          probe.emitWsEvent({ workstreamId: 'ws_0', reason: 'agent:updated' });
          await wait(1800);
          const callsAfterPush1 = [...probe.gitDeliveryCalls];
          const rightPanelCommitsAfterUnchangedPush = window.commits.rightPanel;

          // Push 2 (window hidden): ws_0 changes while minimized/hidden -> wait 1.8s.
          probe.gitDeliveryCalls.length = 0;
          probe.setVisible(false);
          await wait(50);
          const intervalsWhileHidden = [...probe.activeIntervals.values()].sort((a, b) => a - b);
          probe.emitWsEvent({ workstreamId: 'ws_0', reason: 'agent:updated' });
          await wait(1800);
          const callsWhileHidden = [...probe.gitDeliveryCalls];

          // Return to visible + Push 3 with a real pending Git approval -> wait 1.8s.
          probe.gitDeliveryCalls.length = 0;
          window.commits.rightPanel = 0;
          probe.setApprovalRev(1);
          probe.setVisible(true);
          await wait(120);
          const callsOnReturn = [...probe.gitDeliveryCalls];
          const rightPanelCommitsAfterGitDelta = window.commits.rightPanel;
          const intervalsAfterUrgentApproval = [...probe.activeIntervals.values()].sort((a, b) => a - b);

          return {
            initialCalls,
            intervalsOnMemoryTab,
            intervalsWhileHidden,
            has10sGitStatusPollOnMemoryTab: intervalsOnMemoryTab.includes(10_000),
            has15sPollWhileIdle: intervalsOnMemoryTab.includes(15_000),
            has60sIdlePoll: intervalsOnMemoryTab.includes(60_000),
            callsAfterPush1Count: callsAfterPush1.length,
            callsAfterPush1Scopes: callsAfterPush1,
            callsWhileHiddenCount: callsWhileHidden.length,
            callsOnReturnCount: callsOnReturn.length,
            callsOnReturnScopes: callsOnReturn,
            rightPanelCommitsAfterUnchangedPush,
            rightPanelCommitsAfterGitDelta,
            has15sPollAfterUrgentApproval: intervalsAfterUrgentApproval.includes(15_000),
            domVisibilityListeners: probe.domCounts.visibilitychange,
            domFocusListeners: probe.domCounts.focus,
          };
        };
      `,
    },
    bundle: true,
    jsx: 'automatic',
    format: 'esm',
    outfile: join(dir, 'ui.js'),
    loader: { '.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  // Pre-module bootstrap sets deterministic visible/focused state and instruments timers & vibeMeet IPC.
  const bootstrap = `
    <script>
      (function () {
        let visState = 'visible';
        let focused = true;
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visState });
        document.hasFocus = () => focused;

        const domCounts = { visibilitychange: 0, focus: 0 };
        const origDocAdd = document.addEventListener.bind(document);
        const origDocRem = document.removeEventListener.bind(document);
        document.addEventListener = (type, fn, opts) => {
          if (type === 'visibilitychange') domCounts.visibilitychange += 1;
          return origDocAdd(type, fn, opts);
        };
        document.removeEventListener = (type, fn, opts) => {
          if (type === 'visibilitychange') domCounts.visibilitychange = Math.max(0, domCounts.visibilitychange - 1);
          return origDocRem(type, fn, opts);
        };
        const origWinAdd = window.addEventListener.bind(window);
        const origWinRem = window.removeEventListener.bind(window);
        window.addEventListener = (type, fn, opts) => {
          if (type === 'focus') domCounts.focus += 1;
          return origWinAdd(type, fn, opts);
        };
        window.removeEventListener = (type, fn, opts) => {
          if (type === 'focus') domCounts.focus = Math.max(0, domCounts.focus - 1);
          return origWinRem(type, fn, opts);
        };

        const activeIntervals = new Map();
        const origSetInterval = window.setInterval.bind(window);
        const origClearInterval = window.clearInterval.bind(window);
        window.setInterval = (fn, ms, ...rest) => {
          const id = origSetInterval(fn, ms, ...rest);
          activeIntervals.set(id, ms);
          return id;
        };
        window.clearInterval = (id) => {
          activeIntervals.delete(id);
          return origClearInterval(id);
        };

        const at = '2026-12-23T10:00:00.000Z';
        const wsIds = Array.from({ length: 6 }, (_, i) => 'ws_' + i);
        const wsListeners = new Set();
        const gitDeliveryCalls = [];
        let approvalRev = 0;

        const makeWsSnap = (activeId = 'ws_0') => ({
          workstreams: wsIds.map((id, i) => ({
            id, title: 'WS ' + i, goal: '', status: 'active', isDefault: i === 0,
            orchestratorCwd: '/repo/' + i, primaryRepoId: 'r_' + i,
            repos: [{ repoId: 'r_' + i, label: 'repo' + i, rootPath: '/repo/' + i, defaultBranch: 'main' }],
            swarmSessionIds: [], createdAt: at, updatedAt: at,
          })),
          activeWorkstreamId: activeId,
          defaultWorkstreamId: 'ws_0',
          summaries: Object.fromEntries(wsIds.map((id) => [id, { openTasks: 1, runningAgents: 1, pendingAsks: 0, readOnly: false }])),
          tasks: [], unreadableTasks: [], agents: [], askUserQueue: [],
          docs: [], docComments: [], swarms: {}, permissionRequests: [],
          orchestratorSessionId: null, readOnly: false, persistenceHealth: null,
        });

        window.vibeMeet = {
          setThemeSource: async () => ({ shouldUseDarkColors: true }),
          agentSessions: { list: async () => ({ ok: true, sessions: [] }), onChanged: () => () => {} },
          swarm: { list: async () => ({ ok: true, swarms: [] }), onChanged: () => () => {} },
          git: {
            status: async () => ({ ok: true, isGitRepo: true, rootPath: '/repo/0', commonDir: '/repo/0/.git', branch: 'main', entries: [] }),
            onChanged: () => () => {},
          },
          workstream: {
            snapshot: async ({ workstreamId } = {}) => ({ ok: true, snapshot: makeWsSnap(workstreamId ?? 'ws_0') }),
            setActive: async () => ({ ok: true }),
            onEvent: (cb) => { wsListeners.add(cb); return () => wsListeners.delete(cb); },
            gitDeliverySnapshot: async ({ workstreamId }) => {
              gitDeliveryCalls.push(workstreamId);
              return {
                ok: true,
                git: {
                  readOnly: false,
                  legacy: false,
                  config: null,
                  goal: 'local-commit',
                  workstreamId,
                  integration: null,
                  integrationWritersLive: false,
                  approvals: workstreamId === 'ws_0' && approvalRev > 0
                    ? [{ id: 'ap_' + approvalRev, scope: { kind: 'workstream', id: 'ws_0' }, action: 'commit', reason: 'unverified', createdAt: at }]
                    : [],
                  agents: [],
                },
              };
            },
          },
        };

        window.__pollProbe = {
          gitDeliveryCalls,
          activeIntervals,
          domCounts,
          setApprovalRev: (v) => { approvalRev = v; },
          emitWsEvent: (ev) => { for (const cb of [...wsListeners]) cb(ev); },
          setVisible: (v) => {
            visState = v ? 'visible' : 'hidden';
            focused = v;
            document.dispatchEvent(new Event('visibilitychange'));
            window.dispatchEvent(new Event(v ? 'focus' : 'blur'));
          },
        };
      })();
    </script>
  `;

  writeFileSync(join(dir, 'index.html'), `${bootstrap}<div id="root"></div><script type="module" src="./ui.js"></script>`);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'aha-git-poll-smoke', type: 'module', main: 'main.mjs' }));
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
        if (ev.level === 'error') console.error('[console]', ev.message.slice(0, 600));
      });
      await win.loadFile('index.html');
      const stats = await win.webContents.executeJavaScript('window.runScenario()');
      console.log('POLL UI OK ' + JSON.stringify(stats));
      app.exit(0);
    }).catch((err) => { console.error(err); app.exit(1); });
  `);

  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [dir], { cwd: dir, env, timeout: 45000, encoding: 'utf8' });
  if (result.error) throw new Error(result.stdout + result.stderr, { cause: result.error });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  if (result.stderr.trim()) console.error(result.stderr.trim());
  const line = result.stdout.split(/\r?\n/).find((l) => l.startsWith('POLL UI OK '));
  assert.ok(line, result.stdout + result.stderr);
  const stats = JSON.parse(line.slice('POLL UI OK '.length));

  if (isCurrent) {
    assert.equal(stats.initialCalls, 6, 'initial mount loads all 6 scopes once');
    assert.equal(stats.has10sGitStatusPollOnMemoryTab, false, 'no 10s git.status poll while on memory tab');
    assert.equal(stats.has15sPollWhileIdle, false, 'collapsed idle activity center does not poll Git delivery every 15s');
    assert.equal(stats.has60sIdlePoll, true, 'collapsed idle activity center uses 60s fallback cadence');
    assert.deepEqual(stats.callsAfterPush1Scopes, ['ws_0'], 'push on ws_0 refreshes ONLY ws_0');
    assert.equal(stats.callsWhileHiddenCount, 0, 'zero Git delivery IPC calls while window is hidden');
    assert.deepEqual(stats.callsOnReturnScopes, ['ws_0'], 'returning to visible flushes ONLY dirty ws_0');
    assert.equal(stats.intervalsWhileHidden.length, 0, 'zero background polling intervals while window is hidden');
    assert.equal(stats.has15sPollAfterUrgentApproval, true, 'pending Git approval upgrades cadence to 15s');
    assert.equal(stats.domVisibilityListeners, 1, 'shared single document visibilitychange listener');
    assert.equal(stats.domFocusListeners, 1, 'shared single window focus listener');
  }

  console.log(JSON.stringify({ sourceRoot, isCurrent, stats }, null, 2));
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
