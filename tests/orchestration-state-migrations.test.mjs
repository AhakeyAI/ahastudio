import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentStatusStore } from '../dist-electron/agent/agent-status-store.js';
import { dispatchOrchestrationHttpAction } from '../dist-electron/orchestration/orchestration-http-router.js';
import { OrchestrationStateRepository } from '../dist-electron/orchestration/orchestration-state-repository.js';
import { OrchestrationStore } from '../dist-electron/orchestration/orchestration-store.js';
import { createTrackedTestService } from './fixtures/tracked-orchestration-service.mjs';

const fixturePath = new URL('./fixtures/orchestration-state-v1.json', import.meta.url);
const fixtureText = readFileSync(fixturePath, 'utf8');
const fixture = JSON.parse(fixtureText);

function tempHarness(t, prefix = 'aha-state-migration-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const file = join(dir, 'orchestration-state.json');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { dir, file };
}

function writeFixture(file, patch = {}) {
  const text = JSON.stringify({ ...fixture, ...patch });
  writeFileSync(file, text, 'utf8');
  return text;
}

test('v1 fixture loads byte-faithfully at the repository layer and hydrates in the store', (t) => {
  {
    const { file } = tempHarness(t);
    writeFixture(file);
    const repository = new OrchestrationStateRepository(() => file);
    let seen = null;
    let seenMode = null;
    repository.load((parsed, mode) => {
      seen = parsed;
      seenMode = mode;
    });
    assert.deepEqual(seen, fixture);
    assert.equal(seenMode, 'normal');
    assert.equal(repository.getPersistenceHealth().status, 'ok');
    repository.close();
  }

  {
    const { file } = tempHarness(t);
    writeFixture(file);
    const store = new OrchestrationStore({ resolveFile: () => file });
    store.load();
    assert.ok(store.getRun('run_fixture'));
    assert.ok(store.getTask('task_fixture'));
    assert.ok(store.getDispatchContext('dispatch_fixture'));
    assert.ok(store.getMessageById('msg_fixture'));
    assert.equal(store.listResumeClaims()[0]?.id, 'claim_fixture');
    assert.equal(store.listCleanupEntries()[0]?.id, 'cleanup_fixture');
    assert.equal(store.listObservationFacts({ runId: 'run_fixture' })[0]?.kind, 'turn_started');
    assert.equal(store.getPersistenceHealth().status, 'ok');
    store.close();
  }
});

test('schema option migrates v1 to v2 after preserving the original bytes', (t) => {
  const { dir, file } = tempHarness(t);
  const original = writeFixture(file);
  const repository = new OrchestrationStateRepository(() => file, {
    version: 2,
    migrations: { 1: (state) => ({ ...state, marker: true }) },
  });
  let seen = null;
  repository.load((parsed) => {
    seen = parsed;
  });
  assert.equal(seen.version, 2);
  assert.equal(seen.marker, true);
  const copyPath = join(dir, 'orchestration-state.v1.json');
  assert.equal(readFileSync(copyPath, 'utf8'), original);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 2);
  repository.close();

  const second = new OrchestrationStateRepository(() => file, {
    version: 2,
    migrations: { 1: (state) => ({ ...state, marker: true }) },
  });
  second.load(() => {});
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('orchestration-state.v1')).length, 1);
  second.close();
});

test('migration failure and a missing migration step open read-only without touching the primary', async (t) => {
  for (const migrations of [
    { 1: () => { throw new Error('boom'); } },
    {},
  ]) {
    const { file } = tempHarness(t);
    const original = writeFixture(file);
    const store = new OrchestrationStore({
      resolveFile: () => file,
      schema: { version: 2, migrations },
    });
    store.load();
    assert.equal(readFileSync(file, 'utf8'), original);
    const health = store.getPersistenceHealth();
    assert.equal(health.status, 'read_only');
    assert.equal(health.readOnlyReason, 'migration_failed');
    assert.equal(health.snapshotVersion, 1);
    assert.equal(health.supportedVersion, 2);
    await assert.rejects(store.flushDurable(), (error) => error?.code === 'state_read_only');
    store.close();
    assert.equal(readFileSync(file, 'utf8'), original);
  }
});

test('newer snapshots open read-only, remain visible, and produce no writes or recovery artifacts', (t) => {
  const { dir, file } = tempHarness(t);
  const original = writeFixture(file, { version: 99 });
  const bak = join(dir, 'backup-not-owned.json');
  writeFileSync(`${file}.bak`, 'sentinel backup', 'utf8');
  writeFileSync(bak, 'unrelated', 'utf8');
  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  assert.equal(store.isReadOnly(), true);
  const health = store.getPersistenceHealth();
  assert.equal(health.status, 'read_only');
  assert.equal(health.readOnlyReason, 'newer_snapshot');
  assert.equal(health.snapshotVersion, 99);
  assert.equal(health.supportedVersion, 1);
  assert.ok(store.getRun('run_fixture'));
  assert.ok(store.getSnapshot().persistenceHealth);
  assert.equal(store.getSnapshot().persistenceHealth.status, 'read_only');
  assert.ok(store.getSnapshot().runs.some((run) => run.id === 'run_fixture'));

  store.createRun({ id: 'run_memory_only', objective: 'memory-only mutation', coordinatorHandle: 'coord' });
  store.flushSync();
  store.close();
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(readFileSync(`${file}.bak`, 'utf8'), 'sentinel backup');
  const names = readdirSync(dir);
  assert.equal(names.some((name) => name.includes('.corrupt-')), false);
  assert.equal(names.some((name) => name.startsWith('orchestration-state.v')), false);
  assert.equal(existsSync(join(dir, 'orchestration-state-backups')), false);
});

test('a corrupt primary with a newer backup is read-only and is not quarantined', (t) => {
  const { dir, file } = tempHarness(t);
  writeFileSync(file, '{"version":1,"runs":', 'utf8');
  writeFileSync(`${file}.bak`, JSON.stringify({ ...fixture, version: 99 }), 'utf8');
  const primaryBefore = readFileSync(file, 'utf8');
  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  assert.equal(store.isReadOnly(), true);
  assert.equal(store.getPersistenceHealth().readOnlyReason, 'newer_snapshot');
  assert.ok(store.getRun('run_fixture'));
  store.close();
  assert.equal(readFileSync(file, 'utf8'), primaryBefore);
  assert.equal(readdirSync(dir).some((name) => name.includes('.corrupt-')), false);
});

test('read-only service rejects mutating HTTP actions while read actions keep working', async (t) => {
  const { file } = tempHarness(t);
  writeFixture(file, { version: 99 });
  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  const agentStatusStore = new AgentStatusStore();
  const service = createTrackedTestService({
    store,
    agentStatusStore,
    writePty: async () => ({ ok: true }),
  });
  t.after(() => service.dispose());
  const signal = new AbortController().signal;
  const mutation = await dispatchOrchestrationHttpAction(
    service,
    'run-create',
    { id: 'blocked_run', objective: 'must not run' },
    { signal },
  );
  assert.equal(mutation.status, 409);
  assert.equal(mutation.body.code, 'state_read_only');
  const list = await dispatchOrchestrationHttpAction(service, 'run-list', {}, { signal });
  assert.equal(list.status, 200);
  assert.ok(list.body.result.runs.some((run) => run.id === 'run_fixture'));
  const snapshot = await dispatchOrchestrationHttpAction(service, 'snapshot', {}, { signal });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.result.persistenceHealth.status, 'read_only');
});

test('write failures are reported through health and clear after a successful durable write', async (t) => {
  const { dir } = tempHarness(t);
  const blocker = join(dir, 'not-a-directory');
  writeFileSync(blocker, 'file', 'utf8');
  let target = join(blocker, 'orchestration-state.json');
  const store = new OrchestrationStore({ resolveFile: () => target });
  const seen = [];
  store.onPersistenceHealthChange((health) => seen.push(health.status));
  store.createRun({ id: 'run_write_failure', objective: 'write failure', coordinatorHandle: 'coord' });
  await assert.rejects(store.flushDurable());
  assert.equal(store.getPersistenceHealth().status, 'write_failed');
  assert.ok(seen.includes('write_failed'));

  target = join(dir, 'orchestration-state.json');
  await store.flushDurable();
  assert.equal(store.getPersistenceHealth().status, 'ok');
  assert.ok(seen.includes('ok'));
  store.close();
});

test('generational backups keep the newest five loads and skip identical content', (t) => {
  const { dir, file } = tempHarness(t);
  let lastRaw = '';
  for (let index = 0; index < 7; index += 1) {
    lastRaw = writeFixture(file, { nextSequence: 10 + index });
    const store = new OrchestrationStore({ resolveFile: () => file });
    store.load();
    store.close();
  }
  const backupDir = join(dir, 'orchestration-state-backups');
  let names = readdirSync(backupDir).sort();
  assert.equal(names.length, 5);
  assert.equal(readFileSync(join(backupDir, names[names.length - 1]), 'utf8'), lastRaw);

  writeFileSync(file, lastRaw, 'utf8');
  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  store.close();
  names = readdirSync(backupDir).sort();
  assert.equal(names.length, 5);
});
