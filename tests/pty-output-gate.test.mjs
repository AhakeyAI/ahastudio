// Unit and IPC integration tests for PtyOutputGate: visible binary batching,
// hidden buffering & overflow snapshot restore, sequence safety, exit/restore
// ordering, and main-process tracker continuity.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ipcMain } from 'electron';
import { PtyOutputGate } from '../dist-electron/pty-output-gate.js';
import { registerShellPtyIpc } from '../dist-electron/ipc/shell-pty.js';
import { getPtyHost } from '../dist-electron/pty-host.js';
import { AgentStatusStore } from '../dist-electron/agent/agent-status-store.js';

const utf8 = (buf) => Buffer.from(buf).toString('utf8');

function createGateFixture(opts = {}) {
  const data = [];
  const restores = [];
  const exits = [];
  const snapshots = new Map();
  const watches = opts.unwatched ? undefined : new Set(opts.initialWatches ?? []);
  const gate = new PtyOutputGate({
    sendData: (packet) => data.push(packet),
    sendRestore: (snapshot) => restores.push(snapshot),
    sendExit: (event) => exits.push(event),
    getSnapshot: opts.getSnapshot ?? ((ptyId) => snapshots.get(ptyId) ?? null),
    watches,
    flushMs: opts.flushMs ?? 16,
    maxBatchBytes: opts.maxBatchBytes ?? 4096,
    hiddenMaxBytes: opts.hiddenMaxBytes ?? 8192,
  });
  return { gate, data, restores, exits, snapshots, watches };
}

test('visible PTY coalesces tiny bursts into one binary packet and flushes at maxBatchBytes on whole-chunk boundaries', async () => {
  const f = createGateFixture({ initialWatches: ['p1'], flushMs: 20, maxBatchBytes: 1024 });
  for (let i = 1; i <= 50; i++) f.gate.push('p1', Buffer.from(`line-${i}\n`), i);
  assert.equal(f.data.length, 0, 'small burst waits for coalesce window');
  await delay(45);
  assert.equal(f.data.length, 1);
  assert.ok(f.data[0].data instanceof Uint8Array);
  assert.equal(f.data[0].sequence, 50);
  assert.ok(utf8(f.data[0].data).startsWith('line-1\n'));
  assert.ok(utf8(f.data[0].data).endsWith('line-50\n'));

  // Push > maxBatchBytes in multiple chunks: flushes immediately on whole-chunk boundaries with monotonic sequences.
  f.data.length = 0;
  f.gate.push('p1', Buffer.alloc(600, 65), 51);
  f.gate.push('p1', Buffer.alloc(600, 66), 52);
  assert.equal(f.data.length, 2, 'each 600B chunk keeps its own sequence without exceeding 1024B');
  assert.deepEqual(f.data.map((p) => [p.sequence, p.data.byteLength]), [[51, 600], [52, 600]]);

  // Single oversized chunk stays intact with its exact sequence (never split into duplicate sequence).
  f.data.length = 0;
  f.gate.push('p1', Buffer.alloc(2500, 67), 53);
  assert.equal(f.data.length, 1);
  assert.equal(f.data[0].sequence, 53);
  assert.equal(f.data[0].data.byteLength, 2500);
  f.gate.dispose();
});

test('hidden PTY buffers small output with zero IPC and flushes exact coalesced bytes on reveal', async () => {
  const f = createGateFixture({ initialWatches: ['visible'], flushMs: 10, maxBatchBytes: 1024, hiddenMaxBytes: 4096 });
  for (let i = 1; i <= 20; i++) {
    f.gate.push('hidden', Buffer.from(`h${i}:`), i);
    f.gate.push('visible', Buffer.from(`v${i}:`), i);
  }
  await delay(30);
  assert.equal(f.data.filter((p) => p.ptyId === 'hidden').length, 0);
  assert.equal(f.data.filter((p) => p.ptyId === 'visible').length, 1);
  assert.ok(f.gate.stats().bufferedBytes > 0);

  // Reveal flushes immediately without waiting for timer or snapshot RPC.
  f.gate.setVisible('hidden', true);
  const hiddenPackets = f.data.filter((p) => p.ptyId === 'hidden');
  assert.equal(hiddenPackets.length, 1);
  assert.equal(hiddenPackets[0].sequence, 20);
  assert.equal(utf8(hiddenPackets[0].data), Array.from({ length: 20 }, (_, i) => `h${i + 1}:`).join(''));
  assert.equal(f.restores.length, 0);
  assert.equal(f.gate.stats().bufferedBytes, 0);
  f.gate.dispose();
});

test('hidden PTY flood frees buffer immediately and recovers via bounded snapshot plus post-snapshot tail', async () => {
  const resolvers = [];
  const f = createGateFixture({
    flushMs: 10,
    maxBatchBytes: 1024,
    hiddenMaxBytes: 2048,
    getSnapshot: () => new Promise((resolve) => resolvers.push(resolve)),
  });
  for (let i = 1; i <= 20; i++) f.gate.push('flood', Buffer.alloc(512, 97), i);
  assert.equal(f.data.length, 0);
  assert.equal(f.gate.stats().bufferedBytes, 0, 'overflow drops raw hidden bytes immediately');
  assert.equal(f.gate.stats().needsRestore, 1);

  // Reveal starts async snapshot; output arriving mid-restore is held and filtered by snapshot.sequence.
  f.gate.setVisible('flood', true);
  assert.equal(resolvers.length, 1);
  f.gate.push('flood', Buffer.from('covered-by-snap'), 21);
  f.gate.push('flood', Buffer.from('after-snap-1'), 22);
  f.gate.push('flood', Buffer.from('after-snap-2'), 23);
  assert.equal(f.data.length, 0, 'live chunks wait until snapshot lands');

  resolvers.shift()({ ptyId: 'flood', sequence: 21, replay: '', exited: false });
  await delay(10);
  assert.equal(f.restores.length, 1);
  assert.equal(f.restores[0].sequence, 21);
  assert.equal(f.data.length, 1);
  assert.equal(f.data[0].sequence, 23);
  assert.equal(utf8(f.data[0].data), 'after-snap-1after-snap-2');

  // Hide again -> overflow -> rapid reveal + hide fences stale snapshot response.
  f.gate.setVisible('flood', false);
  for (let i = 24; i <= 35; i++) f.gate.push('flood', Buffer.alloc(512, 98), i);
  f.gate.setVisible('flood', true);
  assert.equal(resolvers.length, 1);
  f.gate.setVisible('flood', false);
  resolvers.shift()({ ptyId: 'flood', sequence: 35, replay: '', exited: false });
  await delay(10);
  assert.equal(f.restores.length, 1, 'stale snapshot for re-hidden PTY is ignored');
  assert.equal(f.gate.stats().needsRestore, 1, 'needsRestore stays set until actually shown');

  // Reveal again -> if live flood overflows restore buffer during fetch, re-fetches once cleanly.
  f.gate.setVisible('flood', true);
  assert.equal(resolvers.length, 1);
  for (let i = 36; i <= 45; i++) f.gate.push('flood', Buffer.alloc(512, 99), i);
  resolvers.shift()({ ptyId: 'flood', sequence: 40, replay: '', exited: false });
  await delay(10);
  assert.equal(resolvers.length, 1, 'restore buffer overflow triggers a fresh snapshot');
  f.gate.push('flood', Buffer.from('final-live'), 46);
  resolvers.shift()({ ptyId: 'flood', sequence: 45, replay: '', exited: false });
  await delay(10);
  assert.equal(f.restores.length, 2);
  assert.equal(f.restores[1].sequence, 45);
  assert.equal(utf8(f.data.at(-1).data), 'final-live');
  f.gate.dispose();
});

test('onSnapshotSent drops pre-snapshot buffered chunks so startup replay never duplicates bytes', () => {
  const f = createGateFixture({ initialWatches: ['p1'], flushMs: 50, maxBatchBytes: 4096 });
  f.gate.push('p1', Buffer.from('old-1'), 1);
  f.gate.push('p1', Buffer.from('old-2'), 2);
  f.gate.push('p1', Buffer.from('new-3'), 3);
  f.gate.onSnapshotSent('p1', 2);
  f.gate.flush();
  assert.equal(f.data.length, 1);
  assert.equal(f.data[0].sequence, 3);
  assert.equal(utf8(f.data[0].data), 'new-3');
  f.gate.dispose();
});

test('onExit flushes visible pending output before exit; hidden tail and hidden restore survive until reveal', async () => {
  const order = [];
  const f = createGateFixture({
    initialWatches: ['vis'],
    flushMs: 50,
    maxBatchBytes: 4096,
    hiddenMaxBytes: 4096,
  });
  const orderedGate = new PtyOutputGate({
    sendData: (p) => order.push(`data:${p.ptyId}:${utf8(p.data)}`),
    sendRestore: (s) => order.push(`restore:${s.ptyId}:${s.sequence}`),
    sendExit: (e) => order.push(`exit:${e.ptyId}:${e.exitCode}`),
    getSnapshot: (id) => f.snapshots.get(id) ?? null,
    watches: new Set(['vis']),
    flushMs: 50,
  });
  orderedGate.push('vis', Buffer.from('bye'), 1);
  orderedGate.onExit({ ptyId: 'vis', exitCode: 0 });
  assert.deepEqual(order, ['data:vis:bye', 'exit:vis:0']);

  // Hidden PTY with small tail: exit is immediate, raw tail flushes on reveal.
  orderedGate.push('hid', Buffer.from('tail'), 1);
  orderedGate.onExit({ ptyId: 'hid', exitCode: 2 });
  assert.deepEqual(order.slice(2), ['exit:hid:2']);
  orderedGate.setVisible('hid', true);
  assert.deepEqual(order.slice(2), ['exit:hid:2', 'data:hid:tail']);
  assert.equal(orderedGate.stats().entries, 0);

  // Hidden out-of-band daemon restore defers until reveal and falls back to saved restore if getSnapshot returns null.
  orderedGate.onRestore({ ptyId: 'reconn', sequence: 9, exited: true });
  assert.equal(order.some((x) => x.startsWith('restore:reconn')), false);
  orderedGate.setVisible('reconn', true);
  await delay(10);
  assert.equal(order.at(-1), 'restore:reconn:9');
  orderedGate.dispose();
  f.gate.dispose();
});

test('registerShellPtyIpc keeps tracker and AgentStatusStore live while gating hidden PTY IPC and validating watch', async (t) => {
  const handlers = new Map();
  const sent = [];
  t.mock.method(ipcMain, 'handle', (channel, fn) => handlers.set(channel, fn));

  const host = getPtyHost();
  const dataListeners = new Map();
  const exitListeners = new Map();
  t.mock.method(host, 'spawn', () => 4242);
  t.mock.method(host, 'onData', (id, cb) => {
    dataListeners.set(id, cb);
    return () => dataListeners.delete(id);
  });
  t.mock.method(host, 'onExit', (id, cb) => {
    exitListeners.set(id, cb);
    return () => exitListeners.delete(id);
  });
  t.mock.method(host, 'replayBuffer', () => Buffer.alloc(0));
  t.mock.method(host, 'kill', () => true);

  const ptyWatches = new Set();
  const statusStore = new AgentStatusStore();
  const ctrl = registerShellPtyIpc({
    ptyWatches,
    agentStatusStore: statusStore,
    getCurrentCwd: () => process.cwd(),
    liveWindow: () => ({
      isDestroyed: () => false,
      webContents: {
        id: 9,
        isDestroyed: () => false,
        once: () => {},
        send: (channel, payload) => sent.push({ channel, payload }),
      },
    }),
  });
  t.after(() => {
    ctrl.dispose();
  });

  const invoke = (channel, payload, senderId = 9) =>
    handlers.get(channel)({ sender: { id: senderId } }, payload);

  // Security validation on shell-pty:watch.
  assert.equal((await invoke('shell-pty:watch', { ptyId: 'local-a', visible: true }, 99)).ok, false);
  assert.equal((await invoke('shell-pty:watch', { ptyId: '../bad', visible: true })).ok, false);

  // Create visible PTY a and hidden PTY b.
  assert.equal((await invoke('shell-pty:watch', { ptyId: 'local-a', visible: true })).ok, true);
  const resA = await invoke('shell-pty:create', { terminalId: 'a', cwd: process.cwd(), cols: 80, rows: 24 });
  const resB = await invoke('shell-pty:create', { terminalId: 'b', cwd: process.cwd(), cols: 80, rows: 24 });
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);

  // Emit 50 chunks on both a (visible) and b (hidden), including a title OSC on b.
  for (let i = 0; i < 50; i++) {
    dataListeners.get('local-a')(`A-${i}\r\n`);
    dataListeners.get('local-b')(i === 0 ? '\x1b]0;hidden-title\x07B-0\r\n' : `B-${i}\r\n`);
  }
  await delay(40);

  const dataA = sent.filter((e) => e.channel === 'shell-pty:data' && e.payload.ptyId === 'local-a');
  const dataB = sent.filter((e) => e.channel === 'shell-pty:data' && e.payload.ptyId === 'local-b');
  assert.ok(dataA.length >= 1 && dataA.length <= 3, `expected coalesced frames for visible PTY, got ${dataA.length}`);
  assert.ok(dataA[0].payload.data instanceof Uint8Array);
  assert.equal(dataB.length, 0, 'hidden PTY receives zero data IPC');

  // Main-process tracker and AgentStatusStore still received hidden PTY output in real time.
  assert.match(ctrl.tracker.captureTail('local-b', 4000, 100), /B-49/);
  assert.ok(statusStore.getActivitySnapshot('local-b').outputSequence >= 50);

  // Reveal b -> catches up immediately with exact coalesced bytes.
  assert.equal((await invoke('shell-pty:watch', { ptyId: 'local-b', visible: true })).ok, true);
  const revealedB = sent.filter((e) => e.channel === 'shell-pty:data' && e.payload.ptyId === 'local-b');
  assert.equal(revealedB.length, 1);
  assert.match(utf8(revealedB[0].payload.data), /B-49/);

  await invoke('shell-pty:kill', { ptyId: 'local-a' });
  await invoke('shell-pty:kill', { ptyId: 'local-b' });
  assert.equal(ptyWatches.size, 0);
});
