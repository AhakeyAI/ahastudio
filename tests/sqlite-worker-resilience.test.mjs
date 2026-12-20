// SQLite client resilience: per-request timeouts and a single fatal notification when the worker dies.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REQUEST_TIMEOUTS, openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { setRuntimeLogger } from '../dist-electron/diagnostics/runtime-logger.js';

/** A worker speaking the client protocol; `answer` decides per command (undefined = never answer). */
class FakeWorker extends EventEmitter {
  constructor(answer) {
    super();
    this.answer = answer;
    this.sent = [];
    this.terminated = false;
  }
  postMessage(message) {
    this.sent.push(message);
    const { id, cmd } = message;
    if (cmd.type === 'close') {
      setImmediate(() => { this.emit('message', { id, value: undefined }); this.emit('exit', 0); });
      return;
    }
    const reply = this.answer(cmd, id);
    if (reply === undefined) return;
    setImmediate(() => this.emit('message', { id, ...reply }));
  }
  reply(id, value) { this.emit('message', { id, value }); }
  terminate() { this.terminated = true; return Promise.resolve(0); }
  unref() {}
}

const opened = { value: { profileId: 'profile-1', readOnly: false } };

function quietLogs(t) {
  const lines = [];
  const at = (level) => (scope, message) => lines.push({ level, scope, message });
  setRuntimeLogger({ debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error'), fatalSync: at('fatal') });
  t.after(() => setRuntimeLogger(null));
  return lines;
}

test('default request timeouts stay generous enough for real work', () => {
  assert.deepEqual(REQUEST_TIMEOUTS, { default: 30_000, long: 120_000, open: 600_000 });
});

test('a hung request times out as an unknown outcome; the late answer is ignored and the worker stays usable', async (t) => {
  const lines = quietLogs(t);
  let hang = true;
  const worker = new FakeWorker((cmd) => {
    if (cmd.type === 'open') return opened;
    if (cmd.type === 'probe') return hang ? undefined : { value: { ok: true } };
    return { value: null };
  });
  const profile = await openProfile('/profile', undefined, { worker: () => worker, timeouts: { default: 40 } });
  const fatal = [];
  profile.onFatalFailure((error) => fatal.push(error));
  const started = Date.now();
  await assert.rejects(profile.probe(), (error) => error.code === 'TIMEOUT' && /probe timed out after 40ms/.test(error.message));
  assert.ok(Date.now() - started < 2000);
  const stuck = worker.sent.find((m) => m.cmd.type === 'probe');
  assert.doesNotThrow(() => worker.reply(stuck.id, { late: true }));
  hang = false;
  assert.deepEqual(await profile.probe(), { ok: true });
  assert.deepEqual(fatal, [], 'a timeout is not a worker failure');
  assert.ok(lines.some((l) => l.level === 'warn' && l.message.includes('timed out')));
  await profile.close();
  assert.deepEqual(fatal, [], 'a requested close is not a failure');
});

test('long methods and opens get their own budgets', async (t) => {
  quietLogs(t);
  const worker = new FakeWorker((cmd) => (cmd.type === 'open' ? opened : undefined));
  const profile = await openProfile('/profile', undefined, { worker: () => worker, timeouts: { default: 20, long: 60 } });
  const started = Date.now();
  await assert.rejects(profile.orchestration.recoverDelivery(), (error) => error.code === 'TIMEOUT' && /60ms/.test(error.message));
  assert.ok(Date.now() - started >= 50);
  await assert.rejects(profile.appState.readSettings(), (error) => error.code === 'TIMEOUT' && /20ms/.test(error.message));
  await profile.close();

  const silent = new FakeWorker(() => undefined);
  await assert.rejects(
    openProfile('/profile', undefined, { worker: () => silent, timeouts: { open: 30 } }),
    (error) => error.code === 'TIMEOUT' && /open timed out after 30ms/.test(error.message),
  );
  assert.ok(silent.sent.some((m) => m.cmd.type === 'close'), 'a failed open still releases the worker');
});

test('a dying worker rejects pending work and notifies fatal listeners exactly once', async (t) => {
  const lines = quietLogs(t);
  const worker = new FakeWorker((cmd) => (cmd.type === 'open' ? opened : undefined));
  const profile = await openProfile('/profile', undefined, { worker: () => worker, timeouts: { default: 60_000 } });
  const early = [];
  const unsubscribed = [];
  profile.onFatalFailure((error) => early.push(error));
  const off = profile.onFatalFailure((error) => unsubscribed.push(error));
  off();
  profile.onFatalFailure(() => { throw new Error('a broken listener must not stop the others'); });
  const pending = profile.probe();
  worker.emit('exit', 3);
  await assert.rejects(pending, (error) => error.code === 'INTERNAL' && /exited \(3\)/.test(error.message));
  worker.emit('error', new Error('late error'));
  assert.equal(early.length, 1);
  assert.match(early[0].message, /exited \(3\)/);
  assert.deepEqual(unsubscribed, []);
  await assert.rejects(profile.appState.readSettings(), (error) => error === early[0], 'later calls fail fast with the same error');

  const late = [];
  profile.onFatalFailure((error) => late.push(error));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(late, [early[0]], 'a listener added after the failure still hears about it');
  assert.equal(lines.filter((l) => l.level === 'error' && l.scope === 'sqlite').length, 1);
});

test('the real worker answers probes and closes without a fatal notification', async (t) => {
  quietLogs(t);
  const dir = mkdtempSync(join(tmpdir(), 'aha-sqlite-resilience-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const profile = await openProfile(join(dir, 'profile'), undefined, { timeouts: { default: 20_000 } });
  const fatal = [];
  profile.onFatalFailure((error) => fatal.push(error));
  const probe = await profile.probe();
  assert.ok(probe && typeof probe === 'object');
  await profile.close();
  assert.deepEqual(fatal, []);
});
