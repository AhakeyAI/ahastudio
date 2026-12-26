// Run after build:electron with --expose-gc --import ./tests/register-electron-stub.mjs.
// Optional arguments: renderer checkout and compiled Electron directory. Payload sizes are V8 estimates.
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { ipcMain } from 'electron';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const source = resolve(process.argv[2] ?? '.');
const dist = resolve(process.argv[3] ?? 'dist-electron');
const load = path => import(pathToFileURL(resolve(dist, path)).href);
const { AgentSessionManager } = await load('orchestration/agent-session-manager.js');
const { registerAgentSessionsIpc } = await load('ipc/agent-sessions.js');
const { WorkerTimeline } = await load('orchestration/worker-timeline.js');
const { driverCapabilities } = await load('agent-drivers/driver-capabilities.js');

const { outputFiles } = await build({ stdin: { resolveDir: source, contents: `
  export { agentSessionClient as client } from './src/lib/agent-session-client';
  export { createTimelineSnapshotStore as createStore } from './src/lib/timeline-snapshot-store';
` }, write: false, bundle: true, platform: 'node', format: 'esm' });
const { client, createStore } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const id = i => 'agent-session-00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const handlers = new Map(), listeners = new Map();
ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
const call = (channel, input) => handlers.get('agent-sessions:' + channel)({ sender: { id: 7 } }, input);
const listen = (name, cb) => { listeners.set('agent-sessions:' + name, cb); return () => listeners.delete('agent-sessions:' + name); };
const api = {
  list: () => call('list', {}), onChanged: cb => listen('changed', cb),
  timeline: input => call('timeline', input), onTimelinePatch: cb => listen('timeline-patch', cb),
};
globalThis.window = { vibeMeet: { agentSessions: api } };
const manager = new AgentSessionManager({});
const rows = Array.from({ length: 1000 }, (_, i) => manager.track({
  id: id(i), cwd: 'C:/demo', title: 'Session ' + i, provider: 'codex', capabilities: driverCapabilities('codex'),
  status: i < 4 ? 'running' : 'idle', pendingQuestions: [], queued: [], createdAt: 1, model: null, effort: null, providerSessionId: null,
}));
let latest, detailBytes = 0, activityBytes = 0, detailCount = 0, backgroundCount = 0;
const contents = { id: 7, isDestroyed: () => false, send(name, data) {
  if (name.endsWith(':changed')) latest = data;
  if (name.endsWith(':timeline-patch')) {
    detailBytes += serialize(data).length;
    detailCount++;
    if (data.workerHandle !== id(0)) backgroundCount++;
  }
  if (name.endsWith(':activity')) activityBytes += serialize(data).length;
  listeners.get(name)?.(structuredClone(data));
} };
const ipc = registerAgentSessionsIpc({ liveWindow: () => ({ isDestroyed: () => false, webContents: contents }),
  timelineWatches: new Set() }, manager);
if (handlers.has('agent-sessions:watch-timeline')) {
  api.watchTimeline = handle => {
    void call('watch-timeline', { id: handle, visible: true });
    return () => void call('watch-timeline', { id: handle, visible: false });
  };
  api.activity = input => call('activity', input);
  api.onActivity = cb => listen('activity', cb);
}
const release = [];
let listUpdates = 0;
release.push(client.subscribe(() => listUpdates++));
await delay(0);
const before = client.getSnapshot();
assert.equal(before.length, 1000);
listUpdates = 0;
const samples = [], events = manager.eventsFor(rows[0], rows[0].generation);
for (let i = -10; i < 100; i++) {
  const t = performance.now();
  events.onGoalChanged({ objective: 'running ' + i });
  if (i >= 0) samples.push(performance.now() - t);
}
const after = client.getSnapshot();
assert.equal(after.find(r => r.id === id(0)).goal.objective, 'running 99');
const stats = values => {
  const sorted = [...values].sort((a,b) => a-b);
  return { median: +sorted[49].toFixed(3), p95: +sorted[94].toFixed(3) };
};
const sessions = { count: before.length, notifyMs: stats(samples), payloadBytes: serialize(latest).length,
  replacedRows: before.filter((row, i) => row !== after[i]).length, listUpdates };
const store = createStore(() => api);
let visible = 0, hidden = 0;
for (let i = 0; i < 15; i++) {
  if (i === 0 || !api.watchTimeline) {
    release.push(store.open(id(i)), store.subscribe(id(i), () => i === 0 ? visible++ : hidden++));
  }
  if (i < 4) release.push(store.openActivity ? store.openActivity(id(i)) : store.open(id(i)));
}
await delay(10);
visible = hidden = 0;
for (let i = 0; i < 4; i++) rows[i].timeline.beginTurn({ dispatchId: 'd', prompt: 'hello' });
for (let i = 0; i < 12; i++) {
  for (const { timeline } of rows.slice(0, 4)) {
    timeline.apply({ type: 'delta', id: 'm', kind: 'message', field: 'text', delta: 'x'.repeat(4096) });
  }
  await delay(65);
}
for (const { timeline } of rows.slice(0, 4)) timeline.completeTurn({ status: 'completed' });
await delay(250);
assert.equal(store.getState(id(0)).timeline.turns[0].items[0].text.length, 49152);
const streaming = { visible, hidden, detailCount, backgroundCount, detailBytes, activityBytes, combinedBytes: detailBytes + activityBytes };
if (api.watchTimeline) {
  assert.equal(sessions.replacedRows, 1);
  assert.equal(listUpdates, 0);
  assert.equal(backgroundCount, 0);
  assert.ok(activityBytes > 0);
}
for (const off of release) off();
store.reset();
ipc.dispose();
await manager.dispose();
const heap = () => { global.gc?.(); return process.memoryUsage().heapUsed; };
const startHeap = heap();
const retained = [];
for (let i = 0; i < 4; i++) {
  const tl = new WorkerTimeline({ workerHandle: id(i), cliId: 'codex', model: null, readOnly: false,
    history: { turn() {}, item() {}, text() {} } });
  retained.push(tl);
  for (let j = 0; j < 200; j++) {
    tl.beginTurn({ dispatchId: String(j), prompt: 'command' });
    for (let k = 0; k < 2; k++) {
      const output = Buffer.alloc(65536, 65 + j % 26).toString('ascii');
      tl.apply({ type: 'item', item: { kind: 'command', id: String(k), command: 'echo', status: 'completed', output } });
    }
    tl.completeTurn({ status: 'completed' });
  }
}
const memory = { heapDeltaMiB: global.gc ? +((heap() - startHeap) / 1048576).toFixed(2) : null,
  retainedTurns: retained.map(tl => tl.turns.length), returnedTurns: retained.map(tl => tl.snapshot().turns.length) };
const fake = { timeline: async ({ id }) => ({ ok: true, timeline: { workerHandle: id, seq: 1, turns: [
  { key: 't', prompt: '', items: Array.from({ length: 24 }, (_, j) => ({ id: String(j), output: 'x'.repeat(65536) })) },
] } }) };
const cache = createStore(() => fake);
for (let i = 0; i < 24; i++) {
  const off = cache.open(id(i));
  await delay(0);
  off();
}
const cached = cache.cachedIds();
memory.cacheEntries = cached.length;
memory.cacheMiB = +(cached.reduce((n, key) => n + Buffer.byteLength(JSON.stringify(cache.getState(key).timeline)), 0) / 1048576).toFixed(2);
console.log(JSON.stringify({ node: process.version, sessions, streaming, memory }, null, 2));
