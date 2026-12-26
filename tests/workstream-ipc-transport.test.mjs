// Workstreams W2a: the `workstream:*` IPC (zod schemas, main-window sender check, person identity
// that renderer input can never forge, 120 ms change throttle, 40 ms timeline coalescing) and the
// AgentSessionManager generalization the desktop wiring relies on (Workstream MCP without the lobby,
// onSessionIdle / wakeSession, person-turn signal).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import electron from 'electron';

import { registerWorkstreamIpc, WORKSTREAM_CHANGE_THROTTLE_MS } from '../dist-electron/ipc/workstream.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { WorkstreamAgentModels } from '../dist-electron/workstream/workstream-agent-models.js';
import { delay, git, makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const MAIN_WINDOW_ID = 7;

/** Captures `ipcMain.handle` registrations so the test can invoke channels like the renderer would. */
function captureIpc(t) {
  const handlers = new Map();
  const original = electron.ipcMain.handle;
  const originalRemove = electron.ipcMain.removeHandler;
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  electron.ipcMain.removeHandler = (channel) => handlers.delete(channel);
  t.after(() => {
    electron.ipcMain.handle = original;
    electron.ipcMain.removeHandler = originalRemove;
  });
  const sent = [];
  const win = {
    isDestroyed: () => false,
    webContents: { id: MAIN_WINDOW_ID, isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload, at: Date.now() }) },
  };
  const ctx = { liveWindow: () => win, getCurrentCwd: () => undefined };
  const invoke = (channel, payload, senderId = MAIN_WINDOW_ID) => {
    const handler = handlers.get(`workstream:${channel}`);
    assert.ok(handler, `workstream:${channel} is registered`);
    return handler({ sender: { id: senderId } }, payload);
  };
  return { handlers, sent, ctx, invoke };
}

async function setup(t, { behaviors = {}, host = {}, extra = {} } = {}) {
  const root = tmpDir(t, 'aha-ws-ipc-');
  const repo = makeRepo(root);
  const timelineListeners = new Set();
  const rt = await makeRuntime(t, {
    root, repo, behaviors,
    extra: { onAgentTimelinePatch: (change) => { for (const listener of timelineListeners) listener(change); }, ...extra },
  });
  const ipc = captureIpc(t);
  const orchestratorMessages = [];
  const registration = registerWorkstreamIpc(ipc.ctx, {
    service: rt.service,
    orchestratorSessionId: () => 'agent-session-orch',
    ensureOrchestratorSession: async () => 'agent-session-orch',
    sendToOrchestrator: async (sessionId, input) => {
      orchestratorMessages.push({ sessionId, ...input });
      return { accepted: true, queued: false };
    },
    onAgentTimeline: (listener) => {
      timelineListeners.add(listener);
      return () => timelineListeners.delete(listener);
    },
    resolveRepo: async (path) => ({ rootPath: path, defaultBranch: 'main' }),
    ...host,
  });
  t.after(() => registration.dispose());
  return { ...rt, ...ipc, repo, root, registration, orchestratorMessages };
}

test('delete-blockers is a person-only, read-only preview, including archived remote agents', async t => {
  let state = { status: 'running', received: true };
  let attempt = 'first';
  const remote = { origin: () => 'source', attempt: () => attempt, status: () => state,
    dispatch: async () => 'job', operate: t.mock.fn(), timeline: () => null };
  const { service, store, ws, invoke } = await setup(t, { extra: { remote } });
  const input = { workstreamId: ws.id };
  const preview = () => invoke('delete-blockers', input);
  assert.deepEqual(await preview(), { ok: true, blockers: [] });
  assert.equal((await invoke('delete-blockers', input, 999)).ok, false);
  assert.equal((await invoke('delete-blockers', { ...input, force: true })).ok, false);
  const caller = service.personCaller(ws.id);
  const { agentId } = await service.spawnAgent(caller, { handle: 'away', cli: 'codex', brief: 'inspect', remoteDeviceId: 'B' });
  const check = async pattern => {
    const before = store.getAgent(ws.id, agentId);
    const result = await preview();
    assert.equal(result.blockers.length, 1);
    assert.match(result.blockers[0], /away.*B.*job/);
    assert.match(result.blockers[0], pattern);
    assert.deepEqual(store.getAgent(ws.id, agentId), before);
    assert.equal(remote.operate.mock.callCount(), 0);
  };
  await check(/仍在执行/);
  state = { ...state, stopRequested: true };
  await check(/等待退出/);
  state = { status: 'stopped', received: true, exitConfirmed: true };
  attempt = 'other';
  await check(/无法核实/);
  attempt = 'first';
  service.refreshRemoteAgents();
  await service.archiveAgent(caller, { sessionId: agentId });
  await service.archiveWorkstream(ws.id);
  await check(/待释放/);
  state.undelivered = true;
  await check(/未交付/);
  state = { ...state, undelivered: false, releaseRequested: true };
  await check(/等待释放回执/);
  state.status = 'released';
  assert.deepEqual(await preview(), { ok: true, blockers: [] });
  // A changed state must still be enforced by both deletion paths.
  state.status = 'stopped';
  for (const force of [false, true]) {
    const refused = await invoke('delete', { ...input, force });
    assert.equal(refused.data.reason, 'remote_release_required');
  }
  assert.equal(remote.operate.mock.callCount(), 0);
});

test('workstream:create initializes empty local roots only when enabled and preserves the unborn index', async t => {
  let enabled = false;
  const { invoke, root } = await setup(t, { host: { resolveRepo: undefined, crossDeviceEnabled: () => enabled } });
  const create = path => invoke('create', { title: 'New', goal: '', repoPaths: [path] });
  const plain = join(root, 'plain');
  mkdirSync(plain);
  assert.equal((await create(plain)).ok, false);
  enabled = true;
  assert.equal((await create(plain)).ok, true);
  assert.equal(git(plain, 'ls-tree', 'HEAD'), '');
  const unborn = join(root, 'unborn');
  mkdirSync(unborn);
  git(unborn, 'init', '-q', '-b', 'topic');
  writeFileSync(join(unborn, 'staged'), 'one');
  git(unborn, 'add', 'staged');
  writeFileSync(join(unborn, 'staged'), 'two');
  writeFileSync(join(unborn, 'extra'), 'three');
  const index = git(unborn, 'ls-files', '-s');
  const status = git(unborn, 'status', '--porcelain');
  const child = join(unborn, 'child');
  mkdirSync(child);
  assert.equal((await create(child)).ok, false);
  assert.equal((await create(unborn)).workstream.repos[0].defaultBranch, 'topic');
  assert.equal(git(unborn, 'ls-tree', 'HEAD'), '');
  assert.equal(git(unborn, 'ls-files', '-s'), index);
  assert.equal(git(unborn, 'status', '--porcelain'), status);
  assert.equal((await create(root)).ok, false);
});

test('IPC: only the main window may call, payloads are strict, and the caller is always the person', async (t) => {
  const rt = await setup(t);
  const { invoke, ws, store, service } = rt;
  assert.deepEqual(await invoke('snapshot', {}, 99), { ok: false, error: 'Unauthorized IPC sender' });
  assert.deepEqual(await invoke('snapshot', { workstreamId: 'nope' }), { ok: false, error: 'Invalid IPC payload' });
  // A renderer can never claim another role or caller: unknown keys fail the strict schema.
  service.tasks.createTask(ws.id, { title: 'x' });
  for (const forged of [{ role: 'orchestrator' }, { caller: { role: 'orchestrator' } }, { via: 'chat' }]) {
    assert.deepEqual(await invoke('delete-task', { workstreamId: ws.id, taskId: 'TASK-1', ...forged }), { ok: false, error: 'Invalid IPC payload' });
  }
  const dev = store.insertAgent(ws.id, { role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'codex', cwd: rt.repo, readOnly: true });
  const renamed = await invoke('rename-agent', { workstreamId: ws.id, agentId: dev.id, title: '人起的名字' });
  assert.equal(renamed.ok, true);
  assert.equal(store.getAgent(ws.id, dev.id).renamedByUser, true, 'an IPC rename is the person’s rename');
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();
  await assert.rejects(orch.call('RenameAgent', { sessionId: 'dev', title: 'mine' }), (error) => error.data?.reason === 'renamed_by_user');
  const deleted = await invoke('delete-task', { workstreamId: ws.id, taskId: 'TASK-1' });
  assert.equal(deleted.ok, true);
  assert.ok(store.listBoardEvents(ws.id).some((e) => /TASK-1 已删除/.test(e.summary)));
});

test('IPC: only the person settles a stuck pending managed Git step (reconcile keeps, discard clears)', async (t) => {
  const rt = await setup(t);
  const { invoke, ws, store, service } = rt;
  const dev = store.insertAgent(ws.id, { role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'codex', cwd: rt.repo, readOnly: false });
  const wal = { operationId: 'op-stuck', kind: 'commit', expectedSourceOid: null, expectedTargetOid: null, headOid: 'f'.repeat(40), mergeHeadOid: null, startedAt: new Date().toISOString(), branch: 'main', paths: ['x.txt'] };
  store.updateAgent(ws.id, dev.id, { gitPendingAction: wal });
  assert.deepEqual(await invoke('git-pending-settle', { workstreamId: ws.id, agentId: dev.id, mode: 'discard' }, 99), { ok: false, error: 'Unauthorized IPC sender' });
  assert.deepEqual(await invoke('git-pending-settle', { workstreamId: ws.id, agentId: dev.id, mode: 'drop' }), { ok: false, error: 'Invalid IPC payload' });
  assert.deepEqual(await invoke('git-pending-settle', { workstreamId: ws.id, agentId: dev.id, mode: 'discard', role: 'orchestrator' }), { ok: false, error: 'Invalid IPC payload' });
  const kept = await invoke('git-pending-settle', { workstreamId: ws.id, agentId: dev.id, mode: 'reconcile' });
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.notEqual(kept.result.outcome, 'completed');
  assert.equal(store.getAgent(ws.id, dev.id).gitPendingAction.operationId, 'op-stuck', 'an unproven WAL is never dropped by reconcile');
  const cleared = await invoke('git-pending-settle', { workstreamId: ws.id, agentId: dev.id, mode: 'discard' });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(cleared.result.outcome, 'discarded');
  assert.equal(store.getAgent(ws.id, dev.id).gitPendingAction ?? null, null);
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  assert.ok(!(await orch.tools()).some((name) => /settle/i.test(name)), 'agents never reach the person-only settle');
});

test('IPC: the snapshot carries tasks, unreadable tasks, counters and agents without ever exposing an ackToken', async (t) => {
  const rt = await setup(t);
  const { invoke, ws, store, service, repo } = rt;
  service.tasks.createTask(ws.id, { title: 'active', status: 'in_progress' });
  const agent = store.insertAgent(ws.id, { role: 'task-agent', title: 'fixer', handle: 'fixer', cliId: 'codex', cwd: repo, readOnly: true });
  store.markAgentOutcomeUnknown(ws.id, agent.id, 'crash');
  const inspection = store.recordOutcomeInspection(ws.id, agent.id, { worktreeHead: null, dirtyHash: null, timelineSeq: 0 });
  service.askUser.enqueue(ws.id, { askedByAgentId: ws.orchestratorAgentId, questions: [{ header: '方案', question: 'A 还是 B？', context: '影响实现。', multiSelect: false, options: [{ label: 'A', description: '推荐' }, { label: 'B', description: '备选' }] }] });
  const res = await invoke('snapshot', {});
  assert.equal(res.ok, true);
  const snap = res.snapshot;
  assert.equal(snap.activeWorkstreamId, ws.id);
  assert.deepEqual(snap.tasks.map((task) => task.id), ['TASK-1']);
  assert.deepEqual(snap.unreadableTasks, []);
  assert.equal(snap.summaries[ws.id].inProgress, 1);
  assert.equal(snap.summaries[ws.id].pendingAsks, 1);
  assert.equal(snap.summaries[ws.id].waitingOnYou, 1, 'an unknown outcome waits on the person');
  assert.equal(snap.orchestratorSessionId, 'agent-session-orch');
  const fixer = snap.agents.find((a) => a.id === agent.id);
  assert.equal(fixer.hasOutcomeInspection, true);
  assert.equal(JSON.stringify(res).includes(inspection.ackToken), false, 'the one-time token never reaches the renderer');
  assert.equal('outcomeInspection' in fixer, false);
});

test('IPC: change pushes are throttled to one per Workstream per 120 ms; dispose stops them', async (t) => {
  const rt = await setup(t);
  const { sent, service, ws, registration } = rt;
  service.tasks.createTask(ws.id, { title: 'a' });
  service.tasks.createTask(ws.id, { title: 'b' });
  service.tasks.createTask(ws.id, { title: 'c' });
  await delay(WORKSTREAM_CHANGE_THROTTLE_MS + 80);
  const changes = sent.filter((m) => m.channel === 'workstream:changed');
  assert.equal(changes.length, 1, 'a burst collapses into one push');
  assert.equal(changes[0].payload.workstreamId, ws.id);
  registration.dispose();
  service.tasks.createTask(ws.id, { title: 'd' });
  await delay(WORKSTREAM_CHANGE_THROTTLE_MS + 80);
  assert.equal(sent.filter((m) => m.channel === 'workstream:changed').length, 1, 'nothing is sent after dispose');
});

test('IPC B1: one push per window carries every reason, the Workstream record and its counters', async (t) => {
  const rt = await setup(t);
  const { sent, service, ws, store } = rt;
  service.tasks.updateTask(ws.id, service.tasks.createTask(ws.id, { title: 'a' }).id, { status: 'in_progress' });
  await delay(WORKSTREAM_CHANGE_THROTTLE_MS + 80);
  const [push] = sent.filter((m) => m.channel === 'workstream:changed');
  assert.equal(push.payload.reason, 'board:event', 'the last reason stays for older listeners');
  for (const reason of ['task:created', 'task:updated', 'state', 'board:event']) assert.ok(push.payload.reasons.includes(reason), reason);
  assert.equal(push.payload.workstream.id, ws.id);
  assert.equal(push.payload.workstream.updatedAt, store.getWorkstream(ws.id).updatedAt);
  assert.equal(push.payload.summary.inProgress, 1);
  assert.equal(push.payload.summary.readOnly, false);
  // A deleted Workstream carries no record: the renderer falls back to a full refresh.
  const other = store.createWorkstream({ title: 'Gone', orchestratorCwd: rt.root });
  await delay(WORKSTREAM_CHANGE_THROTTLE_MS + 80);
  sent.length = 0;
  await service.deleteWorkstream(other.id);
  await delay(WORKSTREAM_CHANGE_THROTTLE_MS + 80);
  const gone = sent.filter((m) => m.channel === 'workstream:changed' && m.payload.workstreamId === other.id);
  assert.equal(gone.length, 1);
  assert.ok(gone[0].payload.reasons.includes('workstream:deleted'));
  assert.equal('summary' in gone[0].payload, false);
});

test('IPC: sub-agent timeline patches are coalesced (40 ms) and the timeline is readable', async (t) => {
  const rt = await setup(t, {
    behaviors: {
      streamer: async ({ driver }) => {
        const key = driver.latestTurnKey;
        for (let i = 0; i < 6; i += 1) {
          driver.spec.events.onTimeline(key, { type: 'item', item: { id: 'msg-1', kind: 'message', role: 'assistant', text: `step ${i}`, status: 'running' } });
        }
        return 'streamed';
      },
    },
  });
  const { invoke, service, store, ws, sent } = rt;
  await service.spawnAgent(service.personCaller(ws.id), { handle: 'streamer', cli: 'codex', readOnly: true, brief: 'stream' });
  const agent = () => store.listAgents(ws.id).find((a) => a.handle === 'streamer');
  await waitFor(() => agent()?.turnCount === 1, { label: 'turn done' });
  await delay(80);
  const patches = sent.filter((m) => m.channel === 'workstream:agent-timeline-patch');
  assert.ok(patches.length >= 1, 'patches reach the renderer');
  assert.ok(patches.length < 8, `bursts are merged (${patches.length} pushes)`);
  const res = await invoke('agent-timeline', { workstreamId: ws.id, agentId: agent().id });
  assert.equal(res.ok, true);
  assert.equal(res.timeline.turns.length, 1);
  assert.match(JSON.stringify(res.timeline.turns[0].items), /step 5/);
});

test('IPC: the full transport surface acts as the person (AskUser, permissions, tasks, Orchestrator chat, legacy import, W4 stubs)', async (t) => {
  const results = {};
  const rt = await setup(t, {
    behaviors: { holder: async ({ request, cwd }) => { results.holder = await request({ command: 'npm install left-pad', cwd }); return 'ok'; } },
  });
  const { invoke, service, store, ws, wakes, orchestratorMessages, repo } = rt;
  // AskUser answer → P0 wake; null answers → dismissed.
  const asked = service.askUser.enqueue(ws.id, { askedByAgentId: ws.orchestratorAgentId, questions: [{ header: '语言', question: '中文还是英文？', context: '影响文档。', multiSelect: false, options: [{ label: '中文', description: '推荐' }, { label: 'English', description: '备选' }] }] });
  const answered = await invoke('answer-ask-user', { workstreamId: ws.id, askId: asked.item.id, answers: { 0: { selectedLabels: ['中文'] } } });
  assert.equal(answered.ok, true);
  await waitFor(() => wakes.some((w) => /\[P0\]\[ask-user-answer\].*语言：中文/.test(w)), { timeoutMs: 2_000, label: 'P0 wake' });

  // A paused permission is denied from the UI with the real (workstreamId, agentId, requestId).
  await service.spawnAgent(service.personCaller(ws.id), { handle: 'holder', cli: 'codex', brief: 'install' });
  const [request] = await waitFor(() => (service.listPermissionRequests(ws.id).length ? service.listPermissionRequests(ws.id) : null), { label: 'held request' });
  const wrongAgent = await invoke('respond-permission', { workstreamId: ws.id, agentId: ws.orchestratorAgentId, requestId: request.id, allow: false });
  assert.deepEqual([wrongAgent.ok, wrongAgent.resolved], [true, false], 'a mismatched agent id releases nothing');
  assert.equal((await invoke('respond-permission', { workstreamId: ws.id, agentId: request.agentId, requestId: request.id, allow: false, reason: '不要装依赖' })).resolved, true);
  await waitFor(() => results.holder, { label: 'declined' });
  assert.equal(results.holder.decision, 'decline');

  // Tasks.
  service.tasks.createTask(ws.id, { title: 'ship' });
  const moved = await invoke('update-task-status', { workstreamId: ws.id, taskId: 'TASK-1', status: 'in_review' });
  assert.equal(moved.task.status, 'in_review');

  // A message to the Orchestrator goes to its conversation (the person's own turn), never through MCP.
  const toOrch = await invoke('send-to-agent', { workstreamId: ws.id, agentId: ws.orchestratorAgentId, text: '先做 TASK-1' });
  assert.deepEqual([toOrch.ok, toOrch.accepted], [true, true]);
  assert.deepEqual(orchestratorMessages.map((m) => [m.sessionId, m.text]), [['agent-session-orch', '先做 TASK-1']]);
  assert.equal((await invoke('ensure-orchestrator', { workstreamId: ws.id })).sessionId, 'agent-session-orch');

  // The person acknowledges an unknown outcome in the UI.
  const crashed = store.insertAgent(ws.id, { role: 'task-agent', title: 'c', handle: 'crashed', cliId: 'codex', cwd: repo, readOnly: true });
  store.markAgentOutcomeUnknown(ws.id, crashed.id, 'crash');
  const acked = await invoke('acknowledge-unknown-outcome', { workstreamId: ws.id, agentId: crashed.id });
  assert.equal(acked.agent.lastOutcomeUnknown, false);

  // The retired legacy sidebar-folder import is gone from the IPC surface.
  assert.equal(rt.handlers.has('workstream:import-legacy'), false);

  // No Swarm engine attached / W4 surfaces: clear refusals, not crashes.
  const swarm = await invoke('start-swarm', { workstreamId: ws.id, mode: 'swarm', objective: 'team up' });
  assert.equal(swarm.ok, false);
  // The W4 Automation stubs are gone from the IPC surface entirely.
  assert.equal(rt.handlers.has('workstream:upsert-automation'), false);
  assert.equal(rt.handlers.has('workstream:run-automation'), false);

  // Creating a Workstream binds its repos and makes it active.
  const created = await invoke('create', { title: 'Docs site', goal: 'Rewrite docs', repoPaths: [repo] });
  assert.equal(created.ok, true);
  assert.equal(store.getActiveWorkstreamId(), created.workstream.id);
  assert.equal(created.workstream.repos[0].rootPath.toLowerCase(), repo.toLowerCase());
  // The autonomy picked in the form is the ceiling, limited to what the CLI enforces (Codex has no accept-edits).
  const ceiling = async (permission) => (await invoke('create', { title: 'x', goal: '', repoPaths: [repo], cliId: 'codex', permission })).workstream?.autonomy.memberCeiling;
  assert.deepEqual((await ceiling({ permissionMode: 'full-access', readOnly: false })).permission, { permissionMode: 'full-access', readOnly: false });
  assert.deepEqual((await ceiling({ permissionMode: 'accept-edits', readOnly: false })).permission, { permissionMode: 'ask', readOnly: false });
  assert.equal(await ceiling({ permissionMode: 'root', readOnly: false }), undefined);
  store.setActiveWorkstream(created.workstream.id);
});

// ---------------------------------------------------------------------------------------------
// AgentSessionManager: a Workstream Orchestrator conversation.

test('AgentSessionManager: a Workstream Orchestrator mounts the Workstream MCP (no lobby), wakes through wakeSession, reports idle and person turns', async (t) => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(cwd, '.agent-session-test-'));
  const trace = join(dir, 'rpc.jsonl');
  const launches = [];
  const idle = [];
  const personTurns = [];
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
    workstreamInstructions: (_id, workstreamId) => `[workstream ${workstreamId}]`,
    onSessionIdle: (id) => idle.push(id),
    onPersonTurn: (id) => personTurns.push(id),
  });
  t.after(async () => {
    await manager.dispose();
    rmSync(dir, { force: true, recursive: true });
  });
  const session = await manager.create({ cwd, policy: 'workspace-write', workstreamId: 'ws_abc123', sessionRole: 'orchestrator' });
  assert.deepEqual(
    [launches[0].workstreamId, launches[0].swarmId, launches[0].swarmLobby, launches[0].developerInstructions],
    ['ws_abc123', undefined, undefined, '[workstream ws_abc123]'],
    'the Workstream MCP and instructions, never the Swarm lobby',
  );
  assert.equal(manager.list()[0].workstreamId, 'ws_abc123');
  assert.ok(idle.includes(session.id), 'an idle Orchestrator is reported through onSessionIdle');
  assert.equal(manager.sessionIdle(session.id), true);
  assert.equal(manager.swarmCoordinatorIdle(session.id), false, 'the legacy Swarm check stays Swarm-only');
  assert.equal((await manager.setSwarm(session.id, 'sw_x')).ok, false, 'nested Swarms are hot-bound by the Workstream, not here');

  assert.equal((await manager.wakeSession(session.id, 'WAIT_FOR_INTERRUPT')).status, 'accepted');
  await waitFor(() => manager.list()[0].status === 'running', { label: 'system turn running' });
  assert.equal(manager.activeTurnOrigin(session.id).origin, 'system');
  assert.equal(manager.sessionBusy(session.id), true);
  assert.equal((await manager.wakeSession(session.id, 'again')).status, 'not_accepted', 'a running turn is never interrupted');
  await manager.interrupt(session.id);
  await waitFor(() => manager.list()[0].status === 'idle', { label: 'idle' });
  assert.deepEqual(personTurns, [], 'system wakes are not person turns');

  assert.equal((await manager.send(session.id, { text: 'WAIT_FOR_INTERRUPT' })).status, 'accepted');
  await waitFor(() => manager.list()[0].status === 'running', { label: 'person turn running' });
  assert.equal(manager.activeTurnOrigin(session.id).origin, 'person');
  assert.deepEqual(personTurns, [session.id]);
  await manager.interrupt(session.id);
  await waitFor(() => manager.list()[0].status === 'idle', { label: 'idle again' });

  const plain = await manager.create({ cwd, policy: 'workspace-write' });
  assert.equal(launches.at(-1).swarmLobby, true, 'plain conversations keep the S2.5 lobby');
  assert.equal(manager.sessionIdle(plain.id), false);
});

// ---------------------------------------------------------------------------------------------
// W2b: doc versions, deferred comment dispatch, index persistenceHealth, and real Git task landing.

test('W2b IPC & service: doc version history, dispatch-doc-comment and SQLite history pages', async (t) => {
  const rt = await setup(t);
  const { invoke, ws, wakes } = rt;

  // 1. Doc version history + add-doc-comment(dispatch: false) + explicit dispatch-doc-comment P0 wake.
  const w1 = await invoke('write-doc', { workstreamId: ws.id, path: 'design.md', text: 'first version\n' });
  assert.equal(w1.ok, true);
  const w2 = await invoke('write-doc', { workstreamId: ws.id, path: 'design.md', text: 'second version\n', expectedVersion: 1 });
  assert.equal(w2.ok, true);
  const read = await invoke('read-doc', { workstreamId: ws.id, path: 'design.md' });
  assert.equal(read.ok, true);
  assert.equal(read.text, 'second version\n');
  assert.ok(read.localPath && read.localPath.endsWith('design.md'));
  assert.deepEqual(read.versions, [{ version: 1, text: 'first version\n' }]);

  const wakesBefore = wakes.length;
  const savedComment = await invoke('add-doc-comment', { workstreamId: ws.id, path: 'design.md', body: 'Need diagrams', dispatch: false });
  assert.equal(savedComment.ok, true);
  await delay(50);
  assert.equal(wakes.length, wakesBefore, 'dispatch: false saves comment without waking Orchestrator');

  const dispatched = await invoke('dispatch-doc-comment', { workstreamId: ws.id, path: 'design.md', commentId: savedComment.comment.id });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.dispatched, 1);
  await waitFor(() => wakes.length > wakesBefore, { timeoutMs: 2_000, label: 'P0 doc comment wake' });

  // Named comments only; resolved ones are skipped and the ids that really went out come back.
  const add = async (body) => (await invoke('add-doc-comment', { workstreamId: ws.id, path: 'design.md', body, dispatch: false })).comment.id;
  const [first, second, third] = [await add('Alpha note'), await add('Beta note'), await add('Gamma note')];
  await invoke('resolve-doc-comment', { workstreamId: ws.id, commentId: third });
  const beforeNamed = wakes.length;
  const named = await invoke('dispatch-doc-comment', { workstreamId: ws.id, path: 'design.md', commentIds: [first, second, third] });
  assert.equal(named.ok, true);
  assert.equal(named.dispatched, 2);
  assert.deepEqual([...named.commentIds].sort(), [first, second].sort());
  await waitFor(() => wakes.length > beforeNamed, { timeoutMs: 2_000, label: 'named doc comments wake' });
  assert.match(wakes.at(-1), /Alpha note/);
  assert.match(wakes.at(-1), /Beta note/);
  assert.doesNotMatch(wakes.at(-1), /Gamma note|Need diagrams/);
  assert.equal((await invoke('dispatch-doc-comment', { workstreamId: ws.id, path: 'design.md', commentIds: [third] })).ok, false);
  assert.equal((await invoke('dispatch-doc-comment', { workstreamId: ws.id, path: 'design.md', commentIds: [] })).ok, false);

  const board = await invoke('board-since', { workstreamId: ws.id, limit: 1 });
  assert.equal(board.events.length, 1);
  const older = await invoke('board-since', { workstreamId: ws.id, before: board.cursor, limit: 1 });
  assert.ok(older.events[0].seq < board.cursor);
  assert.equal((await invoke('ask-page', { workstreamId: ws.id, limit: 201 })).ok, false);
  assert.deepEqual((await invoke('ask-page', { workstreamId: ws.id, limit: 10 })).items, []);
});
test('IPC: handoff-agent switches the CLI as the person; payloads are strict and the snapshot lists installed CLIs', async (t) => {
  const rt = await setup(t);
  const { invoke, ws, store, wakes } = rt;
  const snap = await invoke('snapshot', {});
  assert.deepEqual(snap.snapshot.availableClis, ['codex', 'claude', 'grok']);
  const dev = store.insertAgent(ws.id, { role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'codex', model: 'gpt-5-codex', cwd: rt.repo, readOnly: true });
  for (const bad of [
    { workstreamId: ws.id, agentId: dev.id, targetCli: 'claude', acknowledgeUnknownOutcome: 'forged' },
    { workstreamId: ws.id, agentId: dev.id, targetCli: 'Claude Code' },
    { workstreamId: ws.id, agentId: dev.id, targetCli: 'claude', reason: 'x'.repeat(4_001) },
    { workstreamId: ws.id, agentId: dev.id },
  ]) assert.deepEqual(await invoke('handoff-agent', bad), { ok: false, error: 'Invalid IPC payload' });
  const res = await invoke('handoff-agent', { workstreamId: ws.id, agentId: dev.id, targetCli: 'claude', reason: '人决定换 CLI', autoStart: false });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.fromCli, 'codex');
  assert.equal(res.toCli, 'claude');
  assert.equal(res.started, false);
  const after = store.getAgent(ws.id, dev.id);
  assert.equal(after.cliId, 'claude');
  assert.equal(after.model, null);
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.from === 'user' && e.summary.includes('热接力：codex → claude')));
  await waitFor(() => wakes.some((w) => w.includes('[human-takeover]') && w.includes('@dev')), { label: 'orchestrator told' });
  const refused = await invoke('handoff-agent', { workstreamId: ws.id, agentId: dev.id, targetCli: 'opencode' });
  assert.equal(refused.ok, false);
});

test('IPC: pause, resume and change-agent-model are strict, main-window only, and act as the person', async (t) => {
  const storage = { readAgentModels: async () => [], saveAgentModels: async () => {} };
  const rt = await setup(t, { extra: { agentModels: new WorkstreamAgentModels({ storage, global: () => ({}) , models: () => [] }) } });
  const { invoke, ws, store } = rt;
  const dev = store.insertAgent(ws.id, { role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'claude', cwd: rt.repo, readOnly: true });
  const target = { workstreamId: ws.id, agentId: dev.id };
  const invalid = { ok: false, error: 'Invalid IPC payload' };
  for (const channel of ['pause-agent', 'resume-agent']) {
    assert.deepEqual(await invoke(channel, target, 99), { ok: false, error: 'Unauthorized IPC sender' });
    assert.deepEqual(await invoke(channel, { ...target, role: 'orchestrator' }), invalid);
  }
  for (const bad of [{ model: 'opus' }, { model: 1, effort: null }, { model: '', effort: null }, { model: 'opus', effort: null, cliId: 'grok' }]) {
    assert.deepEqual(await invoke('change-agent-model', { ...target, ...bad }), invalid, JSON.stringify(bad));
  }
  assert.equal((await invoke('pause-agent', target)).paused, true);
  const shown = async () => (await invoke('snapshot', { workstreamId: ws.id })).snapshot.agents.find((agent) => agent.id === dev.id);
  assert.equal((await shown()).pausedByPerson, true);
  assert.equal((await invoke('change-agent-model', { ...target, model: '--evil', effort: null })).ok, false);
  const changed = await invoke('change-agent-model', { ...target, model: 'opus', effort: 'high' });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.deepEqual([(await shown()).model, (await shown()).effort, (await shown()).modelPinned], ['opus', 'high', true]);
  assert.equal((await invoke('resume-agent', target)).resumed, true);
  assert.equal((await shown()).pausedByPerson, undefined);
});

test('IPC: Workstream lifecycle channels are strict and act as the person', async (t) => {
  const rt = await setup(t, { host: { closeOrchestratorSession: async () => {} } });
  const { invoke, ws, store, root } = rt;
  for (const channel of ['rename', 'archive', 'restore', 'delete']) assert.ok(rt.handlers.has(`workstream:${channel}`), channel);
  for (const [channel, payload] of [['archive', { workstreamId: ws.id, role: 'orchestrator' }], ['delete', { workstreamId: ws.id, force: 'yes' }], ['rename', { workstreamId: ws.id }]]) {
    assert.deepEqual(await invoke(channel, payload), { ok: false, error: 'Invalid IPC payload' }, channel);
  }
  const other = store.createWorkstream({ title: 'Other', orchestratorCwd: root });
  assert.equal((await invoke('archive', { workstreamId: other.id })).workstream.status, 'archived');
  assert.equal(store.getActiveWorkstreamId(), ws.id, 'archiving an inactive Workstream keeps the active one');
  assert.equal((await invoke('restore', { workstreamId: other.id })).activeWorkstreamId, other.id);
  const deleted = await invoke('delete', { workstreamId: other.id });
  assert.equal(deleted.ok, true);
  assert.equal(store.getWorkstream(other.id), undefined);
  assert.equal(deleted.activeWorkstreamId, ws.id);
});
