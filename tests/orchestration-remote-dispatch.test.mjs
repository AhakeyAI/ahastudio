import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';

import { AgentStatusStore } from '../dist-electron/agent/agent-status-store.js';
import { Coordinator, reconcileExitedDispatches } from '../dist-electron/orchestration/coordinator.js';
import { OrchestrationService } from '../dist-electron/orchestration/orchestration-service.js';
import { OrchestrationStore } from '../dist-electron/orchestration/orchestration-store.js';

function createRun(store) {
  return store.createRun({ objective: 'Dispatch location checks', coordinatorHandle: 'coordinator' });
}

function createDispatch(store, runId, assigneeHandle, fields = {}) {
  const task = store.createTask({ runId, spec: assigneeHandle });
  return store.createDispatchContext({ taskId: task.id, assigneeHandle, ...fields });
}

test('the Run cross-device switch samples the global default only at creation', () => {
  const store = new OrchestrationStore();
  let defaultEnabled = false;
  const service = new OrchestrationService({
    store, agentStatusStore: new AgentStatusStore(), writePty: async () => true,
    getDefaultCrossDevice: () => defaultEnabled,
  });
  try {
    const first = service.runCreate({ objective: 'First run', from: 'first' }).run;
    defaultEnabled = true;
    const second = service.runCreate({ objective: 'Second run', from: 'second' }).run;
    assert.equal(service.getMcpContextForPane('first').crossDeviceEnabled, false);
    assert.equal(service.getMcpContextForPane('second').crossDeviceEnabled, true);
    service.setRunCrossDevice({ runId: first.id, enabled: true });
    defaultEnabled = false;
    assert.equal(store.getRun(first.id).crossDeviceEnabled, true);
    assert.equal(store.getRun(second.id).crossDeviceEnabled, true);
    assert.equal(service.getMcpContextForPane('first').crossDeviceEnabled, true);
  } finally { service.dispose(); }
});

test('legacy dispatches load when backup fails and the next save retries the backup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-dispatch-location-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'orchestration-state.json');
  const migrationBackup = `${file}.pre-dispatch-location.bak`;
  const proposalBackup = `${file}.pre-remote-proposal.bak`;
  const seed = new OrchestrationStore({ resolveFile: () => file });
  const run = createRun(seed);
  const local = createDispatch(seed, run.id, 'local-codex', { providerSessionId: 'codex-thread' });
  const remoteFields = {
    executionLocation: 'remote',
    targetDeviceId: 'device-b',
    requestId: 'approved-request',
    hubTaskId: 'hub-task',
    attemptId: 'current-attempt',
    remoteDispatchId: 'device-b-dispatch',
    remoteState: 'running',
    remoteSyncStale: true,
  };
  const remote = createDispatch(seed, run.id, 'remote:device-b/codex', {
    ...remoteFields, startObservation: 'permission',
  });
  const oldRemote = createDispatch(seed, run.id, 'remote:device-b/codex', {
    ...remoteFields, requestId: 'older-request', remoteSyncStale: undefined, startObservation: 'permission',
  });
  await seed.waitForPendingWrite();
  seed.close();
  const legacy = JSON.parse(readFileSync(file, 'utf8'));
  delete legacy.remoteProposalVersion;
  delete legacy.dispatches.find((d) => d.id === local.id).executionLocation;
  const oldRecord = legacy.dispatches.find((d) => d.id === oldRemote.id);
  oldRecord.remoteState = 'pending_sync';
  oldRecord.assigneeHandle = 'remote:device-b/codex';
  const raw = JSON.stringify(legacy, null, 2);
  writeFileSync(file, raw);

  // A blocked backup destination must leave the original snapshot intact.
  mkdirSync(migrationBackup);
  writeFileSync(join(migrationBackup, 'block-rename'), '');
  const warn = t.mock.method(console, 'warn', () => {});
  const store = new OrchestrationStore({ resolveFile: () => file });
  store.load();
  assert.match(warn.mock.calls[0].arguments[0], /failed to back up orchestration snapshot before migration/);
  assert.equal(readFileSync(file, 'utf8'), raw);
  const loadedLocal = store.getDispatchContext(local.id);
  assert.equal(loadedLocal.executionLocation, 'local');
  assert.equal(loadedLocal.executionMode, 'codex-app-server');
  assert.equal(loadedLocal.providerSessionId, 'codex-thread');
  const loadedRemote = store.getDispatchContext(remote.id);
  for (const [field, value] of Object.entries(remoteFields)) {
    assert.equal(loadedRemote[field], value);
  }
  const migratedRemote = store.getDispatchContext(oldRemote.id);
  assert.equal(migratedRemote.assigneeHandle, 'remote:device-b/older-request');
  assert.equal(migratedRemote.remoteState, undefined);
  assert.equal(migratedRemote.remoteSyncStale, true);
  assert.equal(loadedRemote.status, 'dispatched');
  assert.equal(store.getRun(run.id).status, 'active');

  rmSync(migrationBackup, { recursive: true });
  const newTask = store.createTask({ runId: run.id, spec: 'Save after the backup can be written' });
  await store.waitForPendingWrite();
  assert.equal(readFileSync(migrationBackup, 'utf8'), raw);
  assert.equal(readFileSync(proposalBackup, 'utf8'), raw);
  const migrated = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(migrated.dispatches.find((d) => d.id === local.id).executionLocation, 'local');
  assert.equal(migrated.tasks.some((task) => task.id === newTask.id), true);
  assert.equal(migrated.remoteProposalVersion, 1);
  assert.equal(store.getTask(local.taskId).remoteProposal, undefined);
  store.load();
  store.close();
  assert.equal(readFileSync(migrationBackup, 'utf8'), raw);
});

test('two remote dispatches for the same device and Agent have independent active handles', () => {
  const store = new OrchestrationStore();
  const run = createRun(store);
  const target = { executionLocation: 'remote', targetDeviceId: 'device-b', cliId: 'codex' };
  const first = createDispatch(store, run.id, 'remote:device-b/codex', { ...target, requestId: 'first' });
  const second = createDispatch(store, run.id, 'remote:device-b/codex', { ...target, requestId: 'second' });
  assert.equal(first.assigneeHandle, 'remote:device-b/first');
  assert.equal(second.assigneeHandle, 'remote:device-b/second');
  assert.equal(store.getDispatchContext(first.id).status, 'dispatched');
  assert.equal(store.getDispatchContext(second.id).status, 'dispatched');
});

test('remote proxies skip local exit, timeout, turn-stop and transcript handling', async (t) => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const store = new OrchestrationStore();
  const agentStatusStore = new AgentStatusStore();
  const localReads = [];
  const service = new OrchestrationService({
    store,
    agentStatusStore,
    writePty: async () => ({ ok: true }),
    terminalTracker: {
      readFullTranscript: (id) => { localReads.push(id); return 'local transcript'; },
      readOutput: (id) => { localReads.push(id); return null; },
    },
    now: () => now,
    startConfirmationTimeoutMs: 10,
    heartbeatTimeoutMs: 10,
    turnStopSettleMs: 0,
  });
  t.after(() => service.dispose());
  const run = createRun(store);
  const pane = 'remote:device-b/pending-request';
  agentStatusStore.registerPane(pane, { agentId: 'codex' });
  const pending = createDispatch(store, run.id, pane, {
    executionLocation: 'remote', remoteState: 'offered', cliId: 'codex',
    targetDeviceId: 'device-b', requestId: 'pending-request',
    assigneePaneId: pane, ownsPane: true, providerSessionId: 'local-thread',
    promptSentAt: new Date(now).toISOString(),
  });
  const running = createDispatch(store, run.id, 'remote:device-b/claude', {
    executionLocation: 'remote', remoteState: 'running', startObservation: 'observed',
    targetDeviceId: 'device-b', requestId: 'running-request',
  });
  assert.equal(pending.assigneePaneId, null);
  assert.equal(pending.ownsPane, false);
  assert.equal(pending.executionMode, undefined);
  assert.equal(pending.cliId, 'codex');

  reconcileExitedDispatches(store, run.id, {
    hasPaneExited: () => assert.fail('Remote proxies must not be matched to a local pane'),
    isPaneAlive: () => assert.fail('Remote proxies must not be checked as headless workers'),
  });
  now += 20;
  service.reconcileStaleDispatches();
  assert.equal(store.getDispatchContext(pending.id).status, 'dispatched');
  assert.equal(store.getDispatchContext(running.id).status, 'dispatched');
  assert.equal(store.getTask(running.taskId).status, 'dispatched');

  service.markPtyExited(pane);
  await setTimeout(5);
  service.reconcileStaleDispatches();
  assert.equal(store.getDispatchContext(pending.id).status, 'dispatched');
  assert.equal(store.getDispatchContext(pending.id).turnStopReportedGeneration, null);
  assert.equal(store.getMessageById(`msg_stop_${pending.id}_exited`), undefined);
  assert.throws(() => service.workerRead({ dispatchId: pending.id }), { code: 'operation_rejected' });
  assert.deepEqual(localReads, []);
});

test('remote proxies bypass the eight-worker limit but count in watchdog and run status', async (t) => {
  const store = new OrchestrationStore();
  const service = new OrchestrationService({
    store, agentStatusStore: new AgentStatusStore(), writePty: async () => ({ ok: true }),
  });
  t.after(() => service.dispose());
  const localRun = createRun(store);
  const remoteRun = createRun(store);
  const localDispatches = Array.from({ length: 8 }, (_, i) =>
    createDispatch(store, localRun.id, `local-${i}`));
  assert.equal(store.getRemainingDispatchCapacity(), 0);
  const remote = createDispatch(store, remoteRun.id, 'remote:device-b/codex', {
    executionLocation: 'remote', remoteState: 'running', remoteSyncStale: true, startObservation: 'permission',
    targetDeviceId: 'device-b', requestId: 'approved-request',
  });
  const ready = store.createTask({ runId: remoteRun.id, spec: 'Local work' });
  assert.throws(
    () => store.createDispatchContext({ taskId: ready.id, assigneeHandle: 'available-pane' }),
    { code: 'worker_limit_reached' },
  );
  assert.equal(service.coordinatorStatus(remoteRun.id).activeDispatches, 1);
  const watchdogRun = service.inspectRunsForStallWatchdog().find((state) => state.runId === remoteRun.id);
  assert.equal(watchdogRun.hasActiveWorkers, true);
  assert.equal(watchdogRun.hasSettledOrWaitingWorkers, false);

  store.failDispatch(localDispatches[0].id, 'Local worker exited');
  assert.equal(store.getRemainingDispatchCapacity(), 1);
  const coordinator = new Coordinator(store, {
    listWorkerCandidates: () => [{ ptyId: 'available-pane' }],
    isPaneAlive: (id) => id === 'available-pane',
    hasPaneExited: () => false,
    sendTurn: async () => ({ ok: true }),
    notifyStateChanged: () => {},
  }, { runId: remoteRun.id, coordinatorHandle: 'coordinator', maxConcurrent: 1 });
  assert.equal(await coordinator.tick(), false);
  assert.equal(store.getDispatchContext(remote.id).status, 'dispatched');
  assert.equal(store.getLatestDispatchForTask(ready.id).executionLocation, 'local');
  assert.equal(store.getRemainingDispatchCapacity(), 0);
  assert.equal(service.coordinatorStatus(remoteRun.id).activeDispatches, 2);
});
