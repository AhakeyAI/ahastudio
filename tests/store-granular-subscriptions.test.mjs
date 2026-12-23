// Granular store subscriptions (terminalSessionStore, SwarmClient, WorkstreamClient)
// and SwarmClient bounded LRU detail cache eviction.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-store-sub-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name, rewrite = (s) => s) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, rewrite(output), 'utf8');
  return pathToFileURL(file).href;
}

// ---- TerminalSessionStore harness (reuses real TerminalSession + OSC tracker) ----

class TestTerminal {
  constructor(opts = {}) {
    this.options = { ...opts };
    this._oscHandlers = new Map();
    this._titleListeners = [];
    this.parser = {
      registerOscHandler: (ident, cb) => {
        const list = this._oscHandlers.get(ident) ?? [];
        list.push(cb);
        this._oscHandlers.set(ident, list);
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
  onTitleChange(cb) { this._titleListeners.push(cb); return { dispose() {} }; }
  write(data, cb) {
    const value = typeof data === 'string' ? data : new TextDecoder().decode(data);
    for (const m of value.matchAll(/\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g)) {
      const ident = Number(m[1]);
      if (ident === 0 || ident === 2) {
        for (const t of this._titleListeners) t(m[2]);
      }
      for (const h of this._oscHandlers.get(ident) ?? []) h(m[2]);
    }
    cb?.();
  }
  dispose() {}
}

globalThis.__terminalTest = { Terminal: TestTerminal, FitAddon: class { fit() {} }, Unicode11Addon: class {} };
globalThis.document = { createElement: () => ({ remove() {} }) };
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => storage.get(k) ?? null,
  setItem: (k, v) => { storage.set(k, String(v)); },
};

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText).toString('base64')}`;
const loadPureTs = async (relPath, rewrites = {}) => {
  let src = await readFile(new URL(relPath, import.meta.url), 'utf8');
  for (const [from, toUrl] of Object.entries(rewrites)) {
    src = src.replaceAll(JSON.stringify(from), JSON.stringify(toUrl)).replaceAll(`'${from}'`, JSON.stringify(toUrl));
  }
  return moduleUrl(src);
};

const ownedUtf16Url = await loadPureTs('../src/lib/shared/owned-utf16-suffix.ts');
const ownRetainedUrl = await loadPureTs('../src/lib/shared/own-retained-string.ts', { './owned-utf16-suffix': ownedUtf16Url });
const osc133Url = await loadPureTs('../src/lib/shared/terminal/output/terminal-osc133-command-finished.ts', {
  '../../own-retained-string': ownRetainedUrl,
});
const oscTrackerUrl = await loadPureTs('../src/lib/terminal-osc-tracker.ts', {
  './shared/own-retained-string': ownRetainedUrl,
  './shared/terminal/output/terminal-osc133-command-finished': osc133Url,
});
const appearanceUrl = moduleUrl(await readFile(new URL('../src/lib/terminal-appearance.ts', import.meta.url), 'utf8'));
const visualStyleUrl = moduleUrl(await readFile(new URL('../src/lib/visual-style.ts', import.meta.url), 'utf8'));
const sessionSource = await readFile(new URL('../src/lib/terminal-session.ts', import.meta.url), 'utf8');
const sessionUrl = moduleUrl(
  'const {Terminal, FitAddon, Unicode11Addon} = globalThis.__terminalTest;\n'
  + `import { createTerminalOscTracker } from ${JSON.stringify(oscTrackerUrl)};\n`
  + `import { TERMINAL_FONT_FAMILY } from ${JSON.stringify(appearanceUrl)};\n`
  + sessionSource.replace(/^import .*;\r?\n/gm, ''),
);
const storeSource = await readFile(new URL('../src/lib/terminal-session-store.ts', import.meta.url), 'utf8');
const { terminalSessionStore } = await import(moduleUrl(
  storeSource
    .replace("'./terminal-session'", JSON.stringify(sessionUrl))
    .replace("'./terminal-appearance'", JSON.stringify(appearanceUrl))
    .replace("'./visual-style'", JSON.stringify(visualStyleUrl)),
));

// ---- Transpile SwarmClient & WorkstreamClient ----

emit('snapshot-cache');
emit('swarm-transport');
const { SwarmClient } = await import(emit('swarm-client', (s) => s
  .replace("'./snapshot-cache'", "'./snapshot-cache.mjs'")
  .replace("'./swarm-transport'", "'./swarm-transport.mjs'")));

emit('workstream-transport');
const { WorkstreamClient } = await import(emit('workstream-client', (s) => s
  .replace(/import\s+\{\s*createContext\s*\}\s+from\s+'react';/, 'const createContext = (value) => ({ _default: value });')
  .replace(/from '\.\/workstream-transport'/g, "from './workstream-transport.mjs'")));

// ---- Helpers ----

function makeTerminalHandle(ptyId) {
  const data = new Set();
  const exit = new Set();
  const handle = {
    expectedPtyId: ptyId,
    attach: async () => ({ ok: true, ptyId, replay: '' }),
    input() {},
    resize() {},
    dispose: async () => {},
    onData: (cb) => { data.add(cb); return () => data.delete(cb); },
    onExit: (cb) => { exit.add(cb); return () => exit.delete(cb); },
  };
  let seq = 0;
  const emitChunk = (str) => {
    seq += 1;
    const b64 = Buffer.from(str).toString('base64');
    for (const cb of data) cb({ ptyId, data: b64, sequence: seq });
  };
  const emitExit = (exitCode = 0) => {
    for (const cb of exit) cb({ ptyId, exitCode });
  };
  return { handle, emitChunk, emitExit };
}

const hostEl = { appendChild() {}, isConnected: true, clientWidth: 800, clientHeight: 600 };

test('terminalSessionStore isolates appearance, overview, and per-terminal listeners', async () => {
  const a = makeTerminalHandle('pty-a');
  const b = makeTerminalHandle('pty-b');
  const sessionA = terminalSessionStore.acquire('term-a', a.handle);
  const sessionB = terminalSessionStore.acquire('term-b', b.handle);
  sessionA.mount(hostEl);
  sessionB.mount(hostEl);
  await Promise.all([sessionA.connection, sessionB.connection]);

  const counts = { appearance: 0, overview: 0, termA: 0, termB: 0, pair: 0, legacy: 0 };
  const offs = [
    terminalSessionStore.subscribeAppearance(() => { counts.appearance += 1; }),
    terminalSessionStore.subscribeOverview(() => { counts.overview += 1; }),
    terminalSessionStore.subscribeTerminal('term-a', () => { counts.termA += 1; }),
    terminalSessionStore.subscribeTerminal('term-b', () => { counts.termB += 1; }),
    terminalSessionStore.subscribeTerminals(['term-a', 'term-a', null, undefined], () => { counts.pair += 1; }),
    terminalSessionStore.subscribe(() => { counts.legacy += 1; }),
  ];

  // High-frequency OSC title + OSC 133 command start/end on term-b must NOT wake appearance, overview, or term-a.
  for (let i = 0; i < 10; i += 1) {
    b.emitChunk(`\x1b]0;build step ${i}\x07`);
    b.emitChunk('\x1b]133;C\x07');
    b.emitChunk('\x1b]133;D;0\x07');
  }
  assert.equal(counts.appearance, 0, 'appearance listener silent on PTY OSC traffic');
  assert.equal(counts.overview, 0, 'overview listener silent on title / commandRunning ticks');
  assert.equal(counts.termA, 0, 'term-a listener silent on term-b updates');
  assert.equal(counts.pair, 0, 'subscribeTerminals silent on unsubscribed terminal');
  assert.ok(counts.termB >= 10, 'term-b listener fired on term-b updates');
  assert.equal(counts.legacy, counts.termB, 'legacy catch-all stays backwards-compatible');

  // OSC 7 cwd change on term-a wakes term-a, pair (deduped), and overview, but NOT appearance or term-b.
  const prevTermB = counts.termB;
  const prevOverviewRev = terminalSessionStore.getOverviewSnapshot();
  a.emitChunk('\x1b]7;file://localhost/tmp/project-a\x07');
  assert.equal(counts.appearance, 0);
  assert.equal(counts.overview, 1);
  assert.notEqual(terminalSessionStore.getOverviewSnapshot(), prevOverviewRev);
  assert.equal(counts.termA, 1);
  assert.equal(counts.pair, 1, 'duplicate IDs in subscribeTerminals fire only once per update');
  assert.equal(counts.termB, prevTermB);

  // Appearance / fontSize updates wake ONLY appearance + legacy, never overview or per-terminal listeners.
  const snapBefore = { ...counts };
  terminalSessionStore.setFontSize(16);
  terminalSessionStore.setAppearance('light');
  assert.equal(counts.appearance, snapBefore.appearance + 2);
  assert.equal(counts.overview, snapBefore.overview);
  assert.equal(counts.termA, snapBefore.termA);
  assert.equal(counts.termB, snapBefore.termB);
  assert.equal(counts.pair, snapBefore.pair);
  assert.equal(counts.legacy, snapBefore.legacy + 2);

  // Closing term-a wakes term-a, pair, overview, and legacy (not term-b or appearance).
  const beforeClose = { ...counts };
  await terminalSessionStore.close('term-a');
  assert.equal(counts.appearance, beforeClose.appearance);
  assert.ok(counts.overview > beforeClose.overview);
  assert.ok(counts.termA > beforeClose.termA);
  assert.ok(counts.pair > beforeClose.pair);
  assert.equal(counts.termB, beforeClose.termB);

  for (const off of offs) off();
  await terminalSessionStore.close('term-b');
});

const at = '2026-12-23T10:00:00.000Z';
const makeSwarmSummary = (id, extra = {}) => ({
  id, mode: 'swarm', phase: 'executing', title: `Swarm ${id}`, objective: 'Goal',
  repoRootPath: `/repo/${id}`, coordinatorSessionId: null, memberCount: 2, activeCount: 2,
  lastSeq: 1, createdAt: at, updatedAt: at, ...extra,
});
const makeSwarmSnapshot = (id, seq = 1) => ({
  session: {
    id, mode: 'swarm', phase: 'executing', title: `Swarm ${id}`, objective: 'Goal',
    repoRootPath: `/repo/${id}`, targetBranch: 'main', channels: [{ name: 'main' }],
    budget: { maxTurnsWarning: 200, totalTurns: seq, startedAt: at, warnedAt: null },
    nextSeq: seq + 1, lastSeq: seq, plan: null, createdAt: at, updatedAt: at,
  },
  members: [],
  posts: [{
    seq, swarmId: id, channel: 'main', from: 'dev', text: `post ${seq}`,
    mentions: [], channelMentions: [], refs: [], isDone: false, createdAt: at,
  }],
  since: seq > 1 ? seq - 1 : 0,
  readOnly: false,
});

test('SwarmClient isolates list/per-swarm listeners and enforces bounded LRU eviction', async () => {
  let summaries = ['sw_1', 'sw_2', 'sw_3', 'sw_4', 'sw_5'].map((id) => makeSwarmSummary(id));
  const seqById = new Map(summaries.map((s) => [s.id, 1]));
  const deferredSnapshots = new Map();
  let connectedCount = 0;
  let disconnectedCount = 0;
  const transport = {
    onChanged: () => {
      connectedCount += 1;
      return () => { disconnectedCount += 1; };
    },
    list: async () => ({ ok: true, swarms: summaries.map((s) => ({ ...s })) }),
    snapshot: ({ swarmId }) => {
      if (deferredSnapshots.has(swarmId)) return deferredSnapshots.get(swarmId).promise;
      return Promise.resolve({ ok: true, snapshot: makeSwarmSnapshot(swarmId, seqById.get(swarmId) ?? 1) });
    },
  };

  const client = new SwarmClient({ transport: () => transport, detailLimit: 3 });
  const counts = { list: 0, sw1: 0, sw2: 0, pair: 0, legacy: 0 };
  const offList = client.subscribeList(() => { counts.list += 1; });
  const offSw1 = client.subscribeSwarm('sw_1', () => { counts.sw1 += 1; });
  const offSw2 = client.subscribeSwarm('sw_2', () => { counts.sw2 += 1; });
  const offPair = client.subscribeSwarms(['sw_1', 'sw_2', 'sw_1'], () => { counts.pair += 1; });
  const offLegacy = client.subscribe(() => { counts.legacy += 1; });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(connectedCount, 1);
  assert.equal(counts.list, 1, 'initial list load fires subscribeList');

  // Unchanged list refresh skips list notification completely.
  await client.refreshList();
  assert.equal(counts.list, 1, 'identical swarm list skips notification');

  // Refreshing sw_1 detail fires sw1 + pair + legacy, NEVER list or sw2.
  const u1 = client.watch('sw_1');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(counts.list, 1, 'detail refresh does not fire subscribeList');
  assert.equal(counts.sw1, 1);
  assert.equal(counts.sw2, 0, 'unrelated swarm listener stays silent');
  assert.equal(counts.pair, 1);

  // Subsequent posts on sw_1 still skip list and sw2.
  seqById.set('sw_1', 2);
  await client.refresh('sw_1');
  assert.equal(counts.list, 1);
  assert.equal(counts.sw1, 2);
  assert.equal(counts.sw2, 0);

  // Watch & unwatch sw_2..sw_5 sequentially with detailLimit = 3; sw_1 is still watched (pinned) so it survives!
  const u2 = client.watch('sw_2');
  const u3 = client.watch('sw_3');
  const u4 = client.watch('sw_4');
  await new Promise((r) => setTimeout(r, 10));
  u2();
  u3();
  // With sw_1 & sw_4 pinned and limit 3, adding sw_5 evicts oldest unwatched (sw_2) immediately!
  const u5 = client.watch('sw_5');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(client.getDetail('sw_1'), 'pinned sw_1 retained');
  assert.ok(client.getDetail('sw_4'), 'pinned sw_4 retained');
  assert.ok(client.getDetail('sw_5'), 'newly watched sw_5 retained');
  assert.equal(client.getDetail('sw_2'), undefined, 'oldest unwatched sw_2 evicted');
  assert.equal(client.cachedDetailIds().length, 3);

  // Unwatch sw_1 while sw_4 and sw_5 are pinned, then load sw_3 and sw_2 -> sw_1 gets evicted once unwatched.
  u1();
  u4();
  u5();
  await client.refresh('sw_3');
  await client.refresh('sw_2');
  assert.equal(client.cachedDetailIds().length, 3, 'unwatched cache stays bounded to detailLimit=3');
  assert.equal(client.getDetail('sw_1'), undefined, 'LRU sw_1 evicted after unwatch');

  // Late refresh resolving after unwatch when cache is at capacity with pinned entries trims immediately.
  const p3 = client.watch('sw_3');
  const p4 = client.watch('sw_4');
  const p5 = client.watch('sw_5');
  await new Promise((r) => setTimeout(r, 10));
  let resolveLate;
  deferredSnapshots.set('sw_1', { promise: new Promise((r) => { resolveLate = r; }) });
  const uLate = client.watch('sw_1');
  uLate();
  resolveLate({ ok: true, snapshot: makeSwarmSnapshot('sw_1', 3) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(client.getDetail('sw_1'), undefined, 'late unwatched refresh trimmed when cache full of pinned entries');
  p3(); p4(); p5();

  // Removing a Swarm from the server list prunes its unwatched detail on refreshList.
  summaries = summaries.filter((s) => s.id !== 'sw_5');
  await client.refreshList();
  assert.equal(client.getDetail('sw_5'), undefined, 'removed swarm pruned on refreshList');
  assert.equal(counts.list, 2, 'changed list fires subscribeList');

  // Disconnect runs only after every bucket unsubscribes.
  offList(); offSw1(); offSw2(); offPair();
  assert.equal(disconnectedCount, 0, 'still connected while legacy listener active');
  offLegacy();
  assert.equal(disconnectedCount, 1, 'disconnected when all buckets empty');
});

test('WorkstreamClient isolates index, per-space, and per-task listeners', async () => {
  const mkWs = (id, title = `WS ${id}`) => ({ id, title, isDefault: id === 'ws_1', repos: [], swarmSessionIds: [] });
  const mkSummary = (pendingAsks = 0) => ({ openTasks: 1, runningAgents: 0, pendingAsks, readOnly: false });
  const taskState = {
    ws_1: [
      { id: 'TASK-1', workstreamId: 'ws_1', title: 'Alpha', status: 'todo' },
      { id: 'TASK-2', workstreamId: 'ws_1', title: 'Beta', status: 'in_progress' },
    ],
    ws_2: [
      { id: 'TASK-1', workstreamId: 'ws_2', title: 'Gamma', status: 'todo' },
    ],
  };
  let agentSeq = 0;
  const mkSnap = (activeId) => ({
    workstreams: [mkWs('ws_1'), mkWs('ws_2')],
    activeWorkstreamId: activeId,
    defaultWorkstreamId: 'ws_1',
    summaries: { ws_1: mkSummary(), ws_2: mkSummary() },
    tasks: taskState[activeId].map((t) => ({ ...t })),
    unreadableTasks: [],
    agents: [{ id: `a-${++agentSeq}`, workstreamId: activeId, handle: 'dev', status: 'running' }],
    askUserQueue: [],
    docs: [],
    docComments: [],
    swarms: {},
    permissionRequests: [],
    orchestratorSessionId: null,
    readOnly: false,
    persistenceHealth: null,
  });

  let eventHandler = null;
  let connected = 0;
  let disconnected = 0;
  const transport = {
    onEvent: (cb) => {
      connected += 1;
      eventHandler = cb;
      return () => { disconnected += 1; eventHandler = null; };
    },
    setActive: async () => ({ ok: true }),
    snapshot: async ({ workstreamId } = {}) => ({ ok: true, snapshot: mkSnap(workstreamId ?? 'ws_1') }),
  };

  const client = new WorkstreamClient({ transport: () => transport, isAvailable: () => true });
  const counts = { index: 0, ws1: 0, ws2: 0, task1: 0, task2: 0, ws2Task1: 0, legacy: 0 };

  const offIndex = client.subscribeIndex(() => { counts.index += 1; });
  const offWs1 = client.subscribeSpace('ws_1', () => { counts.ws1 += 1; });
  const offWs2 = client.subscribeSpace('ws_2', () => { counts.ws2 += 1; });
  const offTask1 = client.subscribeTask('ws_1', 'TASK-1', () => { counts.task1 += 1; });
  const offTask2 = client.subscribeTask('ws_1', 'TASK-2', () => { counts.task2 += 1; });
  const offWs2Task1 = client.subscribeTask('ws_2', 'TASK-1', () => { counts.ws2Task1 += 1; });
  const offLegacy = client.subscribe(() => { counts.legacy += 1; });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(connected, 1);
  assert.equal(counts.index, 1);
  assert.equal(counts.task1, 1, 'initial load notifies task1 when meta appears');
  assert.equal(counts.task2, 1);
  assert.equal(counts.ws2Task1, 0, 'ws_2 is not loaded yet so ws2Task1 stays silent');
  assert.equal(client.taskMeta('ws_1', 'TASK-1'), 'todo\0Alpha');

  // Watching & refreshing non-active ws_2 wakes ONLY ws2 + ws2Task1 + legacy, NEVER index, ws1, task1, or task2!
  const beforeWs2 = { ...counts };
  const unwatchWs2 = client.watchSpace('ws_2');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(counts.index, beforeWs2.index, 'non-active space refresh does not wake subscribeIndex');
  assert.equal(counts.ws1, beforeWs2.ws1, 'non-active space refresh does not wake unrelated subscribeSpace');
  assert.equal(counts.task1, beforeWs2.task1);
  assert.equal(counts.task2, beforeWs2.task2);
  assert.equal(counts.ws2, beforeWs2.ws2 + 1);
  assert.equal(counts.ws2Task1, beforeWs2.ws2Task1 + 1);

  // Refreshing ws_1 with only an agent change (no task status/title change) wakes index + ws1, NOT task1/task2/ws2!
  const beforeAgentTick = { ...counts };
  await client.refresh();
  assert.equal(counts.index, beforeAgentTick.index + 1);
  assert.equal(counts.ws1, beforeAgentTick.ws1 + 1);
  assert.equal(counts.ws2, beforeAgentTick.ws2, 'active ws_1 refresh does not wake ws_2');
  assert.equal(counts.task1, beforeAgentTick.task1, 'unchanged task1 stays silent on agent/board refresh');
  assert.equal(counts.task2, beforeAgentTick.task2, 'unchanged task2 stays silent on agent/board refresh');

  // Changing ONLY TASK-1 in ws_1 wakes ONLY task1 (not task2 or ws2Task1)!
  const beforeTaskEdit = { ...counts };
  taskState.ws_1[0].status = 'in_review';
  await client.refresh();
  assert.equal(counts.task1, beforeTaskEdit.task1 + 1, 'changed task1 fires');
  assert.equal(counts.task2, beforeTaskEdit.task2, 'unchanged sibling task2 stays silent');
  assert.equal(counts.ws2Task1, beforeTaskEdit.ws2Task1, 'same-numbered task in ws_2 stays silent');
  assert.equal(client.taskMeta('ws_1', 'TASK-1'), 'in_review\0Alpha');

  // Patching ws_2's list entry via push wakes index + ws2, NOT ws1, while still updating cached spaces[ws_1].summaries.ws_2!
  const unwatchWs1 = client.watchSpace('ws_1');
  await new Promise((r) => setTimeout(r, 15));
  const beforePatch = { ...counts };
  eventHandler({
    workstreamId: 'ws_2',
    reason: 'task:updated',
    workstream: mkWs('ws_2', 'WS ws_2 updated'),
    summary: mkSummary(3),
  });
  assert.equal(counts.index, beforePatch.index + 1, 'list patch wakes subscribeIndex');
  assert.equal(counts.ws1, beforePatch.ws1, 'list patch for ws_2 does NOT wake ws_1 space listener');
  assert.equal(client.getSnapshot().spaces.ws_1.summaries.ws_2.pendingAsks, 3, 'cached space summary stays patched');

  // Unwatching ws_2 drops its space without waking subscribeIndex or ws_1.
  await new Promise((r) => setTimeout(r, 15));
  const beforeUnwatch = { ...counts };
  unwatchWs2();
  assert.equal(counts.index, beforeUnwatch.index, 'unwatching non-active space does not wake subscribeIndex');
  assert.equal(counts.ws1, beforeUnwatch.ws1);
  assert.equal(counts.ws2, beforeUnwatch.ws2 + 1);
  assert.equal(counts.ws2Task1, beforeUnwatch.ws2Task1 + 1, 'task meta cleared when unwatched space dropped');

  unwatchWs1();
  offIndex(); offWs1(); offWs2(); offTask1(); offTask2(); offLegacy();
  assert.equal(disconnected, 0, 'still connected while task listener active');
  offWs2Task1();
  assert.equal(disconnected, 1, 'disconnected once final task listener removed');
});
