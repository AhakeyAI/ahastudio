// U1b: the single-writer fence shared by Swarm members and Workstream sub-agents.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { WriterFence } from '../dist-electron/agent-runtime/writer-fence.js';

function driver({ exitOnClose = true, signal = true } = {}) {
  const d = { closes: 0, processExited: false };
  if (signal) d.exitConfirmed = new Promise((resolve) => { d.exit = () => { d.processExited = true; resolve(); }; });
  else d.exit = () => {};
  d.close = async () => { d.closes += 1; if (exitOnClose) d.exit(); };
  return d;
}

function fence(extra = {}) {
  const exits = [];
  const f = new WriterFence({
    exitConfirmMs: 100,
    unconfirmedError: () => Object.assign(new Error('unconfirmed'), { reason: 'stop_unconfirmed' }),
    onExited: (id, rt, hostStopped) => exits.push({ id, rt, hostStopped }),
    ...extra,
  });
  return { f, exits };
}

test('a confirmed stop frees the slot and returns the stopped runtime; joiners get null', async () => {
  const { f, exits } = fence();
  const rt = { driver: driver(), stopping: false };
  f.register('a', rt);
  assert.equal(f.hasLiveWriter('a'), true);
  const [first, second] = await Promise.all([f.stop('a'), f.stop('a')]);
  assert.equal(first, rt);
  assert.equal(second, null);
  assert.equal(rt.driver.closes, 1);
  assert.equal(f.has('a'), false);
  assert.equal(f.hasLiveWriter('a'), false);
  await delay(10);
  assert.deepEqual(exits, [], 'a stop that freed the slot itself raises no exit hook');
});

test('an unconfirmed stop throws, keeps the slot, and the later OS exit frees it through the hook', async () => {
  const { f, exits } = fence();
  const rt = { driver: driver({ exitOnClose: false }), stopping: false };
  f.register('a', rt);
  await assert.rejects(f.stop('a'), (error) => error.reason === 'stop_unconfirmed');
  assert.equal(f.has('a'), true);
  assert.equal(rt.stopping, true);
  await assert.rejects(f.stop('a'), (error) => error.reason === 'stop_unconfirmed', 'a retry closes and waits again');
  assert.equal(rt.driver.closes, 2);
  rt.driver.exit();
  await delay(10);
  assert.equal(f.has('a'), false);
  assert.deepEqual(exits.map((e) => [e.id, e.hostStopped]), [['a', true]]);
});

test('an exit that lands while a stop is waiting is handled by that stop, not twice', async () => {
  const { f, exits } = fence({ exitConfirmMs: 500 });
  const rt = { driver: driver({ exitOnClose: false }), stopping: false };
  f.register('a', rt);
  const stopping = f.stop('a');
  await delay(20);
  rt.driver.exit();
  assert.equal(await stopping, rt);
  await delay(10);
  assert.equal(f.has('a'), false);
  assert.deepEqual(exits, []);
});

test('a driver without an exit signal is never taken as exited', async () => {
  const { f } = fence();
  const rt = { driver: driver({ signal: false }), stopping: false };
  f.register('a', rt);
  await assert.rejects(f.stop('a'), (error) => error.reason === 'stop_unconfirmed');
  assert.equal(f.has('a'), true);
});

test('a lost transport keeps the slot until the OS exit; a silent death reports hostStopped=false', async () => {
  const { f, exits } = fence();
  const lostRt = { driver: driver({ exitOnClose: false }), stopping: false };
  f.register('lost', lostRt);
  assert.equal(f.lost('lost', lostRt), true);
  assert.equal(f.lost('lost', lostRt), false, 'only the first loss counts');
  assert.equal(f.has('lost'), true);
  lostRt.driver.exit();
  const silentRt = { driver: driver(), stopping: false };
  f.register('silent', silentRt);
  silentRt.driver.exit();
  await delay(10);
  assert.equal(f.has('lost'), false);
  assert.equal(f.has('silent'), false);
  assert.deepEqual(exits.map((e) => [e.id, e.hostStopped]), [['lost', true], ['silent', false]]);
});

test('expected limits a stop to that runtime; a newer one is left alone', async () => {
  const { f } = fence();
  const old = { driver: driver(), stopping: false };
  const current = { driver: driver(), stopping: false };
  f.register('a', current);
  assert.equal(await f.stop('a', old), null);
  assert.equal(f.has('a'), true);
  assert.equal(current.driver.closes, 0);
});

test('closeAll frees confirmed slots and reports the rest without clearing them', async () => {
  const { f } = fence();
  const ok = { driver: driver(), stopping: false };
  const stuck = { driver: driver({ exitOnClose: false }), stopping: false };
  f.register('ok', ok);
  f.register('stuck', stuck);
  const seen = [];
  const { released, unconfirmed } = await f.closeAll((id) => seen.push(id));
  assert.deepEqual(seen.sort(), ['ok', 'stuck']);
  assert.deepEqual(released.map(([id]) => id), ['ok']);
  assert.deepEqual(unconfirmed, ['stuck']);
  assert.equal(f.has('stuck'), true);
  assert.equal(f.hasLiveWriter('stuck'), true);
});
