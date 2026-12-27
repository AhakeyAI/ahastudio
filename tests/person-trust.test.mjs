// Standing answers of the person (`person-trust.ts`): taking them back wins over writes still in flight.
import assert from 'node:assert/strict';
import test from 'node:test';
import { PersonTrust } from '../dist-electron/shared/person-trust.js';

test('clearing a scope wins over answers still being written or queued; later answers count again', async () => {
  const saved = new Map();
  const gates = [];
  const trust = new PersonTrust({
    readTrust: async () => [],
    saveTrust: async ({ scope, values }) => {
      await new Promise((resolve) => gates.push(resolve));
      saved.set(scope, values);
    },
  });
  const next = async () => {
    while (!gates.length) await new Promise((resolve) => setImmediate(resolve));
    gates.shift()();
  };
  const writing = trust.add('s', 'a');
  const queued = trust.add('s', 'b');
  while (!gates.length) await new Promise((resolve) => setImmediate(resolve));
  const cleared = trust.clear('s');
  await next();
  await Promise.all([writing, queued]);
  assert.deepEqual(trust.list('s'), [], 'nothing comes back while the clear is still being written');
  await next();
  await cleared;
  assert.deepEqual([trust.list('s'), saved.get('s')], [[], []]);
  const again = trust.add('s', 'c');
  await next();
  await again;
  assert.deepEqual([trust.list('s'), saved.get('s')], [['c'], ['c']]);
});
