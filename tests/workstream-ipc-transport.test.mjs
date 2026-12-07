// Workstreams W2a: the `workstream:*` IPC (zod schemas, main-window sender check, person identity
// that renderer input can never forge, 120 ms change throttle, 40 ms timeline coalescing) and the
// AgentSessionManager generalization the desktop wiring relies on (Workstream MCP without the lobby,
// onSessionIdle / wakeSession, person-turn signal).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import electron from 'electron';

import { registerSwarmIpc } from '../dist-electron/ipc/swarm.js';
import { registerDisabledWorkstreamIpc, registerWorkstreamIpc, WORKSTREAM_CHANGE_THROTTLE_MS } from '../dist-electron/ipc/workstream.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { captureWorkerSnapshotOid } from '../dist-electron/orchestration/worker-git-integration.js';
import { LocalSharedSpaceProvider } from '../dist-electron/workstream/local-shared-space.js';
import { WorkstreamService } from '../dist-electron/workstream/workstream-service.js';
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js';
import { buildWorkstreamSnapshot } from '../dist-electron/workstream/workstream-view.js';
import { delay, makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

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

async function setup(t, { behaviors = {}, host = {} } = {}) {
  const root = tmpDir(t, 'aha-ws-ipc-');
  const repo = makeRepo(root);
  const timelineListeners = new Set();
  const rt = await makeRuntime(t, {
    root, repo, behaviors,
    extra: { onAgentTimelinePatch: (change) => { for (const listener of timelineListeners) listener(change); } },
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

  // Legacy sidebar folders are imported read-only into the built-in 「未分类 Workstream」.
  const uncategorized = store.ensureUncategorizedWorkstream({ orchestratorCwd: repo });
  const imported = await invoke('import-legacy', { directories: [repo, repo, join(rt.root, 'other')] });
  assert.equal(imported.workstreamId, uncategorized.id);
  assert.equal(imported.imported.length, 2);
  assert.equal(imported.skipped.length, 1, 'a folder already bound is skipped');
  assert.equal(store.getWorkstream(uncategorized.id).repos.length, 2);

  // No Swarm engine attached / W4 surfaces: clear refusals, not crashes.
  const swarm = await invoke('start-swarm', { workstreamId: ws.id, mode: 'swarm', objective: 'team up' });
  assert.equal(swarm.ok, false);
  assert.match((await invoke('upsert-automation', { workstreamId: ws.id, automation: {} })).error, /W4/);
  assert.match((await invoke('run-automation', { workstreamId: ws.id, automationId: 'auto_1' })).error, /W4/);

  // Creating a Workstream binds its repos and makes it active.
  const created = await invoke('create', { title: 'Docs site', goal: 'Rewrite docs', repoPaths: [repo] });
  assert.equal(created.ok, true);
  assert.equal(store.getActiveWorkstreamId(), created.workstream.id);
  assert.equal(created.workstream.repos[0].rootPath.toLowerCase(), repo.toLowerCase());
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
    [launches[0].orchestration, launches[0].workstreamId, launches[0].swarmLobby, launches[0].developerInstructions],
    [true, 'ws_abc123', undefined, '[workstream ws_abc123]'],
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

test('W2b IPC & service: doc version history, dispatch-doc-comment, index persistenceHealth, and standalone task confirm-landing (real Git)', async (t) => {
  const rt = await setup(t);
  const { store, service, invoke, ws, wakes } = rt;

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

  // 2. Real Git standalone task landing via confirm-landing (I2/I6: refuses non-local-main, stale headCommit; merges real commits).
  const gitRepo = join(rt.root, 'git-repo');
  const wtPath = join(rt.root, 'git-wt');
  mkdirSync(gitRepo, { recursive: true });
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(gitRepo, ['init', '-b', 'main']);
  git(gitRepo, ['config', 'user.email', 'test@example.com']);
  git(gitRepo, ['config', 'user.name', 'Test User']);
  writeFileSync(join(gitRepo, 'README.md'), 'base\n', 'utf8');
  git(gitRepo, ['add', '.']);
  git(gitRepo, ['commit', '-m', 'init']);
  const baseCommit = git(gitRepo, ['rev-parse', 'HEAD']);
  git(gitRepo, ['worktree', 'add', '-b', 'aha/task-land', wtPath, baseCommit]);
  writeFileSync(join(wtPath, 'feature.txt'), 'shipped via standalone landing gate\n', 'utf8');
  const { snapshotOid } = await captureWorkerSnapshotOid(wtPath);
  assert.ok(snapshotOid, 'captured real worktree snapshot oid');

  const bound = store.bindRepo(ws.id, { rootPath: gitRepo, label: 'git-repo', defaultBranch: 'main' });
  const agent = store.insertAgent(ws.id, {
    role: 'task-agent', title: 'Landing Dev', handle: 'lander', cliId: 'codex',
    repoId: bound.repoId, readOnly: false, workspaceMode: 'worktree',
    cwd: wtPath, worktreePath: wtPath, branch: 'aha/task-land', baseCommit,
  });
  const prOnlyTask = service.tasks.createTask(ws.id, {
    title: 'PR only', repoId: bound.repoId, deliveryTarget: 'pr-only', assigneeAgentId: agent.id,
  });
  const localTask = service.tasks.createTask(ws.id, {
    title: 'Land standalone feature', repoId: bound.repoId, deliveryTarget: 'local-main', assigneeAgentId: agent.id,
  });
  service.tasks.updateTask(ws.id, localTask.id, {
    landingGate: {
      status: 'awaiting_confirmation',
      headCommit: snapshotOid,
      verificationId: null,
      blindReviewRequired: true,
      blindReviewMemberId: null,
      blindReviewStatus: 'passed',
      blindReviewCliId: 'claude',
      blindReviewSingleCli: false,
      blindReviewFindings: [],
      blindReviewSummary: 'LGTM',
      skipBlindReviewReason: null,
      publishSummary: 'Add feature.txt',
      publishedCommit: null,
      publishedAt: null,
    },
  });

  // Refuses pr-only target, drifted headCommit, and I4 lastOutcomeUnknown agents before touching Git.
  const wrongTarget = await invoke('confirm-landing', { workstreamId: ws.id, targetType: 'task', targetId: prOnlyTask.id, headCommit: snapshotOid });
  assert.equal(wrongTarget.ok, false);
  const drifted = await invoke('confirm-landing', { workstreamId: ws.id, targetType: 'task', targetId: localTask.id, headCommit: '0'.repeat(40) });
  assert.equal(drifted.ok, false);

  store.markAgentOutcomeUnknown(ws.id, agent.id, 'crash before landing');
  const blockedByUnknown = await invoke('confirm-landing', { workstreamId: ws.id, targetType: 'task', targetId: localTask.id, headCommit: snapshotOid });
  assert.equal(blockedByUnknown.ok, false, 'I4: must refuse standalone landing while agent outcome is unknown');
  assert.match(blockedByUnknown.error, /结果未知/);
  service.acknowledgeUnknownOutcomeByPerson(ws.id, agent.id);

  // Real Git squash merge into local main!
  const landed = await invoke('confirm-landing', { workstreamId: ws.id, targetType: 'task', targetId: localTask.id, headCommit: snapshotOid });
  assert.equal(landed.ok, true, landed.error);
  assert.equal(landed.gate.status, 'published');
  assert.equal(git(gitRepo, ['rev-parse', 'refs/heads/main']), landed.gate.publishedCommit);
  assert.equal(readFileSync(join(gitRepo, 'feature.txt'), 'utf8'), 'shipped via standalone landing gate\n');
  assert.equal(service.tasks.readTask(ws.id, localTask.id).status, 'done');
  // autoCleanupAfterPublish is on by default: dirty uncommitted worktree is archived as computer-kept (never force-deleted).
  const afterAgent = store.getAgent(ws.id, agent.id);
  assert.equal(afterAgent.archived, 'computer-kept', 'uncommitted standalone worktree stays kept after auto-cleanup');

  // Clean committed worktree AND owned aha/worker/* branch are both removed when autoCleanupAfterPublish is enabled (P2-05).
  const cleanWtPath = join(rt.root, 'git-wt-clean');
  const headNow = git(gitRepo, ['rev-parse', 'refs/heads/main']);
  git(gitRepo, ['worktree', 'add', '-b', 'aha/worker/task-clean', cleanWtPath, headNow]);
  writeFileSync(join(cleanWtPath, 'clean.txt'), 'committed clean worktree\n', 'utf8');
  git(cleanWtPath, ['add', 'clean.txt']);
  git(cleanWtPath, ['commit', '-m', 'clean feature']);
  const cleanSnap = (await captureWorkerSnapshotOid(cleanWtPath)).snapshotOid;
  const cleanAgent = store.insertAgent(ws.id, {
    role: 'task-agent', title: 'Clean Dev', handle: 'cleaner', cliId: 'codex',
    repoId: bound.repoId, readOnly: false, workspaceMode: 'worktree',
    cwd: cleanWtPath, worktreePath: cleanWtPath, branch: 'aha/worker/task-clean', baseCommit: headNow, ownsBranch: true,
  });
  const cleanTask = service.tasks.createTask(ws.id, {
    title: 'Clean standalone feature', repoId: bound.repoId, deliveryTarget: 'local-main', assigneeAgentId: cleanAgent.id,
  });
  service.tasks.updateTask(ws.id, cleanTask.id, {
    landingGate: {
      status: 'awaiting_confirmation', headCommit: cleanSnap, verificationId: null, blindReviewRequired: true,
      blindReviewMemberId: null, blindReviewStatus: 'passed', blindReviewCliId: 'claude', blindReviewSingleCli: false,
      blindReviewFindings: [], blindReviewSummary: 'LGTM', skipBlindReviewReason: null, publishSummary: 'Add clean.txt',
      publishedCommit: null, publishedAt: null,
    },
  });
  const cleanLanded = await invoke('confirm-landing', { workstreamId: ws.id, targetType: 'task', targetId: cleanTask.id, headCommit: cleanSnap });
  assert.equal(cleanLanded.ok, true, cleanLanded.error);
  assert.equal(readFileSync(join(gitRepo, 'clean.txt'), 'utf8'), 'committed clean worktree\n');
  assert.equal(store.getAgent(ws.id, cleanAgent.id).archived, 'computer-deleted', 'clean standalone worktree removed by autoCleanupAfterPublish');
  assert.throws(() => git(gitRepo, ['rev-parse', '--verify', 'refs/heads/aha/worker/task-clean']), 'P2-05: clean owned branch with commits deleted');

  // 3. Index-level persistenceHealth is surfaced by buildWorkstreamSnapshot even when active workstream is ok.
  const roRoot = mkdtempSync(join(tmpdir(), 'aha-ws-index-health-'));
  t.after(() => rmSync(roRoot, { recursive: true, force: true }));
  mkdirSync(join(roRoot, 'workstreams'), { recursive: true });
  writeFileSync(join(roRoot, 'workstreams', 'index.json'), JSON.stringify({
    version: 99,
    activeWorkstreamId: null,
    defaultWorkstreamId: null,
    workstreamIds: [],
  }), 'utf8');
  const roStore = new WorkstreamStore({ rootDir: () => join(roRoot, 'workstreams') });
  roStore.load();
  const roSpace = new LocalSharedSpaceProvider({ workstreamsRoot: () => join(roRoot, 'workstreams'), assertWritable: (id) => roStore.assertWritable(id) });
  const roService = new WorkstreamService({
    store: roStore,
    space: roSpace,
    launchDriver: async () => { throw new Error('unused'); },
  });
  t.after(async () => { await roService.close(); roSpace.close(); roStore.close(); });
  const snap = await buildWorkstreamSnapshot(roService);
  assert.equal(snap.readOnly, true);
  assert.equal(snap.persistenceHealth?.status, 'read_only');
  assert.equal(snap.persistenceHealth?.readOnlyReason, 'newer_snapshot');
});

test('W2b IPC & snapshot: standalone detached-HEAD trigger-verification exposes verifications[] and links task.landingGate.verificationId', async (t) => {
  const root = tmpDir(t, 'aha-ws-standalone-verify-');
  const gitRepo = join(root, 'repo');
  const wtPath = join(root, 'wt-detached');
  mkdirSync(gitRepo, { recursive: true });
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(gitRepo, ['init', '-b', 'main']);
  git(gitRepo, ['config', 'user.email', 'test@example.com']);
  git(gitRepo, ['config', 'user.name', 'Test User']);
  writeFileSync(join(gitRepo, 'README.md'), 'hello\n', 'utf8');
  git(gitRepo, ['add', '.']);
  git(gitRepo, ['commit', '-m', 'init']);
  const baseCommit = git(gitRepo, ['rev-parse', 'HEAD']);
  git(gitRepo, ['worktree', 'add', '--detach', wtPath, baseCommit]);
  writeFileSync(join(wtPath, 'work.txt'), 'detached change\n', 'utf8');
  const { snapshotOid } = await captureWorkerSnapshotOid(wtPath);
  assert.ok(snapshotOid);

  const store = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  store.load();
  const space = new LocalSharedSpaceProvider({
    workstreamsRoot: () => join(root, 'workstreams'),
    assertWritable: (id) => store.assertWritable(id),
  });
  const service = new WorkstreamService({
    store,
    space,
    launchDriver: async () => { throw new Error('unused'); },
    getVerificationConfig: (repoRootPath) =>
      repoRootPath.toLowerCase() === gitRepo.toLowerCase()
        ? {
            policy: 'required',
            commands: [{ name: 'smoke', command: `"${process.execPath}" -e "process.exit(0)"`, required: true, timeoutMs: 30_000 }],
            copyIgnored: [],
          }
        : null,
  });
  t.after(async () => { await service.close(); space.close(); store.close(); });

  const ws = store.createWorkstream({
    title: 'Standalone Verify WS',
    goal: 'Verify detached worktree',
    repos: [{ rootPath: gitRepo, defaultBranch: 'main' }],
  });
  const repoId = ws.repos[0].repoId;
  const task = service.tasks.createTask(ws.id, {
    title: 'Detached task',
    repoId,
    deliveryTarget: 'local-main',
  });
  // Intentionally omit task.assigneeAgentId and branch (detached HEAD) to verify fallback lookup + detached worktree verification.
  const agent = store.insertAgent(ws.id, {
    role: 'task-agent',
    title: 'Detached Worker',
    handle: 'detached',
    cliId: 'codex',
    repoId,
    readOnly: false,
    workspaceMode: 'worktree',
    cwd: wtPath,
    worktreePath: wtPath,
    branch: null,
    baseCommit,
    taskId: task.id,
  });
  service.tasks.updateTask(ws.id, task.id, {
    landingGate: {
      status: 'awaiting_confirmation',
      headCommit: snapshotOid,
      verificationId: null,
      blindReviewRequired: false,
      blindReviewMemberId: null,
      blindReviewStatus: 'skipped',
      blindReviewCliId: null,
      blindReviewSingleCli: false,
      blindReviewFindings: [],
      blindReviewSummary: null,
      skipBlindReviewReason: 'test',
      publishSummary: 'Detached summary',
      publishedCommit: null,
      publishedAt: null,
    },
  });

  const ipc = captureIpc(t);
  const reg = registerWorkstreamIpc(ipc.ctx, {
    service,
    orchestratorSessionId: () => null,
    ensureOrchestratorSession: async () => 'orch-1',
    sendToOrchestrator: async () => ({ accepted: true }),
  });
  t.after(() => reg.dispose());

  const triggered = await ipc.invoke('trigger-verification', {
    workstreamId: ws.id,
    targetType: 'task',
    targetId: task.id,
  });
  assert.equal(triggered.ok, true, triggered.error);
  assert.ok(triggered.verificationId, 'returns verificationId');

  const settled = await service.verifier.waitFor(triggered.verificationId);
  assert.equal(settled?.status, 'passed');

  const snapRes = await ipc.invoke('snapshot', { workstreamId: ws.id });
  assert.equal(snapRes.ok, true);
  assert.ok(
    snapRes.snapshot.verifications.some((v) => v.id === triggered.verificationId && v.dispatchId === agent.id && v.status === 'passed'),
    'Workstream snapshot exposes standalone worker verification record',
  );
  const updatedTask = snapRes.snapshot.tasks.find((tItem) => tItem.id === task.id);
  assert.equal(updatedTask?.landingGate?.verificationId, triggered.verificationId, 'onAgentVerificationSettled links verificationId to task.landingGate');
});

test('W2b review regressions (round 3): standalone I5/I6 landing gate refuses failed/running/missing verification, demotes gate on failure, and binds explicit taskId', async (t) => {
  const root = tmpDir(t, 'aha-ws-standalone-i6-');
  const gitRepo = join(root, 'repo');
  const wtPath = join(root, 'wt-i6');
  mkdirSync(gitRepo, { recursive: true });
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(gitRepo, ['init', '-b', 'main']);
  git(gitRepo, ['config', 'user.email', 'test@example.com']);
  git(gitRepo, ['config', 'user.name', 'Test User']);
  writeFileSync(join(gitRepo, 'README.md'), 'init\n', 'utf8');
  git(gitRepo, ['add', '.']);
  git(gitRepo, ['commit', '-m', 'init']);
  const baseCommit = git(gitRepo, ['rev-parse', 'HEAD']);
  git(gitRepo, ['worktree', 'add', '--detach', wtPath, baseCommit]);
  writeFileSync(join(wtPath, 'feature.txt'), 'change\n', 'utf8');
  const { snapshotOid } = await captureWorkerSnapshotOid(wtPath);

  let shouldFail = true;
  const store = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  store.load();
  const space = new LocalSharedSpaceProvider({
    workstreamsRoot: () => join(root, 'workstreams'),
    assertWritable: (id) => store.assertWritable(id),
  });
  const service = new WorkstreamService({
    store,
    space,
    launchDriver: async () => { throw new Error('unused'); },
    getVerificationConfig: (repoRootPath) =>
      repoRootPath.toLowerCase() === gitRepo.toLowerCase()
        ? {
            policy: 'required',
            commands: [{
              name: 'check',
              command: `"${process.execPath}" -e "process.exit(${shouldFail ? 1 : 0})"`,
              required: true,
              timeoutMs: 30_000,
            }],
            copyIgnored: [],
          }
        : null,
  });
  t.after(async () => { await service.close(); space.close(); store.close(); });

  const ws = store.createWorkstream({
    title: 'I6 Gate WS',
    goal: 'Guard standalone local-main merges',
    repos: [{ rootPath: gitRepo, defaultBranch: 'main' }],
  });
  const repoId = ws.repos[0].repoId;
  const task = service.tasks.createTask(ws.id, { title: 'Standalone I6 task', repoId, deliveryTarget: 'local-main' });
  const otherTask = service.tasks.createTask(ws.id, { title: 'Reassigned task', repoId, deliveryTarget: 'none' });
  // Agent is task.assigneeAgentId, even though agent.taskId moved to otherTask — trigger-verification must still bind TASK-1!
  const agent = store.insertAgent(ws.id, {
    role: 'task-agent', title: 'Worker', handle: 'w1', cliId: 'codex', repoId, readOnly: false,
    workspaceMode: 'worktree', cwd: wtPath, worktreePath: wtPath, branch: null, baseCommit, taskId: otherTask.id,
  });
  service.tasks.updateTask(ws.id, task.id, {
    assigneeAgentId: agent.id,
    landingGate: {
      status: 'awaiting_confirmation', headCommit: snapshotOid, verificationId: null, blindReviewRequired: false,
      blindReviewMemberId: null, blindReviewStatus: 'skipped', blindReviewCliId: null, blindReviewSingleCli: false,
      blindReviewFindings: [], blindReviewSummary: null, skipBlindReviewReason: 'test', publishSummary: 'Ship feature',
      publishedCommit: null, publishedAt: null,
    },
  });

  const ipc = captureIpc(t);
  const reg = registerWorkstreamIpc(ipc.ctx, {
    service,
    orchestratorSessionId: () => null,
    ensureOrchestratorSession: async () => 'orch-1',
    sendToOrchestrator: async () => ({ accepted: true }),
  });
  t.after(() => reg.dispose());

  // 1. Required verification with no passed record must refuse confirm-landing (I6).
  const noVerify = await ipc.invoke('confirm-landing', { workstreamId: ws.id, targetType: 'task', targetId: task.id, headCommit: snapshotOid });
  assert.equal(noVerify.ok, false);
  assert.match(noVerify.error, /宿主验证/);

  // 2. Failed verification binds explicitly to TASK-1 (not otherTask) and demotes awaiting_confirmation -> idle.
  const failTrig = await ipc.invoke('trigger-verification', { workstreamId: ws.id, targetType: 'task', targetId: task.id });
  assert.equal(failTrig.ok, true, failTrig.error);
  const failRec = await service.verifier.waitFor(failTrig.verificationId);
  assert.equal(failRec?.status, 'failed');
  const afterFailTask = service.tasks.readTask(ws.id, task.id);
  assert.equal(afterFailTask?.landingGate?.status, 'idle', 'failed required verification must demote awaiting_confirmation to idle so restart never infers passed');
  assert.equal(afterFailTask?.landingGate?.verificationId, failTrig.verificationId);

  // Even if status were awaiting_confirmation while latest record failed, confirm-landing must refuse.
  service.tasks.updateTask(ws.id, task.id, { landingGate: { ...afterFailTask.landingGate, status: 'awaiting_confirmation' } });
  const failMerge = await ipc.invoke('confirm-landing', { workstreamId: ws.id, targetType: 'task', targetId: task.id, headCommit: snapshotOid });
  assert.equal(failMerge.ok, false);
  assert.match(failMerge.error, /未通过/);

  // 3. Re-run passes, then blind review rejected must still block confirm-landing (I5).
  shouldFail = false;
  const passTrig = await ipc.invoke('trigger-verification', { workstreamId: ws.id, targetType: 'task', targetId: task.id });
  assert.equal(passTrig.ok, true, passTrig.error);
  const passRec = await service.verifier.waitFor(passTrig.verificationId);
  assert.equal(passRec?.status, 'passed');
  const afterPassTask = service.tasks.readTask(ws.id, task.id);
  assert.equal(afterPassTask?.landingGate?.verificationId, passTrig.verificationId);

  service.tasks.updateTask(ws.id, task.id, {
    landingGate: { ...afterPassTask.landingGate, status: 'awaiting_confirmation', blindReviewRequired: true, blindReviewStatus: 'rejected', skipBlindReviewReason: null },
  });
  const blindBlocked = await ipc.invoke('confirm-landing', { workstreamId: ws.id, targetType: 'task', targetId: task.id, headCommit: snapshotOid });
  assert.equal(blindBlocked.ok, false);
  assert.match(blindBlocked.error, /盲审/);

  // 4. Once blind review passes and verification passed, confirm-landing succeeds.
  service.tasks.updateTask(ws.id, task.id, {
    landingGate: { ...afterPassTask.landingGate, status: 'awaiting_confirmation', blindReviewRequired: true, blindReviewStatus: 'passed', skipBlindReviewReason: null },
  });
  const okMerge = await ipc.invoke('confirm-landing', { workstreamId: ws.id, targetType: 'task', targetId: task.id, headCommit: snapshotOid });
  assert.equal(okMerge.ok, true, okMerge.error);
  assert.equal(readFileSync(join(gitRepo, 'feature.txt'), 'utf8'), 'change\n');

  // 5. Computer-deleted agent is rejected cleanly by trigger-verification.
  const delTask = service.tasks.createTask(ws.id, { title: 'Deleted agent task', repoId, deliveryTarget: 'local-main' });
  const delAgent = store.insertAgent(ws.id, {
    role: 'task-agent', title: 'Deleted', handle: 'gone', cliId: 'codex', repoId, readOnly: false,
    workspaceMode: 'worktree', cwd: wtPath, worktreePath: wtPath, branch: null, baseCommit, taskId: delTask.id,
  });
  store.archiveAgent(ws.id, delAgent.id, { keepWorkspace: false, force: true });
  service.tasks.updateTask(ws.id, delTask.id, { assigneeAgentId: delAgent.id });
  const delTrig = await ipc.invoke('trigger-verification', { workstreamId: ws.id, targetType: 'task', targetId: delTask.id });
  assert.equal(delTrig.ok, false);
  assert.match(delTrig.error, /已归档|已删除/);
});

test('P1-05 & P2-07: nested Swarm confirm-landing / swarm:confirm-publish enforce parent task deliveryTarget, and disabled Workstreams answers workstream:snapshot cleanly', async (t) => {
  // 1. P2-07: when workstreamsEnabled === false, registerDisabledWorkstreamIpc handles workstream:snapshot cleanly.
  const disabledIpc = captureIpc(t);
  const disabledReg = registerDisabledWorkstreamIpc(disabledIpc.ctx);
  const disabledRes = await disabledIpc.invoke('snapshot', {});
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledRes.disabled, true);
  assert.equal(disabledIpc.handlers.has('workstream:snapshot'), true);
  disabledReg.dispose();
  assert.equal(disabledIpc.handlers.has('workstream:snapshot'), false, 'dispose removes rollback snapshot handler');

  // 2. P1-05: nested Swarm bound to pr-only parent task is rejected on BOTH workstream:confirm-landing (targetType=swarm & task) AND swarm:confirm-publish!
  const root = tmpDir(t, 'aha-ws-p105-ipc-');
  const repo = makeRepo(root, { 'README.md': '# p105\n' });
  const rt = await makeRuntime(t, { root, repo });
  const swarmStore = new SwarmStore(() => join(root, 'swarm-state.json'));
  const swarm = new SwarmService({
    store: swarmStore,
    endpointUrl: () => 'http://127.0.0.1:0',
    availableClis: () => ['codex'],
    ...rt.service.swarmHooks(),
  });
  rt.service.attachSwarm(swarm);
  t.after(async () => { await swarm.dispose(); });

  const prTask = rt.service.tasks.createTask(rt.ws.id, {
    title: 'PR-only swarm task', repoId: rt.ws.repos[0].repoId, deliveryTarget: 'pr-only', executionMode: 'swarm',
  });
  const started = await rt.service.startTaskSwarm(rt.service.personCaller(rt.ws.id), {
    taskId: prTask.id, objective: 'PR-only feature', mode: 'swarm',
  });
  const head = 'a'.repeat(40);
  swarm.store.runMutation(() => {
    const s = swarm.store.getSession(started.swarmId);
    s.landingGate.status = 'awaiting_confirmation';
    s.landingGate.headCommit = head;
  });

  const ipc = captureIpc(t);
  const wsReg = registerWorkstreamIpc(ipc.ctx, {
    service: rt.service,
    swarm,
    orchestratorSessionId: () => null,
    ensureOrchestratorSession: async () => 'orch-1',
    sendToOrchestrator: async () => ({ accepted: true }),
  });
  const swReg = registerSwarmIpc(ipc.ctx, {
    service: swarm,
    assertSwarmPublishAllowed: (id) => { rt.service.bridge.assertSwarmAllowsLocalMainPublish(id); },
    start: async () => ({ swarmId: started.swarmId }),
    unbind: async () => {},
    onMemberTimeline: () => () => {},
    onChanged: () => () => {},
  });
  t.after(() => { wsReg.dispose(); swReg.dispose(); });

  const viaTask = await ipc.invoke('confirm-landing', {
    workstreamId: rt.ws.id, targetType: 'task', targetId: prTask.id, headCommit: head,
  });
  assert.equal(viaTask.ok, false);
  assert.match(viaTask.error, /local-main/);

  const viaSwarmTarget = await ipc.invoke('confirm-landing', {
    workstreamId: rt.ws.id, targetType: 'swarm', targetId: started.swarmId, headCommit: head,
  });
  assert.equal(viaSwarmTarget.ok, false);
  assert.match(viaSwarmTarget.error, /pr-only|local-main/);

  const viaSwarmIpc = await ipc.handlers.get('swarm:confirm-publish')({ sender: { id: MAIN_WINDOW_ID } }, {
    swarmId: started.swarmId, headCommit: head,
  });
  assert.equal(viaSwarmIpc.ok, false);
  assert.match(viaSwarmIpc.error, /pr-only|local-main/);
});
