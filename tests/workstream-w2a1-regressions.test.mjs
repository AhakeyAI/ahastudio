// W2a.1 review fixes: Orchestrator turns persisted for crash recovery (P1-3), read-only gates (P1-5),
// D1 ownership + read-only legacy session import (P1-7), the workstreamsEnabled rollback (P1-8),
// shared attachment checks (P1-9), queuedAt-based person confirmation (P1-10), verifier outbox (P2-1),
// and busy / cross-repo re-assignment (P2-2).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import electron from 'electron';

import { registerAgentSessionsIpc } from '../dist-electron/ipc/agent-sessions.js';
import { registerSwarmIpc } from '../dist-electron/ipc/swarm.js';
import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { WorkstreamAgentRunner } from '../dist-electron/workstream/workstream-agent-runner.js';
import {
  resolveAgentSessionStorageFiles,
  shutdownWorkstreamRuntime,
  WorkstreamSessionSync,
} from '../dist-electron/workstream/workstream-session-sync.js';
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js';
import { WorkstreamAgentVerifier } from '../dist-electron/workstream/workstream-verification.js';
import { FakeTaskDriver, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const cwd = process.cwd();

function mockManager(t, deps = {}) {
  const dir = mkdtempSync(join(cwd, '.agent-session-test-'));
  const trace = join(dir, 'rpc.jsonl');
  const launches = [];
  const manager = new AgentSessionManager({
    launch: (_id, workdir, events, options) => {
      launches.push({ ...options });
      return new CodexAppServerPilot(
        spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), 'normal', trace], { cwd: workdir, stdio: 'pipe', windowsHide: true }),
        events, 850, [], null,
      );
    },
    swarmInstructions: (_id, swarmId) => `[swarm ${swarmId}]`,
    swarmLobby: () => true,
    swarmLobbyInstructions: () => '[lobby]',
    workstreamInstructions: (_id, wsId) => `[workstream ${wsId}]`,
    ...deps,
  });
  t.after(async () => {
    await manager.dispose();
    rmSync(dir, { force: true, recursive: true });
  });
  return { manager, launches, dir };
}

test('P1-10: a person message queued before a request and released after it never confirms the request or clears the crash flag', async (t) => {
  const personTurns = [];
  const { manager } = mockManager(t, { onPersonTurn: (id, submittedAt) => personTurns.push({ id, submittedAt }) });
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  assert.equal((await manager.send(session.id, { text: 'WAIT_FOR_INTERRUPT' })).status, 'accepted');
  await waitFor(() => manager.list()[0].status === 'running', { label: 'first turn' });
  const queued = await manager.enqueue(session.id, { text: 'WAIT_FOR_INTERRUPT 好的，确认' });
  assert.deepEqual(queued, { ok: true, queued: true });
  const queuedAt = manager.list()[0].queued[0].queuedAt;
  await new Promise((resolve) => setTimeout(resolve, 15));
  const requestAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 15));
  await manager.interrupt(session.id);
  await waitFor(() => manager.list()[0].status === 'idle', { label: 'first turn ended' });
  manager.resumeQueue(session.id);
  await waitFor(() => personTurns.length === 2 && manager.list()[0].status === 'running', { label: 'queued message released' });
  const turn = manager.activeTurnOrigin(session.id);
  assert.ok(turn, 'released queued turn must be active and inspectable without conditional skip');
  assert.equal(turn.origin, 'person');
  assert.ok(turn.startedAt <= queuedAt, 'the turn counts from when the person submitted it');
  assert.ok(!(turn.startedAt > requestAt), 'so it can never be "after" a request raised while it waited');
  assert.equal(personTurns[1].submittedAt, queuedAt);
  await manager.interrupt(session.id);
  await waitFor(() => manager.list()[0].status === 'idle', { label: 'second turn ended' });

  // The same rule keeps a stale queued message from clearing the Orchestrator's unknown outcome.
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root) });
  rt.store.markAgentOutcomeUnknown(rt.ws.id, rt.ws.orchestratorAgentId, 'wake lost');
  const flaggedAt = Date.parse(rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId).lastOutcomeUnknownAt);
  assert.equal(rt.service.notePersonMessage(rt.ws.id, flaggedAt - 1_000), false);
  assert.equal(rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId).lastOutcomeUnknown, true);
  assert.equal(rt.service.notePersonMessage(rt.ws.id, flaggedAt + 1), true);
});

test('P1-10: host-composed text runs as a system turn and is never a person turn', async (t) => {
  const personTurns = [];
  const { manager } = mockManager(t, { onPersonTurn: (id) => personTurns.push(id) });
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  assert.equal((await manager.send(session.id, { text: 'WAIT_FOR_INTERRUPT', hostComposed: true })).status, 'accepted');
  await waitFor(() => manager.list()[0].status === 'running', { label: 'running' });
  assert.equal(manager.activeTurnOrigin(session.id).origin, 'system');
  assert.deepEqual(personTurns, []);
  await manager.interrupt(session.id);
});

test('P1-7: sessions belong to the active Workstream; the legacy agent-sessions.json is imported read-only and never written', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-agent-session-legacy-'));
  // Runs last (after both managers are disposed) and waits out any pending snapshot write.
  t.after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    rmSync(dir, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  });
  const legacy = join(dir, 'agent-sessions.json');
  const legacyBody = JSON.stringify({
    version: 1,
    sessions: [{
      id: 'agent-session-00000000-0000-4000-8000-000000000001', provider: 'codex', title: 'old chat', cwd, model: null, effort: null,
      policy: 'workspace-write', network: false, orchestration: false, providerSessionId: 'thread-old', createdAt: 1,
      timeline: { header: { workerHandle: 'x', providerSessionId: 'thread-old', cliId: 'codex', model: null, readOnly: false, alive: false, seq: 0 }, turns: [] },
    }],
  });
  writeFileSync(legacy, legacyBody);
  mkdirSync(join(dir, 'workstreams'));
  const own = join(dir, 'workstreams', 'agent-sessions.json');
  const { manager } = mockManager(t, {
    storageFile: () => own, legacyStorageFile: () => legacy, workstreamsEnabled: () => true, defaultWorkstreamId: () => 'ws_default01',
  });
  const imported = manager.list().find((s) => s.providerSessionId === 'thread-old');
  assert.ok(imported, 'the legacy session is imported');
  assert.deepEqual([imported.workstreamId, imported.sessionRole], ['ws_default01', 'standalone']);
  const fresh = await manager.create({ cwd, policy: 'workspace-write' });
  assert.deepEqual([fresh.workstreamId, fresh.sessionRole], ['ws_default01', 'standalone'], 'D1: every new session has a Workstream');
  assert.equal((await manager.send(fresh.id, { text: 'hello' })).status, 'accepted');
  await waitFor(() => existsSync(own) && readFileSync(own, 'utf8').includes(fresh.id), { label: 'new store written' });
  await manager.dispose();
  assert.equal(readFileSync(legacy, 'utf8'), legacyBody, 'the legacy file is byte-for-byte unchanged');
  // A restart reads the Workstream-owned file, not the legacy one.
  const { manager: again } = mockManager(t, {
    storageFile: () => own, legacyStorageFile: () => legacy, workstreamsEnabled: () => true, defaultWorkstreamId: () => 'ws_default01',
  });
  assert.ok(again.list().some((s) => s.id === fresh.id));
  assert.ok(again.list().every((s) => s.workstreamId === 'ws_default01'));
  assert.equal(readFileSync(legacy, 'utf8'), legacyBody);
});

test('P1-8: with Workstreams off a stored Orchestrator falls back to a plain S2 conversation (lobby), and back when on again', async (t) => {
  let enabled = true;
  const { manager, launches } = mockManager(t, { workstreamsEnabled: () => enabled });
  const session = await manager.create({ cwd, policy: 'workspace-write', workstreamId: 'ws_toggle01', sessionRole: 'orchestrator' });
  assert.deepEqual([launches.at(-1).workstreamId, launches.at(-1).swarmLobby], ['ws_toggle01', undefined]);
  enabled = false;
  assert.equal((await manager.send(session.id, { text: '/compact' })).status !== undefined, true);
  await manager.interrupt(session.id);
  // A fresh process (as after a restart with the switch off) mounts the S2 lobby, keeping the ownership data.
  assert.equal((await manager.setSwarm(session.id, 'sw_fallback')).ok, true, 'S2 Swarm binding works again');
  assert.equal(launches.at(-1).workstreamId, undefined);
  assert.equal(manager.list()[0].workstreamId, 'ws_toggle01', 'the ownership data is kept');
  assert.equal(launches.at(-1).swarmId, 'sw_fallback');
  assert.equal((await manager.setSwarm(session.id, null)).ok, true);
  enabled = true;
  assert.equal((await manager.setWorkstream(session.id, 'ws_toggle01')).ok, true);
  assert.deepEqual([launches.at(-1).workstreamId, launches.at(-1).swarmLobby], ['ws_toggle01', undefined]);
});

test('P1-3: a real Orchestrator turn is persisted as running; a crash mid-turn reopens with an unknown outcome and suspended wakes', async (t) => {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root) });
  const { manager } = mockManager(t);
  const session = await manager.create({ cwd, policy: 'workspace-write', workstreamId: rt.ws.id, sessionRole: 'orchestrator' });
  rt.service.restoreOrchestratorSession(rt.ws.id, session.id);
  const sync = new WorkstreamSessionSync(rt.service, (id) => manager.activeTurnOrigin(id));
  const off = manager.onSessionsChanged((sessions) => sync.onSessionsChanged(sessions));
  t.after(off);
  assert.equal((await manager.send(session.id, { text: 'WAIT_FOR_INTERRUPT' })).status, 'accepted');
  const file = join(root, 'workstreams', rt.ws.id, 'workstream.json');
  const onDisk = () => JSON.parse(readFileSync(file, 'utf8')).agents.find((a) => a.id === rt.ws.orchestratorAgentId);
  assert.equal(onDisk().status, 'running', 'running is on disk before the turn can do anything');
  // Crash: a fresh store loads the files as they are (no clean shutdown).
  const reloaded = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  reloaded.load();
  t.after(() => reloaded.close());
  assert.equal(reloaded.getAgent(rt.ws.id, rt.ws.orchestratorAgentId).lastOutcomeUnknown, true);
  assert.equal(reloaded.isWakeSuspended(rt.ws.id), true, 'system wakes wait for the person');
  // A turn that ends normally returns the record to idle.
  await manager.interrupt(session.id);
  await waitFor(() => onDisk().status === 'idle', { label: 'idle persisted' });
});

function captureIpc(t) {
  const handlers = new Map();
  const original = electron.ipcMain.handle;
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  t.after(() => { electron.ipcMain.handle = original; });
  const win = { isDestroyed: () => false, webContents: { id: 7, isDestroyed: () => false, send: () => {} } };
  return { ctx: { liveWindow: () => win, getCurrentCwd: () => undefined }, invoke: (ch, payload) => handlers.get(`workstream:${ch}`)({ sender: { id: 7 } }, payload) };
}

test('P1-5 / P1-9: read-only Workstreams start nothing; Orchestrator attachments pass the shared session check first', async (t) => {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root) });
  const ipc = captureIpc(t);
  const calls = { ensure: 0, checked: [], sent: 0 };
  const reg = registerWorkstreamIpc(ipc.ctx, {
    service: rt.service,
    orchestratorSessionId: () => 'agent-session-orch',
    ensureOrchestratorSession: async () => { calls.ensure += 1; return 'agent-session-orch'; },
    checkAttachments: async (sessionId, attachments) => {
      calls.checked.push(sessionId);
      if (attachments.some((a) => a.type === 'skill' && a.name !== 'known')) throw new Error('技能 rogue 不可用');
      if (attachments.some((a) => a.type !== 'skill' && !a.path.includes('agent-session-orch'))) throw new Error('附件已失效，请重新添加');
    },
    sendToOrchestrator: async () => { calls.sent += 1; return { accepted: true }; },
  });
  t.after(() => reg.dispose());
  const orchestrator = rt.ws.orchestratorAgentId;
  const foreign = await ipc.invoke('send-to-agent', { workstreamId: rt.ws.id, agentId: orchestrator, text: 'x', attachments: [{ type: 'localImage', path: join(root, 'other-session', 'a.png') }] });
  assert.match(foreign.error, /附件已失效/);
  const rogue = await ipc.invoke('send-to-agent', { workstreamId: rt.ws.id, agentId: orchestrator, text: 'x', attachments: [{ type: 'skill', name: 'rogue', path: join(root, 'SKILL.md') }] });
  assert.match(rogue.error, /技能 rogue 不可用/);
  assert.deepEqual(calls.checked, ['agent-session-orch', 'agent-session-orch']);
  assert.equal(calls.sent, 0, 'nothing reached the provider');

  calls.ensure = 0;
  const realReadOnly = rt.store.isWorkstreamReadOnly.bind(rt.store);
  rt.store.isWorkstreamReadOnly = (id) => id === rt.ws.id || realReadOnly(id);
  t.after(() => { rt.store.isWorkstreamReadOnly = realReadOnly; });
  const before = readFileSync(join(root, 'workstreams', rt.ws.id, 'workstream.json'), 'utf8');
  for (const [ch, payload] of [
    ['ensure-orchestrator', { workstreamId: rt.ws.id }],
    ['send-to-agent', { workstreamId: rt.ws.id, agentId: orchestrator, text: 'hi' }],
    ['interrupt-agent', { workstreamId: rt.ws.id, agentId: orchestrator }],
  ]) {
    const res = await ipc.invoke(ch, payload);
    assert.equal(res.ok, false, ch);
  }
  assert.equal(calls.ensure, 0, 'no Orchestrator CLI was started');
  assert.equal(calls.sent, 0);
  assert.equal(readFileSync(join(root, 'workstreams', rt.ws.id, 'workstream.json'), 'utf8'), before, 'the snapshot file is untouched');
});

test('P2-1: the verifier keeps a durable cleanup outbox, reconciles it on start, and drains before stopping', async (t) => {
  const dir = mkdtempSync(join(cwd, '.ws-verify-outbox-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const outbox = join(dir, 'verify-cleanup-outbox.json');
  writeFileSync(outbox, JSON.stringify({ version: 1, intents: [
    { repoRootPath: join(dir, 'repo'), worktreePath: join(dir, 'repo.aha-worktrees', '_verify-gone-1234'), recordedAt: '' },
    { repoRootPath: join(dir, 'repo'), worktreePath: join(dir, 'elsewhere'), recordedAt: '' },
  ] }));
  const verifier = new WorkstreamAgentVerifier({ getVerificationConfig: () => null, outboxFile: () => outbox });
  assert.deepEqual(await verifier.recover(), [], 'gone or foreign paths leave the outbox');
  assert.deepEqual(JSON.parse(readFileSync(outbox, 'utf8')).intents, []);
  const started = Date.now();
  await verifier.drainAndDispose(1_000);
  assert.ok(Date.now() - started < 1_000, 'nothing pending: the drain returns at once');
});

test('P2-2: SendMessage(taskId) refuses a busy agent and a task of another repository', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const otherRoot = tmpDir(t);
  const other = makeRepo(otherRoot);
  let hold;
  const rt = await makeRuntime(t, {
    root, repo,
    behaviors: { dev: async ({ prompt }) => (prompt.includes('HOLD') ? new Promise((resolve) => { hold = resolve; }) : 'ok') },
  });
  const { service, store, ws } = rt;
  const user = service.personCaller(ws.id);
  const otherRepo = store.bindRepo(ws.id, { rootPath: other, label: 'other' });
  service.tasks.createTask(ws.id, { title: 'mine' });
  service.tasks.createTask(ws.id, { title: 'next' });
  service.tasks.createTask(ws.id, { title: 'foreign', repoId: otherRepo.repoId });
  await service.spawnAgent(user, { handle: 'dev', cli: 'codex', taskId: 'TASK-1', brief: 'HOLD on' });
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'dev')?.status === 'running', { label: 'busy' });
  await assert.rejects(service.sendMessage(user, { sessionId: 'dev', message: 'switch', taskId: 'TASK-2' }), (error) => error.data?.reason === 'agent_busy');
  assert.equal(store.listAgents(ws.id).find((a) => a.handle === 'dev').taskId, 'TASK-1', 'the running turn keeps its task');
  hold('done');
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'dev')?.status === 'idle', { label: 'idle' });
  await assert.rejects(service.sendMessage(user, { sessionId: 'dev', message: 'switch', taskId: 'TASK-3' }), (error) => error.data?.reason === 'repo_mismatch');
  const sent = await service.sendMessage(user, { sessionId: 'dev', message: 'now TASK-2', taskId: 'TASK-2' });
  assert.equal(sent.taskId, 'TASK-2');
});

test('N-1: Orchestrator turns ending in failed or suspended mark lastOutcomeUnknown and keep wakes suspended', async (t) => {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root) });
  const { manager } = mockManager(t);
  const session = await manager.create({ cwd, policy: 'workspace-write', workstreamId: rt.ws.id, sessionRole: 'orchestrator' });
  rt.service.restoreOrchestratorSession(rt.ws.id, session.id);
  const sync = new WorkstreamSessionSync(rt.service, (id) => manager.activeTurnOrigin(id));
  const off = manager.onSessionsChanged((sessions) => sync.onSessionsChanged(sessions));
  t.after(off);

  // Real crash mid-turn: status transitions running → failed.
  assert.equal((await manager.send(session.id, { text: 'CRASH_LATER' })).status, 'accepted');
  await waitFor(() => rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId).lastOutcomeUnknown === true, { label: 'failed turn marked unknown' });
  const afterFail = rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId);
  assert.equal(afterFail.lastOutcomeUnknown, true);
  assert.ok(afterFail.lastOutcomeUnknownAt, 'lastOutcomeUnknownAt must be recorded');
  assert.equal(rt.store.isWakeSuspended(rt.ws.id), true, 'wakes stay suspended after failed turn');

  // Clear via person ack, then simulate running → suspended.
  rt.service.acknowledgeUnknownOutcomeByPerson(rt.ws.id, rt.ws.orchestratorAgentId);
  assert.equal(rt.store.isWakeSuspended(rt.ws.id), false);
  const fakeInfo = {
    id: session.id, status: 'running', policy: 'workspace-write', network: false,
    workstreamId: rt.ws.id, sessionRole: 'orchestrator',
  };
  sync.onSessionsChanged([fakeInfo]);
  assert.equal(rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId).status, 'running');
  sync.onSessionsChanged([{ ...fakeInfo, status: 'suspended' }]);
  const afterSuspend = rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId);
  assert.equal(afterSuspend.lastOutcomeUnknown, true);
  assert.ok(afterSuspend.lastOutcomeUnknownAt, 'suspended mid-turn records lastOutcomeUnknownAt');
  assert.equal(rt.store.isWakeSuspended(rt.ws.id), true, 'wakes stay suspended after suspended turn');

  // Only confirmed idle clears back to idle without setting lastOutcomeUnknown; running → starting also marks unknown.
  rt.service.acknowledgeUnknownOutcomeByPerson(rt.ws.id, rt.ws.orchestratorAgentId);
  sync.onSessionsChanged([fakeInfo]);
  assert.equal(rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId).status, 'running');
  sync.onSessionsChanged([{ ...fakeInfo, status: 'starting' }]);
  assert.equal(rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId).lastOutcomeUnknown, true, 'running → starting marks unknown');
  assert.equal(rt.store.isWakeSuspended(rt.ws.id), true);

  rt.service.acknowledgeUnknownOutcomeByPerson(rt.ws.id, rt.ws.orchestratorAgentId);
  sync.onSessionsChanged([fakeInfo]);
  assert.equal(rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId).status, 'running');
  sync.onSessionsChanged([{ ...fakeInfo, status: 'idle' }]);
  const afterIdle = rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId);
  assert.equal(afterIdle.status, 'idle');
  assert.equal(afterIdle.lastOutcomeUnknown, false);
});

test('N-2: shutdownWorkstreamRuntime always flushes and closes store in finally; verifier drain cancels queued items and enforces total timeout', async (t) => {
  const order = [];
  const warnings = [];
  await shutdownWorkstreamRuntime({
    service: { close: async () => { order.push('service.close'); throw new Error('stop_unconfirmed boom'); } },
    http: { close: async () => { order.push('http.close'); } },
    store: { flushDurable: async () => { order.push('store.flushDurable'); }, close: () => { order.push('store.close'); } },
    warn: (msg, err) => warnings.push({ msg, err }),
  });
  assert.deepEqual(order, ['service.close', 'http.close', 'store.flushDurable', 'store.close']);
  assert.equal(warnings.length, 1);

  // Verifier drain: queued items are cancelled and a slow running verification respects the explicit total timeout.
  const root = tmpDir(t);
  const repo = makeRepo(root, { 'slow.js': 'setTimeout(() => {}, 60_000);\n' });
  const outbox = join(root, 'verify-outbox.json');
  const verifier = new WorkstreamAgentVerifier({
    getVerificationConfig: () => ({
      policy: 'required',
      commands: [{ name: 'slow', command: `"${process.execPath}" slow.js`, timeoutMs: 30_000, required: true }],
      copyIgnored: [],
    }),
    outboxFile: () => outbox,
  });
  t.after(() => verifier.dispose());
  const ws = { id: 'ws_drain01', repos: [{ repoId: 'repo_app', label: 'app', rootPath: repo, defaultBranch: 'main', hostId: 'local', addedAt: '' }] };
  const agent = (id, handle) => ({ id, handle, workspaceMode: 'worktree', worktreePath: repo, repoId: 'repo_app', taskId: null });
  const first = await verifier.verifyAgent(ws, agent('wsa_1', 'a1'));
  // Distinct snapshot so the second verification queues behind the running one instead of deduping.
  writeFileSync(join(repo, 'queued-change.txt'), 'second snapshot\n');
  const second = await verifier.verifyAgent(ws, agent('wsa_2', 'a2'));
  assert.notEqual(first.verificationId, second.verificationId);
  await waitFor(() => verifier.latestFor('wsa_1')?.status === 'running', { timeoutMs: 10_000, label: 'first verification started' });
  const started = Date.now();
  const result = await verifier.drainAndDispose(180);
  const elapsed = Date.now() - started;
  assert.equal(result.timedOut, true);
  assert.equal(result.cancelledQueued, 1, 'second queued verification is cancelled instead of stalling exit');
  assert.ok(elapsed < 3_000, `drain exceeded total timeout guard (${elapsed} ms)`);
  assert.equal(verifier.latestFor('wsa_2')?.status, 'interrupted');
});

test('N-3: stop_unconfirmed explains manual check or restart and never promises automatic retry', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  let releaseExit;
  let stuckDriver;
  class UnclosableDriver extends FakeTaskDriver {
    constructor(spec, behavior, registry) {
      super(spec, behavior, registry);
      this.processExited = false;
      this.exitConfirmed = new Promise((resolve) => { releaseExit = resolve; });
      stuckDriver = this;
    }
    async close() {
      // Resolves without OS exit confirmation while testing stop_unconfirmed.
    }
    async cleanupNow() {
      this.processExited = true;
      releaseExit?.();
      await super.close();
    }
  }
  const rt = await makeRuntime(t, {
    root, repo,
    extra: { launchDriver: (spec) => new UnclosableDriver(spec, async () => 'done', []) },
  });
  t.after(async () => {
    await stuckDriver?.cleanupNow();
  });
  const { service, store, ws } = rt;
  const user = service.personCaller(ws.id);
  await service.spawnAgent(user, { handle: 'stuck', cli: 'codex', readOnly: true, brief: 'hi' });
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'stuck')?.turnCount === 1, { label: 'turn ended' });
  await assert.rejects(
    service.archiveAgent(user, { sessionId: 'stuck', keepWorkspace: true }),
    (error) => {
      assert.equal(error.data?.reason, 'stop_unconfirmed');
      assert.doesNotMatch(error.message, /自动重试/);
      assert.doesNotMatch(error.message, /重启应用/);
      assert.match(error.message, /人工确认/);
      return true;
    },
  );
  // Also verify close() error copy does not claim automatic retry or equate app restart with OS exit proof (P2-02).
  await assert.rejects(
    service.runner.close(),
    (error) => {
      assert.equal(error.data?.reason, 'stop_unconfirmed');
      assert.doesNotMatch(error.message, /自动重试/);
      assert.doesNotMatch(error.message, /重启应用/);
      assert.match(error.message, /人工确认/);
      return true;
    },
  );
  await stuckDriver.cleanupNow();
});

test('N-5(1): legacy agent-sessions:* and swarm:* IPC enforce read-only write gates while keeping reads open', async (t) => {
  const handlers = new Map();
  const original = electron.ipcMain.handle;
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  t.after(() => { electron.ipcMain.handle = original; });
  const win = { isDestroyed: () => false, webContents: { id: 7, isDestroyed: () => false, send: () => {} } };
  const ctx = { liveWindow: () => win, getCurrentCwd: () => cwd };
  const invoke = (ch, payload) => handlers.get(ch)({ sender: { id: 7 } }, payload);

  const { manager } = mockManager(t);
  const existing = await manager.create({ cwd, policy: 'workspace-write', workstreamId: 'ws_ro01', sessionRole: 'orchestrator' });
  const sessionGate = registerAgentSessionsIpc(ctx, manager, {
    assertWritable: (sid) => {
      if (sid === null || sid === existing.id) throw new Error('只读 Workstream 禁止写入');
    },
  });
  t.after(() => sessionGate.dispose());

  const listRes = await invoke('agent-sessions:list', {});
  assert.equal(listRes.ok, true);
  assert.equal(listRes.sessions.length, 1);
  for (const [ch, payload] of [
    ['agent-sessions:create', { cwd, policy: 'workspace-write' }],
    ['agent-sessions:send', { id: existing.id, text: 'hello' }],
    ['agent-sessions:enqueue', { id: existing.id, text: 'queued' }],
    ['agent-sessions:rename', { id: existing.id, title: 'nope' }],
    ['agent-sessions:interrupt', { id: existing.id }],
    ['agent-sessions:close', { id: existing.id }],
  ]) {
    const res = await invoke(ch, payload);
    assert.equal(res.ok, false, `${ch} should be refused`);
    assert.match(res.error, /只读 Workstream/);
  }

  let swarmWrites = 0;
  const fakeSwarmService = {
    store: {
      listSessions: () => [],
      getSession: () => undefined,
      getMember: () => undefined,
      listMembers: () => [],
      listPosts: () => [],
      listVerifications: () => [],
      isReadOnly: () => false,
    },
    approvePlan: () => { swarmWrites += 1; },
    postMessage: () => { swarmWrites += 1; return { seq: 1, woke: [] }; },
    killMember: async () => { swarmWrites += 1; },
    landing: {
      sync: async () => { swarmWrites += 1; return {}; },
      land: async () => { swarmWrites += 1; return {}; },
      verify: async () => { swarmWrites += 1; return { id: 'v' }; },
      confirmPublish: async () => { swarmWrites += 1; return {}; },
    },
  };
  const swarmGate = registerSwarmIpc(ctx, {
    service: fakeSwarmService,
    start: async () => { swarmWrites += 1; return { swarmId: 'sw_ro1' }; },
    unbind: async () => { swarmWrites += 1; },
    onMemberTimeline: () => () => {},
    onChanged: () => () => {},
    assertSwarmWritable: (id) => { if (id === 'sw_ro1') throw new Error('只读 Swarm 禁止写入'); },
    assertSessionWritable: (id) => { if (id === existing.id) throw new Error('只读会话禁止写入'); },
  });
  t.after(() => swarmGate.dispose());

  assert.equal((await invoke('swarm:list', {})).ok, true);
  for (const [ch, payload] of [
    ['swarm:start', { sessionId: existing.id, mode: 'swarm', objective: 'x' }],
    ['swarm:unbind', { sessionId: existing.id }],
    ['swarm:approve-plan', { swarmId: 'sw_ro1', proposedAt: '2026-12-06T00:00:00.000Z' }],
    ['swarm:post', { swarmId: 'sw_ro1', text: 'hi' }],
    ['swarm:member-action', { swarmId: 'sw_ro1', name: 'dev', action: 'sync' }],
    ['swarm:verify', { swarmId: 'sw_ro1', scope: 'integration' }],
    ['swarm:confirm-publish', { swarmId: 'sw_ro1', headCommit: '1234567' }],
  ]) {
    const res = await invoke(ch, payload);
    assert.equal(res.ok, false, `${ch} should be refused`);
    assert.match(res.error, /只读/);
  }
  assert.equal(swarmWrites, 0, 'no Swarm mutation reached the service');
});

test('N-5(2): main session file selection preserves sessions across on → off → on roundtrips without touching legacy file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-session-roundtrip-'));
  t.after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    rmSync(dir, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  });
  const legacy = join(dir, 'agent-sessions.json');
  const own = join(dir, 'workstreams', 'agent-sessions.json');
  const legacyBody = JSON.stringify({
    version: 1,
    sessions: [{
      id: 'agent-session-00000000-0000-4000-8000-000000000009', provider: 'codex', title: 'legacy chat', cwd, model: null, effort: null,
      policy: 'workspace-write', network: false, orchestration: false, providerSessionId: 'thread-legacy', createdAt: 1,
      timeline: { header: { workerHandle: 'x', providerSessionId: 'thread-legacy', cliId: 'codex', model: null, readOnly: false, alive: false, seq: 0 }, turns: [] },
    }],
  });
  writeFileSync(legacy, legacyBody);

  // Off before migration: reads legacy directly.
  assert.deepEqual(
    resolveAgentSessionStorageFiles({ userDataDir: dir, workstreamsEnabled: false }),
    { storageFile: legacy, ensureWorkstreamsDir: false },
  );

  // Step 1: ON — imports legacy read-only, writes new session into workstreams/agent-sessions.json.
  const on1 = resolveAgentSessionStorageFiles({ userDataDir: dir, workstreamsEnabled: true });
  assert.deepEqual(on1, { storageFile: own, legacyStorageFile: legacy, ensureWorkstreamsDir: true });
  mkdirSync(join(dir, 'workstreams'), { recursive: true });
  const { manager: m1 } = mockManager(t, {
    storageFile: () => on1.storageFile, legacyStorageFile: () => on1.legacyStorageFile,
    workstreamsEnabled: () => true, defaultWorkstreamId: () => 'ws_rt01',
  });
  const sOn = await m1.create({ cwd, policy: 'workspace-write' });
  assert.equal((await m1.send(sOn.id, { text: 'created while on' })).status, 'accepted');
  await waitFor(() => existsSync(own) && readFileSync(own, 'utf8').includes(sOn.id), { label: 'workstream sessions saved' });
  await m1.dispose();

  // Step 2: OFF — workstreams/agent-sessions.json exists, so storage stays there and keeps sOn + adds sOff.
  const off2 = resolveAgentSessionStorageFiles({ userDataDir: dir, workstreamsEnabled: false });
  assert.deepEqual(off2, { storageFile: own, ensureWorkstreamsDir: true });
  const { manager: m2 } = mockManager(t, { storageFile: () => off2.storageFile, workstreamsEnabled: () => false });
  assert.ok(m2.list().some((s) => s.id === sOn.id), 'sessions created while ON remain visible when OFF');
  const sOff = await m2.create({ cwd, policy: 'workspace-write' });
  assert.equal((await m2.send(sOff.id, { text: 'created while off' })).status, 'accepted');
  await waitFor(() => readFileSync(own, 'utf8').includes(sOff.id), { label: 'off session saved' });
  await m2.dispose();

  // Step 3: ON again — both sOn, sOff and imported legacy chat survive, legacy file untouched.
  const on3 = resolveAgentSessionStorageFiles({ userDataDir: dir, workstreamsEnabled: true });
  assert.deepEqual(on3, { storageFile: own, legacyStorageFile: legacy, ensureWorkstreamsDir: true });
  const { manager: m3 } = mockManager(t, {
    storageFile: () => on3.storageFile, legacyStorageFile: () => on3.legacyStorageFile,
    workstreamsEnabled: () => true, defaultWorkstreamId: () => 'ws_rt01',
  });
  assert.ok(m3.list().some((s) => s.providerSessionId === 'thread-legacy'));
  assert.ok(m3.list().some((s) => s.id === sOn.id));
  assert.ok(m3.list().some((s) => s.id === sOff.id));
  assert.equal(readFileSync(legacy, 'utf8'), legacyBody, 'legacy agent-sessions.json stays byte-for-byte intact');
});

test('N-5(4): measureOutcome rejects with outcome_unmeasurable when an untracked path vanishes (ENOENT)', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root, { 'base.txt': 'ok\n' });
  writeFileSync(join(repo, 'ephemeral.tmp'), 'gone mid-check');
  const store = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  store.load();
  t.after(() => store.close());
  const runner = new WorkstreamAgentRunner({
    store,
    issueCredentials: () => ({ url: '', token: '' }),
    revokeCredentials: () => {},
    lstat: (target) => {
      if (String(target).endsWith('ephemeral.tmp')) {
        throw Object.assign(new Error('ENOENT: vanished'), { code: 'ENOENT' });
      }
      throw new Error(`unexpected lstat target ${String(target)}`);
    },
  });
  t.after(() => runner.close());
  await assert.rejects(
    runner.measureOutcome({
      id: 'wsa_vanish', handle: 'vanish', worktreePath: repo, cwd: repo, workspaceMode: 'worktree',
      repoId: 'repo_app', lastTurnText: null, lastError: null,
    }),
    (error) => {
      assert.equal(error.code, 'operation_rejected');
      assert.equal(error.data?.reason, 'outcome_unmeasurable');
      assert.match(error.message, /ephemeral\.tmp.*在测量中消失/);
      return true;
    },
  );
});

test('P1-07: real provider onTurnCompleted failure keeps status failed (not idle), marks Orchestrator lastOutcomeUnknown, suppresses idle wakes, and allows person recovery', async (t) => {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root) });
  let nextStopReason = 'failed';
  let nextError = 'provider 503 overloaded';
  let idleSignals = 0;
  let driverEvents = null;
  let turnSeq = 0;
  const fakeDriver = {
    provider: 'codex',
    capabilities: { resume: true, steer: false, orchestration: true, network: false, policies: ['read-only', 'workspace-write', 'full-auto'] },
    alive: true,
    busy: false,
    closing: false,
    sessionId: 'thread-p107',
    async open() { return 'thread-p107'; },
    async startTurn({ turnKey }) {
      this.busy = true;
      turnSeq += 1;
      const sr = nextStopReason;
      const err = nextError;
      setImmediate(() => {
        this.busy = false;
        driverEvents.onTurnCompleted(turnKey, {
          turnId: `t-${turnSeq}`, stopReason: sr, finalText: '', diff: null, usage: null, error: err,
        });
      });
      return { status: 'accepted' };
    },
    async interrupt() { return true; },
    async close() { this.alive = false; this.closing = true; },
    redactText: (text) => text,
  };
  const manager = new AgentSessionManager({
    launch: (_sid, _cwd, events) => { driverEvents = events; return fakeDriver; },
    workstreamsEnabled: () => true,
    workstreamInstructions: () => 'orchestrator rules',
    onSessionIdle: () => { idleSignals += 1; },
  });
  t.after(() => manager.dispose());
  const session = await manager.create({ cwd, policy: 'workspace-write', workstreamId: rt.ws.id, sessionRole: 'orchestrator' });
  rt.service.restoreOrchestratorSession(rt.ws.id, session.id);
  const sync = new WorkstreamSessionSync(rt.service, (id) => manager.activeTurnOrigin(id));
  const off = manager.onSessionsChanged((sessions) => sync.onSessionsChanged(sessions));
  t.after(off);

  const idleBefore = idleSignals;
  assert.equal((await manager.send(session.id, { text: 'trigger provider failure' })).status, 'accepted');
  await waitFor(() => manager.list().find((s) => s.id === session.id)?.status === 'failed', { label: 'session failed on provider error' });

  const failedSession = manager.list().find((s) => s.id === session.id);
  assert.equal(failedSession.status, 'failed', 'P1-07: non-completed turn failure must not fold back to idle');
  assert.equal(failedSession.lastTurnStatus, 'failed');
  assert.equal(idleSignals, idleBefore, 'P1-07: failed turn must never emit onSessionIdle');

  const orch = rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId);
  assert.equal(orch.lastOutcomeUnknown, true, 'WorkstreamSessionSync marks Orchestrator outcome unknown');
  assert.ok(orch.lastOutcomeUnknownAt);
  assert.equal(rt.store.isWakeSuspended(rt.ws.id), true);

  // Person sends a recovery message on the STILL-ALIVE driver -> accepted, clears lastOutcomeUnknown, completes cleanly.
  nextStopReason = 'completed';
  nextError = null;
  const recovery = await manager.send(session.id, { text: 'retry now', submittedAt: Date.now() + 1_000 });
  assert.equal(recovery.status, 'accepted', 'person can recover on a live session after turn failure');
  await waitFor(() => manager.list().find((s) => s.id === session.id)?.status === 'idle', { label: 'recovered session idle' });
  assert.equal(rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId).lastOutcomeUnknown, false);
  assert.equal(rt.store.isWakeSuspended(rt.ws.id), false);
});

test('P2-01: verifier records _verify-* outbox ownership while running (before cleanupWorktree) and rejects verifyAgent after drain starts', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root, { 'slow.js': 'setTimeout(() => {}, 60_000);\n' });
  const outbox = join(root, 'verify-outbox.json');
  const verifier = new WorkstreamAgentVerifier({
    getVerificationConfig: () => ({
      policy: 'required',
      commands: [{ name: 'slow', command: `"${process.execPath}" slow.js`, timeoutMs: 30_000, required: true }],
      copyIgnored: [],
    }),
    outboxFile: () => outbox,
  });
  t.after(() => verifier.dispose());
  const ws = { id: 'ws_p201', repos: [{ repoId: 'repo_app', label: 'app', rootPath: repo, defaultBranch: 'main', hostId: 'local', addedAt: '' }] };
  const agent = { id: 'wsa_1', handle: 'a1', workspaceMode: 'worktree', worktreePath: repo, repoId: 'repo_app', taskId: null };

  await verifier.verifyAgent(ws, agent);
  await waitFor(() => verifier.latestFor('wsa_1')?.status === 'running', { timeoutMs: 10_000, label: 'running' });

  // Ownership MUST already be persisted in the outbox BEFORE cleanupWorktree runs (P2-01)!
  assert.equal(existsSync(outbox), true, 'outbox file created when worktreeName was assigned');
  const persisted = JSON.parse(readFileSync(outbox, 'utf8'));
  assert.equal(persisted.intents.length, 1);
  assert.match(persisted.intents[0].worktreePath, /_verify-/);

  // Dispose abruptly (simulating shutdown hitting between terminal status and cleanupWorktree) -> recover() still cleans it!
  await verifier.drainAndDispose(50);
  const stillLeft = persisted.intents[0].worktreePath;
  const verifier2 = new WorkstreamAgentVerifier({
    getVerificationConfig: () => null,
    outboxFile: () => outbox,
  });
  t.after(() => verifier2.dispose());
  const pending = await verifier2.recover();
  assert.deepEqual(pending, []);
  assert.equal(existsSync(stillLeft), false, 'recover() removed pre-registered _verify-* worktree');
});
