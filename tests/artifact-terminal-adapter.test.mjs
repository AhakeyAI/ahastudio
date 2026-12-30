import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { ArtifactViewHost } from '../dist-electron/artifact-host/artifact-view-host.js';
import { TerminalRuntimeTracker } from '../dist-electron/terminal-runtime-tracker.js';
import {
  TerminalProgramAdapter,
  terminalPacket,
} from '../dist-electron/artifacts/adapters/terminal-program-adapter.js';
test('terminal frames retain color, keep original lines, reject stale selections and bind to workspace', async () => {
  const root = realpathSync(process.cwd()),
    id = 'local-token';
  const tracker = new TerminalRuntimeTracker();
  tracker.registerPty({ ptyId: id, cwd: root, rows: 8, cols: 72 });
  const adapter = new TerminalProgramAdapter(tracker);
  const d = await adapter.descriptor(root, id);
  await assert.rejects(adapter.descriptor('/elsewhere', id));
  await assert.rejects(adapter.descriptor(root, 'local-../abc'));
  tracker.ingestUtf8Data(id, '\x1b[32mROW 42\x1b[0m\r\n密码 验证码 token=fixture\r\n');
  const frame = await adapter.frame(d);
  assert.match(frame.ansi, /38;5;2mROW 42/);
  assert.match(frame.ansi, /密码 验证码 token=fixture/);
  assert.equal(frame.lines[1], '密码 验证码 token=fixture');
  assert.equal('redacted' in frame, false);
  const packet = terminalPacket(d, { rootPath: root }, frame, 1, 2, frame.revision);
  assert.equal(packet.artifact.kind, 'terminal-cli');
  assert.equal(packet.selection.type, 'terminal-range');
  assert.match(packet.excerpts[0].content, /ROW 42/);
  assert.equal(packet.excerpts[0].content, 'ROW 42\n密码 验证码 token=fixture');
  assert.equal('privacy' in packet, false);
  assert.throws(() => terminalPacket(d, {}, frame, 1, 100, frame.revision));
  adapter.freeze(d, 'a'.repeat(64), frame);
  tracker.ingestUtf8Data(id, 'NEW');
  const newer = await adapter.frame(d);
  assert.throws(() => terminalPacket(d, {}, newer, 1, 2, frame.revision));
  const history = await adapter.frame({ ...d, snapshotId: 'a'.repeat(64) });
  assert.equal(history.alive, false);
  assert.doesNotMatch(history.ansi, /NEW/);
  const second = adapter.freeze(d, 'a'.repeat(64), newer);
  assert.match((await adapter.frame({ ...d, snapshotId: second })).ansi, /NEW/);
  tracker.markExited(id, 0);
  await assert.rejects(adapter.frame(d));
});

test('terminal reserves one live slot and evicts only the oldest frames in the same room', async () => {
  const root = realpathSync(process.cwd()), id = 'local-limit';
  const tracker = new TerminalRuntimeTracker();
  tracker.registerPty({ ptyId: id, cwd: root, rows: 8, cols: 72 });
  const adapter = new TerminalProgramAdapter(tracker);
  const d = await adapter.bind(root, id, 'room-a');
  const other = await adapter.bind(root, id, 'room-b');
  const base = 'a'.repeat(64), frame = await adapter.frame(d);
  const saved = adapter.freeze(other, base, frame);
  const keys = [];
  for (let i = 0; i < 11; i++) {
    keys.push(adapter.freeze(d, base, frame));
    assert.deepEqual(adapter.frames(d, base), keys.slice(-9));
  }
  assert.deepEqual(adapter.frames(other, base), [saved]);
  for (const snapshotId of keys.slice(0, 2)) {
    await assert.rejects(adapter.frame({ ...d, snapshotId }), /没有保存终端画面/);
  }
  const secondBase = 'b'.repeat(64);
  const next = adapter.freeze(d, secondBase, frame);
  assert.deepEqual(adapter.frames(d, base), keys.slice(3));
  assert.deepEqual(adapter.frames(d, secondBase), [next]);
});

test('room lists the retained terminal captures by time independently of base order and availability', async (t) => {
  const root = realpathSync(process.cwd()), entry = 'local-order';
  const tracker = new TerminalRuntimeTracker();
  tracker.registerPty({ ptyId: entry, cwd: root, rows: 8, cols: 72 });
  const adapter = new TerminalProgramAdapter(tracker);
  const d = await adapter.bind(root, entry, 'first');
  const other = await adapter.bind(root, entry, 'second');
  const ids = [];
  const times = [];
  const clock = t.mock.method(Date, 'now', () => 1798543200000);
  for (const base of 'abcdea') {
    const frame = await adapter.frame(d);
    const captured = 1798543200000 + ids.length * 60000;
    clock.mock.mockImplementation(() => captured);
    times.push(captured);
    ids.push(adapter.freeze(d, base.repeat(64), frame));
    adapter.freeze(other, base.repeat(64), frame);
  }
  const host = {
    descriptor: () => d,
    terminals: adapter,
    workspaceBinding: {
      inspect: async () => ({ rootPath: root }),
      snapshots: {
        snapshotLabels: async (_root, bases) => {
          assert.equal(new Set(bases).size, 5);
          return new Map([['a'.repeat(64), { label: '首稿', pinned: 1 }]]);
        },
      },
    },
  };
  const list = await ArtifactViewHost.prototype.versions.call(host, root, 'first', true);
  assert.deepEqual(list.snapshots.map(s => s.snapshotId), ids.slice().reverse());
  assert.deepEqual(adapter.frameHistory(d).map(s => s.createdAt), times);
  assert.deepEqual(list.snapshots.map(s => s.createdAt), times.slice().reverse());
  assert.notEqual(list.snapshots[0].createdAt, list.snapshots.at(-1).createdAt); // Same base, distinct frames.
  assert.deepEqual(list.snapshots.map(s => s.pinned), [1, 0, 0, 0, 0, 1]);
  assert.match(list.snapshots[0].label, /首稿/);
});
