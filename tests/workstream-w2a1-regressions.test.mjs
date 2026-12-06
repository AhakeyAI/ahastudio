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

import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { WorkstreamSessionSync } from '../dist-electron/workstream/workstream-session-sync.js';
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js';
import { WorkstreamAgentVerifier } from '../dist-electron/workstream/workstream-verification.js';
import { makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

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
  const queued = await manager.enqueue(session.id, { text: '好的，确认' });
  assert.deepEqual(queued, { ok: true, queued: true });
  const queuedAt = manager.list()[0].queued[0].queuedAt;
  await new Promise((resolve) => setTimeout(resolve, 15));
  const requestAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 15));
  await manager.interrupt(session.id);
  await waitFor(() => manager.list()[0].status === 'idle', { label: 'first turn ended' });
  manager.resumeQueue(session.id);
  await waitFor(() => personTurns.length === 2, { label: 'queued message released' });
  const turn = manager.activeTurnOrigin(session.id);
  if (turn) {
    assert.equal(turn.origin, 'person');
    assert.ok(turn.startedAt <= queuedAt, 'the turn counts from when the person submitted it');
    assert.ok(!(turn.startedAt > requestAt), 'so it can never be "after" a request raised while it waited');
  }
  assert.equal(personTurns[1].submittedAt, queuedAt);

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
