import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';
import { DevicePeerManager } from '../dist-electron/collaboration/device-peer-manager.js';
import { HubHttpError } from '../dist-electron/collaboration/connection.js';
import { encodeFrame, FLAG_ENCRYPTED, FrameType } from '../dist-electron/collaboration/peer-data-channel.js';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';

const script = await readFile(new URL('../electron/collaboration/webrtc-bridge.js', import.meta.url), 'utf8');
function bridgeContext(overrides = {}) {
  const context = vm.createContext({ window: new EventTarget(), setTimeout, clearTimeout, setInterval, clearInterval,
    ArrayBuffer, DataView, Uint8Array, AbortController, TextEncoder, performance, ...overrides });
  vm.runInContext(script, context);
  return context;
}

test('path classification uses the selected ICE pair over other nominated candidates', async () => {
  const { selectedIce } = bridgeContext();
  const stats = new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
    ['old', { type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'host', remoteCandidateId: 'host' }],
    ['selected', { type: 'candidate-pair', state: 'succeeded', localCandidateId: 'host', remoteCandidateId: 'reflexive' }],
    ['host', { candidateType: 'host', address: '::1' }],
    ['reflexive', { candidateType: 'srflx', address: '198.51.100.1' }],
  ]);
  const peer = { getStats: async () => stats };
  const selection = await selectedIce(peer);
  assert.equal(selection.path, 'p2p-direct');
  assert.equal(selection.pair.local, 'host/ipv6');
  assert.equal(selection.pair.remote, 'srflx/ipv4');
  stats.get('transport').selectedCandidatePairId = 'old';
  assert.equal((await selectedIce(peer)).path, 'lan-direct');
});

test('SCTP applies backpressure and reconstructs wire packets within the negotiated message size', async () => {
  const { sendPacket, packetReader } = bridgeContext();
  const writer = new EventTarget();
  const chunks = [];
  writer.bufferedAmount = 256 * 1024 + 1;
  writer.send = part => chunks.push(part.slice());
  const lifetime = new AbortController();
  const frame = encodeFrame({ streamId: 'a'.repeat(32), frameType: FrameType.OUTPUT,
    sequence: 1n, payload: randomBytes(32 * 1024) })[0];
  const sent = sendPacket(writer, frame, 8 * 1024, lifetime.signal);
  await delay(10);
  assert.deepEqual(chunks, []);
  writer.bufferedAmount = 0;
  writer.dispatchEvent(new Event('bufferedamountlow'));
  await sent;
  assert.deepEqual(chunks.map(chunk => chunk.length), [8192, 8192, 8192, 8192, 40]);
  let received;
  const reader = packetReader(40, 32808, view => view.getUint32(36), buffer => { received = Buffer.from(buffer); });
  for (const chunk of chunks) reader(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
  assert.deepEqual(received, frame);
  writer.bufferedAmount = 300 * 1024;
  const stalled = sendPacket(writer, frame, 8192, lifetime.signal);
  lifetime.abort();
  await assert.rejects(stalled, { name: 'AbortError' });
});

test('ICE batches fit the encoded signal cap, buffer before SDP and are never replayed with an offer', async () => {
  const connections = [];
  class Connection {
    channels = [];
    operations = [];
    constructor() { connections.push(this); }
    createDataChannel(label, options) {
      this.channels.push(label);
      return { label, ordered: options.ordered, maxPacketLifeTime: null, maxRetransmits: null };
    }
    createOffer() { return { type: 'offer', sdp: 'offer' }; }
    createAnswer() { return { type: 'answer', sdp: 'answer' }; }
    async setLocalDescription(value) { this.localDescription = { ...value, toJSON: () => value }; }
    async setRemoteDescription(value) { this.operations.push('remote'); this.remoteDescription = value; }
    async addIceCandidate(value) {
      this.operations.push(value.candidate);
      if (value.candidate === 'bad') throw new Error('Invalid ICE candidate');
    }
    close() { this.operations.push('closed'); }
  }
  const { openPeer } = bridgeContext({ RTCPeerConnection: Connection });
  const port = () => ({ messages: [], postMessage(value) { this.messages.push(value); }, close() {} });
  const a = port(), b = port();
  const ice = candidate => ({ type: 'signal', sessionId: 'offer', signal: { t: 'ice', candidate: { candidate } } });
  try {
    openPeer(a, { initiator: true, sessionId: 'offer', iceServers: [] });
    openPeer(b, { initiator: false, sessionId: 'responder', iceServers: [] });
    await delay(0);
    assert.deepEqual(connections.map(pc => pc.channels), [['aha-control', 'aha-stream'], []]);
    const first = a.messages.find(message => message.signal?.t === 'offer');
    const ready = b.messages.find(message => message.signal?.t === 'ready');
    const localCandidates = Array.from({ length: 16 }, (_, index) => ({ candidate: `${index} ${'X'.repeat(1800)}` }));
    for (const candidate of localCandidates) {
      connections[0].onicecandidate({ candidate: { toJSON: () => candidate } });
    }
    await until(() => a.messages.filter(message => message.signal?.t === 'ice-batch'), batches => batches.length === 2);
    const batches = a.messages.filter(message => message.signal?.t === 'ice-batch');
    assert.deepEqual(batches.flatMap(message => message.signal.candidates), localCandidates);
    assert.ok(batches.every(message => Buffer.from(JSON.stringify(message.signal)).toString('base64').length <= 32 * 1024));
    a.onmessage({ data: ready });
    for (const batch of batches) b.onmessage({ data: batch });
    b.onmessage({ data: ice('bad') });
    b.onmessage({ data: ice('early') });
    await delay(0);
    assert.deepEqual(connections[1].operations, []);
    assert.equal(a.messages.filter(message => message.signal?.t === 'offer').length, 2);
    assert.equal(a.messages.filter(message => message.signal?.t === 'ice-batch').length, 2);
    assert.deepEqual(a.messages.at(-1), first);
    b.onmessage({ data: first });
    await delay(0);
    assert.deepEqual(connections[1].operations, ['remote', ...localCandidates.map(candidate => candidate.candidate), 'bad', 'early']);
    const answer = b.messages.find(message => message.signal?.t === 'answer');
    assert.ok(answer);
    b.onmessage({ data: ice('late') });
    b.onmessage({ data: first });
    await delay(0);
    assert.deepEqual(b.messages.at(-1), answer);
    assert.deepEqual(connections[1].operations.slice(-3), ['bad', 'early', 'late']);
    assert.ok(!b.messages.some(message => message.type === 'closed'));
  } finally { a.onclose?.(); b.onclose?.(); }
});

test('device manager uses one peer link, independent stream decoders and cleans up on offline', async t => {
  const options = { key: 'account', deviceId: '0001', generation: 1, iceServers: [], peers: [] };
  let update;
  const ports = [];
  const bridge = {
    setActive(active) { this.active = active; }, close() {},
    open({ initiator }, receive) {
      assert.equal(initiator, true);
      const peer = { receive, signal() {}, send: async () => {}, close: () => receive({ type: 'closed' }) };
      ports.push(peer);
      return peer;
    },
  };
  const manager = new DevicePeerManager(bridge);
  t.after(() => manager.close());
  manager.start({ getWebRtcContext: () => options, subscribe(listener) { update = listener; return () => {}; },
    onStreamNotice: () => () => {} });
  assert.equal(bridge.active, false);
  options.peers.push({ id: '0002', generation: 1 });
  update();
  const ids = ['a'.repeat(32), 'b'.repeat(32)];
  const waiting = ids.map(streamId => manager.connect({ streamId, peerDeviceId: '0002', signal: new AbortController().signal }));
  const [port] = ports;
  port.receive({ type: 'path', path: 'lan-direct' });
  const streams = await Promise.all(waiting);
  assert.equal(ports.length, 1);
  const received = [];
  for (const stream of streams) stream.onFrame(frame => received.push(frame));
  const frames = ids.map(streamId => ({ streamId, sequence: 1n, frameType: FrameType.OUTPUT, payload: randomBytes(70_000) }));
  const [a, b] = frames.map(encodeFrame);
  for (let i = 0; i < a.length; i++) {
    port.receive({ type: 'stream', payload: a[i] });
    port.receive({ type: 'stream', payload: b[i] });
  }
  assert.deepEqual(received, frames);
  await streams[1].send(frames[1]);
  let ready;
  streams[0].onAvailability(value => { ready = value; });
  const [badAck] = encodeFrame({ streamId: ids[0], sequence: 2n, frameType: FrameType.ACK_FLOW, payload: Buffer.alloc(8) });
  port.receive({ type: 'stream', payload: badAck });
  assert.equal(ready, false);
  assert.equal(manager.getPeerPath('0002'), 'hub-ws-relay');
  await assert.rejects(streams[1].send(frames[1]), /unavailable/);
  options.peers[0].generation = 2;
  update();
  const encryptedWait = manager.connect({ streamId: ids[0], peerDeviceId: '0002', signal: new AbortController().signal });
  const nextPort = ports.at(-1);
  nextPort.receive({ type: 'path', path: 'lan-direct' });
  const encryptedStream = await encryptedWait;
  let encryptedReady;
  encryptedStream.onAvailability(value => { encryptedReady = value; });
  a[0][4] |= FLAG_ENCRYPTED;
  nextPort.receive({ type: 'stream', payload: a[0] });
  assert.equal(encryptedReady, false);
  assert.equal(manager.getPeerPath('0002'), 'hub-ws-relay');
  options.peers.length = 0;
  update();
  assert.equal(manager.getPeerPath('0002'), 'hub-ws-relay');
  assert.equal(bridge.active, false);
});

test('slow signaling coalesces repeated SDP, and a permanent 403 parks the peer until a new generation', async t => {
  const options = { key: 'account', deviceId: 'a', generation: 1, iceServers: [], peers: [{ id: 'b', generation: 1 }] };
  const receive = [];
  const sent = [];
  const pending = [];
  const signal = (t, n) => receive.at(-1)({ type: 'signal', sessionId: 'offer', signal: { t, n } });
  let update;
  const bridge = {
    setActive(active) { this.active = active; }, close() {},
    open(_, listener) {
      receive.push(listener);
      return { signal() {}, close() {} };
    },
  };
  const manager = new DevicePeerManager(bridge);
  t.after(() => manager.close());
  manager.start({ getWebRtcContext: () => options, subscribe(listener) { update = listener; return () => {}; },
    onStreamNotice: () => () => {},
    sendPeerSignal(_session, _device, _provider, bytes) {
      sent.push(JSON.parse(bytes.toString()));
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    } });
  signal('offer', 0);
  for (let n = 1; n <= 40; n++) signal('offer', n);
  signal('ice-batch', 41);
  assert.deepEqual(sent, [{ t: 'offer', n: 0 }]);
  pending.shift().resolve();
  await until(() => sent.length === 2);
  assert.deepEqual(sent[1], { t: 'offer', n: 40 });
  const probe = manager.connect({ streamId: 'a'.repeat(32), peerDeviceId: 'b', signal: new AbortController().signal });
  pending.shift().reject(new HubHttpError(403, 'STREAM_FORBIDDEN'));
  assert.equal(await probe, null);
  assert.equal(manager.getTransportDetail('b', 'hub-ws-relay'), 'Hub 中继（信令 HTTP 403）');
  assert.equal(bridge.active, false);
  update();
  assert.equal(receive.length, 1);
  assert.equal(sent.length, 2);
  options.peers[0].generation++;
  update();
  assert.equal(bridge.active, true);
  assert.equal(receive.length, 2);
});

test('real Hub and two Electron profiles establish LAN control before any terminal route and idle the bridge', {
  skip: !fixtureAvailable, timeout: 110_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-webrtc-'));
  const aPath = join(root, 'A'), bPath = join(root, 'B');
  let a, b;
  t.after(async () => {
    await Promise.allSettled([a?.close(), b?.close()]);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await Promise.all([mkdir(aPath), mkdir(bPath)]);
  const hub = await startHub(t);
  const env = { AHA_TEST_WEBRTC: '1' };
  a = await startDevice(t, aPath, env);
  b = await startDevice(t, bPath, env);
  await a.call('connect', hub.account, hub.token);
  const aStatus = await until(() => a.call('getStatus'), status => status.connected);
  assert.equal(await a.call('bridgeWindows'), 0);
  await b.call('connect', hub.account, hub.token);
  const bStatus = await until(() => b.call('getStatus'), status => status.connected);
  await Promise.all([until(() => a.call('webrtcPath', bStatus.deviceId), value => value === 'lan-direct'),
    until(() => b.call('webrtcPath', aStatus.deviceId), value => value === 'lan-direct')]);
  for (const profile of [aPath, bPath]) {
    const log = join(profile, 'collaboration', 'webrtc-debug.log');
    const rows = await until(async () => (await readFile(log, 'utf8').catch(() => ''))
      .trim().split('\n').filter(Boolean).map(row => JSON.parse(row)),
    rows => rows.some(row => row.state === 'direct' && row.path === 'lan-direct'));
    assert.match(rows.find(row => row.selectedPair)?.selectedPair.local ?? '', /^host(?:\/ipv[46])?$/);
  }
  const data = randomBytes(400_000).toString('base64');
  await a.call('sendPeerControl', bStatus.deviceId, data);
  const received = await until(() => b.call('receivePeerControl'), frame => frame?.data.length === data.length);
  assert.equal(received.id, aStatus.deviceId);
  assert.ok(received.data === data, 'large binary frames round-trip without modification');
  assert.equal(await a.call('dataSocketOpen'), false);
  assert.equal(await b.call('dataSocketOpen'), false);
  const offlineStarted = performance.now();
  await b.call('disconnect');
  await until(() => a.call('webrtcPath', bStatus.deviceId), value => value === 'hub-ws-relay');
  assert.equal(await a.call('bridgeWindows'), 1);
  await until(() => a.call('bridgeWindows'), windows => windows === 0, 65_000);
  assert.ok(performance.now() - offlineStarted >= 59_000);
});

test('a successful signal and a new attempt clear stale failures before the next ICE deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let receive;
  let fail = true;
  const manager = new DevicePeerManager({
    setActive() {}, close() {},
    open(_, listener) { receive = listener; return { signal() {}, close() {} }; },
  });
  t.after(() => manager.close());
  manager.start({ getWebRtcContext: () => ({ key: 'account', deviceId: 'a', generation: 1, iceServers: [],
    peers: [{ id: 'b', generation: 1 }] }), subscribe: () => () => {}, onStreamNotice: () => () => {},
  async sendPeerSignal() { if (fail) throw new HubHttpError(503, 'UNAVAILABLE'); } });
  const signal = () => receive({ type: 'signal', sessionId: 'offer', signal: { t: 'offer' } });
  const detail = () => manager.getTransportDetail('b', 'hub-ws-relay');
  const flush = () => new Promise(resolve => setImmediate(resolve));
  signal();
  await flush();
  assert.match(detail(), /HTTP 503/);
  fail = false;
  signal();
  await flush();
  assert.doesNotMatch(detail(), /HTTP 503/);
  receive({ type: 'diag', stage: 'ice', iceState: 'checking', localTypes: ['srflx/ipv4'], remoteTypes: [] });
  fail = true;
  signal();
  await flush();
  t.mock.timers.tick(25_000);
  t.mock.timers.tick(1_000);
  assert.match(detail(), /ICE new/);
  assert.doesNotMatch(detail(), /HTTP 503|srflx/);
  fail = false;
  signal();
  await flush();
  t.mock.timers.tick(25_000);
  assert.match(detail(), /ICE 建连超时/);
  assert.doesNotMatch(detail(), /HTTP 503/);
});

test('diagnostics record sanitized bridge and signaling failures and truncate the log at 512 KiB', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-webrtc-diag-'));
  const file = join(root, 'webrtc-debug.log');
  await writeFile(file, Buffer.alloc(512 * 1024, 'x'));
  const options = { key: 'account-secret', deviceId: 'origin', generation: 1, iceServers: [],
    peers: [{ id: 'peer-private-id', generation: 1 }] };
  let receive;
  let error = new HubHttpError(503, 'UNTRUSTED_SERVER_CODE');
  const manager = new DevicePeerManager({
    setActive() {}, close() {},
    open(_, listener) { receive = listener; return { signal() {}, close() {} }; },
  }, file);
  t.after(async () => {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  });
  manager.start({ getWebRtcContext: () => options, subscribe: () => () => {},
    onStreamNotice: () => () => {}, async sendPeerSignal() { throw error; } });
  const changed = [];
  manager.onDiagnostics(id => changed.push(manager.getTransportDetail(id, 'hub-ws-relay')));
  receive({ type: 'diag', stage: 'ice', iceState: 'checking', localTypes: ['host/ipv4', 'sdp-secret'],
    remoteTypes: ['srflx/ipv6'], selectedPair: { local: 'host/ipv4', remote: '192.0.2.1' }, error: 'token-secret' });
  receive({ type: 'signal', sessionId: 'session-secret', signal: { t: 'offer', description: { sdp: 'sdp-secret' } } });
  await until(() => changed.at(-1), detail => detail?.includes('HTTP 503'));
  error = new Error('https://secret.example/path?token=another-secret');
  receive({ type: 'signal', sessionId: 'session-secret', signal: { t: 'offer' } });
  await until(() => changed.at(-1), detail => detail?.includes('NETWORK_ERROR'));
  await manager.close();
  const log = await readFile(file, 'utf8');
  assert.ok(Buffer.byteLength(log) < 512 * 1024);
  assert.doesNotMatch(log, /secret|peer-private-id|192\.0\.2\.1|UNTRUSTED_SERVER_CODE/);
  const rows = log.trim().split('\n').map(row => JSON.parse(row));
  assert.ok(rows.some(row => row.iceState === 'checking' && row.localCandidateTypes.join() === 'host/ipv4' &&
    row.remoteCandidateTypes.join() === 'srflx/ipv6' && Number.isFinite(row.updatedAt)));
  assert.ok(rows.some(row => row.lastSignalError === 'HTTP 503'));
  assert.ok(rows.some(row => row.lastSignalError === 'NETWORK_ERROR'));
});
