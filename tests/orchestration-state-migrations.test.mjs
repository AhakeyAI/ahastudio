import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { AgentStatusStore } from '../dist-electron/agent/agent-status-store.js';
import { dispatchOrchestrationHttpAction } from '../dist-electron/orchestration/orchestration-http-router.js';
import { migrateOrchestrationState } from '../dist-electron/orchestration/orchestration-state-migrations.js';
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

test('migration steps run sequentially and stamp each intermediate version', () => {
  const migrated = migrateOrchestrationState(
    { version: 1, runs: [{ id: 'r1' }] },
    {
      currentVersion: 3,
      migrations: {
        1: (state) => ({ ...state, marker: true }),
        2: (state) => ({ ...state, second: true }),
      },
    },
  );
  assert.equal(migrated.version, 3);
  assert.equal(migrated.marker, true);
  assert.equal(migrated.second, true);
  assert.equal(migrated.runs[0].id, 'r1');
  assert.throws(
    () => migrateOrchestrationState({ version: 1 }, { currentVersion: 2, migrations: {} }),
    /Missing orchestration state migration/,
  );
});

test('schema option migrates v1 to v2 after preserving the original bytes, and history survives a full round-trip', (t) => {
  const { dir, file } = tempHarness(t);
  const original = writeFixture(file);
  const schema = {
    version: 2,
    migrations: { 1: (state) => ({ ...state, marker: true }) },
  };

  // A store load hydrates the migrated state, so the republished primary keeps the fixture history.
  const store = new OrchestrationStore({ resolveFile: () => file, schema });
  store.load();
  assert.ok(store.getRun('run_fixture'));
  assert.equal(readFileSync(join(dir, 'orchestration-state.v1.json'), 'utf8'), original);
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(onDisk.version, 2);
  assert.ok(onDisk.runs.some((run) => run.id === 'run_fixture'));
  // Unknown migration-only fields like `marker` are dropped by typed serialization by design.
  assert.equal('marker' in onDisk, false);
  store.close();

  // Reopening must bring the fixture history back rather than an empty state.
  const reopened = new OrchestrationStore({ resolveFile: () => file, schema });
  reopened.load();
  assert.ok(reopened.getRun('run_fixture'));
  assert.ok(reopened.getTask('task_fixture'));
  assert.ok(reopened.getDispatchContext('dispatch_fixture'));
  assert.ok(reopened.getMessageById('msg_fixture'));
  assert.equal(reopened.getPersistenceHealth().status, 'ok');
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('orchestration-state.v1')).length, 1);
  reopened.close();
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

function boardInjectionFixture(patch = {}) {
  // The plain fixture has no wake-eligible post for the worker; this variant gives the worker
  // the role `api` (via the task display name) and adds a post that mentions it.
  const state = {
    ...fixture,
    tasks: fixture.tasks.map((task) => ({ ...task, displayName: 'api' })),
    messages: [
      ...fixture.messages,
      {
        id: 'msg_fixture_mention', runId: 'run_fixture', seq: 3, boardSeq: 3,
        type: 'status', priority: 'normal', fromHandle: 'coord-pane', fromRole: 'coordinator',
        toHandle: 'run:run_fixture', kind: 'post', subject: 'Ping api',
        body: '@api please check', payload: null, threadId: null, deliveredAt: null,
        read: false, createdAt: '2026-01-01T00:04:30.000Z', lifecycleRejectedReason: null,
        mentions: ['api'],
      },
    ],
    nextBoardSeqByRun: { run_fixture: 4 },
    ...patch,
  };
  return state;
}

function createReadOnlyHarness(t, state = { ...fixture, version: 99 }) {
  const { file } = tempHarness(t);
  writeFileSync(file, JSON.stringify(state), 'utf8');
  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  const agentStatusStore = new AgentStatusStore();
  const service = createTrackedTestService({
    store,
    agentStatusStore,
    writePty: async () => ({ ok: true }),
  });
  t.after(() => service.dispose());
  return { file, store, service, agentStatusStore };
}

test('a corrupt primary and backup fall back to the newest readable retained generation', (t) => {
  const { dir, file } = tempHarness(t);
  writeFileSync(file, '{"version":1,"runs":', 'utf8');
  writeFileSync(`${file}.bak`, 'also not json', 'utf8');
  const backupDir = join(dir, 'orchestration-state-backups');
  const generation = JSON.stringify(fixture);
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(join(backupDir, 'orchestration-state-2026-01-01T00-05-00-000Z-0001.json'), generation, 'utf8');

  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  const health = store.getPersistenceHealth();
  assert.equal(health.status, 'recovered_from_backup');
  assert.ok(health.detail?.includes('orchestration-state-backups'));
  assert.ok(store.getRun('run_fixture'));
  assert.ok(store.isReadOnly() === false);
  // The republished primary is healthy again, so the next load needs no fallback.
  const republished = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(republished.runs.some((run) => run.id === 'run_fixture'));
  store.close();

  const second = new OrchestrationStore({ resolveFile: () => file });
  second.load();
  assert.equal(second.getPersistenceHealth().status, 'ok');
  second.close();
});

test('a retained generation cannot replay a deferred prompt into a surviving terminal', async (t) => {
  const { dir, file } = tempHarness(t);
  writeFileSync(file, 'not json', 'utf8');
  writeFileSync(`${file}.bak`, 'not json', 'utf8');
  const backupDir = join(dir, 'orchestration-state-backups');
  mkdirSync(backupDir);
  writeFixture(join(backupDir, 'orchestration-state-2026-01-01T00-05-00-000Z-0001.json'), {
    dispatches: fixture.dispatches.map((dispatch) => ({
      ...dispatch, stage: 'waiting_permission', startObservation: 'permission', promptSentAt: null,
    })),
    deferredDispatchPrompts: {
      dispatch_fixture: { ptyId: 'worker-1', prompt: 'Assignment already delivered after the backup', submit: true },
    },
  });

  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  const agentStatusStore = new AgentStatusStore();
  agentStatusStore.registerPane('worker-1', { agentId: 'claude' });
  const terminalWrites = [];
  const service = createTrackedTestService({
    store,
    agentStatusStore,
    writePty: async (ptyId, data) => {
      terminalWrites.push({ ptyId, data });
      return { ok: true };
    },
  });
  t.after(() => service.dispose());

  assert.equal(store.getPersistenceHealth().status, 'recovered_from_backup');
  assert.equal(store.getDispatchContext('dispatch_fixture').stage, 'needs_reconciliation');
  assert.deepEqual(store.listDeferredDispatchPrompts(), []);
  agentStatusStore.ingestHookEvent({ ptyId: 'worker-1', state: 'working' });
  agentStatusStore.ingestHookEvent({ ptyId: 'worker-1', state: 'idle' });
  assert.equal(agentStatusStore.get('worker-1').state, 'idle');
  await store.flushDurable();
  await setImmediate();
  assert.deepEqual(terminalWrites, []);

  const republished = new OrchestrationStore({ resolveFile: () => file });
  republished.load();
  assert.equal(republished.getDispatchContext('dispatch_fixture').stage, 'needs_reconciliation');
  assert.equal(republished.getTask('task_fixture').status, 'dispatched');
  assert.deepEqual(republished.listDeferredDispatchPrompts(), []);
  republished.close();
});

test('permission hook requests pass through without a hold in read-only mode', async (t) => {
  const { store, service } = createReadOnlyHarness(t);
  assert.equal(store.isReadOnly(), true);
  const controller = new AbortController();
  const result = await service.handlePermissionHookRequest({
    ptyId: 'worker-1',
    providerHint: 'claude',
    eventName: 'PreToolUse',
    rawPayload: { requiresApproval: true },
    toolName: 'Bash',
    toolInput: 'rm -rf build',
    signal: controller.signal,
  });
  assert.deepEqual(result, { held: false });
  assert.equal(service.approvals.listOpenApprovals().length, 0);
});

test('mid-turn board injection is disabled in read-only mode but fires for the same state when writable', async (t) => {
  // Control: the same patched state injects the mention post when the store is writable.
  {
    const { file } = tempHarness(t);
    writeFileSync(file, JSON.stringify(boardInjectionFixture()), 'utf8');
    const store = new OrchestrationStore({ resolveFile: () => file });
    store.load();
    const service = createTrackedTestService({
      store,
      agentStatusStore: new AgentStatusStore(),
      writePty: async () => ({ ok: true }),
    });
    t.after(() => service.dispose());
    const text = service.consumeMidTurnBoardInjections('worker-1');
    assert.ok(text?.includes('Ping api'), 'control setup must be injection-eligible');
  }

  // The same injection-eligible state, loaded read-only as a newer-version snapshot.
  const { store, service } = createReadOnlyHarness(t, boardInjectionFixture({ version: 99 }));
  const cursorBefore = store.getMemberCursor('run_fixture', 'api');
  const boardSpy = service.board.consumeMidTurnBoardInjections;
  let boardCalled = false;
  service.board.consumeMidTurnBoardInjections = (...args) => {
    boardCalled = true;
    return boardSpy.apply(service.board, args);
  };
  const text = service.consumeMidTurnBoardInjections('worker-1');
  assert.equal(text, null);
  assert.equal(boardCalled, false);
  assert.deepEqual(store.getMemberCursor('run_fixture', 'api'), cursorBefore);
  assert.equal(store.wasBoardPostRead('msg_fixture_mention', 'api'), false);
});

test('read-only mode allows payload-proven reads and rejects their mutating variants over HTTP', async (t) => {
  const { file, service } = createReadOnlyHarness(t);
  const bytes = readFileSync(file);
  for (const action of ['worker-integrate', 'run-finalize']) for (const mode of ['check', 'squash', 'merge']) {
    const reply = await dispatchOrchestrationHttpAction(service, action, { mode, skipReviewReason: 'test' }, { signal: new AbortController().signal });
    assert.equal(reply.body.code, 'state_read_only');
    assert.deepEqual(readFileSync(file), bytes);
  }
  const signal = new AbortController().signal;

  const boardRead = await dispatchOrchestrationHttpAction(
    service, 'board-read', { runId: 'run_fixture', markRead: false, from: 'coord-pane' }, { signal },
  );
  assert.equal(boardRead.status, 200, JSON.stringify(boardRead.body));

  const rejected = await dispatchOrchestrationHttpAction(
    service, 'board-read', { runId: 'run_fixture', markRead: true, from: 'coord-pane' }, { signal },
  );
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, 'state_read_only');

  const workerRead = await dispatchOrchestrationHttpAction(
    service, 'role-manage', { role: 'dispatch:dispatch_fixture', action: 'read', from: 'coord-pane' }, { signal },
  );
  assert.equal(workerRead.status, 200, JSON.stringify(workerRead.body));

  const workerStop = await dispatchOrchestrationHttpAction(
    service, 'role-manage', { role: 'dispatch:dispatch_fixture', action: 'stop', from: 'coord-pane' }, { signal },
  );
  assert.equal(workerStop.status, 409);
  assert.equal(workerStop.body.code, 'state_read_only');
});

test('a newer snapshot that fails to hydrate reports history as unavailable', (t) => {
  const { file } = tempHarness(t);
  // A non-array `runs` makes hydration throw before any record is loaded.
  writeFileSync(file, JSON.stringify({ ...fixture, version: 99, runs: {} }), 'utf8');
  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  const health = store.getPersistenceHealth();
  assert.equal(health.status, 'read_only');
  assert.equal(health.readOnlyReason, 'newer_snapshot');
  assert.equal(health.historyAvailable, false);
  assert.ok(health.detail?.includes('History could not be read'));
  assert.equal(store.getRun('run_fixture'), undefined);
  store.close();
});

test('a newer snapshot that hydrates reports history as available', (t) => {
  const { file } = tempHarness(t);
  writeFileSync(file, JSON.stringify({ ...fixture, version: 99 }), 'utf8');
  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  const health = store.getPersistenceHealth();
  assert.equal(health.status, 'read_only');
  assert.equal(health.historyAvailable, true);
  assert.ok(store.getRun('run_fixture'));
  store.close();
});

test('v1 round-trips optional review decisions and pending publication evidence', async t => {
  const { file } = tempHarness(t);
  const reviewDecision = { snapshotOid: 'a'.repeat(40), actor: 'coordinator', hostId: 'local', reason: 'Reviewed interfaces' };
  writeFixture(file, {
    dispatches: fixture.dispatches.map(d => ({ ...d, reviewDecision })),
    runs: fixture.runs.map(r => ({ ...r, reviewDecision, integrationIntent: {
      repo: 'test', target: 'main', commit: 'b'.repeat(40), before: 'c'.repeat(40), sourceHead: reviewDecision.snapshotOid, worktree: 'test', reviewDecision,
    } })),
  });
  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  store.updateDispatchIntegrationState('dispatch_fixture', { reviewDecision });
  await store.flushDurable();
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.version, 1);
  assert.deepEqual(disk.dispatches[0].reviewDecision, reviewDecision);
  assert.deepEqual(disk.runs[0].reviewDecision, reviewDecision);
  assert.deepEqual(disk.runs[0].integrationIntent.reviewDecision, reviewDecision);
});

test('v1 round-trips optional dispatch readOnly and hadWriteAccess booleans and drops invalid values', async (t) => {
  const { file } = tempHarness(t);
  writeFixture(file, {
    dispatches: fixture.dispatches.map((d) => ({ ...d, readOnly: true, hadWriteAccess: true })),
  });
  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  assert.equal(store.getDispatchContext('dispatch_fixture')?.readOnly, true);
  assert.equal(store.getDispatchContext('dispatch_fixture')?.hadWriteAccess, true);
  store.updateDispatchStage('dispatch_fixture', 'done');
  await store.flushDurable();
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.version, 1);
  assert.equal(disk.dispatches[0].readOnly, true);
  assert.equal(disk.dispatches[0].hadWriteAccess, true);
  store.close();

  writeFixture(file, {
    dispatches: fixture.dispatches.map((d) => ({ ...d, readOnly: 'yes', hadWriteAccess: 'yes' })),
  });
  const sanitized = new OrchestrationStore({ resolveFile: () => file });
  sanitized.load();
  assert.equal('readOnly' in sanitized.getDispatchContext('dispatch_fixture'), false);
  assert.equal('hadWriteAccess' in sanitized.getDispatchContext('dispatch_fixture'), false);
  sanitized.close();
});
