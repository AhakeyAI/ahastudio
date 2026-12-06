import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { RemoteTerminalOutput, RemoteTerminalPublisher } from '../dist-electron/collaboration/dispatch-stream.js';
import { FLOW_WINDOW, FRAME_LIMIT, FrameType, flowPayload } from '../dist-electron/collaboration/peer-data-channel.js';
import { LocalTerminalSessions } from '../dist-electron/local-terminal-sessions.js';

const ptyId = 'local-remote-' + 'a'.repeat(32);
const text = frame => Buffer.from(frame.data, 'base64').toString('utf8');
const encode = data => Buffer.from(data, 'utf8').toString('base64');
const item = sequence => ({ ptyId, sequence });

test('read-only source uses the attach checkpoint and redacts before caching replay and deltas', () => {
  const output = new RemoteTerminalOutput(data => data.replaceAll('fixture-secret', '<redacted>'));
  output.data(item(8), 'increment fixture-secret');
  assert.equal(output.frame(ptyId, null), undefined);
  output.attached({ ...item(7), replay: encode('replay fixture-secret\n') });
  const snapshot = output.frame(ptyId, null);
  assert.equal(snapshot.kind, 'snapshot');
  assert.equal(snapshot.sequence, 7);
  assert.equal(text(snapshot), 'replay <redacted>\n');
  const delta = output.frame(ptyId, 7);
  assert.deepEqual(delta, { kind: 'output', afterSequence: 7, sequence: 8, data: encode('increment <redacted>') });
  assert.equal(output.frame(ptyId, 8), undefined);

  output.attached({
    ...item(12), replay: '',
    screenSnapshot: { snapshotAnsi: 'new screen fixture-secret', modes: { alternateScreen: false },
      rehydrateSequences: '', scrollbackAnsi: '' },
  });
  output.data(item(13), ' tail');
  assert.equal(text(output.frame(ptyId, 7)), 'increment <redacted>');
  assert.deepEqual(output.frame(ptyId, 8), {
    kind: 'snapshot', afterSequence: null, sequence: 12, data: encode('new screen <redacted>'),
  });
  output.exit(ptyId);
  assert.equal(output.frame(ptyId, null), undefined);
});

test('read-only source bounds retained output and resnapshots when the old cursor falls out', () => {
  const output = new RemoteTerminalOutput(data => data);
  output.attached({ ...item(0), replay: encode('checkpoint') });
  for (let sequence = 1; sequence < 14; sequence++) {
    output.data(item(sequence), '中'.repeat(50_000));
  }
  const frame = output.frame(ptyId, 0);
  assert.equal(frame.kind, 'snapshot');
  assert.equal(frame.sequence, 0);
  assert.equal(text(frame), 'checkpoint');
  assert.ok(!text(frame).includes('\ufffd'));
  assert.equal(output.frame(ptyId, 13), undefined);
});

function screen(sequence, snapshotAnsi, { cols = 120, rows = 32, alternateScreen = false, scrollbackAnsi = '',
  rehydrateSequences = '', pendingEscapeTailAnsi } = {}) {
  return {
    ...item(sequence), cols, rows, replay: '',
    screenSnapshot: { snapshotAnsi, scrollbackAnsi, rehydrateSequences, pendingEscapeTailAnsi,
      modes: { alternateScreen } },
  };
}

test('oversized alternate-screen scrollback preserves only safe lines and the visible screen', () => {
  const output = new RemoteTerminalOutput(data => data);
  const visible = '\x1b[38;2;1;2;3m框线\r\n👩‍💻\x1b[0m\x1b[2;1H';
  const recentLines = '\x1b]8;;https://example.test/完整\x1b\\link\x1b]8;;\x1b\\\r\n'.repeat(6000);
  const openOsc = '\x1b]0;' + 'x'.repeat(FRAME_LIMIT) + '\nOSC continuation\x07\r\n';
  output.attached(screen(7, visible, {
    alternateScreen: true, scrollbackAnsi: openOsc + recentLines,
    rehydrateSequences: '\x1b[?25l', pendingEscapeTailAnsi: '\x1b[12;',
  }));
  const replay = text(output.frame(ptyId, null));
  assert.ok(Buffer.byteLength(replay) <= FRAME_LIMIT - 5);
  assert.ok(replay.startsWith('\x1b[0m\x1b]8;;'));
  assert.ok(!replay.includes('OSC continuation'));
  assert.ok(!replay.includes('\ufffd'));
  assert.ok(replay.endsWith('\x1b[?1049h\x1b[2J\x1b[H' + visible + '\x1b[?25l\x1b[12;'));
});

test('primary-screen cropping starts at a complete line after an open CSI', () => {
  const output = new RemoteTerminalOutput(data => data);
  const preserved = '\x1b[38;2;1;2;3m最新行\x1b[0m';
  output.attached(screen(7, 'x'.repeat(FRAME_LIMIT) + '\x1b[1;\n2mCSI continuation\r\n' + preserved));
  assert.equal(text(output.frame(ptyId, null)), '\x1b[0m' + preserved);
});

test('local PTY snapshot reads reuse the headless screen and current dimensions', async t => {
  let data;
  const host = {
    spawn: () => 25, resize: () => true, kill() {}, replayBuffer: () => undefined,
    onData: (_id, cb) => { data = cb; return () => {}; },
    onExit: () => () => {},
  };
  const sessions = new LocalTerminalSessions(host, { data() {}, exit() {} }, () => process.cwd());
  t.after(() => sessions.closeAll());
  assert.equal(await sessions.readRemoteSnapshot(ptyId), undefined);
  sessions.create({ terminalId: ptyId.slice(6), worker: true, cols: 120, rows: 32 });
  data('terminal text');
  assert.equal(sessions.resize(ptyId, 29, 93).ok, true);
  const snapshot = await sessions.readRemoteSnapshot(ptyId);
  assert.deepEqual([snapshot.sequence, snapshot.cols, snapshot.rows], [1, 93, 29]);
  assert.match(snapshot.screenSnapshot.snapshotAnsi, /terminal text/);
});

function startPublisher(t, reader) {
  const output = new RemoteTerminalOutput(data => data);
  const frames = [];
  let notice, available, receive;
  const channel = {
    onFrame: cb => { receive = cb; },
    onAvailability: cb => { available = cb; },
    send: async frame => { frames.push(frame); },
    close: async () => {},
  };
  const collaboration = {
    subscribe: () => () => {},
    onStreamNotice: cb => { notice = cb; return () => {}; },
    openPeerChannel: () => ({ relay: { onError() {} }, channel }),
  };
  const binding = { ptyId, terminalId: 'terminal', taskId: 'task', attemptId: 'attempt',
    dispatchId: 'dispatch', registered: true };
  const publisher = new RemoteTerminalPublisher(collaboration, output, () => [binding]);
  t.after(() => publisher.close());

  output.setSnapshotReader(reader);
  const nextFrame = async index => {
    for (let poll = 0; poll < 200 && !frames[index]; poll++) await delay(10);
    assert.ok(frames[index], 'publisher did not send frame ' + index);
    return frames[index];
  };
  const streamId = 'a'.repeat(32);
  const ack = sequence => receive({ frameType: FrameType.ACK_FLOW, payload: flowPayload(sequence) });
  notice({ ...binding, type: 'stream_demand', streamId, activeWatchers: 1, peerDeviceId: 'viewer',
    windowBytes: FLOW_WINDOW });
  available(true);
  return { output, nextFrame, ack };
}

test('publisher reads a fresh screen before RESIZE and reuses its snapshot after ACK', async t => {
  let reads = 0;
  const { output, nextFrame, ack } = startPublisher(t, async () => ++reads === 1 ? screen(1, 'initial screen') :
    screen(4, 'clean resized screen', { cols: 93, rows: 29 }));
  assert.equal((await nextFrame(0)).frameType, FrameType.SNAPSHOT);
  ack(1n);

  output.attached(screen(2, 'stale resize replay', { cols: 93, rows: 29 }));
  output.data(item(3), '\x1b[31m' + 'partial repaint'.repeat(FRAME_LIMIT));
  const resize = await nextFrame(1);
  assert.equal(reads, 2);
  assert.equal(resize.frameType, FrameType.RESIZE);
  assert.deepEqual([resize.payload.readUInt16BE(0), resize.payload.readUInt16BE(2)], [93, 29]);
  ack(2n);

  const snapshot = await nextFrame(2);
  assert.equal(snapshot.frameType, FrameType.SNAPSHOT);
  assert.deepEqual([snapshot.payload.readUInt16BE(0), snapshot.payload.readUInt16BE(2)], [93, 29]);
  assert.equal(snapshot.payload.subarray(5).toString(), 'clean resized screen');
  assert.equal(reads, 2);
});

for (const { cols, rows } of [{ cols: 120, rows: 35 }, { cols: 80, rows: 24 }]) {
  test('publisher supersedes an unacknowledged resize when PTY changes to ' + cols + 'x' + rows, async t => {
    let latest = screen(1, 'initial 80x24 screen', { cols: 80, rows: 24 });
    let reads = 0;
    const { output, nextFrame, ack } = startPublisher(t, async () => {
      reads++;
      return latest;
    });
    const dimensions = frame => [frame.payload.readUInt16BE(0), frame.payload.readUInt16BE(2)];
    const initial = await nextFrame(0);
    assert.equal(initial.frameType, FrameType.SNAPSHOT);
    assert.deepEqual(dimensions(initial), [80, 24]);
    ack(initial.sequence);

    latest = screen(2, 'obsolete 100x30 screen', { cols: 100, rows: 30 });
    output.attached(latest);
    const firstResize = await nextFrame(1);
    assert.equal(firstResize.frameType, FrameType.RESIZE);
    assert.deepEqual(dimensions(firstResize), [100, 30]);

    output.attached(screen(3, 'resize checkpoint', { cols, rows }));
    latest = screen(4, 'fresh final screen', { cols, rows });
    ack(firstResize.sequence);
    const finalResize = await nextFrame(2);
    assert.equal(finalResize.frameType, FrameType.RESIZE);
    assert.deepEqual(dimensions(finalResize), [cols, rows]);
    ack(finalResize.sequence);

    const finalSnapshot = await nextFrame(3);
    assert.equal(finalSnapshot.frameType, FrameType.SNAPSHOT);
    assert.deepEqual(dimensions(finalSnapshot), [cols, rows]);
    assert.equal(finalSnapshot.payload.subarray(5).toString(), 'fresh final screen');
    assert.equal(reads, 3);
  });
}
