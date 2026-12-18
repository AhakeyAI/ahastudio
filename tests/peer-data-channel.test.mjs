import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import test from 'node:test';
import { encodeFrame, FrameDecoder, FLAG_ENCRYPTED, FrameType, FRAME_LIMIT, FRAGMENT_LIMIT,
  FRAME_HEADER, flowPayload, readFlow } from '../dist-electron/collaboration/peer-data-channel.js';
import { SmartPeerChannel } from '../dist-electron/collaboration/smart-peer-channel.js';
import { HubWsRelayConnection } from '../dist-electron/collaboration/hub-ws-relay-channel.js';

const streamId = 'a'.repeat(32);
const frame = (payload, sequence = 1n, frameType = FrameType.OUTPUT) => ({ streamId, sequence, payload, frameType });
const roundtrip = packets => {
  const decoder = new FrameDecoder();
  return packets.map(packet => decoder.accept(packet)).at(-1);
};

test('wire frames use the 40-byte fixed header, uint64 cursor and 32 KiB fragments', () => {
  const input = frame(randomBytes(2 * FRAGMENT_LIMIT + 3), 0x20000000000001n);
  const packets = encodeFrame(input);
  assert.deepEqual(packets.map(packet => packet.length), [FRAME_HEADER + FRAGMENT_LIMIT, FRAME_HEADER + FRAGMENT_LIMIT, 43]);
  assert.equal(packets[0].readUInt16BE(0), 0x4148);
  assert.equal(packets[0].readBigUInt64BE(24), input.sequence);
  assert.deepEqual(roundtrip(packets), input);
  assert.throws(() => roundtrip([packets[0], packets[2]]), /STREAM_PROTOCOL_ERROR/);
  assert.deepEqual(readFlow(flowPayload(input.sequence)), { acked: input.sequence, window: 1024 * 1024 });
});

test('deflate-raw stops at 512 KiB and M1 explicitly refuses encrypted frames', () => {
  const allowed = Buffer.alloc(FRAME_LIMIT, 'A');
  const packet = encodeFrame(frame(allowed))[0];
  assert.equal(packet[4], 6);
  assert.deepEqual(roundtrip([packet]).payload, allowed);
  const bomb = deflateRawSync(Buffer.alloc(FRAME_LIMIT + 1, 'A'));
  const header = Buffer.from(packet.subarray(0, FRAME_HEADER));
  header.writeUInt32BE(bomb.length, 36);
  assert.throws(() => roundtrip([Buffer.concat([header, bomb])]), /STREAM_PROTOCOL_ERROR/);
  const encrypted = Buffer.from(packet);
  encrypted[4] |= FLAG_ENCRYPTED;
  assert.throws(() => roundtrip([encrypted]), { code: 'STREAM_ENCRYPTION_UNSUPPORTED' });
});

test('compression activates only above 128 bytes when useful and reduces ANSI stream bytes', t => {
  assert.equal(encodeFrame(frame(Buffer.alloc(128, 'A')))[0][4], 0);
  assert.equal(encodeFrame(frame(Buffer.alloc(129, 'A')))[0][4], 6);
  const ansi = Buffer.from(Array.from({ length: 800 }, (_, i) => '\x1b[32m' + (i % 60) +
    '  src/components/terminal-session.ts  repaint ready\x1b[0m\r\n').join(''));
  const old = Buffer.byteLength(JSON.stringify({ kind: 'output', sequence: 1, afterSequence: 0, data: ansi.toString('base64') }));
  const size = encodeFrame(frame(ansi)).reduce((total, packet) => total + packet.length, 0);
  t.diagnostic('ANSI sample: ' + old + ' legacy bytes, ' + size + ' WS frame bytes');
  assert.ok(size <= old * 0.25);
});

function pair(path) {
  const channels = [];
  for (let side = 0; side < 2; side++) {
    const frames = new Set();
    const availability = new Set();
    channels.push({
      streamId, activePath: path, frames,
      send: async value => {
        await new Promise(resolve => setImmediate(resolve));
        if (channels[side].drop === value.sequence) return;
        for (const listener of channels[1 - side].frames) listener(value);
      },
      onFrame(listener) { frames.add(listener); return () => frames.delete(listener); },
      onPathChange() { return () => {}; },
      onAvailability(listener) { availability.add(listener); listener(true); return () => availability.delete(listener); },
      fail() { for (const listener of availability) listener(false); },
      close: async () => {},
    });
  }
  return channels;
}

async function connectPeers(t, initialFrame) {
  const relay = pair('hub-ws-relay'), direct = pair('p2p-direct');
  const peers = relay.map((path, side) => new SmartPeerChannel(path, {
    role: side ? 'responder' : 'initiator', peerDeviceId: 'peer', sendSignal: async () => {}, onSignal: () => () => {},
    provider: { id: 'fixture', pathKind: 'p2p-direct', isSupported: () => true, connect: async () => direct[side] },
  }));
  t.after(() => Promise.all(peers.map(peer => peer.close())));
  const received = [];
  peers[1].onFrame(value => received.push(value.sequence));
  if (initialFrame) await peers[0].send(initialFrame);
  for (let i = 0; i < 40 && peers.some(peer => peer.activePath !== 'p2p-direct'); i++) {
    await delay(5);
  }
  assert.deepEqual(peers.map(peer => peer.activePath), ['p2p-direct', 'p2p-direct']);
  return { peers, relay, direct, received };
}

test('fake direct providers exchange cutover fences and replay on relay without duplicate output', async t => {
  const { peers, direct, received } = await connectPeers(t, frame(Buffer.from('first')));
  await peers[0].send(frame(Buffer.from('second'), 2n));
  direct[0].drop = 3n;
  await peers[0].send(frame(Buffer.from('lost during direct disconnect'), 3n));
  assert.deepEqual(received, [1n, 2n]);
  for (const path of direct) path.fail();
  await peers[0].send(frame(Buffer.from('after fallback'), 4n));
  assert.equal(peers[0].activePath, 'hub-ws-relay');
  assert.deepEqual(received, [1n, 2n, 3n, 4n]);
});

test('fallback of a 200-frame session replays only the outstanding output and latest ACK', async t => {
  const { peers, relay, direct, received } = await connectPeers(t);
  direct[0].drop = 200n;
  for (let seq = 1n; seq <= 200n; seq++) {
    await peers[0].send(frame(Buffer.from('output'), seq));
    if (seq < 200n) await peers[1].send(frame(flowPayload(seq), seq, FrameType.ACK_FLOW));
  }
  assert.equal(received.at(-1), 199n);

  const relayed = [[], []];
  relay.forEach((channel, side) => channel.onFrame(value => relayed[side].push(value)));
  for (const path of direct) path.fail();
  // The next application sends wait for replay, so they delimit the replay on each side.
  await Promise.all([peers[0].send(frame(Buffer.from('after fallback'), 201n)),
    peers[1].send(frame(flowPayload(199n), 200n, FrameType.ACK_FLOW))]);
  assert.deepEqual(relayed[1].slice(0, -1).map(value => [value.frameType, value.sequence]), [[FrameType.OUTPUT, 200n]]);
  assert.deepEqual(relayed[0].slice(0, -1).map(value => [value.frameType, value.sequence]), [[FrameType.ACK_FLOW, 199n]]);
  assert.deepEqual(received, Array.from({ length: 201 }, (_, i) => BigInt(i + 1)));
});

test('a new snapshot supersedes unacknowledged earlier output in fallback replay', async t => {
  const { peers, relay, direct } = await connectPeers(t);
  const received = [];
  relay[1].onFrame(value => received.push([value.frameType, value.sequence]));
  await peers[0].send(frame(Buffer.from('output')));
  direct[0].drop = 2n;
  await peers[0].send(frame(Buffer.from('snapshot'), 2n, FrameType.SNAPSHOT));
  direct[0].fail();
  await peers[0].send(frame(Buffer.from('after fallback'), 3n));
  assert.deepEqual(received, [[FrameType.SNAPSHOT, 2n], [FrameType.OUTPUT, 3n]]);
});


for (const [closeCode, errorCode] of [[4401, 'AUTH_INVALID'], [4406, 'STREAM_UPGRADE_REQUIRED']]) {
  test('data WS closes permanently for control generation after close code ' + closeCode, { timeout: 5000 }, async t => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    let attempts = 0;
    server.on('connection', socket => {
      attempts++;
      socket.close(closeCode);
    });
    const connection = new HubWsRelayConnection('ws://127.0.0.1:' + server.address().port, {});
    t.after(async () => {
      connection.stop();
      await new Promise(resolve => server.close(resolve));
    });

    const error = await new Promise(resolve => connection.acquire(streamId).onError(resolve));
    assert.equal(error.code, errorCode);
    const sameGeneration = await new Promise(resolve => connection.acquire('b'.repeat(32)).onError(resolve));
    assert.equal(sameGeneration.code, errorCode);
    await delay(300);
    assert.equal(attempts, 1);
  });
}
