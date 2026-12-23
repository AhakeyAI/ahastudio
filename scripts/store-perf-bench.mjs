// Before/after benchmark for Item #2: granular store subscriptions & bounded Swarm detail cache.
// Usage: node scripts/store-perf-bench.mjs [baselineWorktreePath]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const currentRoot = process.cwd();
const baselineRoot = resolve(process.argv[2] ?? join(currentRoot, '..', 'perf-phase2'));

const tmp = mkdtempSync(join(tmpdir(), 'aha-store-bench-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));

// Minimal DOM/xterm globals for loading real TerminalSession + terminalSessionStore.
class BenchTerminal {
  constructor(opts = {}) {
    this.options = { ...opts };
    this._osc = new Map();
    this._titles = [];
    this.parser = {
      registerOscHandler: (id, cb) => {
        const list = this._osc.get(id) ?? [];
        list.push(cb);
        this._osc.set(id, list);
        return { dispose() {} };
      },
      registerCsiHandler: () => ({ dispose() {} }),
    };
  }
  unicode = {};
  rows = 24;
  cols = 80;
  loadAddon() {}
  open() {}
  focus() {}
  blur() {}
  refresh() {}
  onData() { return { dispose() {} }; }
  onTitleChange(cb) { this._titles.push(cb); return { dispose() {} }; }
  write(data, cb) {
    const str = typeof data === 'string' ? data : new TextDecoder().decode(data);
    for (const m of str.matchAll(/\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g)) {
      const id = Number(m[1]);
      if (id === 0 || id === 2) for (const t of this._titles) t(m[2]);
      for (const h of this._osc.get(id) ?? []) h(m[2]);
    }
    cb?.();
  }
  dispose() {}
}

globalThis.__terminalTest = { Terminal: BenchTerminal, FitAddon: class { fit() {} }, Unicode11Addon: class {} };
globalThis.document = { createElement: () => ({ remove() {} }) };
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
const memStorage = new Map();
globalThis.localStorage = { getItem: (k) => memStorage.get(k) ?? null, setItem: (k, v) => { memStorage.set(k, String(v)); } };

function transpileToFile(srcPath, outPath, rewrite = (s) => s) {
  const source = readFileSync(srcPath, 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  writeFileSync(outPath, rewrite(js), 'utf8');
  return pathToFileURL(outPath).href;
}

async function loadStoresFrom(root, tag) {
  const outDir = join(tmp, tag);
  const { mkdirSync } = await import('node:fs');
  mkdirSync(outDir, { recursive: true });
  const lib = (rel) => join(root, 'src', 'lib', rel);

  // TerminalSessionStore
  const ownedUrl = transpileToFile(lib('shared/owned-utf16-suffix.ts'), join(outDir, 'owned-utf16-suffix.mjs'));
  const ownRetainedUrl = transpileToFile(lib('shared/own-retained-string.ts'), join(outDir, 'own-retained-string.mjs'), (s) =>
    s.replaceAll("'./owned-utf16-suffix'", JSON.stringify(ownedUrl)));
  const osc133Url = transpileToFile(lib('shared/terminal/output/terminal-osc133-command-finished.ts'), join(outDir, 'osc133.mjs'), (s) =>
    s.replaceAll("'../../own-retained-string'", JSON.stringify(ownRetainedUrl)));
  const oscTrackerUrl = transpileToFile(lib('terminal-osc-tracker.ts'), join(outDir, 'osc-tracker.mjs'), (s) =>
    s.replaceAll("'./shared/own-retained-string'", JSON.stringify(ownRetainedUrl))
      .replaceAll("'./shared/terminal/output/terminal-osc133-command-finished'", JSON.stringify(osc133Url)));
  const appearanceUrl = transpileToFile(lib('terminal-appearance.ts'), join(outDir, 'terminal-appearance.mjs'));
  const visualStyleUrl = transpileToFile(lib('visual-style.ts'), join(outDir, 'visual-style.mjs'));
  const sessionSrc = readFileSync(lib('terminal-session.ts'), 'utf8');
  const sessionJs = ts.transpileModule(
    'const {Terminal, FitAddon, Unicode11Addon} = globalThis.__terminalTest;\n'
    + `import { createTerminalOscTracker } from ${JSON.stringify(oscTrackerUrl)};\n`
    + `import { TERMINAL_FONT_FAMILY } from ${JSON.stringify(appearanceUrl)};\n`
    + sessionSrc.replace(/^import .*;\r?\n/gm, ''),
    { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const sessionFile = join(outDir, 'terminal-session.mjs');
  writeFileSync(sessionFile, sessionJs, 'utf8');
  const sessionUrl = pathToFileURL(sessionFile).href;
  const storeUrl = transpileToFile(lib('terminal-session-store.ts'), join(outDir, 'terminal-session-store.mjs'), (s) =>
    s.replaceAll("'./terminal-session'", JSON.stringify(sessionUrl))
      .replaceAll("'./terminal-appearance'", JSON.stringify(appearanceUrl))
      .replaceAll("'./visual-style'", JSON.stringify(visualStyleUrl)));
  const { terminalSessionStore } = await import(storeUrl);

  // SwarmClient (baseline doesn't export SwarmClient class; instantiate via swarmClient + transport mock)
  const snapshotCacheUrl = transpileToFile(lib('snapshot-cache.ts'), join(outDir, 'snapshot-cache.mjs'));
  const swarmTransportUrl = transpileToFile(lib('swarm-transport.ts'), join(outDir, 'swarm-transport.mjs'));
  let swarmClientSrc = readFileSync(lib('swarm-client.ts'), 'utf8');
  if (!swarmClientSrc.includes('export class SwarmClient')) {
    swarmClientSrc = swarmClientSrc
      .replace('class SwarmClient {', 'export class SwarmClient {')
      .replaceAll('getSwarmTransport()', 'globalThis.__benchSwarmTransport()');
  }
  const swarmClientJs = ts.transpileModule(swarmClientSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
    .replaceAll("'./snapshot-cache'", JSON.stringify(snapshotCacheUrl))
    .replaceAll("'./swarm-transport'", JSON.stringify(swarmTransportUrl));
  const swarmClientFile = join(outDir, 'swarm-client.mjs');
  writeFileSync(swarmClientFile, swarmClientJs, 'utf8');
  const { SwarmClient } = await import(pathToFileURL(swarmClientFile).href);

  // WorkstreamClient
  const wsTransportUrl = transpileToFile(lib('workstream-transport.ts'), join(outDir, 'workstream-transport.mjs'));
  const wsClientUrl = transpileToFile(lib('workstream-client.ts'), join(outDir, 'workstream-client.mjs'), (s) =>
    s.replace(/import\s+\{\s*createContext\s*\}\s+from\s+'react';/, 'const createContext = (v) => ({ _default: v });')
      .replaceAll("'./workstream-transport'", JSON.stringify(wsTransportUrl)));
  const { WorkstreamClient } = await import(wsClientUrl);

  return { terminalSessionStore, SwarmClient, WorkstreamClient };
}

// ---- Workload 1: 5 terminals (1 active + 4 bg) emitting 500 OSC bursts each ----

async function benchTerminal(store) {
  const host = { appendChild() {}, isConnected: true, clientWidth: 800, clientHeight: 600 };
  const terms = [];
  for (let i = 0; i < 5; i += 1) {
    const id = `term-${i}`;
    const data = new Set();
    const handle = {
      expectedPtyId: id,
      attach: async () => ({ ok: true, ptyId: id, replay: '' }),
      input() {}, resize() {}, dispose: async () => {},
      onData: (cb) => { data.add(cb); return () => data.delete(cb); },
      onExit: () => () => {},
    };
    const session = store.acquire(id, handle);
    session.mount(host);
    await session.connection;
    let seq = 0;
    terms.push({
      id,
      emit: (chunk) => {
        seq += 1;
        const b64 = Buffer.from(chunk).toString('base64');
        for (const cb of data) cb({ ptyId: id, data: b64, sequence: seq });
      },
    });
  }

  let appearanceCalls = 0;
  let overviewCalls = 0;
  let activeTermCalls = 0;
  let bgTermCalls = 0;
  const offs = [];

  // 10 appearance-only viewers (AgentSessionView, PanelPreview, SwarmMemberSessionView, document-theme, etc.)
  const subAppearance = store.subscribeAppearance ?? store.subscribe;
  for (let i = 0; i < 10; i += 1) offs.push(subAppearance(() => { appearanceCalls += 1; }));
  // 2 overview subscribers (LocalTerminalWorkspace + StageTabBar)
  const subOverview = store.subscribeOverview ?? store.subscribe;
  for (let i = 0; i < 2; i += 1) offs.push(subOverview(() => { overviewCalls += 1; }));
  // 1 active ShellTerminal
  offs.push(store.subscribeTerminal ? store.subscribeTerminal('term-0', () => { activeTermCalls += 1; }) : store.subscribe(() => { activeTermCalls += 1; }));
  // 4 retained background ShellTerminals (paused in current; note ShellTerminal already paused on stageHidden in baseline? No, subscribe was active until stageHidden, here test 4 visible split panes where 1 is term-0)
  for (let i = 1; i < 5; i += 1) {
    const tid = `term-${i}`;
    offs.push(store.subscribeTerminal ? store.subscribeTerminal(tid, () => { bgTermCalls += 1; }) : store.subscribe(() => { bgTermCalls += 1; }));
  }

  const t0 = performance.now();
  // 4 background terminals emit 250 title + command cycles each; active term-0 emits 50.
  for (let step = 0; step < 250; step += 1) {
    for (let i = 1; i < 5; i += 1) {
      terms[i].emit(`\x1b]0;worker-${i} step ${step}\x07\x1b]133;C\x07\x1b]133;D;0\x07`);
    }
    if (step < 50) {
      terms[0].emit(`\x1b]0;active step ${step}\x07\x1b]133;C\x07\x1b]133;D;0\x07`);
    }
  }
  const ms = performance.now() - t0;

  for (const off of offs) off();
  for (const t of terms) await store.close(t.id);

  return {
    ms: Number(ms.toFixed(2)),
    appearanceCalls,
    overviewCalls,
    activeTermCalls,
    bgTermCalls,
    totalCalls: appearanceCalls + overviewCalls + activeTermCalls + bgTermCalls,
  };
}

// ---- Workload 2: 24 Swarms visited sequentially + 200 post updates on Swarm A ----

async function benchSwarm(SwarmClientCtor) {
  const at = '2026-12-23T10:00:00.000Z';
  const swarmIds = Array.from({ length: 24 }, (_, i) => `sw_${i}`);
  const summaries = swarmIds.map((id) => ({
    id, mode: 'swarm', phase: 'executing', title: `Swarm ${id}`, objective: 'Bench',
    repoRootPath: `/repo/${id}`, coordinatorSessionId: null, memberCount: 4, activeCount: 4,
    lastSeq: 400, createdAt: at, updatedAt: at,
  }));
  const payload = 'x'.repeat(320);
  const seqById = new Map(swarmIds.map((id) => [id, 400]));
  const transport = {
    onChanged: () => () => {},
    list: async () => ({ ok: true, swarms: summaries.map((s) => ({ ...s })) }),
    snapshot: async ({ swarmId, since }) => {
      const head = seqById.get(swarmId) ?? 400;
      const start = since > 0 ? since + 1 : 1;
      const posts = [];
      for (let seq = start; seq <= head; seq += 1) {
        posts.push({
          seq, swarmId, channel: 'main', from: 'worker', text: `${payload}#${seq}`,
          mentions: [], channelMentions: [], refs: [], isDone: false, createdAt: at,
        });
      }
      return {
        ok: true,
        snapshot: {
          session: {
            id: swarmId, mode: 'swarm', phase: 'executing', title: `Swarm ${swarmId}`, objective: 'Bench',
            repoRootPath: `/repo/${swarmId}`, targetBranch: 'main', channels: [{ name: 'main' }],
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
  };
  globalThis.__benchSwarmTransport = () => transport;
  const client = new SwarmClientCtor({ transport: () => transport });

  let listCalls = 0;
  let unrelatedDetailCalls = 0;
  let activeDetailCalls = 0;
  const offs = [
    (client.subscribeList ?? client.subscribe)(() => { listCalls += 1; }),
    (client.subscribeList ?? client.subscribe)(() => { listCalls += 1; }),
    (client.subscribeSwarm ? client.subscribeSwarm('sw_0', () => { activeDetailCalls += 1; }) : client.subscribe(() => { activeDetailCalls += 1; })),
    ...['sw_1', 'sw_2', 'sw_3'].map((id) =>
      client.subscribeSwarm ? client.subscribeSwarm(id, () => { unrelatedDetailCalls += 1; }) : client.subscribe(() => { unrelatedDetailCalls += 1; }),
    ),
  ];
  await client.refreshList();

  // Visit 24 Swarms sequentially (watch -> await load -> unwatch).
  for (const id of swarmIds) {
    const unwatch = client.watch(id);
    await client.refresh(id);
    unwatch();
  }
  const retainedCount = Object.keys(client.getSnapshot().details).length;
  const retainedBytes = Buffer.byteLength(JSON.stringify(client.getSnapshot().details), 'utf8');

  // Now watch sw_0 and stream 200 post updates on sw_0 while list & sw_1..3 viewers are mounted.
  listCalls = 0;
  unrelatedDetailCalls = 0;
  activeDetailCalls = 0;
  const unwatch0 = client.watch('sw_0');
  await client.refresh('sw_0');
  const t0 = performance.now();
  for (let i = 1; i <= 200; i += 1) {
    seqById.set('sw_0', 400 + i);
    await client.refresh('sw_0');
  }
  const ms = performance.now() - t0;
  unwatch0();
  for (const off of offs) off();

  return {
    ms: Number(ms.toFixed(2)),
    retainedCount,
    retainedMiB: Number((retainedBytes / (1024 * 1024)).toFixed(2)),
    listCalls,
    unrelatedDetailCalls,
    activeDetailCalls,
    wastedCalls: listCalls + unrelatedDetailCalls,
  };
}

// ---- Workload 3: 4 Workstreams, 50 mounted TaskChips, 100 bg space refreshes + 100 active board/task updates ----

async function benchWorkstream(WorkstreamClientCtor) {
  const wsIds = ['ws_0', 'ws_1', 'ws_2', 'ws_3'];
  const taskState = new Map(wsIds.map((wsId) => [
    wsId,
    Array.from({ length: 50 }, (_, i) => ({ id: `TASK-${i + 1}`, workstreamId: wsId, title: `Task ${i + 1}`, status: 'todo' })),
  ]));
  let tick = 0;
  const mkWs = (id) => ({ id, title: `WS ${id}`, isDefault: id === 'ws_0', repos: [], swarmSessionIds: [] });
  const mkSummary = (n = 0) => ({ openTasks: 50, runningAgents: n, pendingAsks: 0, readOnly: false });
  const mkSnap = (activeId) => ({
    workstreams: wsIds.map(mkWs),
    activeWorkstreamId: activeId,
    defaultWorkstreamId: 'ws_0',
    summaries: Object.fromEntries(wsIds.map((id) => [id, mkSummary(tick)])),
    tasks: taskState.get(activeId).map((t) => ({ ...t })),
    unreadableTasks: [],
    agents: [{ id: 'a1', workstreamId: activeId, handle: 'dev', status: 'running', tick: ++tick }],
    askUserQueue: [],
    docs: [],
    docComments: [],
    swarms: {},
    permissionRequests: [],
    orchestratorSessionId: null,
    readOnly: false,
    persistenceHealth: null,
  });

  let emitEvent = null;
  const transport = {
    onEvent: (cb) => { emitEvent = cb; return () => { emitEvent = null; }; },
    setActive: async () => ({ ok: true }),
    snapshot: async ({ workstreamId } = {}) => ({ ok: true, snapshot: mkSnap(workstreamId ?? 'ws_0') }),
  };

  const client = new WorkstreamClientCtor({ transport: () => transport, isAvailable: () => true });

  let indexCalls = 0;
  let unrelatedSpaceCalls = 0;
  let chipCalls = 0;
  const offs = [];

  // 5 index-only subscribers (Sidebar, WorkstreamSidebarSwitcher, Banner, QuickStart, Dialogs)
  const subIndex = client.subscribeIndex ?? client.subscribe;
  for (let i = 0; i < 5; i += 1) offs.push(subIndex(() => { indexCalls += 1; }));
  // 2 space subscribers pinned to ws_0 (AskUserCard, TaskDetailTab)
  offs.push(client.subscribeSpace ? client.subscribeSpace('ws_0', () => { unrelatedSpaceCalls += 1; }) : client.subscribe(() => { unrelatedSpaceCalls += 1; }));
  offs.push(client.subscribeSpace ? client.subscribeSpace('ws_0', () => { unrelatedSpaceCalls += 1; }) : client.subscribe(() => { unrelatedSpaceCalls += 1; }));
  // 50 mounted TASK-N chips in ws_0 conversation
  for (let i = 1; i <= 50; i += 1) {
    const taskId = `TASK-${i}`;
    offs.push(client.subscribeTask ? client.subscribeTask('ws_0', taskId, () => { chipCalls += 1; }) : client.subscribe(() => { chipCalls += 1; }));
  }

  await client.refresh();
  // Wait for watchSpace's initial refreshSpace calls to settle before measuring.
  const unwatches = wsIds.map((id) => client.watchSpace(id));
  await new Promise((r) => setTimeout(r, 15));
  for (const id of wsIds) await client.refreshSpace(id);
  await new Promise((r) => setTimeout(r, 15));

  // Reset counters after warm-up.
  indexCalls = 0;
  unrelatedSpaceCalls = 0;
  chipCalls = 0;

  const t0 = performance.now();
  // 100 background space refreshes on ws_1..ws_3
  for (let i = 0; i < 100; i += 1) {
    const bgId = wsIds[1 + (i % 3)];
    await client.refreshSpace(bgId);
  }
  const indexOnBgRefresh = indexCalls;
  const ws0OnBgRefresh = unrelatedSpaceCalls;
  const chipsOnBgRefresh = chipCalls;

  // 100 list patches on ws_1..ws_3
  for (let i = 0; i < 100; i += 1) {
    const bgId = wsIds[1 + (i % 3)];
    emitEvent({ workstreamId: bgId, reason: 'agent:updated', workstream: mkWs(bgId), summary: mkSummary(i) });
  }
  const ws0OnBgPatch = unrelatedSpaceCalls - ws0OnBgRefresh;
  const chipsOnBgPatch = chipCalls - chipsOnBgRefresh;

  // 100 active ws_0 refreshes where only TASK-1 changes status on 10 of them (90 are agent/board updates)
  const chipsBeforeActive = chipCalls;
  for (let i = 0; i < 100; i += 1) {
    if (i % 10 === 0) taskState.get('ws_0')[0].status = i % 20 === 0 ? 'in_progress' : 'in_review';
    await client.refresh();
  }
  const chipsOnActive = chipCalls - chipsBeforeActive;
  const ms = performance.now() - t0;

  for (const u of unwatches) u();
  for (const off of offs) off();

  return {
    ms: Number(ms.toFixed(2)),
    indexOnBgRefresh,
    ws0OnBgRefresh,
    ws0OnBgPatch,
    chipsOnBgRefresh,
    chipsOnBgPatch,
    chipsOnActive,
    totalChipCalls: chipCalls,
  };
}

const baseline = await loadStoresFrom(baselineRoot, 'baseline');
const current = await loadStoresFrom(currentRoot, 'current');

const result = {
  baselineRoot,
  currentRoot,
  terminal: {
    baseline: await benchTerminal(baseline.terminalSessionStore),
    current: await benchTerminal(current.terminalSessionStore),
  },
  swarm: {
    baseline: await benchSwarm(baseline.SwarmClient),
    current: await benchSwarm(current.SwarmClient),
  },
  workstream: {
    baseline: await benchWorkstream(baseline.WorkstreamClient),
    current: await benchWorkstream(current.WorkstreamClient),
  },
};

console.log(JSON.stringify(result, null, 2));
