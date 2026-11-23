import assert from 'node:assert/strict';
import test from 'node:test';
import { RemoteTerminalOutput } from '../dist-electron/collaboration/dispatch-stream.js';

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
  assert.equal(snapshot.sequence, 8);
  assert.equal(text(snapshot), 'replay <redacted>\nincrement <redacted>');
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
    kind: 'snapshot', afterSequence: null, sequence: 13, data: encode('new screen <redacted> tail'),
  });
  output.exit(ptyId);
  assert.equal(output.frame(ptyId, 13), undefined);
  assert.equal(output.active, false);
});

test('read-only source bounds retained output and resnapshots when the old cursor falls out', () => {
  const output = new RemoteTerminalOutput(data => data);
  output.attached({ ...item(0), replay: encode('checkpoint') });
  for (let sequence = 1; sequence < 14; sequence++) {
    output.data(item(sequence), '中'.repeat(50_000));
  }
  const frame = output.frame(ptyId, 0);
  assert.equal(frame.kind, 'snapshot');
  assert.equal(frame.sequence, 13);
  assert.ok(Buffer.byteLength(text(frame)) <= 512 * 1024);
  assert.ok(!text(frame).includes('\ufffd'));
  assert.equal(output.frame(ptyId, 13), undefined);
});
