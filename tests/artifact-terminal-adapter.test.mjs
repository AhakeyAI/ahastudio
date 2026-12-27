import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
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
