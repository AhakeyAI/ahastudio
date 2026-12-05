// Kernel 4: `VersionedSnapshotRepository.load(hydrate, { readOnly: true })` opens a snapshot view-only
// for a caller whose owning store is read-only. It must never repair, quarantine, migrate in place,
// archive or rotate backups, and must refuse writes, while default loads keep their behaviour.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  SnapshotReadOnlyError,
  VersionedSnapshotRepository,
} from '../dist-electron/persistence/versioned-snapshot-repository.js';

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-snapshot-ro-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function makeRepo(file, version, state, migrations) {
  return new VersionedSnapshotRepository({
    resolveFile: () => file,
    version,
    migrations,
    exportSnapshot: () => ({ version, ...state.value }),
    resetState: () => {
      state.value = {};
    },
    logPrefix: '[ro-test]',
  });
}

function fingerprint(dir) {
  const out = {};
  const walk = (d, prefix) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full, `${prefix}${name}/`);
      else out[`${prefix}${name}`] = readFileSync(full, 'utf8');
    }
  };
  walk(dir, '');
  return out;
}

test('readOnly load hydrates view-only, reports parentReadOnly and refuses every write', async (t) => {
  const dir = tmp(t);
  const file = join(dir, 'state.json');
  const state = { value: { items: ['a'] } };
  const writer = makeRepo(file, 1, state);
  writer.load(() => {});
  writer.persist();
  await writer.flushDurable();
  writer.close();
  // A second normal load leaves a generational backup behind.
  const secondState = { value: {} };
  const second = makeRepo(file, 1, secondState);
  second.load((parsed) => {
    secondState.value = { items: parsed.items };
  });
  second.close();
  assert.ok(readdirSync(join(dir, 'state-backups')).length >= 1);
  const before = fingerprint(dir);

  const viewState = { value: {} };
  const view = makeRepo(file, 1, viewState);
  const modes = [];
  assert.equal(view.load((parsed, mode) => {
    modes.push(mode);
    viewState.value = { items: parsed.items };
  }, { readOnly: true }), null);
  assert.deepEqual(modes, ['readonly']);
  assert.deepEqual(viewState.value, { items: ['a'] });
  assert.equal(view.isReadOnly(), true);
  const health = view.getPersistenceHealth();
  assert.equal(health.status, 'read_only');
  assert.equal(health.parentReadOnly, true);
  assert.equal(health.readOnlyReason, undefined);
  assert.equal(health.historyAvailable, true);

  view.persist();
  view.flushSync();
  view.runMutation(() => view.persist());
  await assert.rejects(view.flushDurable(), (error) => error instanceof SnapshotReadOnlyError);
  view.close();
  assert.deepEqual(fingerprint(dir), before, 'no file was created, rewritten or rotated');
});

test('readOnly load never quarantines a torn primary or republishes the backup it read', (t) => {
  const dir = tmp(t);
  const file = join(dir, 'state.json');
  const state = { value: { n: 1 } };
  const repo = makeRepo(file, 1, state);
  repo.load(() => {});
  repo.flushSync();
  repo.close();
  writeFileSync(file, '{"version":1,"n":');
  const before = fingerprint(dir);

  const seen = [];
  const view = makeRepo(file, 1, { value: {} });
  view.load((parsed, mode) => seen.push([parsed.n, mode]), { readOnly: true });
  assert.deepEqual(seen, [[1, 'readonly']], 'history comes from state.json.bak');
  assert.deepEqual(fingerprint(dir), before, 'torn primary stays in place, nothing is republished');

  // A default load still repairs as before.
  const normal = makeRepo(file, 1, { value: {} });
  normal.load(() => {});
  normal.close();
  assert.ok(readdirSync(dir).some((name) => name.startsWith('state.json.corrupt-')));
});

test('readOnly load migrates an older snapshot in memory without writing the pre-migration archive', (t) => {
  const dir = tmp(t);
  const file = join(dir, 'state.json');
  writeFileSync(file, JSON.stringify({ version: 1, name: 'old' }));
  const before = fingerprint(dir);
  const migrations = { 1: (s) => ({ ...s, title: s.name }) };
  const seen = [];
  const view = makeRepo(file, 2, { value: {} }, migrations);
  view.load((parsed, mode) => seen.push([parsed.title, parsed.version, mode]), { readOnly: true });
  assert.deepEqual(seen, [['old', 2, 'readonly']]);
  assert.deepEqual(fingerprint(dir), before, 'no state.v1.json archive and no rewritten primary');
});

test('readOnly load of a newer snapshot keeps newer_snapshot as the reason', (t) => {
  const dir = tmp(t);
  const file = join(dir, 'state.json');
  writeFileSync(file, JSON.stringify({ version: 9, x: 1 }));
  const view = makeRepo(file, 1, { value: {} });
  view.load(() => {}, { readOnly: true });
  const health = view.getPersistenceHealth();
  assert.equal(health.readOnlyReason, 'newer_snapshot');
  assert.equal(health.parentReadOnly, true);
  assert.equal(health.snapshotVersion, 9);
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify({ version: 9, x: 1 }));
});

test('readOnly load with no readable candidate reports state_unreadable without touching files', (t) => {
  const dir = tmp(t);
  const file = join(dir, 'state.json');
  writeFileSync(file, 'not json');
  const view = makeRepo(file, 1, { value: {} });
  assert.ok(view.load(() => {}, { readOnly: true }));
  assert.equal(view.getPersistenceHealth().readOnlyReason, 'state_unreadable');
  assert.deepEqual(readdirSync(dir), ['state.json']);
});
