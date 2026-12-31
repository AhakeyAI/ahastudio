// Workstreams W1b: the runtime service, unified wake queue and the Workstream MCP surface over the
// real stdio `agent-mcp-server.cjs` (Workstream plane) (docs/architecture.md).
// Sub-agents are scripted drivers that act only through the MCP server with their own tokens.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import test from 'node:test';

import { canServeAsOrchestrator, buildTaskAgentPreamble, buildWorkstreamOrchestratorInstructions } from '../dist-electron/workstream/workstream-agent-runner.js';
import { WORKSTREAM_TOOL_DEFS } from '../dist-electron/workstream/workstream-tool-defs.js';
import { WORKSTREAM_SWARM_TOOLS, WORKSTREAM_TOOL_NAMES, workstreamToolsForRole } from '../dist-electron/workstream/workstream-permissions.js';
import { insertTestMember, runtimeStore } from './helpers/sqlite-runtime.mjs';
import {
  DEFAULT_WAKE_BATCH_MAX_BYTES,
  formatWorkstreamWake,
  MAX_WAKE_BATCH,
  WORKSTREAM_WAKE_WINDOW_MS,
  WorkstreamWakeQueue,
} from '../dist-electron/workstream/workstream-wake-queue.js';
import { DEFAULT_ORCHESTRATOR_MESSAGE_MAX_BYTES } from '../dist-electron/workstream/workstream-service.js';
import { DEFAULT_SPACE_DOC_READ_MAX_BYTES } from '../dist-electron/workstream/local-shared-space.js';
import { prepareWorkerWorktreePlacement } from '../dist-electron/orchestration/worker-worktree-placement.js';
import {
  delay, FakeTaskDriver, git, makeRepo, makeRuntime, McpToolError, rawCall, startMcp, tmpDir, waitFor,
} from './helpers/workstream-harness.mjs';

const question = (header = '方案') => ({
  header,
  question: `选哪个${header}？`,
  context: '影响后续实现，先做无依赖部分。',
  multiSelect: false,
  options: [{ label: 'A', description: '推荐' }, { label: 'B', description: '备选' }],
});

/** The spawned agent's worktree, once its background preparation has settled. */
async function preparedWorktree(service, store, wsId, spawned) {
  await service.runner.workspacePreparation(spawned.agentId);
  return store.getAgent(wsId, spawned.agentId).worktreePath;
}

function agentByHandle(store, wsId, handle) {
  return store.listAgents(wsId, { includeArchived: true }).find((a) => a.handle === handle);
}

async function rejects(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof McpToolError, `expected a tool error, got ${error}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------

test('capabilities, tool catalog and Orchestrator prompt follow D6 and §5.3.1', async (t) => {
  assert.equal(WORKSTREAM_TOOL_NAMES.length, 29);
  for (const name of ['GitCommit', 'GitPush', 'GitMergePreview', 'GitMerge', 'GitCleanup']) assert.ok(WORKSTREAM_TOOL_NAMES.includes(name), name);
  for (const name of ['sync', 'land', 'verify', 'publish_to_main', 'merge']) assert.equal(WORKSTREAM_TOOL_NAMES.includes(name), false, name);
  assert.equal(WORKSTREAM_TOOL_NAMES.includes('Automation'), false);
  for (const name of ['ReadAgentTranscript', 'WithdrawAskUser', 'RequestAttention', 'ReportObjective']) assert.ok(WORKSTREAM_TOOL_NAMES.includes(name), name);
  assert.equal(canServeAsOrchestrator('codex'), true);
  assert.equal(canServeAsOrchestrator('claude'), true);
  assert.equal(canServeAsOrchestrator('opencode'), true);
  assert.equal(canServeAsOrchestrator('pi'), true);
  for (const cli of ['gemini', 'qwen', '', null]) assert.equal(canServeAsOrchestrator(cli), false, String(cli));

  const root = tmpDir(t);
  const store = await runtimeStore(t, root);
  t.after(() => store.close());
  const ws = store.createWorkstream({ title: 'Prompt', orchestratorCwd: root, autonomy: { autoTeamForComplexTasks: false } });
  const prompt = buildWorkstreamOrchestratorInstructions(ws, { availableClis: ['codex', 'claude'] });
  for (const needle of [
    // Talking with the person.
    /Start with the conclusion.*what was found, how serious it is and what to do next/,
    /Leave out internal names/,
    /nothing new .*end the turn without a message\. Never remind twice/,
    // Handing out work, and to how many.
    /already authorized you to hand work to sub-agents.*before AGENTS\.md rules meant for solo chats/,
    /Hand out by default: every code change/,
    /Never a code change that needs its own worktree/,
    /go back to that agent with SendMessage/,
    /One by default, and related work goes to one agent.*parallel work or for several people, or for unrelated pieces that are each big enough/,
    /what counts as done and how it will be checked, where the result goes/,
    /changes what they get, say what you chose and why/,
    /check how it stands now/,
    // The shared space takes GIFs but no video, and chat links pictures instead of drawing them.
    /ask the agent in its brief for a screenshot \(a short GIF when movement matters; videos cannot be shared\)/,
    /Never wait or poll/,
    /correct what it names and start it again.*take it without asking first and tell the person what changed.*Do not take over the work yourself/,
    /If you need them to describe something.*ask in this conversation instead of on a card.*do not begin work on a guess/,
    /never pass on "done" on an agent's word alone.*Match the effort to the risk/,
    // One rule decides for a Swarm, everywhere it is stated.
    /need to discuss with each other while they work/,
    /Auto-teaming is OFF/,
    // Boundaries the host enforces.
    /always get their own Git worktree \(host-enforced\)/,
    /worktree and Git boundaries are never grantable/,
    /The host never merges into the main checkout, never verifies or reviews for you/,
    /GitMergePreview\(sources\)/,
    /InspectAgentOutcome first, then SendMessage with its ackToken/,
    /Link shared docs and pictures in chat as \[path\]\(document:\/\/path\)/,
  ]) {
    assert.match(prompt, needle);
  }
  assert.match(WORKSTREAM_TOOL_DEFS.StartTaskSwarm.description, /discuss with each other while they work/);
  assert.match(WORKSTREAM_TOOL_DEFS.StartTaskSwarm.inputSchema.properties.mode.description, /swarm \(default\).*teamwork: no work starts until the person approves/);

  // Rare procedures live where they come up, and nothing else keeps them in every prompt.
  const rare = [
    ['ListAgents', /paused_by_person/], ['HandoffAgent', /Interrupt a running agent first/], ['WithdrawAskUser', /Omit askIds to list/],
    ['RequestAttention', /heading-slug/], ['SpaceDoc', /never edit them/], ['ReportObjective', /only the person confirms it/],
    ['AskUser', /an open question belongs in the conversation/], ['InspectAgentOutcome', /only the person can clear your own unknown outcome/],
    ['GitMerge', /SpawnAgent integration=true.*finalize/],
  ];
  for (const [tool, rule] of rare) {
    assert.match(WORKSTREAM_TOOL_DEFS[tool].description, rule, tool);
    assert.doesNotMatch(prompt, rule, `${tool}: not in the prompt as well`);
  }

  // Widget tools are named only while the person has widgets on.
  assert.doesNotMatch(prompt, /WidgetMake/);
  assert.match(buildWorkstreamOrchestratorInstructions(ws, { widgetTools: ['WidgetMake', 'WidgetEdit'] }), /WidgetMake, WidgetEdit\. Each tool's description/);
  assert.doesNotMatch(buildWorkstreamOrchestratorInstructions(ws, { memoryEnabled: false }), /MemoryRemember/);

  // Verify autonomy flag toggles (isolateWritableTasks off, autoTeamForComplexTasks on) keep D7 intact.
  const wsUnisolated = store.createWorkstream({
    title: 'Prompt Unisolated',
    orchestratorCwd: root,
    autonomy: { isolateWritableTasks: false, autoTeamForComplexTasks: true },
  });
  const unisolatedPrompt = buildWorkstreamOrchestratorInstructions(wsUnisolated, { availableClis: ['codex'] });
  assert.match(unisolatedPrompt, /run in the repository directly \(isolation is off for this Workstream\)/);
  assert.doesNotMatch(unisolatedPrompt, /always get their own Git worktree/);
  assert.doesNotMatch(unisolatedPrompt, /Auto-teaming is OFF/);
  assert.match(unisolatedPrompt, /The host never merges into the main checkout, never verifies or reviews for you/);
});

test('E2E star flow over the real MCP server: CreateTask → SpawnAgent → non-blocking AskUser → P0 wake → SpaceDoc → in_review → archive → SendMessage revives', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let drafted;
  const draftWritten = new Promise((resolve) => { drafted = resolve; });
  const rt = await makeRuntime(t, {
    root, repo,
    behaviors: {
      writer: async ({ call, prompt }) => {
        // A revived agent runs in a fresh process, so branch on the message, not the driver's turn count.
        if (!prompt.includes('Windows section')) {
          assert.match(prompt, /You are @writer/);
          await call('SpaceDoc', { action: 'write', path: 'docs/env.md', content: '# Env\n\nNode 22.\n' });
          drafted();
          await gate;
          await call('UpdateTask', { taskId: 'TASK-1', status: 'in_review', appendNotes: 'draft in docs/env.md' });
          await call('SendMessage', { sessionId: 'orchestrator', message: 'TASK-1 ready: docs/env.md v1' });
          return 'drafted';
        }
        assert.doesNotMatch(prompt, /You are @writer/, 'a resumed conversation gets no second preamble');
        const read = await call('SpaceDoc', { action: 'read', path: 'docs/env.md' });
        await call('SpaceDoc', { action: 'edit', path: 'docs/env.md', oldText: 'Node 22.', newText: 'Node 22.\n\n## Windows\n\nUse Git Bash.', baseVersion: read.doc.version });
        await call('SendMessage', { sessionId: 'orchestrator', message: 'added the Windows section' });
        return 'revised';
      },
    },
  });
  const { service, store, ws, wakes, drivers } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  assert.deepEqual((await orch.tools()).sort(), [...WORKSTREAM_TOOL_NAMES].sort());

  const { task } = await orch.call('CreateTask', { title: 'Write setup notes', notes: 'Env setup for new devs.' });
  assert.equal(task.id, 'TASK-1');

  const started = Date.now();
  const spawned = await orch.call('SpawnAgent', { handle: 'writer', cli: 'codex', taskId: 'TASK-1', readOnly: true, brief: 'Draft docs/env.md, then report.' });
  assert.ok(Date.now() - started < 5_000, 'SpawnAgent returns without waiting for the agent');
  assert.equal(spawned.status, 'pending');
  assert.equal(spawned.policy, 'read-only');
  assert.equal(spawned.worktreePath, null, 'a read-only agent gets no worktree');
  await waitFor(() => agentByHandle(store, ws.id, 'writer')?.status === 'running', { label: 'writer running' });
  assert.equal(service.tasks.readTask(ws.id, 'TASK-1').status, 'in_progress');
  assert.equal(service.tasks.readTask(ws.id, 'TASK-1').assigneeAgentId, spawned.agentId);

  // AskUser returns at once while the writer keeps working (I7).
  const asked = await orch.call('AskUser', { questions: [question('文档语言')], taskId: 'TASK-1' });
  assert.equal(asked.status, 'pending');
  assert.equal(asked.pendingCount, 1);
  assert.equal(agentByHandle(store, ws.id, 'writer').status, 'running');
  const askedAt = Date.now();
  service.answerAskUser(ws.id, asked.askId, { 0: { selectedLabels: ['A'] } });
  await waitFor(() => wakes.some((w) => w.includes('人答复了问题')), { timeoutMs: 1_000, label: 'P0 AskUser wake' });
  assert.ok(Date.now() - askedAt < 1_000, 'the AskUser answer is a P0 wake (no aggregation window)');
  assert.match(wakes.at(-1), /\[P0\]\[ask-user-answer\].*文档语言：A/);

  // Shared File Space: optimistic edit, refused stale whole-doc write (kept as a conflict copy), comment.
  // The writer drafts the doc inside its turn; `running` alone does not mean the write has landed.
  await draftWritten;
  const read = await orch.call('SpaceDoc', { action: 'read', path: 'docs/env.md' });
  assert.equal(read.doc.version, 1);
  assert.equal(read.content, '# Env\n\nNode 22.\n');
  const edited = await orch.call('SpaceDoc', { action: 'edit', path: 'docs/env.md', oldText: '# Env', newText: '# Environment', baseVersion: 1 });
  assert.equal(edited.doc.version, 2);
  await assert.rejects(orch.call('SpaceDoc', { action: 'write', path: 'docs/env.md', content: 'stale', expectedVersion: 1 }), (error) => {
    assert.equal(error.code, 'operation_rejected');
    assert.equal(error.data.reason, 'version_conflict');
    assert.equal(error.data.currentVersion, 2);
    assert.match(error.data.conflictCopyPath, /\.conflicts/);
    return true;
  });
  const commentChanges = [];
  const stopWatching = store.onChanged((id, reason, path) => { if (reason === 'doc:comment') commentChanges.push([id, path]); });
  const commented = await orch.call('SpaceDoc', { action: 'comment', path: 'docs/env.md', body: 'Mention Git Bash.', anchorText: 'Environment' });
  assert.equal(commented.comment.author, 'orchestrator');
  stopWatching();
  assert.deepEqual(commentChanges, [[ws.id, 'docs/env.md']], 'an agent comment reaches the open panel at once');

  // The writer finishes: in_review + its report coalesce into one P1 wake.
  const wakesBefore = wakes.length;
  release();
  await waitFor(() => wakes.length > wakesBefore, { timeoutMs: 10_000, label: 'P1 wake' });
  await delay(200);
  assert.equal(wakes.length, wakesBefore + 1, 'in_review and the report arrive in one system turn');
  assert.match(wakes.at(-1), /\[P1\]\[task-in-review\] TASK-1/);
  assert.match(wakes.at(-1), /\[P1\]\[agent-message\] @writer（TASK-1）：TASK-1 ready/);
  const reviewed = (await orch.call('ReadTask', { taskId: 'TASK-1' })).task;
  assert.equal(reviewed.status, 'in_review');
  assert.match(reviewed.notes, /\[@writer .*\] draft in docs\/env\.md/);

  await waitFor(() => agentByHandle(store, ws.id, 'writer').status === 'idle', { label: 'writer idle' });
  const firstDriver = drivers[0];
  const archived = await orch.call('ArchiveAgent', { sessionId: 'writer', keepWorkspace: true });
  assert.equal(archived.archived, 'computer-kept');
  assert.equal(firstDriver.alive, false, 'archiving stops the agent process');
  const revoked = await rawCall(firstDriver.spec.credentials, '_context');
  assert.equal(revoked.status, 401, 'the archived agent token is revoked at once');
  assert.equal(JSON.stringify(revoked.body).includes(firstDriver.spec.credentials.token), false);

  const revived = await orch.call('SendMessage', { sessionId: 'writer', message: 'Please add a Windows section.' });
  assert.equal(revived.revived, true);
  await waitFor(() => wakes.some((w) => w.includes('added the Windows section')), { timeoutMs: 15_000, label: 'revived report' });
  assert.equal(drivers.length, 2, 'the revived agent runs in a fresh process');
  assert.equal(drivers[1].openInput.resumeSessionId, firstDriver.sessionId, 'it resumes the same conversation');
  assert.equal(drivers[1].spec.resumeSessionId, firstDriver.sessionId, 'launch-time resume (Claude --resume) gets the conversation too');
  assert.notEqual(drivers[1].spec.credentials.token, firstDriver.spec.credentials.token);
  assert.equal(agentByHandle(store, ws.id, 'writer').archived, undefined);
  assert.match((await orch.call('SpaceDoc', { action: 'read', path: 'docs/env.md' })).content, /## Windows/);

  const kinds = new Set(store.listBoardEvents(ws.id).map((e) => e.kind));
  for (const kind of ['task-transition', 'agent-message', 'ask-user', 'doc-published']) assert.ok(kinds.has(kind), kind);
});

test('the five roles see only their tools, and every out-of-role call is refused with HTTP 403', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const { service, store, ws } = await makeRuntime(t, { root, repo });
  const user = { ...service.userCredentials(ws.id) };
  const orchCreds = service.orchestratorCredentials(ws.id);
  service.tasks.createTask(ws.id, { title: 'mine' });
  service.tasks.createTask(ws.id, { title: 'other' });
  const insert = (role, handle, extra = {}) => store.insertAgent(ws.id, { role, title: handle, handle, cliId: 'codex', cwd: repo, ...extra });
  const taskAgent = insert('task-agent', 'dev', { taskId: 'TASK-1' });
  const listener = insert('listener', 'watcher', { readOnly: true });
  const member = insertTestMember(store, ws, 'backend');
  const creds = {
    orchestrator: orchCreds,
    user,
    'task-agent': service.issueAgentCredentials(ws.id, taskAgent.id),
    listener: service.issueAgentCredentials(ws.id, listener.id),
    'swarm-member': service.issueAgentCredentials(ws.id, member.id),
  };

  const expected = {
    orchestrator: [...WORKSTREAM_TOOL_NAMES],
    // The person changes Git delivery through IPC, never through agent tools.
    user: WORKSTREAM_TOOL_NAMES.filter((n) => n !== 'AskUser' && n !== 'WithdrawAskUser' && n !== 'RequestAttention' && n !== 'ReportObjective' && !n.startsWith('Git')),
    'task-agent': [
      'ListTasks', 'ReadTask', 'UpdateTask', 'ListAgents', 'ReadAgentTranscript', 'SendMessage', 'AskUser', 'WithdrawAskUser',
      'RequestAttention', 'SpaceDoc', 'GitCommit', 'GitPush',
    ],
    listener: ['CreateTask', 'ListTasks', 'ReadTask', 'UpdateTask', 'ListAgents', 'SendMessage', 'SpaceDoc'],
    'swarm-member': ['SpaceDoc', 'swarm', 'post_message', 'read_board', 'board_wait'],
  };
  for (const [role, names] of Object.entries(expected)) {
    assert.deepEqual([...workstreamToolsForRole(role)].sort(), [...names].sort(), role);
    const mcp = startMcp(creds[role]);
    t.after(() => mcp.close());
    assert.deepEqual((await mcp.tools()).sort(), [...names].sort(), `tools/list for ${role}`);
    const context = await rawCall(creds[role], '_context');
    assert.equal(context.body.result.role, role);
  }

  const expectStatus = async (role, tool, args, status) => {
    const res = await rawCall(creds[role], tool, args);
    assert.equal(res.status, status, `${role} ${tool} ${JSON.stringify(args)} → ${JSON.stringify(res.body)}`);
    if (status === 403) assert.equal(res.body.code, 'permission_denied');
    return res.body;
  };
  // task-agent: own task only, never done, messages only to the Orchestrator.
  await expectStatus('task-agent', 'UpdateTask', { taskId: 'TASK-1', status: 'done' }, 403);
  await expectStatus('task-agent', 'UpdateTask', { taskId: 'TASK-2', notes: 'x' }, 403);
  await expectStatus('task-agent', 'UpdateTask', { taskId: 'TASK-1', assigneeAgentId: null }, 403);
  // A3: priority is a reserved scheduling field in either form.
  await expectStatus('task-agent', 'UpdateTask', { taskId: 'TASK-1', fields: { priority: 'urgent' } }, 403);
  await expectStatus('task-agent', 'UpdateTask', { taskId: 'TASK-1', fields: { note: 'ok' } }, 200);
  await expectStatus('task-agent', 'SendMessage', { sessionId: 'watcher', message: 'hi' }, 403);
  for (const tool of ['SpawnAgent', 'ArchiveAgent', 'InspectAgentOutcome', 'StartTaskSwarm', 'CreateTask', 'DeleteTask', 'RenameAgent']) {
    await expectStatus('task-agent', tool, {}, 403);
  }
  // D7: the host no longer offers verify / publish_to_main at all.
  for (const tool of ['verify', 'publish_to_main']) await expectStatus('task-agent', tool, {}, 404);
  assert.equal((await expectStatus('task-agent', 'UpdateTask', { taskId: 'TASK-1', status: 'in_review' }, 200)).result.task.status, 'in_review');
  // listener: proposals and appends only, read-only space.
  await expectStatus('listener', 'SpaceDoc', { action: 'write', path: 'a.md', content: 'x' }, 403);
  await expectStatus('listener', 'UpdateTask', { taskId: 'TASK-2', status: 'canceled' }, 403);
  await expectStatus('listener', 'UpdateTask', { taskId: 'TASK-2', assigneeAgentId: listener.id }, 403);
  await expectStatus('listener', 'CreateTask', { title: 'alert', assigneeAgentId: taskAgent.id }, 403);
  await expectStatus('listener', 'CreateTask', { title: 'alert', status: 'done' }, 403);
  await expectStatus('listener', 'SendMessage', { sessionId: 'dev', message: 'x' }, 403);
  await expectStatus('listener', 'CreateTask', { title: 'Sentry alert #13', fields: { priority: 'urgent' } }, 403);
  await expectStatus('listener', 'UpdateTask', { taskId: 'TASK-2', fields: { priority: 'high' } }, 403);
  assert.equal((await expectStatus('listener', 'CreateTask', { title: 'Sentry alert #12', fields: { severity: 'high' } }, 200)).result.task.status, 'todo');
  assert.match((await expectStatus('listener', 'UpdateTask', { taskId: 'TASK-2', appendNotes: 'seen again', fields: { repeats: 2 } }, 200)).result.task.notes, /seen again/);
  await expectStatus('listener', 'SpaceDoc', { action: 'list' }, 200);
  // swarm-member: read-only space, no member-management actions.
  await expectStatus('swarm-member', 'SpaceDoc', { action: 'edit', path: 'a.md', oldText: 'a', newText: 'b' }, 403);
  await expectStatus('swarm-member', 'swarm', { action: 'add', name: 'x' }, 403);
  await expectStatus('swarm-member', 'SpaceDoc', { action: 'list' }, 200);
  // The person never asks (or withdraws) its own questions; the retired Automation tool is unknown.
  await expectStatus('user', 'AskUser', { questions: [question()] }, 403);
  await expectStatus('user', 'WithdrawAskUser', {}, 403);
  for (const role of ['orchestrator', 'listener']) await expectStatus(role, 'Automation', { action: 'list' }, 404);
  const noSwarm = await expectStatus('orchestrator', 'swarm', { action: 'status' }, 409);
  assert.equal(noSwarm.code, 'operation_rejected');

  // Through MCP the 403 arrives as a structured tool error.
  const devMcp = startMcp(creds['task-agent']);
  t.after(() => devMcp.close());
  await devMcp.tools();
  await rejects(devMcp.call('UpdateTask', { taskId: 'TASK-1', status: 'done' }), 'permission_denied');

  assert.equal((await rawCall({ ...user, token: 'f'.repeat(64) }, 'ListTasks')).status, 401);
  assert.equal((await rawCall({ ...user, token: '' }, '_context')).status, 401);
});

test('a writable task-agent is confined by agent-runtime/autonomy.ts: hard boundaries are refused and never grantable, the rest pauses only that agent', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const results = {};
  let heldDone;
  const allHeld = new Promise((resolve) => { heldDone = resolve; });
  const rt = await makeRuntime(t, {
    root, repo,
    behaviors: {
      builder: async ({ request, cwd, call }) => {
        results.push = await request({ command: 'git push origin main', cwd });
        results.outside = await request({ method: 'item/fileChange/requestApproval', paths: [join(repo, 'README.md')], cwd });
        results.inside = await request({ method: 'item/fileChange/requestApproval', paths: [join(cwd, 'src.txt')], cwd });
        results.npm = await request({ command: 'npm install left-pad', cwd });
        results.pip = await request({ command: 'pip install requests', cwd });
        heldDone();
        await call('SendMessage', { sessionId: 'orchestrator', message: 'permissions checked' });
        return 'ok';
      },
    },
  });
  const { service, store, ws, personTurn, systemTurn } = rt;
  // The Orchestrator runs at accept-edits: confined edits run unasked, commands wait for the person.
  store.updateWorkstream(ws.id, { autonomy: { memberCeiling: { policy: 'workspace-write', network: false, permission: { permissionMode: 'accept-edits', readOnly: false } } } });
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();

  await orch.call('CreateTask', { title: 'Build it', repoId: ws.primaryRepoId });
  const spawned = await orch.call('SpawnAgent', { handle: 'builder', cli: 'codex', taskId: 'TASK-1', brief: 'build' });
  assert.equal(spawned.policy, 'workspace-write');
  assert.equal(spawned.workspaceMode, 'worktree');
  assert.equal(spawned.workspace, 'preparing', 'SpawnAgent returns before the worktree exists');
  const worktreePath = await preparedWorktree(service, store, ws.id, spawned);
  assert.ok(worktreePath && existsSync(worktreePath));
  assert.ok(worktreePath.includes('.aha-worktrees'), 'the writable agent works in its own worktree (I1)');

  const builder = () => agentByHandle(store, ws.id, 'builder');
  await waitFor(() => builder()?.waitingOn === 'permission', { label: 'builder waiting on permission' });
  assert.equal(results.push.decision, 'decline');
  assert.match(results.push.reason, /host|cannot be granted/);
  assert.equal(results.outside.decision, 'decline');
  assert.equal(results.inside.decision, 'accept');
  const [npm] = service.listPermissionRequests(ws.id);
  assert.match(npm.summary, /npm install left-pad/);
  assert.equal(builder().status, 'running', 'only this agent pauses; the Workstream is not frozen');
  assert.ok((await orch.call('ListAgents')).agents.find((a) => a.handle === 'builder').pendingPermissions.some((p) => p.id === npm.id));

  // Chat grant needs a turn the person started after the request.
  systemTurn();
  await rejects(orch.call('swarm', { action: 'grant', name: 'builder', request: npm.id }), 'operation_rejected');
  rt.turn.value = { origin: 'person', startedAt: Date.parse(npm.at) - 1_000, prompt: 'earlier' };
  await rejects(orch.call('swarm', { action: 'grant', name: 'builder', request: npm.id }), 'operation_rejected');
  await delay(10);
  personTurn('可以装 left-pad');
  assert.match((await orch.call('swarm', { action: 'grant', name: 'builder', request: npm.id })).granted, /npm install/);
  await waitFor(() => results.npm, { label: 'npm settled' });
  assert.equal(results.npm.decision, 'accept');

  // The next held request is approved from the right-side panel (UI path).
  const pip = await waitFor(() => service.listPermissionRequests(ws.id)[0], { label: 'pip request' });
  service.grantAgentPermission(ws.id, pip.agentId, pip.id, { via: 'ui' });
  await allHeld;
  assert.equal(results.pip.decision, 'accept');
  await waitFor(() => builder().waitingOn === null && builder().status === 'idle', { label: 'builder idle' });

  // Hard boundaries are judged before any grant, at every tier.
  const agent = builder();
  const verdict = (facts, a = agent, w = store.getWorkstream(ws.id)) => service.runner.permissionVerdict(w, a, facts);
  const sibling = join(`${repo}.aha-worktrees`, 'someone-else', 'x.txt');
  for (const facts of [
    { toolName: 'edit', paths: [join(repo, 'README.md')], cwd: agent.cwd },
    { toolName: 'edit', paths: [sibling], cwd: agent.cwd },
    { toolName: 'bash', command: 'git commit -am wip', cwd: agent.cwd },
    { toolName: 'bash', command: 'git push --force', cwd: agent.cwd },
    { toolName: 'bash', command: `cat "${join(repo, 'README.md')}"`, cwd: agent.cwd },
    { toolName: 'request_permissions', cwd: agent.cwd },
    { toolName: 'bash', command: 'ls', cwd: repo },
  ]) {
    const v = verdict(facts);
    assert.equal(v.kind, 'decline', JSON.stringify(facts));
    assert.equal(v.hard, true);
  }
  // D7 wording: a refused Git step points at the person's review, never at a host that syncs or lands.
  for (const command of ['git commit -am wip', 'git merge main', 'git push']) {
    const refusal = verdict({ toolName: 'bash', command, cwd: agent.cwd });
    assert.match(refusal.reason, /^"git (commit|merge|push)" is never run by agents/);
    assert.match(refusal.reason, /with the GitCommit tool when it is allowed/);
    assert.doesNotMatch(refusal.reason, /syncs and lands|done by the host/);
  }
  const preamble = buildTaskAgentPreamble(ws, agent, null, 'full-auto');
  assert.match(preamble, /Never run git commit, reset, rebase, checkout, merge, push or stash/);
  assert.match(preamble, /Commit each finished and checked piece of work with the GitCommit tool/);
  assert.match(
    buildTaskAgentPreamble({ ...ws, gitDeliveryConfig: null }, agent, null, 'full-auto'),
    /Leave your changes uncommitted: the person reviews your diff in the right panel's Changes \/ Worktrees tabs/,
  );
  assert.doesNotMatch(preamble, /host owns|host-owned|syncs and lands/i);
  assert.equal(verdict({ toolName: 'edit', paths: [join(agent.cwd, 'a.txt')], cwd: agent.cwd }).kind, 'accept');
  assert.equal(verdict({ toolName: 'bash', command: 'npm test', cwd: agent.cwd }).kind, 'hold');
  // Under a full-auto ceiling worktree commands run unasked, the network stays off unless granted.
  const fullAuto = { ...ws, autonomy: { ...ws.autonomy, memberCeiling: { policy: 'full-auto', network: false } } };
  assert.equal(verdict({ toolName: 'bash', command: 'npm install', cwd: agent.cwd }, agent, fullAuto).kind, 'accept');
  assert.equal(verdict({ toolName: 'web_fetch', cwd: agent.cwd }, agent, fullAuto).kind, 'hold');
  assert.equal(verdict({ toolName: 'bash', command: 'git rebase main', cwd: agent.cwd }, agent, fullAuto).kind, 'decline');
  // policyCap lowers, never raises.
  assert.equal(verdict({ toolName: 'bash', command: 'npm install', cwd: agent.cwd }, { ...agent, policyCap: 'workspace-write' }, fullAuto).kind, 'hold');
  // Person-only requests wait for the person at every tier, autonomous included.
  const personOnly = service.runner.permissionVerdict(fullAuto, agent, { toolName: 'bash', command: 'npm install', cwd: agent.cwd }, 'npm install', true);
  assert.equal(personOnly.kind, 'hold');
  assert.match(personOnly.reason, /only the person/);
  // Neither a same-key cached grant nor autonomy answers for this request or lifts the sandbox.
  const cached = verdict({ toolName: 'bash', command: 'npm run cached-person', cwd: agent.cwd });
  assert.equal(cached.kind, 'hold');
  assert.ok(cached.key);
  service.runner.grants.set(agent.id, new Set([cached.key]));
  const cachedPerson = service.runner.permissionVerdict(fullAuto, agent, { toolName: 'bash', command: 'npm run cached-person', cwd: agent.cwd }, 'npm run cached-person', true);
  assert.equal(cachedPerson.kind, 'hold');
  assert.equal(cachedPerson.key, null, 'person confirmation binds to the held request id, not a grant key');
  assert.equal(service.runner.grants.get(agent.id).has(cached.key), true);
  const bypass = service.runner.permissionVerdict(fullAuto, agent, { toolName: 'bash', command: 'npm run cached-person', cwd: agent.cwd, dangerouslyDisableSandbox: true }, 'npm run cached-person');
  assert.equal(bypass.kind, 'decline');
  assert.equal(bypass.hard, true);
  assert.match(bypass.reason, /outside the sandbox/);
  assert.equal(service.runner.grants.get(agent.id).has(cached.key), true);
  assert.equal(service.runner.permissionVerdict(fullAuto, agent, { toolName: 'bash', command: 'npm run cached-person', cwd: agent.cwd }, 'npm run cached-person').kind, 'accept');
  // An ask ceiling (the migrated legacy default) holds even confined edits; read-only refuses them.
  const withCeiling = (permissionMode, readOnly = false) => ({ ...ws, autonomy: { ...ws.autonomy, memberCeiling: { policy: readOnly ? 'read-only' : 'workspace-write', network: false, permission: { permissionMode, readOnly } } } });
  const insideEdit = { toolName: 'edit', paths: [join(agent.cwd, 'a.txt')], cwd: agent.cwd };
  assert.equal(verdict(insideEdit, agent, withCeiling('ask')).kind, 'hold');
  assert.equal(verdict(insideEdit, agent, withCeiling('own')).kind, 'hold');
  assert.equal(verdict(insideEdit, agent, withCeiling('accept-edits')).kind, 'accept');
  const readOnlyEdit = verdict(insideEdit, agent, withCeiling('full-access', true));
  assert.equal(readOnlyEdit.kind, 'decline');
  assert.equal(readOnlyEdit.hard, true);
  assert.equal(verdict({ toolName: 'bash', command: 'npm install', cwd: agent.cwd }, agent, withCeiling('accept-edits')).kind, 'hold');
  assert.equal(verdict({ toolName: 'bash', command: 'npm install', cwd: agent.cwd }, agent, withCeiling('auto')).kind, 'accept');
});

test('requirePersonTurnConfirmation accepts only a person turn started strictly after a known request time', async (t) => {
  const root = tmpDir(t);
  const { service, turn } = await makeRuntime(t, { root, repo: makeRepo(root) });
  const since = new Date(Date.now() - 50).toISOString();
  const refuse = () => assert.throws(() => service.requirePersonTurnConfirmation('s1', since, '合入主线'), (error) => {
    assert.equal(error.code, 'operation_rejected');
    assert.equal(error.data.reason, 'person_turn_required');
    assert.match(error.message, /需要人的确认/);
    return true;
  });
  turn.value = null;
  refuse();
  turn.value = { origin: 'system', startedAt: Date.now(), prompt: 'wake' };
  refuse();
  turn.value = { origin: 'person', startedAt: Date.parse(since) - 1, prompt: 'older' };
  refuse();
  turn.value = { origin: 'person', startedAt: since, prompt: 'same millisecond' };
  refuse();
  turn.value = { origin: 'person', startedAt: new Date().toISOString(), prompt: '好的，合吧' };
  assert.throws(() => service.requirePersonTurnConfirmation('s1', null, 'x'), /需要人的确认/, 'a missing request time is refused');
  assert.throws(() => service.requirePersonTurnConfirmation('s1', 'not a date', 'x'), /需要人的确认/);
  assert.equal(service.requirePersonTurnConfirmation('s1', since, '合入主线'), '好的，合吧');
  assert.throws(() => service.requirePersonTurnConfirmation(null, since, 'x'), /需要人的确认/);
});

test('wake queue: P0 flushes at once, P1 coalesces in the 2 s window, one wake in flight, unknown_acceptance is never re-sent', async (t) => {
  assert.equal(WORKSTREAM_WAKE_WINDOW_MS, 2_000);
  let suspended = false;
  let busy = false;
  const marked = [];
  const deliveries = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let next = () => Promise.resolve({ status: 'accepted' });
  const queue = new WorkstreamWakeQueue({
    store: {
      isWakeSuspended: () => suspended,
      markAgentOutcomeUnknown: (_ws, id, reason) => { suspended = true; marked.push({ id, reason }); },
      getWorkstream: () => ({ title: 'T', orchestratorAgentId: 'orch' }),
    },
    isBusy: () => busy,
    deliverWake: async (_ws, prompt, events) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      deliveries.push({ prompt, events, at: Date.now() });
      try {
        return await next();
      } finally {
        inFlight -= 1;
      }
    },
  });
  t.after(() => queue.close());

  // P0: immediate.
  const t0 = Date.now();
  queue.enqueue('ws', { priority: 'P0', kind: 'ask-user-answer', text: 'answer' });
  await waitFor(() => deliveries.length === 1, { timeoutMs: 500, label: 'P0' });
  assert.ok(deliveries[0].at - t0 < 200);

  // P1: three events (two sub-agent messages and a Swarm post) become one wake after ~2 s.
  const t1 = Date.now();
  const consumed = [];
  queue.enqueue('ws', { priority: 'P1', kind: 'agent-message', text: '@a: done' });
  queue.enqueue('ws', { priority: 'P1', kind: 'agent-message', text: '@b: blocked' });
  queue.enqueue('ws', { priority: 'P1', kind: 'swarm-post', text: '[Swarm] #3 @backend: @coordinator [done]', dedupeKey: 'swarm:s:3', consume: () => consumed.push(3) });
  assert.equal(queue.enqueue('ws', { priority: 'P1', kind: 'swarm-post', text: 'dup', dedupeKey: 'swarm:s:3' }), false, 'deduped');
  await delay(1_000);
  assert.equal(deliveries.length, 1, 'still aggregating');
  await waitFor(() => deliveries.length === 2, { timeoutMs: 3_000, label: 'P1 batch' });
  assert.ok(deliveries[1].at - t1 >= 1_900, 'P1 waits for the window');
  assert.equal(deliveries[1].events.length, 3);
  assert.match(deliveries[1].prompt, /@a: done[\s\S]*@b: blocked[\s\S]*#3 @backend/);
  assert.deepEqual(consumed, [3]);

  // Single flight: a P0 arriving mid-delivery waits; a busy Orchestrator holds everything until idle.
  let finish;
  next = () => new Promise((resolve) => { finish = () => resolve({ status: 'accepted' }); });
  queue.enqueue('ws', { priority: 'P0', kind: 'doc-comment', text: 'comment 1' });
  await waitFor(() => deliveries.length === 3, { label: 'in flight' });
  queue.enqueue('ws', { priority: 'P0', kind: 'doc-comment', text: 'comment 2' });
  await delay(50);
  assert.equal(deliveries.length, 3, 'no second wake while one is in flight');
  busy = true;
  next = () => Promise.resolve({ status: 'accepted' });
  finish();
  await delay(50);
  assert.equal(deliveries.length, 3, 'busy Orchestrator: still queued');
  assert.equal(queue.pending('ws').length, 1);
  busy = false;
  queue.notifySessionIdle('ws');
  await waitFor(() => deliveries.length === 4, { label: 'idle flush' });
  assert.match(deliveries[3].prompt, /comment 2/);
  assert.equal(maxInFlight, 1);

  // not_accepted keeps the batch (cursor not committed) for the next idle signal.
  const kept = [];
  next = () => Promise.resolve({ status: 'not_accepted', reason: 'session closed' });
  queue.enqueue('ws', { priority: 'P0', kind: 'notice', text: 'retry me', consume: () => kept.push('x') });
  await waitFor(() => deliveries.length === 5, { label: 'not accepted' });
  assert.equal(queue.pending('ws').length, 1);
  assert.deepEqual(kept, []);

  // unknown_acceptance: consumed, Orchestrator flagged, never re-sent, later wakes suspended.
  next = () => Promise.resolve({ status: 'unknown_acceptance', reason: 'timeout after send' });
  queue.notifySessionIdle('ws');
  // The delivery is recorded when the target is called; wait for its outcome to be settled.
  await waitFor(() => deliveries.length === 6 && marked.length === 1, { label: 'unknown' });
  assert.deepEqual(kept, ['x'], 'the cursor is committed so it is never re-sent (I4)');
  assert.equal(queue.pending('ws').length, 0);
  assert.equal(marked.length, 1);
  assert.equal(marked[0].id, 'orch');
  next = () => Promise.resolve({ status: 'accepted' });
  queue.enqueue('ws', { priority: 'P0', kind: 'notice', text: 'after crash' });
  await delay(50);
  assert.equal(deliveries.length, 6, 'suspended while the Orchestrator outcome is unknown');
  assert.equal((await queue.flush('ws')).status, 'suspended');
  suspended = false;
  queue.notifySessionIdle('ws');
  await waitFor(() => deliveries.length === 7, { label: 'resumed' });
  assert.doesNotMatch(deliveries[6].prompt, /retry me/);
  assert.match(deliveries[6].prompt, /after crash/);

  // A throw counts as unknown acceptance.
  next = () => Promise.reject(new Error('socket hang up'));
  queue.enqueue('ws', { priority: 'P0', kind: 'notice', text: 'boom' });
  await waitFor(() => marked.length === 2, { label: 'throw → unknown' });
  queue.close();
  queue.enqueue('ws', { priority: 'P1', kind: 'notice', text: 'after close' });
});

test('service wake integration: an unknown_acceptance wake flags the Orchestrator, suspends wakes, and a person message resumes them', async (t) => {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root) });
  const { service, store, ws, wakes, wakeResult } = rt;
  await store.flushDurable();
  rt.wakeResult.value = { status: 'unknown_acceptance', reason: 'provider timeout' };
  service.answerAskUser(ws.id, service.askUser.enqueue(ws.id, { askedByAgentId: ws.orchestratorAgentId, questions: [question()] }).item.id, { 0: { selectedLabels: ['B'] } });
  await waitFor(() => store.getAgent(ws.id, ws.orchestratorAgentId).lastOutcomeUnknown, { label: 'orchestrator unknown' });
  assert.equal(store.isWakeSuspended(ws.id), true);
  assert.equal(wakes.length, 1);
  wakeResult.value = { status: 'accepted' };
  await service.dispatchDocComment(ws.id, { docPath: 'missing.md', body: 'x' }).catch(() => null);
  await service.space.writeDoc({ workstreamId: ws.id, path: 'plan.md', content: Buffer.from('# plan'), mime: 'text/markdown', actor: 'user' });
  await service.dispatchDocComment(ws.id, { docPath: 'plan.md', body: '请补充风险' });
  await delay(100);
  assert.equal(wakes.length, 1, 'suspended: the comment waits');
  service.notePersonMessage(ws.id);
  assert.equal(store.getAgent(ws.id, ws.orchestratorAgentId).lastOutcomeUnknown, false);
  service.notifySessionIdle(ws.id);
  await waitFor(() => wakes.length === 2, { label: 'resumed wake' });
  assert.match(wakes[1], /\[P0\]\[doc-comment\].*请补充风险/);
  assert.doesNotMatch(wakes[1], /人答复了问题/, 'the unknown batch is never re-sent');
});

test('I4 crash recovery: lastOutcomeUnknown blocks SendMessage (incl. archive revival) with a diff summary until a fresh ackToken matches; the Orchestrator needs a person', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root, { 'app.js': 'module.exports = 1;\n' });
  // Run 1: the fixer is mid-turn (it edited its worktree) when the app "crashes".
  const first = await makeRuntime(t, {
    root, repo,
    behaviors: {
      fixer: async ({ cwd, driver }) => {
        writeFileSync(join(cwd, 'app.js'), 'module.exports = 2;\n');
        driver.hung = true;
        await new Promise(() => {});
      },
    },
  });
  const wsId = first.ws.id;
  const orchCreds1 = first.service.orchestratorCredentials(wsId);
  const orch1 = startMcp(orchCreds1);
  await orch1.tools();
  await orch1.call('CreateTask', { title: 'Fix app' });
  const spawned = await orch1.call('SpawnAgent', { handle: 'fixer', cli: 'codex', taskId: 'TASK-1', brief: 'fix app.js' });
  const worktree = await preparedWorktree(first.service, first.store, wsId, spawned);
  await waitFor(() => existsSync(join(worktree, 'app.js')) && readFileSync(join(worktree, 'app.js'), 'utf8').includes('2'), { label: 'fixer edited' });
  await waitFor(() => agentByHandle(first.store, wsId, 'fixer').status === 'running', { label: 'fixer running' });
  first.store.updateAgent(wsId, first.ws.orchestratorAgentId, { status: 'running' });
  orch1.close();
  await first.close();

  // Run 2: reload from disk.
  const behaviors = {
    fixer: async ({ call, prompt }) => {
      assert.match(prompt, /continue/);
      await call('SendMessage', { sessionId: 'orchestrator', message: 'resumed after the crash check' });
      return 'resumed';
    },
  };
  const second = await makeRuntime(t, { root, workstreamId: wsId, behaviors });
  const { service, store, wakes } = second;
  const fixer = () => agentByHandle(store, wsId, 'fixer');
  assert.equal(fixer().lastOutcomeUnknown, true);
  assert.equal(fixer().status, 'idle');
  assert.equal(store.getAgent(wsId, second.ws.orchestratorAgentId).lastOutcomeUnknown, true);
  assert.equal(store.isWakeSuspended(wsId), true);
  // Archiving keeps the flag; reviving through SendMessage is still refused.
  store.archiveAgent(wsId, fixer().id, { keepWorkspace: true });
  const orch = startMcp(service.orchestratorCredentials(wsId));
  t.after(() => orch.close());
  await orch.tools();
  await assert.rejects(orch.call('SendMessage', { sessionId: 'fixer', message: 'continue' }), (error) => {
    assert.equal(error.code, 'outcome_unknown_requires_ack');
    assert.match(error.data.worktree.statusPorcelain, /app\.js/);
    assert.match(error.data.worktree.diffStat, /app\.js/);
    assert.ok(Array.isArray(error.data.timeline));
    assert.equal(error.data.archived, 'computer-kept');
    return true;
  });
  assert.equal(second.drivers.length, 0, 'nothing was sent');

  // The Orchestrator may not self-certify.
  await rejects(orch.call('InspectAgentOutcome', { sessionId: 'orchestrator' }), 'person_ack_required');

  // Inspect → unobserved change → the token fails and is burned.
  const inspected = await orch.call('InspectAgentOutcome', { sessionId: 'fixer' });
  assert.ok(inspected.ackToken);
  assert.match(inspected.diffStat, /app\.js/);
  assert.ok(inspected.snapshot.worktreeHead && inspected.snapshot.dirtyHash);
  writeFileSync(join(worktree, 'app.js'), 'module.exports = 3;\n');
  await assert.rejects(orch.call('SendMessage', { sessionId: 'fixer', message: 'continue', acknowledgeUnknownOutcome: inspected.ackToken }), (error) => {
    assert.equal(error.code, 'outcome_unknown_requires_ack');
    assert.equal(error.data.reason, 'outcome_changed');
    return true;
  });
  assert.equal(fixer().outcomeInspection, null, 'a failed check burns the token');
  await assert.rejects(orch.call('SendMessage', { sessionId: 'fixer', message: 'continue', acknowledgeUnknownOutcome: inspected.ackToken }), (error) => {
    assert.equal(error.data.reason, 'not_inspected');
    return true;
  });
  // An empty message is refused before the token is spent.
  const again = await orch.call('InspectAgentOutcome', { sessionId: 'fixer' });
  assert.notEqual(again.ackToken, inspected.ackToken);
  await rejects(orch.call('SendMessage', { sessionId: 'fixer', message: '  ', acknowledgeUnknownOutcome: again.ackToken }), 'invalid_argument');
  assert.ok(fixer().outcomeInspection, 'the token survives an argument error');
  const sent = await orch.call('SendMessage', { sessionId: 'fixer', message: 'continue from app.js = 3', acknowledgeUnknownOutcome: again.ackToken });
  assert.equal(sent.acknowledged, true);
  assert.equal(sent.revived, true);
  assert.equal(fixer().lastOutcomeUnknown, false);
  assert.ok(store.listBoardEvents(wsId).some((e) => e.kind === 'agent-outcome' && /outcome_acknowledged/.test(e.summary)));

  // The Orchestrator's own unknown outcome keeps system wakes suspended until the person acts in the UI.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(wakes.length, 0, 'the fixer report waits while the Orchestrator is unknown');
  service.acknowledgeUnknownOutcomeByPerson(wsId, second.ws.orchestratorAgentId);
  assert.equal(store.isWakeSuspended(wsId), false);
  await waitFor(() => wakes.some((w) => w.includes('resumed after the crash check')), { timeoutMs: 10_000, label: 'wake after person ack' });
  assert.equal(git(worktree, 'status', '--porcelain').includes('app.js'), true);
});

// ---------------------------------------------------------------------------------------------
// Review fixes (a0808e1): each test pins one finding.

function userCaller(service, wsId) {
  return service.authenticate(service.userCredentials(wsId).token);
}

test('review: archiving in a fenced runtime is refused before any process stops or worktree is deleted', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const first = await makeRuntime(t, { root, repo, behaviors: { dev: async () => 'done' } });
  const spawned = await first.service.spawnAgent(userCaller(first.service, first.ws.id), { handle: 'dev', cli: 'codex', brief: 'work' });
  const worktree = await preparedWorktree(first.service, first.store, first.ws.id, spawned);
  await waitFor(() => agentByHandle(first.store, first.ws.id, 'dev').turnCount === 1, { label: 'dev turn' });
  await first.close();
  const second = await makeRuntime(t, { root, workstreamId: first.ws.id });
  second.store.close();
  assert.equal(second.store.isWorkstreamReadOnly(first.ws.id), true);
  await assert.rejects(second.service.archiveAgent(userCaller(second.service, first.ws.id), { sessionId: 'dev', keepWorkspace: false }), (error) => error.code === 'state_read_only');
  assert.ok(existsSync(worktree), 'the worktree is untouched');
  await assert.rejects(second.service.sendMessage(userCaller(second.service, first.ws.id), { sessionId: 'dev', message: 'x' }), (error) => error.code === 'state_read_only');
});

test('review: non-ASCII and spaced untracked files change dirtyHash, so a stale ackToken fails', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const { service } = await makeRuntime(t, { root, repo });
  const agent = { id: 'wsa_probe', worktreePath: repo, cwd: repo, lastTurnText: null, lastError: null };
  writeFileSync(join(repo, '中文 文档.md'), 'v1');
  const before = await service.runner.measureOutcome(agent);
  assert.match(before.summary.statusPorcelain, /中文 文档\.md/, 'paths are reported unquoted');
  writeFileSync(join(repo, '中文 文档.md'), 'v2');
  const after = await service.runner.measureOutcome(agent);
  assert.notEqual(after.snapshot.dirtyHash, before.snapshot.dirtyHash);
});

test('review: only a CLI that enforces read-only itself reads in the main checkout', async (t) => {
  const root = tmpDir(t);
  const { service, ws } = await makeRuntime(t, { root, repo: makeRepo(root), availableClis: ['codex', 'claude', 'grok', 'antigravity'] });
  const caller = userCaller(service, ws.id);
  for (const cli of ['grok', 'antigravity']) {
    const spawned = await service.spawnAgent(caller, { handle: `ro-${cli}`, cli, readOnly: true, brief: 'look' });
    assert.deepEqual([spawned.readOnly, spawned.workspaceMode], [false, 'worktree'], 'never in the main checkout');
    await service.runner.workspacePreparation(spawned.agentId);
    await assert.rejects(service.spawnAgent(caller, { handle: `listen-${cli}`, cli, role: 'listener', brief: 'watch' }), /不能强制只读/);
  }
  assert.equal((await service.spawnAgent(caller, { handle: 'ro-claude', cli: 'claude', readOnly: true, brief: 'look' })).policy, 'read-only');
});

test('review: a grant must name the agent the request belongs to', async (t) => {
  const root = tmpDir(t);
  const results = {};
  const holder = (name) => async ({ request, cwd }) => {
    results[name] = await request({ command: `npm install ${name}`, cwd });
    return 'ok';
  };
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), behaviors: { alpha: holder('alpha'), beta: holder('beta') } });
  const { service, ws } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();
  await orch.call('SpawnAgent', { handle: 'alpha', cli: 'codex', brief: 'a' });
  await orch.call('SpawnAgent', { handle: 'beta', cli: 'codex', brief: 'b' });
  const requests = await waitFor(() => (service.listPermissionRequests(ws.id).length === 2 ? service.listPermissionRequests(ws.id) : null), { label: 'two held requests' });
  const betaRequest = requests.find((r) => r.handle === 'beta');
  const alphaRequest = requests.find((r) => r.handle === 'alpha');
  await delay(10);
  rt.personTurn('可以');
  await rejects(orch.call('swarm', { action: 'grant', name: 'alpha', request: betaRequest.id }), 'not_found');
  assert.throws(() => service.grantAgentPermission(ws.id, alphaRequest.agentId, betaRequest.id, { via: 'ui' }), (error) => error.code === 'not_found');
  assert.equal(service.denyAgentPermission(ws.id, alphaRequest.agentId, betaRequest.id), false);
  assert.equal(service.listPermissionRequests(ws.id).length, 2, 'nothing was released');
  await orch.call('swarm', { action: 'grant', name: 'beta', request: betaRequest.id });
  await waitFor(() => results.beta, { label: 'beta released' });
  assert.equal(results.beta.decision, 'accept');
  assert.equal(results.alpha, undefined);
  assert.equal(service.denyAgentPermission(ws.id, alphaRequest.agentId, alphaRequest.id), true);
  await waitFor(() => results.alpha, { label: 'alpha declined' });
  assert.equal(results.alpha.decision, 'decline');
});

class ThrowingDriver extends FakeTaskDriver {
  async startTurn(input) {
    this.sent = [...(this.sent ?? []), input.prompt];
    if (this.sent.length === 1) {
      const error = new Error(this.spec.handle === 'retry' ? 'never sent' : 'socket closed after write');
      if (this.spec.handle === 'retry') error.status = 'not_accepted';
      throw error;
    }
    return super.startTurn(input);
  }
}

test('review: a startTurn throw is unknown_acceptance (never re-sent); only an explicit not_accepted is retried with its preamble', async (t) => {
  const root = tmpDir(t);
  const drivers = [];
  const rt = await makeRuntime(t, {
    root, repo: makeRepo(root),
    extra: { launchDriver: (spec) => new ThrowingDriver(spec, async () => 'ok', drivers) },
  });
  const { service, store, ws } = rt;
  const caller = userCaller(service, ws.id);
  await service.spawnAgent(caller, { handle: 'lost', cli: 'codex', readOnly: true, brief: 'first brief' });
  await waitFor(() => agentByHandle(store, ws.id, 'lost')?.lastOutcomeUnknown, { label: 'unknown outcome' });
  const lost = agentByHandle(store, ws.id, 'lost');
  assert.equal(lost.status, 'idle');
  assert.equal(service.runner.queuedMessages(lost.id), 0, 'the message is consumed, never re-queued');
  await delay(100);
  assert.equal(drivers.find((d) => d.spec.handle === 'lost').sent.length, 1, 'never re-sent');

  await service.spawnAgent(caller, { handle: 'retry', cli: 'codex', readOnly: true, brief: 'second brief' });
  const retry = () => agentByHandle(store, ws.id, 'retry');
  await waitFor(() => retry()?.lastError === 'never sent', { label: 'not accepted' });
  assert.equal(retry().lastOutcomeUnknown, false);
  assert.equal(service.runner.queuedMessages(retry().id), 1, 'kept for a retry');
  await service.sendMessage(caller, { sessionId: 'retry', message: 'nudge' });
  await waitFor(() => retry().turnCount === 1, { label: 'retried turn' });
  const prompts = drivers.find((d) => d.spec.handle === 'retry').sent;
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /You are @retry/, 'the preamble survives a not_accepted first attempt');
  assert.match(prompts[1], /second brief[\s\S]*nudge/);
});

test('review: dormancy follows each Workstream\'s own idleDormancyMs (0 disables it)', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo, autonomy: { idleDormancyMs: 1 } });
  const { service, store } = rt;
  const keep = store.createWorkstream({ title: 'Keep', repos: [{ rootPath: repo, label: 'app' }], autonomy: { idleDormancyMs: 0 } });
  await service.spawnAgent(userCaller(service, rt.ws.id), { handle: 'napper', cli: 'codex', readOnly: true, brief: 'x' });
  await service.spawnAgent(userCaller(service, keep.id), { handle: 'stayer', cli: 'codex', readOnly: true, brief: 'x' });
  const napper = () => agentByHandle(store, rt.ws.id, 'napper');
  const stayer = () => agentByHandle(store, keep.id, 'stayer');
  await waitFor(() => napper()?.turnCount === 1 && stayer()?.turnCount === 1, { label: 'both idle' });
  await delay(20);
  const stopped = await service.runner.stopIdleAgents();
  assert.deepEqual(stopped, [napper().id]);
  assert.equal(service.runner.hasRuntime(stayer().id), true, 'dormancy is off in the other Workstream');
  assert.ok(napper().providerSessionId, 'the conversation is kept for resume');
});

test('review: SendMessage reports acknowledged only when a check actually cleared the flag', async (t) => {
  const root = tmpDir(t);
  const { service, store, ws } = await makeRuntime(t, { root, repo: makeRepo(root) });
  const caller = userCaller(service, ws.id);
  await service.spawnAgent(caller, { handle: 'plain', cli: 'codex', readOnly: true, brief: 'x' });
  await waitFor(() => agentByHandle(store, ws.id, 'plain')?.turnCount === 1, { label: 'idle' });
  const sent = await service.sendMessage(caller, { sessionId: 'plain', message: 'hi', acknowledgeUnknownOutcome: 'bogus-token' });
  assert.equal(sent.acknowledged, false);
});

const placeWorktree = async (input) => {
  const placed = await prepareWorkerWorktreePlacement({ baseCwd: input.repoRootPath, taskId: input.handle, name: input.handle, worktree: true });
  return { cwd: placed.cwd, worktreePath: placed.worktreePath, branch: placed.branch, baseCommit: placed.baseCommit, ownsBranch: placed.ownsBranch };
};
const listedWorktrees = (repo) => git(repo, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length;

test('background worktree: SpawnAgent returns first and no process starts in the repo root until the worktree is recorded', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const rt = await makeRuntime(t, {
    root, repo, behaviors: { dev: async () => 'done', late: async () => 'done' },
    extra: { createWorktree: async (input) => { if (input.handle === 'dev') await gate; return placeWorktree(input); } },
  });
  const { service, store, ws, drivers } = rt;
  const user = userCaller(service, ws.id);
  const spawned = await service.spawnAgent(user, { handle: 'dev', cli: 'codex', brief: 'work' });
  assert.equal(spawned.workspace, 'preparing');
  const pending = store.getAgent(ws.id, spawned.agentId);
  assert.deepEqual([pending.workspaceMode, pending.worktreePath, pending.status], ['worktree', null, 'pending']);
  assert.equal(service.listAgents(user).agents.find((a) => a.handle === 'dev').workspace, 'preparing');
  service.runner.pump(spawned.agentId);
  await delay(100);
  assert.equal(drivers.length, 0, 'nothing runs while the worktree is created');
  await assert.rejects(service.handoffAgent(user, { sessionId: 'dev', targetCli: 'claude' }), /还在创建/);
  release();
  const worktree = await preparedWorktree(service, store, ws.id, spawned);
  await waitFor(() => store.getAgent(ws.id, spawned.agentId).turnCount === 1, { label: 'dev turn' });
  assert.ok(worktree.includes('.aha-worktrees'));
  assert.equal(drivers[0].spec.cwd, worktree, 'the brief runs inside the new worktree');
  assert.ok(store.getAgent(ws.id, spawned.agentId).gitBaseline, 'the baseline is captured with the worktree');

  // A pending record survives a restart and stays locked until the worktree is created again.
  const late = store.insertAgent(ws.id, { role: 'task-agent', title: 'late', handle: 'late', cliId: 'codex', cwd: repo, repoId: ws.primaryRepoId, workspaceMode: 'worktree', worktreePath: null });
  service.runner.enqueueMessage(ws.id, late.id, 'resume me');
  await delay(100);
  assert.equal(drivers.length, 1, 'a durable pending workspace never starts in the repo root');
  assert.equal(service.resumeWorkspacePreparation(), 1);
  const lateWorktree = await preparedWorktree(service, store, ws.id, { agentId: late.id });
  await waitFor(() => store.getAgent(ws.id, late.id).turnCount === 1, { label: 'late turn' });
  assert.equal(drivers[1].spec.cwd, lateWorktree);
});

test('background worktree: a failed creation undoes the spawn and wakes the Orchestrator; archive and a vanished record leave no worktree behind', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  let rt;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const createWorktree = async (input) => {
    if (input.handle === 'broken') throw new Error('disk full');
    if (input.handle === 'held') await gate;
    const placed = await placeWorktree(input);
    if (input.handle === 'gone') rt.store.archiveAgent(rt.ws.id, agentByHandle(rt.store, rt.ws.id, 'gone').id, { keepWorkspace: false, force: true });
    return placed;
  };
  rt = await makeRuntime(t, { root, repo, extra: { createWorktree } });
  const { service, store, ws } = rt;
  const user = userCaller(service, ws.id);

  const broken = await service.spawnAgent(user, { handle: 'broken', cli: 'codex', brief: 'x' });
  await service.runner.workspacePreparation(broken.agentId);
  const failed = store.getAgent(ws.id, broken.agentId);
  assert.equal(failed.archived, 'computer-deleted');
  assert.match(failed.lastError, /disk full/);
  assert.ok(store.listBoardEvents(ws.id).some((e) => /\[spawn-failed\] @broken/.test(e.summary)));
  await waitFor(() => rt.wakes.some((w) => /spawn-failed/.test(w)) || service.wakeQueue.pending(ws.id).some((e) => /spawn-failed/.test(e.text)), { label: 'orchestrator told' });
  assert.equal((await service.spawnAgent(user, { handle: 'broken', cli: 'codex', readOnly: true, brief: 'x' })).handle, 'broken', 'the handle is reusable');

  const gone = await service.spawnAgent(user, { handle: 'gone', cli: 'codex', brief: 'x' });
  await service.runner.workspacePreparation(gone.agentId);
  assert.equal(listedWorktrees(repo), 1, 'a worktree whose agent vanished is removed');

  const held = await service.spawnAgent(user, { handle: 'held', cli: 'codex', brief: 'x' });
  const archiving = service.archiveAgent(user, { sessionId: 'held', keepWorkspace: false, force: true });
  release();
  assert.equal((await archiving).archived, 'computer-deleted');
  assert.equal(store.getAgent(ws.id, held.agentId).worktreePath !== null, true, 'the archive waited for the worktree to be recorded');
  assert.equal(listedWorktrees(repo), 1, 'and then removed it');
  assert.equal(git(repo, 'branch', '--list', 'aha/worker/*'), '', 'no agent branch is left');
});

test('review: a wake batch hands over only what its prompt shows; the rest is delivered next', async (t) => {
  const deliveries = [];
  const queue = new WorkstreamWakeQueue({
    store: { isWakeSuspended: () => false, markAgentOutcomeUnknown: () => {}, getWorkstream: () => ({ title: 'T', orchestratorAgentId: 'o' }) },
    isBusy: () => false,
    deliverWake: async (_ws, prompt, events) => { deliveries.push({ prompt, events }); return { status: 'accepted' }; },
    windowMs: 20,
  });
  t.after(() => queue.close());
  const consumed = [];
  for (let i = 0; i < 45; i += 1) queue.enqueue('ws', { priority: 'P1', kind: 'agent-message', text: `msg ${i}`, consume: () => consumed.push(i) });
  await waitFor(() => deliveries.length === 2, { label: 'two batches' });
  assert.equal(deliveries[0].events.length, MAX_WAKE_BATCH);
  assert.match(deliveries[0].prompt, /另有 5 条更新在排队/);
  assert.equal(deliveries[1].events.length, 5);
  assert.match(deliveries[1].prompt, /msg 44/);
  assert.deepEqual(consumed, [...Array(45).keys()]);
});

// ---------------------------------------------------------------------------------------------
// W2a Part 0: concurrency / safety hardening, pinned with a driver whose open / close / startTurn
// can be paused so archive, send and dormancy interleave deterministically.

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

class PausableDriver extends FakeTaskDriver {
  constructor(spec, behavior, registry, gates = {}) {
    super(spec, behavior, registry);
    this.gates = gates;
  }

  async open(input) {
    if (this.gates.open) await this.gates.open(this, input);
    if (!this.alive) throw new Error('driver closed while opening');
    return super.open(input);
  }

  async close() {
    this.closeCalls = (this.closeCalls ?? 0) + 1;
    if (this.gates.close) await this.gates.close(this);
    return super.close();
  }

  async startTurn(input) {
    if (this.gates.startTurn) return this.gates.startTurn(this, input, () => super.startTurn(input));
    return super.startTurn(input);
  }
}

/** A runtime whose sub-agents run as PausableDrivers sharing one mutable `gates` object. */
async function makePausable(t, { behaviors = {}, autonomy, files, extra = {} } = {}) {
  const root = tmpDir(t);
  const repo = makeRepo(root, files);
  const gates = {};
  const drivers = [];
  const rt = await makeRuntime(t, {
    root, repo, autonomy,
    extra: { launchDriver: (spec) => new PausableDriver(spec, behaviors[spec.handle] ?? (async () => 'ok'), drivers, gates), ...extra },
  });
  return { ...rt, root, repo, gates, drivers, user: userCaller(rt.service, rt.ws.id) };
}

test('W2a I1: archive waits for close to confirm the exit; meanwhile SendMessage is refused and nothing restarts the agent', async (t) => {
  const rt = await makePausable(t);
  const { service, store, ws, gates, drivers, user } = rt;
  await service.spawnAgent(user, { handle: 'napper', cli: 'codex', readOnly: true, brief: 'look around' });
  await waitFor(() => agentByHandle(store, ws.id, 'napper')?.turnCount === 1, { label: 'first turn' });
  const id = agentByHandle(store, ws.id, 'napper').id;
  const closing = deferred();
  gates.close = () => closing.promise;
  const archiving = service.archiveAgent(user, { sessionId: 'napper', keepWorkspace: true });
  await waitFor(() => drivers[0].closeCalls === 1, { label: 'close called' });
  assert.equal(service.runner.hasRuntime(id), true, 'the runtime stays registered until close confirms the exit');
  assert.equal(service.runner.hasLiveWriter(id), true);
  await assert.rejects(service.sendMessage(user, { sessionId: 'napper', message: 'come back' }), (error) => {
    assert.equal(error.code, 'operation_rejected');
    assert.equal(error.data.reason, 'lifecycle_busy');
    return true;
  });
  closing.resolve();
  const archived = await archiving;
  assert.equal(archived.archived, 'computer-kept');
  assert.equal(service.runner.hasLiveWriter(id), false);
  await delay(50);
  assert.equal(drivers.length, 1, 'no second writer was started during the archive');
  assert.equal(agentByHandle(store, ws.id, 'napper').archived, 'computer-kept');
});

test('W2a I1: a message sent while dormancy is stopping the process waits for the exit; two writers never overlap', async (t) => {
  const rt = await makePausable(t);
  const { service, store, ws, gates, drivers, user } = rt;
  await service.spawnAgent(user, { handle: 'sleepy', cli: 'codex', readOnly: true, brief: 'x' });
  await waitFor(() => agentByHandle(store, ws.id, 'sleepy')?.turnCount === 1, { label: 'first turn' });
  const closing = deferred();
  gates.close = (driver) => (driver === drivers[0] ? closing.promise : undefined);
  const overlaps = [];
  gates.open = (driver) => { overlaps.push(drivers.filter((d) => d !== driver && d.alive).length); };
  await delay(5);
  const dormancy = service.runner.stopIdleAgents(1);
  await waitFor(() => drivers[0].closeCalls === 1, { label: 'dormancy close' });
  await service.sendMessage(user, { sessionId: 'sleepy', message: 'wake up' });
  await delay(100);
  assert.equal(drivers.length, 1, 'delivery waits behind the stop fence');
  closing.resolve();
  assert.deepEqual(await dormancy, [agentByHandle(store, ws.id, 'sleepy').id]);
  await waitFor(() => agentByHandle(store, ws.id, 'sleepy').turnCount === 2, { label: 'resumed turn' });
  assert.equal(drivers.length, 2);
  assert.deepEqual(overlaps, [0], 'the new process opened only after the old one exited');
  assert.equal(drivers[1].openInput.resumeSessionId, drivers[0].sessionId);
});

test('W2a I1: dormancy re-checks each runtime instance and never stops a newer one', async (t) => {
  const rt = await makePausable(t);
  const { service, store, ws, drivers, user } = rt;
  await service.spawnAgent(user, { handle: 'a1', cli: 'codex', readOnly: true, brief: 'x' });
  await service.spawnAgent(user, { handle: 'a2', cli: 'codex', readOnly: true, brief: 'x' });
  await waitFor(() => agentByHandle(store, ws.id, 'a1')?.turnCount === 1 && agentByHandle(store, ws.id, 'a2')?.turnCount === 1, { label: 'idle' });
  const a2 = agentByHandle(store, ws.id, 'a2').id;
  const closing = deferred();
  rt.gates.close = (driver) => (driver.spec.handle === 'a1' ? closing.promise : undefined);
  await delay(5);
  const sweep = service.runner.stopIdleAgents(1);
  // While a1's stop is pending, a2 gets a message and becomes busy (a fresh turn on its runtime).
  rt.gates.startTurn = (driver, input, start) => (driver.spec.handle === 'a2' ? new Promise(() => {}) : start());
  await service.sendMessage(user, { sessionId: 'a2', message: 'busy now' });
  await waitFor(() => agentByHandle(store, ws.id, 'a2').status === 'running', { label: 'a2 running' });
  closing.resolve();
  const stopped = await sweep;
  assert.equal(stopped.includes(a2), false, 'a2 became busy before its turn in the sweep: left running');
  assert.equal(service.runner.hasRuntime(a2), true);
  assert.equal(drivers.find((d) => d.spec.handle === 'a2').alive, true);
});

test('W2a I1: a delivery whose driver finishes opening after an archive began never starts a turn', async (t) => {
  const rt = await makePausable(t);
  const { service, store, ws, gates, drivers, user } = rt;
  const opening = deferred();
  gates.open = () => opening.promise;
  await service.spawnAgent(user, { handle: 'late', cli: 'codex', readOnly: true, brief: 'x' });
  await waitFor(() => drivers.length === 1, { label: 'driver launched' });
  const archived = await service.archiveAgent(user, { sessionId: 'late', keepWorkspace: true, force: true });
  assert.equal(archived.archived, 'computer-kept');
  opening.resolve();
  await delay(100);
  assert.equal(drivers[0].turns, 0, 'no turn on an archived agent');
  assert.equal(drivers[0].alive, false);
  assert.equal(service.runner.hasLiveWriter(agentByHandle(store, ws.id, 'late').id), false);
});

test('W2a I4: after unknown_acceptance the old writer is stopped first; inspection and ack are refused until it exited', async (t) => {
  const rt = await makePausable(t);
  const { service, store, ws, gates, drivers, user } = rt;
  const closing = deferred();
  gates.startTurn = () => { throw new Error('socket closed after write'); };
  gates.close = () => closing.promise;
  await service.spawnAgent(user, { handle: 'ghost', cli: 'codex', readOnly: true, brief: 'x' });
  await waitFor(() => agentByHandle(store, ws.id, 'ghost')?.lastOutcomeUnknown, { label: 'unknown outcome' });
  await waitFor(() => drivers[0].closeCalls === 1, { label: 'old writer stopping' });
  const id = agentByHandle(store, ws.id, 'ghost').id;
  assert.equal(service.runner.hasLiveWriter(id), true);
  await assert.rejects(service.inspectAgentOutcome(user, { sessionId: 'ghost' }), (error) => error.data?.reason === 'writer_still_running');
  await assert.rejects(service.sendMessage(user, { sessionId: 'ghost', message: 'go', acknowledgeUnknownOutcome: 'whatever' }), (error) => error.data?.reason === 'writer_still_running');
  closing.resolve();
  await waitFor(() => !service.runner.hasLiveWriter(id), { label: 'writer stopped' });
  const inspected = await service.inspectAgentOutcome(user, { sessionId: 'ghost' });
  assert.ok(inspected.ackToken);
  gates.startTurn = undefined;
  const sent = await service.sendMessage(user, { sessionId: 'ghost', message: 'go on', acknowledgeUnknownOutcome: inspected.ackToken });
  assert.equal(sent.acknowledged, true);
  await waitFor(() => agentByHandle(store, ws.id, 'ghost').turnCount === 1, { label: 'acked turn' });
});

test('W2a I4: measureOutcome fails closed (missing worktree, non-repo, truncated diff) and streams large untracked files', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root, { 'big.txt': 'small\n' });
  const { service } = await makeRuntime(t, { root, repo });
  const probe = (extra) => ({ id: 'wsa_probe', handle: 'probe', worktreePath: repo, cwd: repo, workspaceMode: 'worktree', repoId: 'repo_app', lastTurnText: null, lastError: null, ...extra });
  const unmeasurable = (error) => error.code === 'operation_rejected' && error.data?.reason === 'outcome_unmeasurable';
  await assert.rejects(service.runner.measureOutcome(probe({ worktreePath: join(root, 'gone'), cwd: join(root, 'gone') })), unmeasurable);
  const plain = join(root, 'plain');
  mkdirSync(plain);
  await assert.rejects(service.runner.measureOutcome(probe({ worktreePath: null, cwd: plain, workspaceMode: 'inherit' })), unmeasurable);
  // A non-repository directory of an agent with no workspace still measures as empty (nothing to bind).
  const loose = await service.runner.measureOutcome({ id: 'wsa_loose', handle: 'loose', worktreePath: null, cwd: plain, workspaceMode: 'none', repoId: null, lastTurnText: null, lastError: null });
  assert.equal(loose.snapshot.dirtyHash, null);

  // > 8 MiB untracked: one byte in the middle changes with size and mtime restored.
  const large = join(repo, 'large.bin');
  const bytes = Buffer.alloc(9 * 1024 * 1024, 7);
  writeFileSync(large, bytes);
  const stamp = new Date('2026-01-01T00:00:00Z');
  utimesSync(large, stamp, stamp);
  const before = await service.runner.measureOutcome(probe());
  bytes[4 * 1024 * 1024] = 9;
  writeFileSync(large, bytes);
  utimesSync(large, stamp, stamp);
  const after = await service.runner.measureOutcome(probe());
  assert.notEqual(after.snapshot.dirtyHash, before.snapshot.dirtyHash, 'content, not size:mtime, is hashed');
  rmSync(large);

  // A tracked change whose diff exceeds the cap can never produce a matchable hash.
  writeFileSync(join(repo, 'big.txt'), 'x'.repeat(17 * 1024 * 1024));
  await assert.rejects(service.runner.measureOutcome(probe()), unmeasurable);
});

test('W2a: a failed launch-time resume stops that process and opens a new conversation in a fresh one (no fake resume)', async (t) => {
  const rt = await makePausable(t, {
    behaviors: { claudey: async ({ prompt }) => (prompt.includes('second') ? 'second done' : 'first done') },
  });
  const { service, store, ws, gates, drivers, user } = rt;
  await service.spawnAgent(user, { handle: 'claudey', cli: 'claude', readOnly: true, brief: 'first brief' });
  await waitFor(() => agentByHandle(store, ws.id, 'claudey')?.turnCount === 1, { label: 'first turn' });
  const firstSession = agentByHandle(store, ws.id, 'claudey').providerSessionId;
  await delay(5);
  await service.runner.stopIdleAgents(1);
  gates.open = (_driver, input) => { if (input.resumeSessionId) throw new Error('No conversation found'); };
  await service.sendMessage(user, { sessionId: 'claudey', message: 'second task' });
  await waitFor(() => agentByHandle(store, ws.id, 'claudey').turnCount === 2, { label: 'second turn' });
  assert.equal(drivers.length, 3);
  const [, resuming, fresh] = drivers;
  assert.equal(resuming.spec.resumeSessionId, firstSession, 'the resume attempt was launched with --resume');
  assert.equal(resuming.alive, false, 'and stopped, never reused');
  assert.equal(resuming.turns, 0);
  assert.equal(fresh.spec.resumeSessionId, null, 'the fresh process carries no resume argument');
  assert.equal(fresh.openInput.resumeSessionId, undefined);
  assert.match(fresh.prompts[0], /You are @claudey/, 'a new conversation gets the preamble again');
  const agent = agentByHandle(store, ws.id, 'claudey');
  assert.notEqual(agent.providerSessionId, firstSession);
  assert.match(service.runner.recentTimeline(agent.id).join('\n'), /could not resume conversation/);
});

test('W2a: spawnAgent pre-checks a read-only task before any worktree, and rolls back agent + worktree when the task update fails', async (t) => {
  const rt = await makePausable(t);
  const { service, store, ws, repo, user } = rt;
  service.tasks.createTask(ws.id, { title: 'newer' });
  service.tasks.createTask(ws.id, { title: 'flaky' });
  service.tasks.isTaskReadOnly = (_id, taskId) => taskId === 'TASK-1';
  const worktrees = () => git(repo, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length;
  await assert.rejects(service.spawnAgent(user, { handle: 'dev1', cli: 'codex', taskId: 'TASK-1', brief: 'x' }), (error) => error.code === 'state_read_only');
  assert.equal(worktrees(), 1, 'refused before a worktree was created');

  const original = service.tasks.updateTask.bind(service.tasks);
  service.tasks.updateTask = () => { throw new Error('disk full'); };
  await assert.rejects(service.spawnAgent(user, { handle: 'dev2', cli: 'codex', taskId: 'TASK-2', brief: 'x' }), /disk full/);
  service.tasks.updateTask = original;
  assert.equal(agentByHandle(store, ws.id, 'dev2'), undefined, 'the inserted agent is rolled back');
  assert.equal(worktrees(), 1, 'its worktree is removed');
  assert.equal(git(repo, 'branch', '--list', 'aha/worker/*'), '');
});

// ---------------------------------------------------------------------------------------------
// W2a Part 1: control-plane additions.

class InterruptibleDriver extends PausableDriver {
  async interrupt() {
    if (!this.busy || !this.latestTurnKey) return false;
    const key = this.latestTurnKey;
    this.hung = true;
    setImmediate(() => {
      this.busy = false;
      this.spec.events.onTurnCompleted(key, { turnId: key, stopReason: 'interrupted', finalText: '', diff: null, usage: null, error: null });
    });
    return true;
  }
}

test('W2a: DeleteTask soft-deletes without reusing numbers; RenameAgent respects renamedByUser; both are Orchestrator/person only', async (t) => {
  const rt = await makePausable(t);
  const { service, store, ws, user } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();
  await orch.call('CreateTask', { title: 'dup' });
  const deleted = await orch.call('DeleteTask', { taskId: 'TASK-1' });
  assert.equal(deleted.deleted, true);
  assert.deepEqual((await orch.call('ListTasks')).tasks, []);
  assert.equal((await orch.call('CreateTask', { title: 'real' })).task.id, 'TASK-2', 'the number is never reused');
  await rejects(orch.call('DeleteTask', { taskId: 'TASK-1' }), 'not_found');

  await service.spawnAgent(user, { handle: 'dev', cli: 'codex', readOnly: true, taskId: 'TASK-2', brief: 'x' });
  await waitFor(() => agentByHandle(store, ws.id, 'dev')?.turnCount === 1, { label: 'dev idle' });
  const dev = agentByHandle(store, ws.id, 'dev');
  const devCreds = service.issueAgentCredentials(ws.id, dev.id);
  for (const tool of ['DeleteTask', 'RenameAgent', 'InterruptAgent']) {
    assert.equal((await rawCall(devCreds, tool, { taskId: 'TASK-2', sessionId: 'dev', title: 'x' })).status, 403, tool);
  }
  assert.equal((await orch.call('RenameAgent', { sessionId: 'dev', title: 'Parser dev' })).agent.title, 'Parser dev');
  service.renameAgent(user, { sessionId: 'dev', title: '我的解析器' });
  assert.equal(agentByHandle(store, ws.id, 'dev').renamedByUser, true);
  await assert.rejects(orch.call('RenameAgent', { sessionId: 'dev', title: 'Override' }), (error) => error.data?.reason === 'renamed_by_user');
  assert.equal(agentByHandle(store, ws.id, 'dev').title, '我的解析器');
});

test('W2a: InterruptAgent ends the running turn through the fence, keeps conversation and worktree, and is idempotent', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const drivers = [];
  const hang = async () => new Promise(() => {});
  const rt = await makeRuntime(t, {
    root, repo,
    extra: {
      launchDriver: (spec) => (spec.handle === 'soft'
        ? new InterruptibleDriver(spec, async ({ prompt }) => (prompt.includes('redirect') ? 'redirected' : hang()), drivers)
        : new PausableDriver(spec, async ({ prompt, driver }) => {
          if (prompt.includes('redirect')) return 'redirected';
          driver.hung = true;
          return hang();
        }, drivers)),
    },
  });
  const { service, store, ws } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();

  await orch.call('SpawnAgent', { handle: 'soft', cli: 'codex', brief: 'long job' });
  // `running` is durable before the dispatch hands the turn over; an interrupt in that window only
  // cancels the dispatch (nothing reached the provider). Interrupt once the driver holds the turn.
  await waitFor(() => agentByHandle(store, ws.id, 'soft')?.status === 'running'
    && drivers.find((d) => d.spec.handle === 'soft')?.busy, { label: 'soft turn started' });
  const soft = drivers.find((d) => d.spec.handle === 'soft');
  const softResult = await orch.call('InterruptAgent', { sessionId: 'soft' });
  assert.deepEqual([softResult.interrupted, softResult.via], [true, 'turn']);
  assert.equal(agentByHandle(store, ws.id, 'soft').status, 'idle');
  assert.equal(agentByHandle(store, ws.id, 'soft').lastOutcomeUnknown, false);
  assert.equal(service.wakeQueue.pending(ws.id).some((e) => /@soft/.test(e.text)), false, 'the Orchestrator is not woken about its own interrupt');
  assert.equal(rt.wakes.some((prompt) => /@soft/.test(prompt)), false);
  assert.equal(soft.alive, true, 'the process and its conversation stay');
  assert.equal((await rawCall(soft.spec.credentials, '_context')).status, 200, 'credentials are not revoked');
  assert.equal((await orch.call('InterruptAgent', { sessionId: 'soft' })).interrupted, false, 'idempotent when idle');

  const spawned = await orch.call('SpawnAgent', { handle: 'hard', cli: 'codex', brief: 'stuck job' });
  const hardWorktree = await preparedWorktree(service, store, ws.id, spawned);
  await waitFor(() => agentByHandle(store, ws.id, 'hard')?.status === 'running'
    && drivers.find((d) => d.spec.handle === 'hard')?.hung, { label: 'hard turn started' });
  const hard = drivers.find((d) => d.spec.handle === 'hard');
  const hardResult = await orch.call('InterruptAgent', { sessionId: 'hard' });
  assert.deepEqual([hardResult.interrupted, hardResult.via], [true, 'process']);
  assert.equal(hard.alive, false);
  assert.equal(hardResult.lastOutcomeUnknown, true, 'a force-killed turn has an unknown outcome (I4)');
  const hardAgent = agentByHandle(store, ws.id, 'hard');
  assert.deepEqual([hardAgent.status, hardAgent.lastOutcomeUnknown, hardAgent.archived], ['idle', true, undefined]);
  assert.ok(existsSync(hardWorktree), 'the worktree is kept');
  await rejects(orch.call('SendMessage', { sessionId: 'hard', message: 'redirect: do this instead' }), 'outcome_unknown_requires_ack');
  const inspected = await orch.call('InspectAgentOutcome', { sessionId: 'hard' });
  await orch.call('SendMessage', { sessionId: 'hard', message: 'redirect: do this instead', acknowledgeUnknownOutcome: inspected.ackToken });
  await waitFor(() => agentByHandle(store, ws.id, 'hard').lastTurnText === 'redirected', { label: 'redirected' });
  assert.equal(drivers.at(-1).openInput.resumeSessionId, hard.sessionId, 'the same conversation resumes');
});

test('W2a: ListTasks omits soft-deleted tasks without reusing their numbers', async (t) => {
  const rt = await makePausable(t);
  const { service, ws } = rt;
  service.tasks.createTask(ws.id, { title: 'ok' });
  service.tasks.createTask(ws.id, { title: 'broken' });
  service.tasks.deleteTask(ws.id, 'TASK-2');
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();
  const listed = await orch.call('ListTasks');
  assert.deepEqual(listed.tasks.map((task) => task.id), ['TASK-1']);
  assert.equal(service.tasks.createTask(ws.id, { title: 'next' }).id, 'TASK-3', 'the deleted number stays reserved');
});

test('W2a: SendMessage(taskId) hands an idle agent another open task; closed tasks and sub-agent callers are refused', async (t) => {
  const rt = await makePausable(t);
  const { service, store, ws, user } = rt;
  service.tasks.createTask(ws.id, { title: 'first' });
  service.tasks.createTask(ws.id, { title: 'second' });
  service.tasks.createTask(ws.id, { title: 'closed', status: 'done' });
  await service.spawnAgent(user, { handle: 'dev', cli: 'codex', readOnly: true, taskId: 'TASK-1', brief: 'x' });
  await waitFor(() => agentByHandle(store, ws.id, 'dev')?.turnCount === 1, { label: 'idle' });
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();
  await rejects(orch.call('SendMessage', { sessionId: 'dev', message: 'x', taskId: 'TASK-3' }), 'operation_rejected');
  await rejects(orch.call('SendMessage', { sessionId: 'dev', message: 'x', taskId: 'TASK-9' }), 'not_found');
  const sent = await orch.call('SendMessage', { sessionId: 'dev', message: 'now take TASK-2', taskId: 'TASK-2' });
  assert.equal(sent.taskId, 'TASK-2');
  const dev = agentByHandle(store, ws.id, 'dev');
  assert.equal(dev.taskId, 'TASK-2');
  const task = service.tasks.readTask(ws.id, 'TASK-2');
  assert.deepEqual([task.status, task.assigneeAgentId], ['in_progress', dev.id]);
  assert.ok(task.links.some((l) => l.kind === 'session' && l.sessionId === dev.id));
  const devCreds = service.issueAgentCredentials(ws.id, dev.id);
  assert.equal((await rawCall(devCreds, 'SendMessage', { sessionId: 'orchestrator', message: 'mine', taskId: 'TASK-1' })).status, 403);
});

test('W2a: a person taking over a sub-agent (message or stop) sends the Orchestrator a P1 direction-sync note', async (t) => {
  const rt = await makePausable(t, { behaviors: { dev: async ({ driver, prompt }) => (prompt.includes('hold') ? (driver.hung = true, new Promise(() => {})) : 'ok') } });
  const { service, store, ws, wakes, user } = rt;
  await service.spawnAgent(user, { handle: 'dev', cli: 'codex', readOnly: true, brief: 'start' });
  await waitFor(() => agentByHandle(store, ws.id, 'dev')?.turnCount === 1, { label: 'idle' });
  const dev = agentByHandle(store, ws.id, 'dev');
  await service.personSendToAgent(ws.id, dev.id, 'please hold on and use plan B');
  await waitFor(() => wakes.some((w) => /\[P1\]\[notice\] \[human-takeover\] 人直接给 @dev/.test(w)), { timeoutMs: 10_000, label: 'takeover sync' });
  // `running` is durable before the turn is handed over; stop once the driver is inside the turn.
  await waitFor(() => agentByHandle(store, ws.id, 'dev').status === 'running'
    && rt.drivers.some((d) => d.spec.handle === 'dev' && d.hung), { label: 'running' });
  const stopped = await service.personInterruptAgent(ws.id, dev.id);
  assert.equal(stopped.interrupted, true);
  assert.equal(stopped.lastOutcomeUnknown, true, 'the scripted driver cannot stop a turn: force-killed, outcome unknown');
  await waitFor(() => wakes.some((w) => /人手动中断了 @dev/.test(w)), { timeoutMs: 10_000, label: 'interrupt sync' });
});

test('W2a I10: a newer-version Workstream refuses every write at the HTTP entry but keeps reads', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const first = await makeRuntime(t, { root, repo, behaviors: { dev: async () => 'done' } });
  first.service.tasks.createTask(first.ws.id, { title: 'keep' });
  await first.service.spawnAgent(userCaller(first.service, first.ws.id), { handle: 'dev', cli: 'codex', taskId: 'TASK-1', brief: 'work' });
  await waitFor(() => agentByHandle(first.store, first.ws.id, 'dev').turnCount === 1, { label: 'dev turn' });
  await first.close();
  const second = await makeRuntime(t, { root, workstreamId: first.ws.id });
  second.store.close();
  const orch = second.service.orchestratorCredentials(first.ws.id);
  const dev = agentByHandle(second.store, first.ws.id, 'dev');
  const devCreds = second.service.issueAgentCredentials(first.ws.id, dev.id);
  for (const [creds, tool, args] of [
    [orch, 'CreateTask', { title: 'x' }], [orch, 'DeleteTask', { taskId: 'TASK-1' }], [orch, 'RenameAgent', { sessionId: 'dev', title: 'y' }],
    [orch, 'InterruptAgent', { sessionId: 'dev' }], [orch, 'AskUser', { questions: [question()] }], [orch, 'InspectAgentOutcome', { sessionId: 'dev' }],
    [orch, 'StartTaskSwarm', { objective: 'x' }], [orch, 'swarm', { action: 'add', name: 'a' }], [orch, 'post_message', { text: 'x' }],
    [orch, 'SpaceDoc', { action: 'write', path: 'a.md', content: 'x' }], [devCreds, 'UpdateTask', { taskId: 'TASK-1', notes: 'x' }],
  ]) {
    const res = await rawCall(creds, tool, args);
    assert.equal(res.body.code, 'state_read_only', `${tool}: ${JSON.stringify(res.body)}`);
  }
  assert.equal((await rawCall(orch, 'ListTasks')).body.result.tasks.length, 1);
  assert.equal((await rawCall(orch, 'ReadTask', { taskId: 'TASK-1' })).status, 200);
  assert.equal((await rawCall(orch, 'ListAgents')).status, 200);
  assert.equal((await rawCall(orch, 'SpaceDoc', { action: 'list' })).status, 200);
});


test('W2a.1 P1-4: the snapshot never follows symlinks, a vanishing path is unmeasurable, and index vs worktree are bound separately', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root, { 'a.txt': 'base\n' });
  const { service } = await makeRuntime(t, { root, repo });
  const probe = { id: 'wsa_probe', handle: 'probe', worktreePath: repo, cwd: repo, workspaceMode: 'worktree', repoId: 'repo_app', lastTurnText: null, lastError: null };
  // MM: same working-tree content, different staged content → different hash.
  writeFileSync(join(repo, 'a.txt'), 'staged one\n');
  git(repo, 'add', 'a.txt');
  writeFileSync(join(repo, 'a.txt'), 'worktree\n');
  const first = await service.runner.measureOutcome(probe);
  writeFileSync(join(repo, 'a.txt'), 'staged two\n');
  git(repo, 'add', 'a.txt');
  writeFileSync(join(repo, 'a.txt'), 'worktree\n');
  const second = await service.runner.measureOutcome(probe);
  assert.notEqual(second.snapshot.dirtyHash, first.snapshot.dirtyHash, 'staged content is part of the snapshot');

  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'one.txt'), 'same');
  writeFileSync(join(outside, 'two.txt'), 'same');
  try {
    symlinkSync(join(outside, 'one.txt'), join(repo, 'link'), 'file');
  } catch (error) {
    t.diagnostic(`symlinks unavailable here (${error.code}); symlink part skipped`);
    return;
  }
  const viaOne = await service.runner.measureOutcome(probe);
  rmSync(join(repo, 'link'));
  symlinkSync(join(outside, 'two.txt'), join(repo, 'link'), 'file');
  const viaTwo = await service.runner.measureOutcome(probe);
  assert.notEqual(viaTwo.snapshot.dirtyHash, viaOne.snapshot.dirtyHash, 'targets with equal content still differ: the link text is hashed, not the target');
  writeFileSync(join(outside, 'two.txt'), 'changed outside the worktree');
  assert.equal((await service.runner.measureOutcome(probe)).snapshot.dirtyHash, viaTwo.snapshot.dirtyHash, 'the target file is never read');
  rmSync(join(repo, 'link'));
  symlinkSync(join(outside, 'missing.txt'), join(repo, 'link'), 'file');
  assert.ok((await service.runner.measureOutcome(probe)).snapshot.dirtyHash, 'a dangling link is hashed by its text, not reported missing');
});

test('W2b §5.2.2: SendMessage > 4 KiB and wake batch > 16 KiB auto-overflow to system/overflow/ with bounded summaries', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const bigReport = `HEAD_MARKER_BEGIN\n${'A'.repeat(2_600)}\nMIDDLE_SECRET_CHUNK\n${'中'.repeat(1_000)}\nTAIL_MARKER_END`;
  assert.ok(Buffer.byteLength(bigReport, 'utf8') > DEFAULT_ORCHESTRATOR_MESSAGE_MAX_BYTES);

  const rt = await makeRuntime(t, {
    root, repo,
    behaviors: {
      reporter: async ({ call }) => {
        const res = await call('SendMessage', { sessionId: 'orchestrator', message: bigReport });
        assert.equal(res.truncated, true);
        assert.match(res.overflowPath, /^system\/overflow\/.+\.md$/);
        return 'reported';
      },
    },
  });
  const { service, store, ws, wakes } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.call('CreateTask', { title: 'Long report task' });
  await orch.call('SpawnAgent', { handle: 'reporter', cli: 'codex', readOnly: true, taskId: 'TASK-1', brief: 'send big report' });
  await waitFor(() => wakes.length >= 1, { label: 'overflow wake received' });

  const wakeText = wakes[0];
  assert.ok(Buffer.byteLength(wakeText, 'utf8') <= DEFAULT_WAKE_BATCH_MAX_BYTES);
  assert.match(wakeText, /HEAD_MARKER_BEGIN/);
  assert.match(wakeText, /TAIL_MARKER_END/);
  assert.doesNotMatch(wakeText, /MIDDLE_SECRET_CHUNK/, 'full middle payload was offloaded instead of flooding Orchestrator');
  const linkMatch = /\[查看完整内容\]\(document:\/\/(system\/overflow\/[^)]+\.md)\)/.exec(wakeText);
  assert.ok(linkMatch, `expected document:// overflow link in wake: ${wakeText}`);
  const overflowPath = linkMatch[1];

  // Orchestrator can read the overflow file back via SpaceDoc(read), but direct writes into system/overflow/ are refused.
  const fullDoc = await orch.call('SpaceDoc', { action: 'read', path: overflowPath });
  assert.match(fullDoc.content, /MIDDLE_SECRET_CHUNK/);
  assert.match(fullDoc.content, /TAIL_MARKER_END/);
  await rejects(orch.call('SpaceDoc', { action: 'write', path: overflowPath, content: 'overwrite', expectedVersion: 1 }), 'operation_rejected');
  await rejects(orch.call('SpaceDoc', { action: 'edit', path: overflowPath, oldText: 'HEAD', newText: 'X' }), 'operation_rejected');

  // Batch overflow > 16 KiB across many events in one wake window.
  const wakesBefore = wakes.length;
  for (let i = 0; i < 8; i += 1) {
    service.wakeQueue.enqueue(ws.id, {
      priority: 'P1',
      kind: 'notice',
      text: `BATCH_ITEM_${i}_START ${'B'.repeat(2_600)} BATCH_ITEM_${i}_END`,
    });
  }
  await waitFor(() => wakes.length > wakesBefore, { label: 'batch overflow wake delivered' });
  const batchWake = wakes.at(-1);
  assert.ok(Buffer.byteLength(batchWake, 'utf8') <= DEFAULT_WAKE_BATCH_MAX_BYTES, 'wake batch stays within 16 KiB hard budget');
  assert.match(batchWake, /BATCH_ITEM_0_START/);
  assert.match(batchWake, /BATCH_ITEM_7_END/);
  const batchLink = /\[查看完整内容\]\(document:\/\/(system\/overflow\/[^)]+\.md)\)/.exec(batchWake);
  assert.ok(batchLink, 'over-budget wake batch writes full content to system/overflow/ and links it');
  const batchDoc = await service.space.getDoc(ws.id, batchLink[1]);
  assert.ok(batchDoc);
  const batchFullText = batchDoc.content.toString('utf8');
  assert.match(batchFullText, /BATCH_ITEM_3_START/);
  assert.match(batchFullText, /BATCH_ITEM_7_END/);

  // Standalone formatWorkstreamWake also enforces the 16 KiB hard cap without an overflow writer.
  const giantEvents = Array.from({ length: 10 }, (_, i) => ({ priority: 'P1', kind: 'notice', text: `E${i}:${'Z'.repeat(3_500)}` }));
  const standalone = formatWorkstreamWake('BigWS', giantEvents);
  assert.ok(Buffer.byteLength(standalone, 'utf8') <= DEFAULT_WAKE_BATCH_MAX_BYTES);
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.refs.some((r) => r.type === 'doc' && r.value === overflowPath)));
});

test('W2b §5.2.2: ListTasks compacts notesPreview, folds excess done/canceled, paginates with cursor; SpaceDoc(read) caps at 24 KiB and supports line ranges', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  const { service, ws } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());

  const longNotes = '说明段落 '.repeat(120);
  await orch.call('CreateTask', { title: 'Active task 1', notes: longNotes, status: 'in_progress' });
  await orch.call('CreateTask', { title: 'Active task 2', notes: 'short note', status: 'todo' });
  for (let i = 0; i < 15; i += 1) {
    await orch.call('CreateTask', { title: `Closed task ${i + 1}`, status: i % 2 === 0 ? 'done' : 'canceled', notes: `done notes ${i}` });
  }

  // Default ListTasks: compact notesPreview (<= 240 chars, no full `notes`), active first, excess closed folded.
  const page1 = await orch.call('ListTasks', {});
  assert.equal(page1.total, 17);
  assert.deepEqual(page1.counts, { active: 2, done: 8, canceled: 7 });
  assert.equal(page1.foldedClosedCount, 5, '15 closed tasks fold down to 10 on page 1 when statuses is omitted');
  assert.equal(page1.tasks.length, 12);
  assert.equal(page1.hasMore, true);
  assert.ok(page1.nextCursor);
  assert.equal(page1.tasks[0].id, 'TASK-1');
  assert.equal('notes' in page1.tasks[0], false, 'full notes omitted by default');
  assert.equal(page1.tasks[0].notesTruncated, true);
  assert.ok([...page1.tasks[0].notesPreview].length <= 240);

  // Follow cursor to fetch the remaining 5 folded closed tasks.
  const page2 = await orch.call('ListTasks', { cursor: page1.nextCursor });
  assert.equal(page2.tasks.length, 5);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextCursor, null);

  // Explicit statuses + limit + includeNotes=true returns full notes without folding.
  const explicitDone = await orch.call('ListTasks', { statuses: ['done'], limit: 4, includeNotes: true });
  assert.equal(explicitDone.foldedClosedCount, 0);
  assert.equal(explicitDone.tasks.length, 4);
  assert.equal(explicitDone.hasMore, true);
  assert.equal(typeof explicitDone.tasks[0].notes, 'string');

  // SpaceDoc(read): > 24 KiB returns head/tail preview + totalLines + guidance; offsetLine/limitLines reads exact lines.
  const lines = Array.from({ length: 400 }, (_, i) => `LINE-${String(i + 1).padStart(3, '0')}: ${'x'.repeat(80)}`);
  const bigDocText = lines.join('\n');
  assert.ok(Buffer.byteLength(bigDocText, 'utf8') > DEFAULT_SPACE_DOC_READ_MAX_BYTES);
  await orch.call('SpaceDoc', { action: 'write', path: 'big-spec.md', content: bigDocText });

  const preview = await orch.call('SpaceDoc', { action: 'read', path: 'big-spec.md' });
  assert.equal(preview.truncated, true);
  assert.equal(preview.totalLines, 400);
  assert.ok(Buffer.byteLength(preview.content, 'utf8') <= DEFAULT_SPACE_DOC_READ_MAX_BYTES);
  assert.equal('headPreview' in preview, false, 'do not duplicate headPreview and double the 24 KiB MCP payload');
  assert.equal('tailPreview' in preview, false, 'do not duplicate tailPreview and double the 24 KiB MCP payload');
  assert.ok(Buffer.byteLength(JSON.stringify(preview), 'utf8') < DEFAULT_SPACE_DOC_READ_MAX_BYTES + 2_048, 'serialized MCP read stays near the 24 KiB budget');
  assert.match(preview.content, /LINE-001:/);
  assert.match(preview.content, /LINE-400:/);
  assert.match(preview.guidance, /offsetLine/);

  const seg = await orch.call('SpaceDoc', { action: 'read', path: 'big-spec.md', offsetLine: 200, limitLines: 5 });
  assert.equal(seg.truncated, false);
  assert.equal(seg.startLine, 200);
  assert.equal(seg.endLine, 204);
  assert.equal(seg.hasMore, true);
  assert.equal(seg.nextOffsetLine, 205);
  assert.deepEqual(seg.content.split('\n'), lines.slice(199, 204));
});

test('W2b review regressions: prefix-aware 4 KiB SendMessage, single-event >4 KiB wake overflow, close() mid-overflow, and active>limit ListTasks folding', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  const { service, store, ws, wakes } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());

  // 1. SendMessage where raw message <= 4 KiB but `senderPrefix + message` > 4 KiB must still overflow instead of being silently clipped!
  await orch.call('CreateTask', { title: 'Prefix boundary' });
  const reporter = store.insertAgent(ws.id, {
    role: 'task-agent', title: 'Prefix Reporter', handle: 'prefixdev', cliId: 'codex',
    readOnly: true, cwd: repo, workspaceMode: 'none', taskId: 'TASK-1',
  });
  const nearCap = `START_BOUNDARY_${'x'.repeat(DEFAULT_ORCHESTRATOR_MESSAGE_MAX_BYTES - 34)}_END_BOUNDARY`;
  assert.ok(Buffer.byteLength(nearCap, 'utf8') <= DEFAULT_ORCHESTRATOR_MESSAGE_MAX_BYTES);
  const sent = await service.sendMessage(
    { workstreamId: ws.id, role: 'task-agent', agentId: reporter.id, handle: reporter.handle, sessionId: null, swarmId: null, taskId: 'TASK-1', orchestratorAgentId: ws.orchestratorAgentId },
    { sessionId: 'orchestrator', message: nearCap },
  );
  assert.equal(sent.truncated, true, 'prefix + body exceeding 4 KiB must trigger overflow persistence');
  assert.match(sent.overflowPath, /^system\/overflow\/.+\.md$/);
  await waitFor(() => wakes.length >= 1, { label: 'prefix-boundary wake' });
  assert.match(wakes.at(-1), new RegExp(sent.overflowPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // 2. A single non-SendMessage wake event > 4 KiB (with batch <= 16 KiB) must overflow to system/overflow/ rather than silently losing bytes.
  const beforeSingle = wakes.length;
  const bigComment = `COMMENT_HEAD_${'C'.repeat(2_600)}_MIDDLE_UNIQUE_TOKEN_${'D'.repeat(2_600)}_COMMENT_TAIL`;
  service.wakeQueue.enqueue(ws.id, { priority: 'P0', kind: 'doc-comment', text: bigComment });
  await waitFor(() => wakes.length > beforeSingle, { label: 'single-event overflow wake' });
  const singleWake = wakes.at(-1);
  assert.match(singleWake, /COMMENT_HEAD_/);
  assert.match(singleWake, /COMMENT_TAIL/);
  assert.doesNotMatch(singleWake, /MIDDLE_UNIQUE_TOKEN/);
  const singleLink = /\[查看完整内容\]\(document:\/\/(system\/overflow\/[^)]+\.md)\)/.exec(singleWake);
  assert.ok(singleLink, `single >4 KiB wake event must link its saved overflow file: ${singleWake}`);
  const savedSingle = await service.space.getDoc(ws.id, singleLink[1]);
  assert.ok(savedSingle && savedSingle.content.toString('utf8').includes('MIDDLE_UNIQUE_TOKEN'));

  // 3. formatWorkstreamWake with very long Workstream title preserves the overflow link within maxBytes.
  const longTitle = '极长工作流名称'.repeat(40);
  const tight = formatWorkstreamWake(longTitle, [{ priority: 'P1', kind: 'notice', text: 'A'.repeat(2_000) }], 0, {
    maxBytes: 320,
    overflowPath: 'system/overflow/test-link.md',
  });
  assert.ok(Buffer.byteLength(tight, 'utf8') <= 320);
  assert.match(tight, /document:\/\/system\/overflow\/test-link\.md/);

  // 4. Closing WakeQueue while persistOverflow is awaiting never calls deliverWake.
  let releasePersist;
  let deliveredAfterClose = 0;
  const q = new WorkstreamWakeQueue({
    store,
    isBusy: () => false,
    persistOverflow: () => new Promise((resolve) => { releasePersist = resolve; }),
    deliverWake: async () => { deliveredAfterClose += 1; return { status: 'accepted' }; },
    maxBatchBytes: 300,
  });
  q.enqueue(ws.id, { priority: 'P0', kind: 'notice', text: 'X'.repeat(600) });
  await waitFor(() => typeof releasePersist === 'function', { label: 'persistOverflow entered' });
  q.close();
  releasePersist('system/overflow/closed.md');
  await delay(30);
  assert.equal(deliveredAfterClose, 0, 'closed queue must abort delivery after persistOverflow resolves');

  // 5. ListTasks: when active tasks fill `limit`, do NOT falsely report closed tasks as folded.
  for (let i = 0; i < 6; i += 1) await orch.call('CreateTask', { title: `Active ${i}`, status: 'in_progress' });
  for (let i = 0; i < 12; i += 1) await orch.call('CreateTask', { title: `Done ${i}`, status: 'done' });
  const limited = await orch.call('ListTasks', { limit: 5 });
  assert.equal(limited.tasks.length, 5);
  assert.equal(limited.foldedClosedCount, 0, 'page truncated by limit before reaching closed tasks must not claim closed tasks were folded');
  assert.equal(limited.hasMore, true);
  assert.equal(limited.nextCursor, 'offset:5');

  // 6. If Orchestrator becomes busy while persistOverflow is awaiting, WakeQueue re-queues batch instead of colliding.
  let releaseBusyPersist;
  let orchBusy = false;
  let busyDelivered = 0;
  const qBusy = new WorkstreamWakeQueue({
    store,
    isBusy: () => orchBusy,
    persistOverflow: () => new Promise((resolve) => { releaseBusyPersist = resolve; }),
    deliverWake: async () => { busyDelivered += 1; return { status: 'accepted' }; },
    maxBatchBytes: 300,
  });
  qBusy.enqueue(ws.id, { priority: 'P0', kind: 'notice', text: 'Y'.repeat(600) });
  await waitFor(() => typeof releaseBusyPersist === 'function', { label: 'busy persistOverflow entered' });
  orchBusy = true;
  releaseBusyPersist('system/overflow/requeued.md');
  await delay(30);
  assert.equal(busyDelivered, 0, 'must not call deliverWake when Orchestrator became busy during persistOverflow');
  assert.equal(qBusy.pending(ws.id).length, 1, 'batch is re-queued for next idle signal');
  qBusy.close();

  // 7. P1-08: lossless overflow — when persistOverflow fails/returns null, SendMessage rejects AND WakeQueue never consumes or sends truncated text!
  const originalWriteDoc = service.space.writeDoc.bind(service.space);
  service.space.writeDoc = async (input) => {
    if (String(input.path).startsWith('system/overflow/')) {
      return { ok: false, code: 'io_error', message: 'simulated disk full' };
    }
    return originalWriteDoc(input);
  };
  const boardBeforeFail = store.listBoardEvents(ws.id, { since: 0, limit: 500 }).length;
  const wakesBeforeFail = wakes.length;
  await assert.rejects(
    () => service.sendMessage(
      { workstreamId: ws.id, role: 'task-agent', agentId: ws.orchestratorAgentId, handle: 'dev1', sessionId: null, swarmId: null, taskId: null, orchestratorAgentId: ws.orchestratorAgentId },
      { to: '@orchestrator', message: 'L'.repeat(5_000) },
    ),
    (error) => error.data?.reason === 'overflow_persist_failed',
    'P1-08: SendMessage refuses to truncate & drop payload when overflow doc cannot persist',
  );
  assert.equal(store.listBoardEvents(ws.id, { since: 0, limit: 500 }).length, boardBeforeFail, 'no truncated board event appended');
  assert.equal(wakes.length, wakesBeforeFail, 'no truncated wake enqueued');
  service.space.writeDoc = originalWriteDoc;

  // WakeQueue batch overflow & single-event overflow failure must preserve events and never invoke consume().
  let shouldFailPersist = true;
  let consumedCount = 0;
  let deliveredCount = 0;
  const qLossless = new WorkstreamWakeQueue({
    store,
    isBusy: () => false,
    persistOverflow: async () => {
      if (shouldFailPersist) throw new Error('disk full');
      return 'system/overflow/recovered.md';
    },
    deliverWake: async (_ws, prompt) => {
      deliveredCount += 1;
      assert.match(prompt, /document:\/\/system\/overflow\/recovered\.md/);
      return { status: 'accepted' };
    },
    maxBatchBytes: 300,
    maxEventBytes: 200,
  });
  qLossless.enqueue(ws.id, {
    priority: 'P1',
    kind: 'notice',
    text: 'Z'.repeat(600),
    consume: () => { consumedCount += 1; },
  });
  const failedFlush = await qLossless.flush(ws.id);
  assert.equal(failedFlush.status, 'not_accepted');
  assert.equal(failedFlush.reason, 'overflow_persist_failed');
  assert.equal(deliveredCount, 0, 'P1-08: must not deliver truncated wake without persisted overflow link');
  assert.equal(consumedCount, 0, 'P1-08: must not call consume() when overflow persist failed');
  assert.equal(qLossless.pending(ws.id).length, 1, 'original event remains queued losslessly');

  // Once persistence recovers, retry delivers with link and consumes cleanly.
  shouldFailPersist = false;
  const recoveredFlush = await qLossless.flush(ws.id);
  assert.equal(recoveredFlush.status, 'accepted');
  assert.equal(deliveredCount, 1);
  assert.equal(consumedCount, 1);
  assert.equal(qLossless.pending(ws.id).length, 0);
  qLossless.close();
});

// ---------------------------------------------------------------------------------------------
// P1-08 / N-02: per-event budget inside a spilled batch, and bounded backoff after overflow persistence fails.

const OVERFLOW_LINK = /\[查看完整内容\]\(document:\/\/(system\/overflow\/[^)]+\.md)\)/;

/** UTF-8 byte length of each event body as it appears inside a wake prompt. */
function promptEventBodies(prompt) {
  return prompt
    .split(/\n- \[P[012]\]\[/)
    .slice(1)
    .map((chunk) => chunk.split(/\n\n\[查看完整内容\]|\n\nAct on what|\n- …另有/)[0].replace(/^[\w-]+\] /, ''))
    .map((body) => Buffer.byteLength(body, 'utf8'));
}

function stubWakeStore() {
  return {
    isWakeSuspended: () => false,
    markAgentOutcomeUnknown: () => {},
    getWorkstream: () => ({ title: 'T', orchestratorAgentId: 'orch' }),
  };
}

test('P1-08: a batch spill still clips every in-prompt event to 4 KiB and keeps the overflow link', async (t) => {
  for (const smallEvents of [3, 12]) {
    const prompts = [];
    const saved = [];
    const queue = new WorkstreamWakeQueue({
      store: stubWakeStore(),
      isBusy: () => false,
      persistOverflow: async ({ content }) => {
        saved.push(content);
        return `system/overflow/batch-${saved.length}.md`;
      },
      deliverWake: async (_ws, prompt) => { prompts.push(prompt); return { status: 'accepted' }; },
    });
    t.after(() => queue.close());
    const big = `BIG_HEAD ${'H'.repeat(9_000)} BIG_MIDDLE_ONLY_IN_OVERFLOW ${'T'.repeat(9_000)} BIG_TAIL`;
    assert.ok(Buffer.byteLength(big, 'utf8') > 4 * 1024);
    queue.enqueue('ws', { priority: 'P1', kind: 'notice', text: big });
    for (let i = 0; i < smallEvents; i += 1) queue.enqueue('ws', { priority: 'P1', kind: 'agent-message', text: `SMALL_${i} ${'s'.repeat(3_000)}` });
    await queue.flush('ws');

    assert.equal(prompts.length, 1, `${smallEvents} small events`);
    const prompt = prompts[0];
    assert.equal(saved.length, 1, 'the whole batch was saved once, not per event');
    assert.ok(saved[0].includes('BIG_MIDDLE_ONLY_IN_OVERFLOW'), 'the overflow copy keeps the full event');
    assert.ok(Buffer.byteLength(prompt, 'utf8') <= DEFAULT_WAKE_BATCH_MAX_BYTES, 'batch stays within 16 KiB');
    assert.match(prompt, OVERFLOW_LINK);
    assert.doesNotMatch(prompt, /BIG_MIDDLE_ONLY_IN_OVERFLOW/);
    const bodies = promptEventBodies(prompt);
    assert.ok(bodies.length >= 1);
    for (const bytes of bodies) assert.ok(bytes <= 4 * 1024, `an in-prompt event body has ${bytes} bytes`);
  }
});

test('N-02: a failed overflow save keeps the batch and cursor, retries on a bounded backoff, and reports the failure', async (t) => {
  let failures = 2;
  let persistCalls = 0;
  const deliveries = [];
  const flushed = [];
  let consumed = 0;
  const queue = new WorkstreamWakeQueue({
    store: stubWakeStore(),
    isBusy: () => false,
    overflowBackoffMs: [20, 40, 80],
    persistOverflow: async () => {
      persistCalls += 1;
      return failures-- > 0 ? null : `system/overflow/recovered-${persistCalls}.md`;
    },
    deliverWake: async (_ws, prompt, events) => { deliveries.push({ prompt, events: events.length }); return { status: 'accepted' }; },
    onFlushed: (_ws, result) => flushed.push(result),
  });
  t.after(() => queue.close());
  queue.enqueue('ws', {
    priority: 'P1', kind: 'swarm-post', text: `STUCK_BATCH ${'x'.repeat(DEFAULT_WAKE_BATCH_MAX_BYTES)}`, consume: () => { consumed += 1; },
  });

  await waitFor(() => deliveries.length === 1, { timeoutMs: 3_000, label: 'backoff retry delivered the batch' });
  assert.equal(persistCalls, 3, 'two failures, then the recovered save');
  assert.equal(consumed, 1, 'the cursor is committed exactly once');
  assert.equal(deliveries[0].events, 1);
  assert.match(deliveries[0].prompt, OVERFLOW_LINK);
  const failed = flushed.filter((r) => r.reason === 'overflow_persist_failed');
  assert.deepEqual(failed.map((r) => [r.status, r.overflowRetry.attempt, r.overflowRetry.retryInMs]), [['not_accepted', 1, 20], ['not_accepted', 2, 40]]);
  assert.equal(flushed.at(-1).status, 'accepted');
  assert.equal(queue.pending('ws').length, 0);
  await delay(100);
  assert.equal(persistCalls, 3, 'no stray retry after the delivery');
  assert.equal(consumed, 1);
});

test('N-02: when the backoff is exhausted the batch stays queued and untouched; close() cancels pending retries', async (t) => {
  let persistCalls = 0;
  let consumed = 0;
  const flushed = [];
  const deliveries = [];
  const queue = new WorkstreamWakeQueue({
    store: stubWakeStore(),
    isBusy: () => false,
    overflowBackoffMs: [10, 10],
    persistOverflow: async () => { persistCalls += 1; return null; },
    deliverWake: async (_ws, prompt) => { deliveries.push(prompt); return { status: 'accepted' }; },
    onFlushed: (_ws, result) => flushed.push(result),
  });
  t.after(() => queue.close());
  queue.enqueue('ws', { priority: 'P0', kind: 'notice', text: 'Y'.repeat(DEFAULT_WAKE_BATCH_MAX_BYTES + 100), consume: () => { consumed += 1; } });
  await waitFor(() => persistCalls === 3, { timeoutMs: 3_000, label: 'initial attempt plus two retries' });
  await delay(80);
  assert.equal(persistCalls, 3, 'retries stop at the end of the backoff list');
  assert.deepEqual(flushed.map((r) => r.overflowRetry?.retryInMs), [10, 10, null]);
  assert.equal(queue.pending('ws').length, 1, 'the batch is kept for the next trigger');
  assert.equal(consumed, 0);
  assert.equal(deliveries.length, 0);

  // A later trigger tries once more and, once the provider works, delivers without losing the event.
  const slow = new WorkstreamWakeQueue({
    store: stubWakeStore(),
    isBusy: () => false,
    overflowBackoffMs: [60_000],
    persistOverflow: async () => { persistCalls += 1; return null; },
    deliverWake: async () => ({ status: 'accepted' }),
  });
  slow.enqueue('ws', { priority: 'P0', kind: 'notice', text: 'Z'.repeat(DEFAULT_WAKE_BATCH_MAX_BYTES + 100) });
  await waitFor(() => persistCalls === 4, { label: 'first attempt on the second queue' });
  slow.close();
  const callsAtClose = persistCalls;
  queue.close();
  await delay(30);
  assert.equal(persistCalls, callsAtClose, 'a closed queue never retries');
});

test('N-02: the service surfaces a stuck wake overflow on the board and delivers once the space recovers', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo, extra: { wakeOverflowBackoffMs: [30, 60, 120] } });
  const { service, store, ws, wakes } = rt;
  const realWrite = service.space.writeDoc.bind(service.space);
  let broken = true;
  let writeAttempts = 0;
  service.space.writeDoc = async (input) => {
    if (broken && input.path.startsWith('system/overflow/')) {
      writeAttempts += 1;
      return { ok: false, code: 'io_error', message: 'disk full' };
    }
    return realWrite(input);
  };
  t.after(() => { service.space.writeDoc = realWrite; });
  let consumed = 0;
  for (let i = 0; i < 8; i += 1) {
    service.wakeQueue.enqueue(ws.id, {
      priority: 'P1', kind: 'notice', text: `RETRY_ITEM_${i} ${'B'.repeat(2_600)}`, consume: () => { consumed += 1; },
    });
  }
  await waitFor(() => writeAttempts >= 2, { timeoutMs: 5_000, label: 'automatic retry after the first failure' });
  assert.equal(wakes.length, 0, 'nothing truncated was delivered');
  assert.equal(consumed, 0);
  const notices = () => store.listBoardEvents(ws.id).filter((e) => e.from === 'host' && /无法转存到共享文档空间/.test(e.summary));
  assert.equal(notices().length, 1, 'the person sees one notice, not one per retry');

  broken = false;
  await waitFor(() => wakes.length === 1, { timeoutMs: 5_000, label: 'wake delivered after recovery' });
  assert.match(wakes[0], OVERFLOW_LINK);
  assert.match(wakes[0], /RETRY_ITEM_0/);
  assert.equal(consumed, 8, 'each cursor was committed exactly once');
  assert.equal(service.wakeQueue.pending(ws.id).length, 0);
  await delay(250);
  assert.equal(wakes.length, 1);
});

test('spawning a writable Antigravity agent appends exactly one host risk notice; other CLIs none', async (t) => {
  const root = tmpDir(t);
  const { service, store, ws } = await makeRuntime(t, { root, repo: makeRepo(root), availableClis: ['codex', 'claude', 'antigravity'] });
  const caller = userCaller(service, ws.id);
  await service.spawnAgent(caller, { handle: 'agy', cli: 'antigravity', brief: 'write code' });
  await service.spawnAgent(caller, { handle: 'cdx', cli: 'codex', brief: 'write code' });
  const notices = store.listBoardEvents(ws.id).filter((e) => e.kind === 'agent-outcome' && e.from === 'host' && e.summary.includes('风险提示'));
  assert.equal(notices.length, 1);
  assert.ok(notices[0].summary.includes('@agy'), notices[0]?.summary);
  assert.deepEqual(notices[0].to, ['orchestrator']);
});

test('SpawnAgent rejects an unknown policyCap instead of silently widening the agent', async (t) => {
  const root = tmpDir(t);
  const { service, store, ws } = await makeRuntime(t, { root, repo: makeRepo(root) });
  const caller = userCaller(service, ws.id);
  await assert.rejects(service.spawnAgent(caller, { handle: 'dev', cli: 'codex', brief: 'work', policyCap: 'yolo' }), (error) => {
    assert.equal(error.code, 'invalid_argument');
    assert.match(error.message, /yolo/);
    return true;
  });
  assert.equal(store.listAgents(ws.id, { includeArchived: true }).filter((a) => a.handle === 'dev').length, 0, 'no agent was created');
});

test('standalone turn wakes distinguish reports, silent turns, failures and a lost writer', async t => {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), behaviors: {
    probe: async ({ turn, call, driver }) => {
      if (turn === 1 || turn === 3) await call('SendMessage', { sessionId: 'orchestrator', message: 'report ' + turn });
      if (turn === 3) throw new Error('model crashed');
      if (turn === 4) {
        driver.hung = true;
        driver.spec.events.onExit('transport lost');
        driver.confirmExit();
      }
      return 'tail ' + turn;
    },
  } });
  rt.busy.value = true;
  const { service, store, ws } = rt;
  const user = service.personCaller(ws.id);
  const { agentId } = await service.spawnAgent(user, { handle: 'probe', cli: 'codex', readOnly: true, brief: 'first' });
  const notices = () => service.wakeQueue.pending(ws.id).filter(e => e.kind === 'notice').map(e => e.text);
  const agent = () => store.getAgent(ws.id, agentId);
  await waitFor(() => agent().turnCount === 1);
  assert.deepEqual(notices(), []);
  for (const turn of [2, 3, 4]) {
    await service.sendMessage(user, { sessionId: agentId, message: 'next ' + turn });
    await waitFor(() => turn === 4 ? agent().lastOutcomeUnknown : agent().turnCount === turn);
  }
  assert.equal(notices().length, 3);
  assert.match(notices()[0], /\[silent\].*tail 2/);
  assert.match(notices()[1], /\[failed\].*model crashed/);
  assert.match(notices()[2], /\[exited\].*probe.*InspectAgentOutcome/);
  assert.equal(service.wakeQueue.pending(ws.id).filter(e => e.kind === 'agent-message').length, 2);
  assert.ok(store.listBoardEvents(ws.id).some(e => e.to?.includes('orchestrator') && e.summary.includes('结果未知')));
});

test('a listener that ends a turn quietly does not wake the Orchestrator, a failed turn does', async t => {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), behaviors: {
    watch: async ({ turn }) => {
      if (turn === 2) throw new Error('quota exceeded');
      return 'nothing new';
    },
  } });
  rt.busy.value = true;
  const { service, store, ws } = rt;
  const user = service.personCaller(ws.id);
  const { agentId } = await service.spawnAgent(user, { handle: 'watch', cli: 'codex', role: 'listener', readOnly: true, brief: 'watch alerts' });
  const notices = () => service.wakeQueue.pending(ws.id).filter(e => e.kind === 'notice').map(e => e.text);
  await waitFor(() => store.getAgent(ws.id, agentId).turnCount === 1);
  assert.deepEqual(notices(), []);
  await service.sendMessage(user, { sessionId: agentId, message: 'check again' });
  await waitFor(() => store.getAgent(ws.id, agentId).turnCount === 2);
  assert.equal(notices().length, 1);
  assert.match(notices()[0], /\[failed\].*quota exceeded/);
});

test('moving the task to in_review counts as the turn report; a turn the CLI interrupted itself is told apart from a failure', async t => {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), behaviors: {
    dev: async ({ turn, call, driver }) => {
      if (turn === 1) {
        await call('UpdateTask', { taskId: 'TASK-1', status: 'in_review' });
        return 'ready for review';
      }
      driver.hung = true;
      driver.busy = false;
      driver.spec.events.onTurnCompleted(driver.latestTurnKey, { turnId: driver.latestTurnKey, stopReason: 'interrupted', finalText: '', diff: null, usage: null, error: null });
      return '';
    },
  } });
  rt.busy.value = true;
  const { service, store, ws } = rt;
  const user = service.personCaller(ws.id);
  service.createTask(user, { title: 'feature' });
  const { agentId } = await service.spawnAgent(user, { handle: 'dev', cli: 'codex', readOnly: true, brief: 'build', taskId: 'TASK-1' });
  const wakes = () => service.wakeQueue.pending(ws.id);
  await waitFor(() => store.getAgent(ws.id, agentId).turnCount === 1);
  assert.deepEqual(wakes().map(e => e.kind), ['task-in-review'], 'one wake for the turn, no [silent] notice');
  await service.sendMessage(user, { sessionId: agentId, message: 'one more thing' });
  await waitFor(() => store.getAgent(ws.id, agentId).turnCount === 2);
  const notices = wakes().filter(e => e.kind === 'notice').map(e => e.text);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /@dev TASK-1 \[interrupted\]/);
  assert.doesNotMatch(notices[0], /\[failed\]/);
});

test('B2: archiving frees the runner timeline maps; a revived agent keeps its seqs rising; deleting the Workstream forgets them', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  let turns = 0;
  const rt = await makeRuntime(t, { root, repo, behaviors: { keeper: async () => { turns += 1; return `turn ${turns}`; } } });
  const { service, store, ws } = rt;
  const user = service.personCaller(ws.id);
  const runner = service.runner;
  const spawned = await service.spawnAgent(user, { handle: 'keeper', cli: 'codex', readOnly: true, brief: 'first' });
  const id = spawned.agentId;
  const idleAfter = (n) => waitFor(() => store.getAgent(ws.id, id)?.turnCount === n && store.getAgent(ws.id, id).status === 'idle'
    && !runner.isRunning(id), { label: `turn ${n} idle` });
  await idleAfter(1);
  const live = runner.agentTimeline(id);
  assert.equal(live.turns.length, 1);
  assert.equal(runner.timelineFootprint(id).live, true);
  assert.ok(runner.timelineFootprint(id).recent > 0);

  await service.archiveAgent(user, { sessionId: id, keepWorkspace: true });
  const releasedSeq = runner.timelineSeq(id);
  assert.ok(releasedSeq > 0);
  assert.deepEqual(runner.timelineFootprint(id), { live: false, recent: 0, seq: true, released: true },
    'the live timeline and recent lines are freed; only the two seq numbers stay');
  assert.equal(runner.agentTimeline(id), null);
  const measured = await runner.measureOutcome(store.getAgent(ws.id, id));
  assert.equal(measured.snapshot.timelineSeq, releasedSeq, 'the outcome seq ackTokens bind does not restart at 0 after archive');

  // The archived transcript is rebuilt from durable history, after the header seq the renderer already saw.
  const reloaded = await service.loadedAgentTimeline({ workstreamId: ws.id, id });
  assert.equal(reloaded.turns.length, 1);
  assert.equal(reloaded.turns[0].key, live.turns[0].key);
  assert.ok(reloaded.seq > live.seq, `rebuilt header seq ${reloaded.seq} must exceed the released ${live.seq}`);
  assert.equal(runner.timelineFootprint(id).released, false, 'the rebuilt timeline carries the seq now');

  const revived = await service.sendMessage(user, { sessionId: id, message: 'second' });
  assert.equal(revived.revived, true);
  await idleAfter(2);
  const after = runner.agentTimeline(id);
  assert.deepEqual(after.turns.map((turn) => turn.key).slice(0, 1), [live.turns[0].key], 'earlier turns stay in front');
  assert.equal(after.turns.length, 2);
  assert.ok(after.turns[1].generation > after.turns[0].generation, 'new turn keys continue after the stored ones');
  assert.ok(after.seq > reloaded.seq);
  assert.ok(runner.timelineSeq(id) > releasedSeq, 'the outcome seq keeps rising across the revival');

  await service.deleteWorkstream(ws.id, { force: true });
  assert.deepEqual(runner.timelineFootprint(id), { live: false, recent: 0, seq: false, released: false }, 'a deleted Workstream leaves nothing behind');
});

test('A6: wake overflow is written only to an idle target, under one deterministic path per wake', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const { store, ws, service, wakes, wakeResult, busy } = await makeRuntime(t, { root, repo });

  // 1. A busy target gets no overflow write at all.
  let orchBusy = true;
  let busyAfterNextWrite = false;
  const keys = [];
  let delivered = 0;
  const q = new WorkstreamWakeQueue({
    store,
    isBusy: () => orchBusy,
    persistOverflow: async ({ key }) => {
      keys.push(key);
      if (busyAfterNextWrite) {
        busyAfterNextWrite = false;
        orchBusy = true;
      }
      return `system/overflow/${key.replace(/[^a-z0-9]/gi, '_').slice(0, 40)}.md`;
    },
    deliverWake: async () => { delivered += 1; return { status: 'accepted' }; },
    maxEventBytes: 300,
    windowMs: 5,
  });
  t.after(() => q.close());
  q.enqueue(ws.id, { priority: 'P1', kind: 'notice', text: 'A'.repeat(600) });
  q.enqueue(ws.id, { priority: 'P1', kind: 'notice', text: 'B'.repeat(600) });
  assert.deepEqual(await q.flush(ws.id), { status: 'busy' });
  assert.equal(keys.length, 0, 'no overflow document is written for a busy target');

  // 2. The target turns busy after the first event document: the second one is not written this attempt.
  orchBusy = false;
  busyAfterNextWrite = true;
  assert.deepEqual(await q.flush(ws.id), { status: 'busy' });
  assert.equal(keys.length, 1, 'stops before the next overflow write');
  assert.equal(q.pending(ws.id).length, 2, 'the batch goes back untouched');
  assert.equal(delivered, 0);

  // 3. The retry derives the same keys from the same events.
  orchBusy = false;
  const firstKey = keys[0];
  keys.length = 0;
  const ok = await q.flush(ws.id);
  assert.equal(ok.status, 'accepted');
  assert.equal(keys.length, 2);
  assert.equal(keys[0], firstKey, 'the same event persists under the same key on retry');
  assert.match(firstKey, /^event:/);
  assert.notEqual(keys[0], keys[1]);

  // 4. End to end: a refused delivery is retried with the same overflow document, never a second one.
  const overflowDocs = async () => (await service.space.listDocs(ws.id)).filter((d) => d.path.startsWith('system/overflow/'));
  const docsBefore = (await overflowDocs()).length;
  wakeResult.value = { status: 'not_accepted', reason: 'driver not ready' };
  busy.value = false;
  service.wakeQueue.enqueue(ws.id, { priority: 'P0', kind: 'doc-comment', text: `LONG_${'Z'.repeat(6_000)}_END` });
  await waitFor(() => wakes.length >= 1, { label: 'first (refused) wake' });
  wakeResult.value = { status: 'accepted' };
  service.wakeQueue.notifySessionIdle(ws.id);
  await waitFor(() => wakes.length >= 2, { label: 'retried wake' });
  const link = (prompt) => /\[查看完整内容\]\(document:\/\/(system\/overflow\/[^)]+\.md)\)/.exec(prompt)?.[1];
  assert.ok(link(wakes[0]), wakes[0]);
  assert.equal(link(wakes[1]), link(wakes[0]), 'the retry links the same overflow document');
  assert.match(link(wakes[0]), /^system\/overflow\/wake-[A-Za-z0-9_-]+-[0-9a-f]{24}\.md$/);
  const docs = await overflowDocs();
  assert.equal(docs.length, docsBefore + 1, 'one overflow document per wake event, however often it is retried');
  assert.equal(docs.find((d) => d.path === link(wakes[0])).version, 1, 'identical bytes are not rewritten');
  const saved = await service.space.getDoc(ws.id, link(wakes[0]));
  assert.match(saved.content.toString('utf8'), /LONG_Z+_END/);
});

test('A5: a wake delivery that never answers settles as unknown after the host timeout, is never re-sent, and later wakes flow again', async (t) => {
  let suspended = false;
  const marked = [];
  const deliveries = [];
  let next = () => new Promise(() => {});
  const queue = new WorkstreamWakeQueue({
    windowMs: 10,
    deliverTimeoutMs: 80,
    store: {
      isWakeSuspended: () => suspended,
      markAgentOutcomeUnknown: (_ws, id, reason) => { suspended = true; marked.push({ id, reason }); },
      getWorkstream: () => ({ title: 'T', orchestratorAgentId: 'orch' }),
    },
    isBusy: () => false,
    deliverWake: async (_ws, prompt) => {
      deliveries.push(prompt);
      return next();
    },
  });
  t.after(() => queue.close());
  queue.enqueue('ws', { priority: 'P0', kind: 'notice', text: 'first wake' });
  await waitFor(() => deliveries.length === 1, { timeoutMs: 1_000, label: 'first delivery' });
  assert.equal(queue.isInFlight('ws'), true);
  await waitFor(() => marked.length === 1, { timeoutMs: 2_000, label: 'timeout settled as unknown' });
  assert.equal(marked[0].id, 'orch');
  assert.match(marked[0].reason, /wake_deliver_timeout/);
  assert.equal(queue.isInFlight('ws'), false, 'the in-flight slot is released');
  assert.deepEqual(queue.pending('ws'), [], 'the batch is consumed, not put back');

  queue.enqueue('ws', { priority: 'P0', kind: 'notice', text: 'second wake' });
  await delay(150);
  assert.equal(deliveries.length, 1, 'nothing is re-sent while the outcome is unknown');
  assert.deepEqual(queue.pending('ws').map((e) => e.text), ['second wake']);

  // The person clears the unknown outcome: the next wake goes out normally, without the first batch.
  suspended = false;
  next = async () => ({ status: 'accepted' });
  queue.notifySessionIdle('ws');
  await waitFor(() => deliveries.length === 2, { timeoutMs: 1_000, label: 'next wake delivered' });
  assert.match(deliveries[1], /second wake/);
  assert.doesNotMatch(deliveries[1], /first wake/);
  await waitFor(() => !queue.isInFlight('ws'), { timeoutMs: 1_000 });
  assert.deepEqual(queue.pending('ws'), []);
});

test('C1: sweepInFlight reports a stuck wake once at the limit and once at twice it, without cancelling it', async (t) => {
  let clock = 1_000_000;
  let release;
  const queue = new WorkstreamWakeQueue({
    windowMs: 10,
    deliverTimeoutMs: 0,
    now: () => clock,
    store: {
      isWakeSuspended: () => false,
      markAgentOutcomeUnknown: () => {},
      getWorkstream: () => ({ title: 'T', orchestratorAgentId: 'orch' }),
    },
    isBusy: () => false,
    deliverWake: () => new Promise((resolve) => { release = resolve; }),
  });
  t.after(() => queue.close());
  queue.enqueue('ws', { priority: 'P0', kind: 'notice', text: 'stuck' });
  await waitFor(() => queue.isInFlight('ws') && release, { timeoutMs: 1_000 });
  assert.deepEqual(queue.sweepInFlight(60_000), []);
  clock += 61_000;
  assert.deepEqual(queue.sweepInFlight(60_000), [{ key: 'ws', ageMs: 61_000, escalated: false }]);
  assert.deepEqual(queue.sweepInFlight(60_000), [], 'once per level');
  clock += 60_000;
  assert.deepEqual(queue.sweepInFlight(60_000), [{ key: 'ws', ageMs: 121_000, escalated: true }]);
  assert.deepEqual(queue.sweepInFlight(60_000), []);
  assert.equal(queue.isInFlight('ws'), true, 'observability only: still in flight');
  release({ status: 'accepted' });
  await waitFor(() => !queue.isInFlight('ws'), { timeoutMs: 1_000 });
  assert.deepEqual(queue.sweepInFlight(60_000), []);
});

// TASK-4: Workstream tool gaps -------------------------------------------------------------------

async function callRaw(creds, tool, args, expect) {
  const res = await rawCall(creds, tool, args);
  if (typeof expect === 'number') assert.equal(res.status, expect, `${tool} ${JSON.stringify(args)} → ${JSON.stringify(res.body)}`);
  else if (typeof expect === 'string') assert.equal(res.body.code, expect, `${tool} ${JSON.stringify(args)} → ${JSON.stringify(res.body)}`);
  return res.body;
}

function markReadOnly(t, store, wsId) {
  const real = store.isWorkstreamReadOnly.bind(store);
  store.isWorkstreamReadOnly = (id) => id === wsId || real(id);
  const restore = () => { store.isWorkstreamReadOnly = real; };
  t.after(restore);
  return restore;
}

test('TASK-4 SpaceDoc(delete): CAS on expectedVersion, not_found, protected prefixes, read-only and a refreshed listing', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const { service, store, ws } = await makeRuntime(t, { root, repo });
  service.tasks.createTask(ws.id, { title: 'mine' });
  const dev = store.insertAgent(ws.id, { role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'codex', cwd: repo, taskId: 'TASK-1' });
  const orch = service.orchestratorCredentials(ws.id);
  const devCreds = service.issueAgentCredentials(ws.id, dev.id);

  await callRaw(orch, 'SpaceDoc', { action: 'write', path: 'notes/a.md', content: '# A\n' }, 200);
  await callRaw(orch, 'SpaceDoc', { action: 'edit', path: 'notes/a.md', oldText: '# A', newText: '# A2', baseVersion: 1 }, 200);
  const stale = await callRaw(devCreds, 'SpaceDoc', { action: 'delete', path: 'notes/a.md', expectedVersion: 1 }, 'operation_rejected');
  assert.equal(stale.data.reason, 'version_conflict');
  assert.equal(stale.data.currentVersion, 2);
  await callRaw(devCreds, 'SpaceDoc', { action: 'delete', path: 'notes/a.md', expectedVersion: 0 }, 'invalid_argument');
  assert.equal((await callRaw(devCreds, 'SpaceDoc', { action: 'read', path: 'notes/a.md' }, 200)).result.content, '# A2\n', 'a refused delete keeps the doc');

  const removed = (await callRaw(devCreds, 'SpaceDoc', { action: 'delete', path: 'notes/a.md', expectedVersion: 2 }, 200)).result;
  assert.deepEqual(removed, { deleted: true, path: 'notes/a.md', version: 2 });
  const listed = (await callRaw(orch, 'SpaceDoc', { action: 'list' }, 200)).result;
  assert.equal(JSON.stringify(listed).includes('notes/a.md'), false, 'the listing no longer shows the deleted doc');
  await callRaw(orch, 'SpaceDoc', { action: 'read', path: 'notes/a.md' }, 'not_found');
  await callRaw(orch, 'SpaceDoc', { action: 'delete', path: 'notes/a.md' }, 'not_found');
  await callRaw(orch, 'SpaceDoc', { action: 'delete', path: 'notes/never.md' }, 'not_found');
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.kind === 'doc-published' && /删除 notes\/a\.md（v2）/.test(e.summary)));
  // The path is free again: a new doc starts over at v1.
  assert.equal((await callRaw(orch, 'SpaceDoc', { action: 'write', path: 'notes/a.md', content: 'again\n' }, 200)).result.doc.version, 1);
  // Unconditional delete (no expectedVersion) works too.
  assert.equal((await callRaw(orch, 'SpaceDoc', { action: 'delete', path: 'notes/a.md' }, 200)).result.deleted, true);

  // setup-notes/ and system/ belong to the coordinators.
  await callRaw(orch, 'SpaceDoc', { action: 'write', path: 'setup-notes/env.md', content: '# Env\n' }, 200);
  const denied = await callRaw(devCreds, 'SpaceDoc', { action: 'delete', path: 'setup-notes/env.md' }, 403);
  assert.equal(denied.code, 'permission_denied');
  await callRaw(devCreds, 'SpaceDoc', { action: 'delete', path: 'System/overflow/x.md' }, 403);
  await callRaw(devCreds, 'SpaceDoc', { action: 'delete', path: './setup-notes/../setup-notes/env.md' }, 403);
  assert.equal((await callRaw(orch, 'SpaceDoc', { action: 'delete', path: 'setup-notes/env.md' }, 200)).result.deleted, true);

  // A read-only Workstream refuses delete at the entry.
  await callRaw(orch, 'SpaceDoc', { action: 'write', path: 'keep.md', content: 'k\n' }, 200);
  const restore = markReadOnly(t, store, ws.id);
  await callRaw(orch, 'SpaceDoc', { action: 'delete', path: 'keep.md' }, 'state_read_only');
  restore();
  assert.equal((await callRaw(orch, 'SpaceDoc', { action: 'read', path: 'keep.md' }, 200)).result.content, 'k\n');
});

test('TASK-4 AskUser.detailedContext: validated, persisted across a restart, legacy cards unaffected', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  const orch = rt.service.orchestratorCredentials(rt.ws.id);
  const detail = '## 背景\n\n- 方案 A：快\n- 方案 B：稳\n\n```ts\nconst x = 1;\n```';
  const asked = (await callRaw(orch, 'AskUser', { questions: [{ ...question('方案'), detailedContext: `${detail}  \n\n` }, question('旧卡')] }, 200)).result;
  const item = rt.store.listAskUserItems(rt.ws.id).find((i) => i.id === asked.askId);
  assert.equal(item.questions[0].detailedContext, detail, 'trailing whitespace is trimmed');
  assert.equal('detailedContext' in item.questions[1], false, 'a question without it stays as before');
  const blank = (await callRaw(orch, 'AskUser', { questions: [{ ...question('空白'), detailedContext: '   \n ' }] }, 200)).result;
  assert.equal('detailedContext' in rt.store.listAskUserItems(rt.ws.id).find((i) => i.id === blank.askId).questions[0], false);
  await callRaw(orch, 'AskUser', { questions: [{ ...question('超长'), detailedContext: 'x'.repeat(16_001) }] }, 'invalid_argument');
  await callRaw(orch, 'AskUser', { questions: [{ ...question('类型'), detailedContext: 42 }] }, 'invalid_argument');
  assert.equal((await callRaw(orch, 'AskUser', { questions: [{ ...question('上限'), detailedContext: 'y'.repeat(16_000) }] }, 200)).result.status, 'pending');

  await rt.close();
  const reopened = await makeRuntime(t, { root, repo, workstreamId: rt.ws.id });
  const again = reopened.store.listAskUserItems(rt.ws.id).find((i) => i.id === asked.askId);
  assert.equal(again.questions[0].detailedContext, detail, 'detailedContext survives a restart');
  assert.equal('detailedContext' in again.questions[1], false);
});

test('TASK-4 SendMessage.attachments: own-workspace files only, realpath-checked, published under system/attachments/', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const state = {};
  const rt = await makeRuntime(t, {
    root, repo,
    behaviors: { reader: async ({ prompt }) => { state.prompt = prompt; return 'read it'; } },
  });
  const { service, store, ws, wakes } = rt;
  service.tasks.createTask(ws.id, { title: 'mine' });
  const agentCwd = join(root, 'dev-wt');
  const outside = join(root, 'outside');
  mkdirSync(agentCwd, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(agentCwd, 'notes.txt'), '日志：全部通过\n');
  writeFileSync(join(agentCwd, 'shot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  writeFileSync(join(agentCwd, 'blob.bin'), Buffer.from([0xff, 0xfe, 0x00, 0x81, 0x00, 0xc3]));
  writeFileSync(join(outside, 'secret.txt'), 'secret\n');
  symlinkSync(outside, join(agentCwd, 'link'), 'junction');
  const dev = store.insertAgent(ws.id, { role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'codex', cwd: agentCwd, taskId: 'TASK-1' });
  const devCreds = service.issueAgentCredentials(ws.id, dev.id);
  const send = (attachments, expect) => callRaw(devCreds, 'SendMessage', { sessionId: 'orchestrator', message: '附件见下', attachments }, expect);

  const ok = (await send([join(agentCwd, 'notes.txt'), join(agentCwd, 'shot.png')], 200)).result;
  assert.equal(ok.attachments.length, 2);
  for (const a of ok.attachments) {
    assert.match(a.path, /^system\/attachments\/[^/]+-dev-[0-9a-f]{6}\/(notes\.txt|shot\.png)$/);
    assert.equal('localPath' in a, false, 'the sender never sees host paths');
  }
  assert.deepEqual(ok.attachments.map((a) => a.mime).sort(), ['image/png', 'text/plain']);
  const textDoc = ok.attachments.find((a) => a.name === 'notes.txt');
  const orch = service.orchestratorCredentials(ws.id);
  assert.equal((await callRaw(orch, 'SpaceDoc', { action: 'read', path: textDoc.path }, 200)).result.content, '日志：全部通过\n');
  await waitFor(() => wakes.some((w) => w.includes(textDoc.path)), { timeoutMs: 10_000, label: 'wake with the attachment list' });
  assert.match(wakes.find((w) => w.includes(textDoc.path)), /\[attachments\]/);
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.kind === 'agent-message' && e.refs.some((r) => r.type === 'doc' && r.value === textDoc.path)));
  // Attachment copies are host-owned: nobody rewrites them.
  for (const creds of [devCreds, orch]) {
    const rewrite = await callRaw(creds, 'SpaceDoc', { action: 'write', path: textDoc.path, content: 'x' }, 'operation_rejected');
    assert.equal(rewrite.data.reason, 'attachments_read_only');
  }
  assert.equal((await callRaw(devCreds, 'SpaceDoc', { action: 'delete', path: textDoc.path }, 403)).code, 'permission_denied');

  const before = store.listBoardEvents(ws.id).length;
  const dotdot = `${agentCwd}${sep}..${sep}dev-wt${sep}notes.txt`;
  assert.equal((await send([dotdot], 403)).code, 'permission_denied');
  assert.equal((await send([join(outside, 'secret.txt')], 403)).code, 'permission_denied');
  assert.equal((await send([join(agentCwd, 'link', 'secret.txt')], 403)).code, 'permission_denied', 'a junction cannot escape the workspace');
  assert.equal((await send([join(repo, 'README.md')], 403)).code, 'permission_denied', 'a sub-agent may not attach from the main checkout');
  const missing = await send([join(agentCwd, 'nope.txt')], 'invalid_argument');
  assert.equal(missing.data.reason, 'file_not_found');
  const many = await send(Array.from({ length: 9 }, () => join(agentCwd, 'notes.txt')), 'invalid_argument');
  assert.equal(many.data.reason, 'too_many_attachments');
  await send(['notes.txt'], 'invalid_argument');
  mkdirSync(join(agentCwd, 'sub'));
  await send([join(agentCwd, 'sub')], 'invalid_argument');
  await send([agentCwd], 403);
  assert.equal((await send([join(agentCwd, 'blob.bin')], 'invalid_argument')).data.reason, 'unsupported_mime');
  await send('notes.txt', 'invalid_argument');
  assert.equal(store.listBoardEvents(ws.id).length, before, 'a refused message records nothing');
  assert.equal(JSON.stringify((await callRaw(orch, 'SpaceDoc', { action: 'list' }, 200)).result).match(/system\/attachments\//g)?.length ?? 0, 2,
    'refused messages publish no attachment');

  // The Orchestrator attaches from its repositories; the sub-agent receives the structured list.
  const spawned = await callRaw(orch, 'SpawnAgent', { handle: 'reader', cli: 'codex', taskId: 'TASK-1', readOnly: true, brief: 'Wait for files.' }, 200);
  assert.ok(spawned.result.agentId);
  await waitFor(() => agentByHandle(store, ws.id, 'reader')?.status === 'idle', { label: 'reader idle' });
  assert.equal((await callRaw(orch, 'SendMessage', { sessionId: 'reader', message: 'see', attachments: [join(outside, 'secret.txt')] }, 403)).code, 'permission_denied');
  const toReader = (await callRaw(orch, 'SendMessage', { sessionId: 'reader', message: '请读 README', attachments: [join(repo, 'README.md')] }, 200)).result;
  assert.equal(toReader.attachments.length, 1);
  assert.match(toReader.attachments[0].path, /^system\/attachments\/.+-orchestrator-[0-9a-f]{6}\/README\.md$/);
  await waitFor(() => state.prompt?.includes('请读 README'), { label: 'reader got the message' });
  assert.match(state.prompt, /\[attachments\]/);
  assert.ok(state.prompt.includes(toReader.attachments[0].path));
  assert.equal(state.prompt.includes(repo), false, 'a sub-agent recipient never gets host-local paths');
});

test('TASK-4 RequestAttention: heading slugs with -2 dedupe, unmatched heading lists anchors, board event, roles and read-only', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const { service, store, ws } = await makeRuntime(t, { root, repo });
  service.tasks.createTask(ws.id, { title: 'mine' });
  const dev = store.insertAgent(ws.id, { role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'codex', cwd: repo, taskId: 'TASK-1' });
  const watcher = store.insertAgent(ws.id, { role: 'listener', title: 'watcher', handle: 'watcher', cliId: 'codex', cwd: repo, readOnly: true });
  const orch = service.orchestratorCredentials(ws.id);
  const devCreds = service.issueAgentCredentials(ws.id, dev.id);
  const doc = '# 迁移计划\n\n## Data migration\n\ntext\n\n## Data migration\n\nmore\n\n```md\n# not a heading\n```\n\nSetext *Title*\n---\n\n### [链接](https://x.test) `code`\n';
  await callRaw(orch, 'SpaceDoc', { action: 'write', path: 'specs/plan.md', content: doc }, 200);

  const second = (await callRaw(orch, 'RequestAttention', { note: '请看第二次迁移', target: 'document://specs/plan.md#data-migration-2' }, 200)).result;
  assert.equal(second.path, 'specs/plan.md');
  assert.deepEqual(second.heading, { slug: 'data-migration-2', text: 'Data migration' });
  assert.equal(typeof second.boardEventId, 'number');
  const event = store.listBoardEvents(ws.id).find((e) => e.seq === second.boardEventId);
  assert.equal(event.kind, 'ask-user');
  assert.equal(event.channel, 'attention');
  assert.equal(event.from, 'orchestrator');
  assert.deepEqual(event.to, ['user']);
  assert.equal(event.summary, '请看第二次迁移');
  assert.deepEqual(event.refs, [{ type: 'doc', value: 'document://specs/plan.md#data-migration-2' }]);

  // A fragment typed from the heading text resolves to the first matching slug.
  assert.deepEqual((await callRaw(orch, 'RequestAttention', { note: 'x', target: 'document://specs/plan.md#Data Migration' }, 200)).result.heading,
    { slug: 'data-migration', text: 'Data migration' });
  assert.deepEqual((await callRaw(orch, 'RequestAttention', { note: 'x', target: 'document://specs/plan.md#%E8%BF%81%E7%A7%BB%E8%AE%A1%E5%88%92' }, 200)).result.heading,
    { slug: '迁移计划', text: '迁移计划' });
  const miss = (await callRaw(orch, 'RequestAttention', { note: 'x', target: 'document://specs/plan.md#nope' }, 200)).result;
  assert.equal(miss.heading, null);
  assert.deepEqual(miss.headings, ['迁移计划', 'data-migration', 'data-migration-2', 'setext-title', '链接-code']);
  assert.equal(store.listBoardEvents(ws.id).find((e) => e.seq === miss.boardEventId).refs[0].value, 'document://specs/plan.md');
  const whole = (await callRaw(orch, 'RequestAttention', { note: '整篇', target: 'document://specs/plan.md' }, 200)).result;
  assert.equal(whole.heading, null);
  assert.equal('headings' in whole, false);

  await callRaw(orch, 'RequestAttention', { note: 'x', target: 'document://specs/missing.md' }, 'not_found');
  await callRaw(orch, 'RequestAttention', { note: 'x', target: 'specs/plan.md' }, 'invalid_argument');
  await callRaw(orch, 'RequestAttention', { note: '', target: 'document://specs/plan.md' }, 'invalid_argument');
  await callRaw(orch, 'RequestAttention', { note: '长'.repeat(301), target: 'document://specs/plan.md' }, 'invalid_argument');
  assert.equal((await callRaw(orch, 'RequestAttention', { note: '长'.repeat(300), target: 'document://specs/plan.md' }, 200)).result.path, 'specs/plan.md');

  // A task agent may point the person at a doc; the event carries its task.
  const fromDev = (await callRaw(devCreds, 'RequestAttention', { note: '报告写好了', target: 'document://specs/plan.md#setext-title' }, 200)).result;
  const devEvent = store.listBoardEvents(ws.id).find((e) => e.seq === fromDev.boardEventId);
  assert.equal(devEvent.from, 'dev');
  assert.equal(devEvent.taskId, 'TASK-1');
  // Listeners and the person cannot.
  await callRaw(service.issueAgentCredentials(ws.id, watcher.id), 'RequestAttention', { note: 'x', target: 'document://specs/plan.md' }, 403);
  await callRaw(service.userCredentials(ws.id), 'RequestAttention', { note: 'x', target: 'document://specs/plan.md' }, 403);
  // Read-only Workstreams refuse it.
  const count = store.listBoardEvents(ws.id).length;
  markReadOnly(t, store, ws.id);
  await callRaw(orch, 'RequestAttention', { note: 'x', target: 'document://specs/plan.md' }, 'state_read_only');
  assert.equal(store.listBoardEvents(ws.id).length, count);
});

test('TASK-4 task-agent AskUser: own cards only, answers go back to the asking agent, deleted agents fall back to the Orchestrator', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const state = { prompts: [] };
  const rt = await makeRuntime(t, {
    root, repo,
    behaviors: {
      dev: async ({ prompt, call }) => {
        state.prompts.push(prompt);
        if (prompt.includes('[AskUser ')) return 'got the answer';
        state.asked = await call('AskUser', { questions: [{ ...question('数据库'), detailedContext: '## 选项\n\nA 是 SQLite。' }] });
        return 'asked';
      },
    },
  });
  const { service, store, ws, wakes } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.call('CreateTask', { title: 'Build' });
  await orch.call('CreateTask', { title: 'Other' });
  await orch.call('SpawnAgent', { handle: 'dev', cli: 'codex', taskId: 'TASK-1', readOnly: true, brief: 'Ask the person which database.' });
  await waitFor(() => state.asked && agentByHandle(store, ws.id, 'dev')?.status === 'idle', { label: 'dev asked and idle' });
  assert.equal(state.asked.status, 'pending');
  assert.equal(state.asked.taskId, 'TASK-1', 'a task agent card is bound to its own task');
  assert.equal(state.asked.askedBy.handle, 'dev');
  assert.equal(state.asked.pendingCount, 1);
  const devAsk = store.listAskUserItems(ws.id).find((i) => i.id === state.asked.askId);
  assert.equal(devAsk.askedByAgentId, agentByHandle(store, ws.id, 'dev').id);
  assert.equal(devAsk.questions[0].detailedContext, '## 选项\n\nA 是 SQLite。');

  // The Orchestrator's own card is out of the task agent's reach.
  const orchAsk = await orch.call('AskUser', { questions: [question('发布')] });
  const devCreds = service.issueAgentCredentials(ws.id, agentByHandle(store, ws.id, 'dev').id);
  await callRaw(devCreds, 'AskUser', { questions: [question('别的任务')], taskId: 'TASK-2' }, 403);
  await callRaw(devCreds, 'AskUser', { questions: [question('替换')], supersedes: [orchAsk.askId] }, 403);
  await callRaw(devCreds, 'WithdrawAskUser', { askIds: [orchAsk.askId] }, 403);
  const listed = (await callRaw(devCreds, 'WithdrawAskUser', {}, 200)).result;
  assert.deepEqual(listed.pending.map((p) => p.id), [devAsk.id], 'a task agent lists only its own cards');
  assert.equal(store.listAskUserItems(ws.id).find((i) => i.id === orchAsk.askId).status, 'pending');

  // The person answers the task agent's card: the answer reaches @dev, not a P0 Orchestrator wake.
  const answered = service.answerAskUser(ws.id, devAsk.id, { 0: { selectedLabels: ['B'], customText: '用 Postgres' } });
  assert.equal(answered.routedTo, 'agent');
  assert.equal(answered.item.status, 'answered');
  await waitFor(() => state.prompts.some((p) => p.includes(`[AskUser ${devAsk.id}]`)), { label: 'answer delivered to dev' });
  assert.match(state.prompts.find((p) => p.includes(`[AskUser ${devAsk.id}]`)), /数据库：B、用 Postgres/);
  assert.equal(wakes.some((w) => w.includes('[ask-user-answer]') && w.includes(devAsk.id)), false, 'no P0 answer wake for a task agent card');
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.kind === 'agent-message' && e.from === 'user' && e.to?.includes('dev') && e.summary.includes(devAsk.id)));

  // Orchestrator cards behave as before.
  const own = service.answerAskUser(ws.id, orchAsk.askId, { 0: { selectedLabels: ['A'] } });
  assert.equal(own.routedTo, 'orchestrator');
  await waitFor(() => wakes.some((w) => /\[P0\]\[ask-user-answer\]/.test(w) && w.includes(orchAsk.askId)), { timeoutMs: 5_000, label: 'P0 wake for the Orchestrator card' });

  // An agent whose workspace was deleted cannot take the answer: it goes to the Orchestrator.
  await waitFor(() => agentByHandle(store, ws.id, 'dev')?.status === 'idle', { label: 'dev idle again' });
  const gone = store.insertAgent(ws.id, { role: 'task-agent', title: 'gone', handle: 'gone', cliId: 'codex', cwd: repo, taskId: 'TASK-2' });
  const goneAsk = (await callRaw(service.issueAgentCredentials(ws.id, gone.id), 'AskUser', { questions: [question('收尾')] }, 200)).result;
  store.archiveAgent(ws.id, gone.id, { keepWorkspace: false });
  assert.equal(store.getAgent(ws.id, gone.id).archived, 'computer-deleted');
  const fallback = service.dismissAskUser(ws.id, goneAsk.askId);
  assert.equal(fallback.routedTo, 'orchestrator');
  assert.match(fallback.fallbackReason, /已归档且工作区已删除/);
  await waitFor(() => wakes.some((w) => w.includes(`@gone 提出的问题 ${goneAsk.askId}`)), { timeoutMs: 5_000, label: 'fallback wake' });
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.kind === 'agent-outcome' && e.summary.includes(goneAsk.askId)));
});

test('TASK-4 task-agent ListAgents / ReadAgentTranscript: peer view without credentials, same Workstream only', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo, behaviors: { writer: async () => 'drafted the notes' } });
  const { service, store, ws } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.call('CreateTask', { title: 'Notes' });
  await orch.call('CreateTask', { title: 'Review' });
  await orch.call('SpawnAgent', { handle: 'writer', cli: 'codex', taskId: 'TASK-1', readOnly: true, brief: 'Draft the notes.' });
  await waitFor(() => agentByHandle(store, ws.id, 'writer')?.status === 'idle' && agentByHandle(store, ws.id, 'writer')?.lastTurnText, { label: 'writer idle' });
  const reviewer = store.insertAgent(ws.id, { role: 'task-agent', title: 'reviewer', handle: 'reviewer', cliId: 'codex', cwd: repo, taskId: 'TASK-2' });
  const reviewerCreds = service.issueAgentCredentials(ws.id, reviewer.id);
  const writerCreds = rt.drivers[0].spec.credentials;

  const peers = (await callRaw(reviewerCreds, 'ListAgents', {}, 200)).result;
  const writer = peers.agents.find((a) => a.handle === 'writer');
  assert.equal(writer.taskId, 'TASK-1');
  assert.equal(writer.turnCount, 1);
  assert.match(writer.lastTurnText, /drafted the notes/);
  const raw = JSON.stringify(peers);
  for (const secret of [writerCreds.token, reviewerCreds.token, service.orchestratorCredentials(ws.id).token, service.userCredentials(ws.id).token]) {
    assert.equal(raw.includes(secret), false, 'no credential reaches a task agent');
  }
  for (const agent of peers.agents) {
    for (const key of ['token', 'credentials', 'providerSessionId', 'cwd', 'worktreePath', 'pendingPermissions', 'lastError']) {
      assert.equal(key in agent, false, `${agent.handle}.${key}`);
    }
  }
  // The coordinators keep the full view.
  assert.ok('cwd' in (await orch.call('ListAgents')).agents.find((a) => a.handle === 'writer'));

  const transcript = (await callRaw(reviewerCreds, 'ReadAgentTranscript', { sessionId: 'writer' }, 200)).result;
  assert.equal(transcript.handle, 'writer');
  assert.equal(transcript.totalTurns, 1);
  assert.match(transcript.turns[0].prompt, /Draft the notes\./);
  await callRaw(reviewerCreds, 'ReadAgentTranscript', { sessionId: 'orchestrator' }, 'invalid_argument');

  // Another Workstream's agents do not exist for this caller.
  const other = store.createWorkstream({ title: 'Other', repos: [{ rootPath: repo, label: 'app' }] });
  store.insertAgent(other.id, { role: 'task-agent', title: 'stranger', handle: 'stranger', cliId: 'codex', cwd: repo });
  await store.flushDurable();
  await callRaw(reviewerCreds, 'ReadAgentTranscript', { sessionId: 'stranger' }, 'not_found');
  assert.equal((await callRaw(reviewerCreds, 'ListAgents', {}, 200)).result.agents.some((a) => a.handle === 'stranger'), false);
});
