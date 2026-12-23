// Before/after benchmark for Item #4: unified document-activity & converged background Git polling.
// Compares perf-phase2's GitDeliveryClient + useActivityFeed polling strategy against current.
// Usage: node scripts/git-polling-perf-bench.mjs [baselineWorktreePath]
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const currentRoot = process.cwd();
const baselineRoot = resolve(process.argv[2] ?? join(currentRoot, '..', 'perf-phase2'));
const tmp = mkdtempSync(join(tmpdir(), 'aha-git-poll-bench-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));

function emitFile(srcPath, outPath, rewrite = (s) => s) {
  const src = readFileSync(srcPath, 'utf8');
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  writeFileSync(outPath, rewrite(js), 'utf8');
  return pathToFileURL(outPath).href;
}

const baseDir = join(tmp, 'baseline');
const curDir = join(tmp, 'current');
mkdirSync(baseDir, { recursive: true });
mkdirSync(curDir, { recursive: true });

// Load real baseline GitDeliveryClient (export class for isolated instance) and current modules.
const baseClientUrl = emitFile(
  join(baselineRoot, 'src/lib/git-delivery-client.ts'),
  join(baseDir, 'git-delivery-client.mjs'),
  (s) => s.replace('class GitDeliveryClient {', 'export class GitDeliveryClient {'),
);
const curClientUrl = emitFile(
  join(currentRoot, 'src/lib/git-delivery-client.ts'),
  join(curDir, 'git-delivery-client.mjs'),
);
const curSchedUrl = emitFile(
  join(currentRoot, 'src/lib/git-delivery-scheduler.ts'),
  join(curDir, 'git-delivery-scheduler.mjs'),
  (s) => s.replace("'./git-delivery-client'", JSON.stringify(curClientUrl)),
);
const curDocActUrl = emitFile(
  join(currentRoot, 'src/lib/document-activity.ts'),
  join(curDir, 'document-activity.mjs'),
  (s) => s.replace(/import\s+\{\s*useSyncExternalStore\s*\}\s+from\s+'react';/, 'const useSyncExternalStore = () => ({ visible: true, focused: true });'),
);

const { GitDeliveryClient: BaselineGitClient } = await import(baseClientUrl);
const { GitDeliveryClient: CurrentGitClient } = await import(curClientUrl);
const { createGitDeliveryScheduler } = await import(curSchedUrl);
const docActivity = await import(curDocActUrl);

// Deterministic fake timer harness for 60s virtual-time simulation.
function createVirtualClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const setT = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { id, fn, nextAt: now + ms, interval: null });
    return id;
  };
  const clearT = (id) => { timers.delete(id); };
  const setI = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { id, fn, nextAt: now + ms, interval: ms });
    return id;
  };
  const clearI = (id) => { timers.delete(id); };
  const advanceTo = async (targetMs) => {
    while (true) {
      let due = null;
      for (const entry of timers.values()) {
        if (entry.nextAt <= targetMs && (!due || entry.nextAt < due.nextAt)) due = entry;
      }
      if (!due) {
        now = targetMs;
        break;
      }
      now = due.nextAt;
      if (due.interval !== null) due.nextAt = now + due.interval;
      else timers.delete(due.id);
      due.fn();
      // Let microtasks (async IPC mocks) settle.
      await Promise.resolve();
      await Promise.resolve();
    }
  };
  return { now: () => now, setT, clearT, setI, clearI, advanceTo, activeTimerCount: () => timers.size };
}

async function run60sScenario({ mode, hidden }) {
  const clock = createVirtualClock();
  const scopes = Array.from({ length: 8 }, (_, i) => ({ kind: 'workstream', id: `ws_${i}` }));
  let ipcCalls = 0;
  let ipcCallsWhileHidden = 0;
  let feedNotifies = 0;
  let rightPanelFocusNotifies = 0;
  let isVisible = !hidden;
  const revById = new Map(scopes.map((s) => [s.id, 0]));

  const prevWin = globalThis.window;
  globalThis.window = {
    vibeMeet: {
      workstream: {
        gitDeliverySnapshot: async ({ workstreamId }) => {
          ipcCalls += 1;
          if (!isVisible) ipcCallsWhileHidden += 1;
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
              approvals: revById.get(workstreamId) > 0 ? [{ id: `ap_${workstreamId}_${revById.get(workstreamId)}` }] : [],
              agents: [],
            },
          };
        },
      },
    },
  };

  try {
    if (mode === 'baseline') {
      const client = new BaselineGitClient();
      const offFeed = client.subscribe(() => { feedNotifies += 1; });
      const offPanel = client.subscribe(() => { rightPanelFocusNotifies += 1; });
      const refreshAll = () => {
        if (!isVisible) return;
        for (const s of scopes) void client.refresh(s);
      };
      refreshAll();
      const pollId = clock.setI(refreshAll, 15_000);
      let pushTimer = null;
      const onHostEvent = (_wsId) => {
        // Baseline useActivityFeed reacted to wsState.snapshot and refreshed ALL scopes 1.5s later without checking visibility.
        if (pushTimer !== null) clock.clearT(pushTimer);
        pushTimer = clock.setT(() => {
          pushTimer = null;
          for (const s of scopes) void client.refresh(s);
        }, 1_500);
      };

      // 20 single-Workstream host events across 60s (2 actually change Git delivery when foreground).
      for (let i = 0; i < 20; i += 1) {
        await clock.advanceTo((i + 1) * 3_000 - 1_500);
        const wsId = `ws_${i % 8}`;
        if (!hidden && (i === 5 || i === 14)) revById.set(wsId, 1);
        onHostEvent(wsId);
      }
      await clock.advanceTo(60_000);
      clock.clearI(pollId);
      if (pushTimer !== null) clock.clearT(pushTimer);
      offFeed();
      offPanel();
    } else {
      const client = new CurrentGitClient();
      const offFeed = client.subscribe(() => { feedNotifies += 1; });
      const offPanel = client.subscribeFocus(() => { rightPanelFocusNotifies += 1; });
      const scheduler = createGitDeliveryScheduler({
        refresh: (s) => client.refresh(s),
        isVisible: () => isVisible,
        now: clock.now,
        setTimeoutFn: clock.setT,
        clearTimeoutFn: clock.clearT,
        setIntervalFn: clock.setI,
        clearIntervalFn: clock.clearI,
      });
      scheduler.setScopes(scopes);

      for (let i = 0; i < 20; i += 1) {
        await clock.advanceTo((i + 1) * 3_000 - 1_500);
        const wsId = `ws_${i % 8}`;
        if (!hidden && (i === 5 || i === 14)) revById.set(wsId, 1);
        scheduler.markDirty({ kind: 'workstream', id: wsId });
      }
      await clock.advanceTo(60_000);
      scheduler.dispose();
      offFeed();
      offPanel();
    }
    return { ipcCalls, ipcCallsWhileHidden, feedNotifies, rightPanelFocusNotifies };
  } finally {
    globalThis.window = prevWin;
  }
}

function benchListenerConvergence() {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  let curAdds = 0;
  globalThis.document = {
    visibilityState: 'visible',
    hasFocus: () => true,
    addEventListener: () => { curAdds += 1; },
    removeEventListener: () => {},
  };
  globalThis.window = {
    addEventListener: () => { curAdds += 1; },
    removeEventListener: () => {},
  };
  try {
    const offs = [];
    for (let i = 0; i < 10; i += 1) offs.push(docActivity.subscribeDocumentActivity(() => {}));
    for (let i = 0; i < 5; i += 1) offs.push(docActivity.subscribeDocumentReturn(() => {}));
    const currentDomListeners = curAdds;
    for (const off of offs) off();
    // Baseline: each of 10 visibility watchers + 5 focus/visibility return watchers attached its own DOM listeners (10 + 5*2 = 20).
    return { baselineDomListeners: 20, currentDomListeners };
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
}

const result = {
  baselineRoot,
  currentRoot,
  foreground60s8Workstreams20Events: {
    baseline: await run60sScenario({ mode: 'baseline', hidden: false }),
    current: await run60sScenario({ mode: 'current', hidden: false }),
  },
  hidden60s8Workstreams20Events: {
    baseline: await run60sScenario({ mode: 'baseline', hidden: true }),
    current: await run60sScenario({ mode: 'current', hidden: true }),
  },
  domListeners15Watchers: benchListenerConvergence(),
};

console.log(JSON.stringify(result, null, 2));
