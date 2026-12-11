// U1c: turn / steer delivery rules shared by Swarm members and Workstream sub-agents (I4).
import assert from 'node:assert/strict';
import test from 'node:test';

import { deliverSteer, resolveSteerTurn, startTurnClassified } from '../dist-electron/agent-runtime/turn-delivery.js';
import { DriverSteerError } from '../dist-electron/orchestration/agent-session-driver.js';

test('startTurnClassified: only an explicit not_accepted throw may be retried', async () => {
  assert.deepEqual(await startTurnClassified({ startTurn: async () => ({ status: 'accepted' }) }, { turnKey: 'k', prompt: 'p' }), { status: 'accepted' });
  const refused = Object.assign(new Error('busy'), { status: 'not_accepted' });
  assert.deepEqual(await startTurnClassified({ startTurn: async () => { throw refused; } }, { turnKey: 'k', prompt: 'p' }), { status: 'not_accepted', reason: 'busy' });
  assert.deepEqual(await startTurnClassified({ startTurn: async () => { throw new Error('pipe closed'); } }, { turnKey: 'k', prompt: 'p' }), { status: 'unknown_acceptance', reason: 'pipe closed' });
});

test('resolveSteerTurn: needs a steer-capable driver and a known, non-compact provider turn', () => {
  const steer = async () => ({ turnId: 't' });
  assert.deepEqual(resolveSteerTurn({ driver: {}, turnKey: 'k', activeTurnId: 't' }, null), { reason: 'driver_no_steer' });
  assert.deepEqual(resolveSteerTurn({ driver: { steer, capabilities: { steer: false } }, turnKey: 'k', activeTurnId: 't' }, null), { reason: 'driver_no_steer' });
  assert.deepEqual(resolveSteerTurn({ driver: { steer }, turnKey: 'k', activeTurnId: null }, null), { reason: 'turn_not_ready' });
  assert.deepEqual(resolveSteerTurn({ driver: { steer }, turnKey: 'k', activeTurnId: null }, { dispatchId: 'k', turnId: 'from-timeline' }), { turnId: 'from-timeline' });
  assert.deepEqual(resolveSteerTurn({ driver: { steer }, turnKey: 'k', activeTurnId: null }, { dispatchId: 'other', turnId: 'stale' }), { reason: 'turn_not_ready' });
  assert.deepEqual(resolveSteerTurn({ driver: { steer }, turnKey: 'k', activeTurnId: 't' }, { dispatchId: 'k', turnId: 't', commandKind: 'compact' }), { reason: 'turn_not_ready' });
  assert.deepEqual(resolveSteerTurn({ driver: { steer }, turnKey: 'k', activeTurnId: 't' }, null), { turnId: 't' });
});

test('deliverSteer: an unknown delivery is never re-sent; a refusal falls back to the queue', async () => {
  assert.deepEqual(await deliverSteer({ steer: async () => ({ turnId: 't' }) }, 't', 'x'), { outcome: 'steered' });
  const unknown = await deliverSteer({ steer: async () => { throw new DriverSteerError('无法确认引导是否送达', 'unknown'); } }, 't', 'x');
  assert.equal(unknown.outcome, 'unknown');
  const rejected = await deliverSteer({ steer: async () => { throw new DriverSteerError('turn ended', 'not_sent'); } }, 't', 'x');
  assert.equal(rejected.outcome, 'rejected');
});
