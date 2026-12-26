// Workstreams W1b: the zero-intrusion bridge to a real SwarmService (docs/architecture.md):
// StartTaskSwarm hot-binds the Orchestrator's existing token, Swarm posts are stored in the
// Workstream board, `@coordinator` posts join the unified wake queue, and chat confirmations stay
// behind the person-turn guard. Managed Git delivery follows ADR D7.1.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { RemoteSwarmDispatch } from '../dist-electron/collaboration/remote-swarm-dispatch.js';
import { inspectProjectMount } from '../dist-electron/collaboration/local-project-access.js';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { RuntimeSwarms } from '../dist-electron/workstream/runtime-swarms.js';
import { delay, git, makeRepo, makeRuntime, McpToolError, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const SWARM_MCP = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

/** A Swarm member's MCP client over the real `agent-mcp-server.cjs` (Swarm plane). */
function startSwarmMcp(credentials) {
  const child = spawn(process.execPath, [SWARM_MCP], {
    env: { ...process.env, AHA_SWARM_URL: credentials.url, AHA_SWARM_TOKEN: credentials.token }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let nextId = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    async tools() {
      await rpc('initialize', { protocolVersion: '2024-11-05' });
      return (await rpc('tools/list')).result.tools.map((tool) => tool.name);
    },
    async call(name, args = {}) {
      const msg = await rpc('tools/call', { name, arguments: args });
      const text = msg.result.content[0].text;
      if (msg.result.isError) throw new Error(text);
      return JSON.parse(text);
    },
    close() { child.stdin.end(); child.kill(); },
  };
}

/** Scripted Swarm member acting only through its own Swarm MCP token. */
class SwarmMemberDriver {
  constructor(spec, behavior) {
    this.spec = spec;
    this.behavior = behavior;
    this.provider = spec.cliId;
    this.capabilities = { resume: true, steer: false, policies: ['read-only', 'workspace-write', 'full-auto'] };
    this.alive = true;
    this.exitConfirmed = new Promise((resolve) => { this.markExited = resolve; });
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.latestTurnKey = null;
    this.turns = 0;
  }

  async open(input) {
    this.mcp = startSwarmMcp(this.spec.credentials);
    await this.mcp.tools();
    this.sessionId = input.resumeSessionId ?? `fake-${this.spec.memberName}-${Math.random().toString(36).slice(2, 8)}`;
    return this.sessionId;
  }

  async startTurn({ turnKey, prompt }) {
    this.busy = true;
    this.latestTurnKey = turnKey;
    this.turns += 1;
    const turn = this.turns;
    setImmediate(async () => {
      let finalText = '';
      let error = null;
      try {
        finalText = (await this.behavior({ prompt, turn, cwd: this.spec.cwd, call: (n, a) => this.mcp.call(n, a) })) ?? '';
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      this.busy = false;
      this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText, diff: null, usage: null, error });
    });
    return { status: 'accepted' };
  }

  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() {
    this.markExited();
    this.alive = false;
    this.mcp?.close();
  }
}

const CALC = { 'calc.js': 'exports.add = (a, b) => a - b;\n', 'check.js': "if (require('./calc').add(2, 3) !== 5) process.exit(1);\nconsole.log('ok');\n" };

async function makeBridged(t, { autonomy, behaviors = {}, remote } = {}) {
  const root = tmpDir(t, 'aha-ws-bridge-');
  const repo = makeRepo(root, CALC);
  const rt = await makeRuntime(t, { root, repo, autonomy, extra: { remote } });
  // P2: the nested Swarm lives in the Workstream's own records (members are its agents).
  const swarmStore = new RuntimeSwarms({
    store: rt.store,
    ownerFor: (session) => rt.store.listWorkstreams().find((ws) => ws.swarmSessionIds.includes(session.id))?.id ?? rt.ws.id,
    taskForSwarm: (wsId, swarmId) => rt.service.tasks.listTasks(wsId).find((task) => task.swarmSessionId === swarmId) ?? null,
  });
  await swarmStore.hydrate();
  let swarmHttp;
  const swarm = new SwarmService({
    store: swarmStore, remote,
    launchDriver: (spec) => new SwarmMemberDriver(spec, behaviors[spec.memberName] ?? (async ({ call }) => { await call('post_message', { text: 'standing by' }); return 'idle'; })),
    endpointUrl: () => swarmHttp.url,
    availableClis: () => ['codex', 'claude', 'grok'],
    ...rt.service.swarmHooks(),
  });
  swarmHttp = new SwarmHttpServer(swarm);
  await swarmHttp.listen();
  rt.service.attachSwarm(swarm);
  t.after(async () => {
    try { await swarm.dispose(); } finally {
      await swarmHttp.close();
      swarmStore.close();
    }
  });
  const orch = startMcp(rt.service.orchestratorCredentials(rt.ws.id));
  t.after(() => orch.close());
  await orch.tools();
  return { ...rt, root, repo, swarm, orch };
}

test('Orchestrator lists the Swarm tools from the start; calls fail with no_swarm until StartTaskSwarm and stay listed across multi-Swarm restore', async (t) => {
  const { service, ws, swarm } = await makeBridged(t);
  const creds = service.orchestratorCredentials(ws.id, 'conv-1');
  const orch = startMcp(creds);
  t.after(() => orch.close());
  const listed = await orch.tools();
  const calls = {
    swarm: { action: 'add', name: 'backend', cli: 'codex', brief: 'x' },
    post_message: { text: 'hi' },
    read_board: {},
    board_wait: { timeoutSeconds: 1 },
  };
  for (const [tool, args] of Object.entries(calls)) {
    assert.ok(listed.includes(tool), tool);
    await assert.rejects(orch.call(tool, args), (error) => error instanceof McpToolError && error.data?.reason === 'no_swarm', tool);
  }

  await orch.call('CreateTask', { title: 'Fix add' });
  const { swarmId } = await orch.call('StartTaskSwarm', { taskId: 'TASK-1', mode: 'swarm', objective: 'Agree on the interface.', reason: 'shared interface' });
  await orch.call('swarm', { action: 'add', name: 'backend', cli: 'codex', brief: 'Stand by.' });
  assert.ok(swarm.store.findMember(swarmId, 'backend'));

  // Two active Swarms after restart leave caller.swarmId null, yet the Swarm tools remain listed so explicit swarmId calls work.
  await orch.call('CreateTask', { title: 'Fix mul' });
  const second = await orch.call('StartTaskSwarm', { taskId: 'TASK-2', mode: 'swarm', objective: 'Align mul.', reason: 'shared interface' });
  const restored = service.restoreOrchestratorSession(ws.id, 'conv-1');
  assert.equal(restored.swarmId, null);
  assert.equal(restored.candidates.length, 2);
  const afterRestore = await orch.tools();
  for (const tool of Object.keys(calls)) assert.ok(afterRestore.includes(tool), tool);
  const status = await orch.call('swarm', { action: 'status', swarmId: second.swarmId });
  assert.equal(status.id, second.swarmId);
});

function mirror(store, wsId, swarmMemberId) {
  return store.listAgents(wsId, { includeArchived: true }).find((a) => a.swarmMemberId === swarmMemberId);
}

// ---------------------------------------------------------------------------------------------

test('StartTaskSwarm hot-binds the same Orchestrator token; posts project once, members mirror, @coordinator wakes queue, and nothing lands, verifies or publishes on the person behalf (D7)', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const rt = await makeBridged(t, {
    behaviors: {
      backend: async ({ cwd, call, turn }) => {
        if (turn > 1) return 'nothing more';
        await gate;
        writeFileSync(join(cwd, 'calc.js'), 'exports.add = (a, b) => a + b;\n');
        await call('post_message', { text: '@coordinator [done] fixed add in calc.js' });
        return 'fixed';
      },
    },
  });
  const { service, store, ws, swarm, orch, wakes, repo } = rt;
  const credsBefore = service.orchestratorCredentials(ws.id);
  const pid = orch.child.pid;

  await assert.rejects(orch.call('swarm', { action: 'status' }), (error) => error instanceof McpToolError && error.data?.reason === 'no_swarm');
  await orch.call('CreateTask', { title: 'Fix add', deliveryTarget: 'local-main' });
  rt.personTurn('/swarm 修复 add');
  const started = await orch.call('StartTaskSwarm', { taskId: 'TASK-1', mode: 'swarm', objective: 'Make add(a, b) return a + b.', reason: 'writer plus verifier' });
  assert.match(started.instructions, /You are the Orchestrator of the Workstream task TASK-1/);
  assert.match(started.instructions, /变更 \/ 工作树/);
  assert.doesNotMatch(started.instructions, /publish_to_main\(|verify\(|swarm\(action="(?:land|sync)"|landing bar|Landing Gate/i, 'D7: no host verify / publish / land step is taught');
  assert.match(started.instructions, /no \`sync\`, \`land\`, \`verify\` or \`publish_to_main\`/);
  assert.match(started.instructions, /overrides any default CLI\/model rule to work solo unless explicitly asked to spawn sub-agents/);
  const swarmId = started.swarmId;
  assert.equal(service.orchestratorCredentials(ws.id).token, credsBefore.token, 'the token never changes');
  assert.equal(orch.child.pid, pid, 'the MCP process was not restarted');
  const status = await orch.call('swarm', { action: 'status' });
  assert.equal(status.id, swarmId);
  assert.equal(status.phase, 'executing');
  assert.equal(swarm.requireSession(swarmId).coordinatorSessionId, service.orchestratorSessionId(ws.id));
  assert.deepEqual(store.getWorkstream(ws.id).swarmSessionIds, [swarmId]);
  let task = service.tasks.readTask(ws.id, 'TASK-1');
  assert.equal(task.executionMode, 'swarm');
  assert.equal(task.swarmSessionId, swarmId);
  assert.equal(task.status, 'in_progress');
  assert.ok(task.links.some((l) => l.kind === 'swarm' && l.swarmSessionId === swarmId));

  // Members mirror into the Workstream: working → running.
  await orch.call('swarm', { action: 'add', name: 'backend', cli: 'codex', brief: 'Fix add in calc.js, then post [done] to @coordinator.' });
  const backend = swarm.store.findMember(swarmId, 'backend');
  await waitFor(() => mirror(store, ws.id, backend.id)?.status === 'running', { label: 'mirror running' });
  const mirrored = mirror(store, ws.id, backend.id);
  assert.equal(mirrored.role, 'swarm-member');
  assert.equal(mirrored.handle, 'backend');
  assert.equal(mirrored.taskId, 'TASK-1');
  assert.equal(mirrored.worktreePath, backend.worktreePath);
  release();

  // The @coordinator post reaches the Orchestrator through the unified wake queue (P1 window) and commits the cursor.
  await waitFor(() => wakes.some((w) => w.includes('[done] fixed add')), { timeoutMs: 15_000, label: 'coordinator wake' });
  assert.match(wakes.find((w) => w.includes('[done] fixed add')), /\[P1\]\[swarm-post\] \[Swarm Fix add · sw_[0-9a-f]+\]/);
  const donePost = swarm.store.listPosts(swarmId).find((p) => p.text.includes('[done] fixed add'));
  assert.ok(swarm.requireSession(swarmId).coordinatorSeenSeq >= donePost.seq);
  await waitFor(() => mirror(store, ws.id, backend.id).status === 'idle', { label: 'mirror idle' });

  // Projection is complete and idempotent.
  const projected = () => store.listBoardEvents(ws.id).filter((e) => e.kind === 'swarm-post' && e.swarmSessionId === swarmId);
  await waitFor(() => projected().length === swarm.store.listPosts(swarmId).length, { label: 'projection caught up' });
  const before = projected().length;
  service.bridge.sync(swarmId);
  service.bridge.sync(swarmId);
  assert.equal(projected().length, before);
  assert.deepEqual(projected().map((e) => e.swarmSeq), swarm.store.listPosts(swarmId).map((p) => p.seq));
  const projectedDone = projected().find((e) => e.swarmSeq === donePost.seq);
  assert.equal(projectedDone.from, 'backend');
  assert.equal(projectedDone.taskId, 'TASK-1');
  assert.deepEqual(projectedDone.to, ['coordinator']);

  // The same token drives read_board / post_message; the member's work stays in its own worktree.
  const board = await orch.call('read_board', {});
  assert.ok(board.posts.some((p) => p.seq === donePost.seq));
  assert.ok((await orch.call('post_message', { text: 'landing now' })).seq > donePost.seq);
  await waitFor(() => !swarm.isMemberBusy(swarm.store.findMember(swarmId, 'backend')), { label: 'backend idle' });
  // D7: sync / land are not Workstream actions at any entry; main, the integration branch and the task stay untouched.
  const workstreamCaller = service.authenticate(service.userCredentials(ws.id).token);
  for (const action of ['sync', 'land']) {
    await assert.rejects(
      service.bridge.dispatch({ ...workstreamCaller, swarmId }, 'swarm', { action, name: 'backend', message: 'fix add' }),
      (error) => error.code === 'operation_rejected' && error.data?.reason === 'host_owned_step' && /GitMerge/.test(error.message),
      action,
    );
    await assert.rejects(orch.call('swarm', { action, name: 'backend', message: 'fix add' }), McpToolError, `MCP ${action}`);
  }
  const swarmTool = (await orch.rpc('tools/list')).result.tools.find((tool) => tool.name === 'swarm');
  assert.ok(swarmTool.inputSchema.properties.action.enum.length > 0);
  assert.ok(!swarmTool.inputSchema.properties.action.enum.includes('sync') && !swarmTool.inputSchema.properties.action.enum.includes('land'));
  assert.match(swarmTool.description, /action: status \| add \| kill \| plan/);
  assert.equal(git(repo, 'show', 'main:calc.js'), 'exports.add = (a, b) => a - b;');
  assert.equal(readFileSync(join(backend.worktreePath, 'calc.js'), 'utf8'), 'exports.add = (a, b) => a + b;\n', 'the member change stays in its own worktree');
  assert.equal(git(repo, 'rev-parse', 'main'), git(repo, 'rev-parse', 'HEAD'), 'the host never rewrites the main checkout');
  await assert.rejects(orch.call('publish_to_main', { summary: 'ship' }), (error) => error.code === 'not_found');
  await assert.rejects(orch.call('verify', { scope: 'integration' }), (error) => error.code === 'not_found');
  await assert.rejects(orch.call('swarm', { action: 'sync', name: 'backend' }), (error) => error.code === 'not_found' || /permission_denied|Unknown|action/.test(error.message));
  task = service.tasks.readTask(ws.id, 'TASK-1');
  assert.equal(task.status, 'in_progress', 'nothing moves the task to done or in_review on its own');
});

test('with autoTeamForComplexTasks off the Orchestrator may not start a Swarm on its own; /swarm, /teamwork and the person still can', async (t) => {
  const rt = await makeBridged(t, { autonomy: { autoTeamForComplexTasks: false } });
  const { service, ws, orch } = rt;
  rt.personTurn('这个需求有点复杂，你看着办');
  await assert.rejects(orch.call('StartTaskSwarm', { objective: 'Big refactor' }), (error) => {
    assert.equal(error.code, 'operation_rejected');
    assert.equal(error.data.reason, 'auto_team_disabled');
    return true;
  });
  rt.systemTurn();
  await assert.rejects(orch.call('StartTaskSwarm', { objective: 'Big refactor' }), (error) => error.data?.reason === 'auto_team_disabled');
  assert.equal(service.tasks.listTasks(ws.id).length, 0, 'nothing was created');

  rt.personTurn('/teamwork 重构登录模块');
  const teamwork = await orch.call('StartTaskSwarm', { mode: 'teamwork', objective: 'Refactor the login module' });
  assert.equal(teamwork.phase, 'scoping');
  assert.equal(service.tasks.readTask(ws.id, teamwork.taskId).executionMode, 'swarm');

  const user = startMcp(service.userCredentials(ws.id));
  t.after(() => user.close());
  await user.tools();
  rt.systemTurn();
  const byPerson = await user.call('StartTaskSwarm', { mode: 'swarm', objective: 'Second team' });
  assert.notEqual(byPerson.swarmId, teamwork.swarmId);
  // Two unfinished teams on one Orchestrator: a call without swarmId is never routed to the latest one.
  await assert.rejects(orch.call('swarm', { action: 'status' }), (error) => {
    assert.equal(error.data.reason, 'swarm_ambiguous');
    assert.deepEqual([...error.data.candidates].sort(), [teamwork.swarmId, byPerson.swarmId].sort());
    return true;
  });
  assert.equal((await orch.call('swarm', { action: 'status', swarmId: byPerson.swarmId })).id, byPerson.swarmId);
  assert.equal((await orch.call('swarm', { action: 'status', swarmId: teamwork.swarmId })).id, teamwork.swarmId);
  assert.match(byPerson.note ?? '', /swarmId/);
});

test('/teamwork approve_plan and grant need a later person turn; a killed member is archived as computer-deleted', async (t) => {
  const rt = await makeBridged(t, {});
  const { service, store, ws, swarm, orch } = rt;
  rt.personTurn('/teamwork 设计导出功能');
  const { swarmId } = await orch.call('StartTaskSwarm', { mode: 'teamwork', objective: 'Design the export feature' });
  await assert.rejects(orch.call('swarm', { action: 'add', name: 'early', cli: 'codex', brief: 'x' }), /蓝图/);
  await orch.call('swarm', { action: 'plan', summary: 'two groups', threads: [{ title: 'API', members: ['helper'] }] });
  const proposedAt = swarm.requireSession(swarmId).plan.proposedAt;

  rt.systemTurn();
  await assert.rejects(orch.call('swarm', { action: 'approve_plan' }), (error) => error.data?.reason === 'person_turn_required');
  rt.turn.value = { origin: 'person', startedAt: Date.parse(proposedAt) - 1_000, prompt: 'earlier' };
  await assert.rejects(orch.call('swarm', { action: 'approve_plan' }), (error) => error.data?.reason === 'person_turn_required');
  await delay(10);
  rt.personTurn('蓝图可以，开工');
  assert.equal((await orch.call('swarm', { action: 'approve_plan' })).phase, 'executing');

  await orch.call('swarm', { action: 'add', name: 'helper', cli: 'claude', brief: 'Draft the API.' });
  const helper = swarm.store.findMember(swarmId, 'helper');
  await waitFor(() => mirror(store, ws.id, helper.id), { label: 'helper mirrored' });
  await waitFor(() => !swarm.isMemberBusy(swarm.store.findMember(swarmId, 'helper')), { label: 'helper idle' });
  const at = new Date().toISOString();
  swarm.store.runMutation(() => {
    helper.grantRequests = [{ id: 'g1', key: 'bash\nnpm install zod', summary: 'bash: npm install zod', reason: 'not whitelisted', at }];
  });
  rt.systemTurn();
  await assert.rejects(orch.call('swarm', { action: 'grant', name: 'helper', request: 'g1' }), (error) => error.data?.reason === 'person_turn_required');
  await delay(10);
  rt.personTurn('可以装 zod');
  assert.match((await orch.call('swarm', { action: 'grant', name: 'helper', request: 'g1' })).granted, /npm install zod/);
  assert.ok(swarm.store.findMember(swarmId, 'helper').grants.some((key) => key.startsWith('sha256:') && !key.includes('npm install')), 'the approved legacy key is stored hashed');

  await waitFor(() => {
    const current = swarm.store.findMember(swarmId, 'helper');
    return current && current.pendingWakeSeqs.length === 0 && !swarm.isMemberBusy(current);
  }, { label: 'helper idle again' });
  // Force discards work: only the person may force (IPC), never an agent tool call.
  await assert.rejects(orch.call('swarm', { action: 'kill', name: 'helper', force: true }), (error) => error.data?.reason === 'permission_denied');
  await orch.call('swarm', { action: 'kill', name: 'helper' });
  await waitFor(() => mirror(store, ws.id, helper.id)?.archived === 'computer-deleted', { label: 'helper archived' });
  assert.equal(service.tasks.readTask(ws.id, 'TASK-1').swarmSessionId, swarmId);
});

test('review: concurrent StartTaskSwarm calls for one task create a single Swarm', async (t) => {
  const rt = await makeBridged(t, {});
  const { service, store, ws, orch, swarm } = rt;
  await orch.call('CreateTask', { title: 'Race' });
  rt.personTurn('/swarm 一起做');
  const [a, b] = await Promise.all([
    orch.call('StartTaskSwarm', { taskId: 'TASK-1', objective: 'race one' }),
    orch.call('StartTaskSwarm', { taskId: 'TASK-1', objective: 'race two' }),
  ]);
  assert.equal(a.swarmId, b.swarmId);
  assert.equal([a.reused, b.reused].filter(Boolean).length, 1, 'the second call reuses the first Swarm');
  assert.deepEqual(store.getWorkstream(ws.id).swarmSessionIds, [a.swarmId]);
  assert.equal(swarm.store.listSessions().length, 1);
  assert.equal(service.tasks.readTask(ws.id, 'TASK-1').swarmSessionId, a.swarmId);
});

test('review: chat confirmations without a pending request are refused before reaching the Swarm', async (t) => {
  const rt = await makeBridged(t, {});
  const { orch } = rt;
  rt.personTurn('/swarm go');
  await orch.call('StartTaskSwarm', { objective: 'no plan, no gate' });
  await delay(10);
  rt.personTurn('好的');
  await assert.rejects(orch.call('swarm', { action: 'approve_plan' }), /没有待确认的蓝图/);
  await assert.rejects(orch.call('swarm', { action: 'grant', name: 'nobody', request: 'g1' }), (error) => error.code === 'not_found');
});

// ---------------------------------------------------------------------------------------------
// W2a I10: a read-only (newer-version) Workstream keeps Swarm reads but refuses every Swarm change.

test('W2a I10: on a read-only Workstream the hot-bound Swarm primitives refuse every change at the host entry', async (t) => {
  const rt = await makeBridged(t);
  const { orch, service, store, ws, swarm } = rt;
  const started = await orch.call('StartTaskSwarm', { objective: 'Fix calc', mode: 'swarm' });
  const postsBefore = swarm.store.listPosts(started.swarmId).length;
  const realReadOnly = store.isWorkstreamReadOnly.bind(store);
  store.isWorkstreamReadOnly = (id) => id === ws.id || realReadOnly(id);
  t.after(() => { store.isWorkstreamReadOnly = realReadOnly; });
  const refused = async (tool, args) => {
    await assert.rejects(orch.call(tool, args), (error) => {
      assert.ok(error instanceof McpToolError);
      assert.equal(error.code, 'state_read_only', `${tool} ${JSON.stringify(args)}`);
      return true;
    });
  };
  for (const action of ['add', 'kill', 'sync', 'land', 'plan', 'approve_plan', 'grant']) await refused('swarm', { action, name: 'backend', cli: 'codex', brief: 'x', request: 'r1' });
  await refused('post_message', { text: '@backend hi' });
  // The same gate holds for callers that reach the bridge without HTTP (desktop IPC adapters).
  const user = service.authenticate(service.userCredentials(ws.id).token);
  await assert.rejects(service.bridge.dispatch({ ...user, swarmId: started.swarmId }, 'post_message', { text: 'x' }), (error) => error.code === 'state_read_only');
  const status = await orch.call('swarm', { action: 'status' });
  assert.ok(status);
  assert.ok(await orch.call('read_board', { channel: '*' }));
  assert.equal(swarm.store.listPosts(started.swarmId).length, postsBefore, 'no post or member change reached the Swarm');
  assert.equal(swarm.store.listMembers(started.swarmId).length, 0);
});

test('W2a: after a restart the Orchestrator rebinds a nested Swarm only when exactly one active Swarm is coordinated by its conversation', async (t) => {
  const rt = await makeBridged(t);
  const { orch, service, ws, swarm } = rt;
  const first = await orch.call('StartTaskSwarm', { objective: 'First team', mode: 'swarm' });
  const second = await orch.call('StartTaskSwarm', { objective: 'Second team', mode: 'swarm' });
  const sessionId = service.orchestratorSessionId(ws.id);
  const ambiguous = service.restoreOrchestratorSession(ws.id, sessionId);
  assert.equal(ambiguous.swarmId, null, 'two candidates: nothing is silently routed to the last one');
  assert.deepEqual(ambiguous.candidates.sort(), [first.swarmId, second.swarmId].sort());

  swarm.bindCoordinatorSession(first.swarmId, 'agent-session-restored');
  const single = service.restoreOrchestratorSession(ws.id, 'agent-session-restored');
  assert.deepEqual(single, { swarmId: first.swarmId, candidates: [first.swarmId] });
  const caller = service.authenticate(service.orchestratorCredentials(ws.id).token);
  assert.equal(caller.sessionId, 'agent-session-restored', 'the credential speaks for the real conversation id');
  assert.equal(caller.swarmId, first.swarmId);
});


test('W2a.1 P1-6: lowering the Orchestrator conversation tier reaches nested Swarms that already exist', async (t) => {
  const rt = await makeBridged(t);
  const { orch, service, ws, swarm } = rt;
  const started = await orch.call('StartTaskSwarm', { objective: 'Ceiling', mode: 'swarm' });
  swarm.setMemberCeiling(started.swarmId, { policy: 'full-auto', network: true });
  const { WorkstreamSessionSync } = await import('../dist-electron/workstream/workstream-session-sync.js');
  const sync = new WorkstreamSessionSync(service, () => null);
  sync.onSessionsChanged([{ id: 'agent-session-orch', status: 'idle', policy: 'read-only', network: false, workstreamId: ws.id, sessionRole: 'orchestrator' }]);
  const readOnlyCeiling = { policy: 'read-only', network: false, permission: { permissionMode: 'ask', readOnly: true } };
  assert.deepEqual(swarm.store.getSession(started.swarmId).memberCeiling, readOnlyCeiling);
  assert.deepEqual(service.store.getWorkstream(ws.id).autonomy.memberCeiling, readOnlyCeiling);
});

test('W2a.1 P1-5: board reads on a read-only Workstream never move the persisted coordinator cursor', async (t) => {
  const rt = await makeBridged(t);
  const { orch, store, ws, swarm } = rt;
  const started = await orch.call('StartTaskSwarm', { objective: 'Cursor', mode: 'swarm' });
  swarm.postMessage({ swarmId: started.swarmId, role: 'user', name: 'user', memberId: null }, { text: '@coordinator please look' });
  const seenBefore = swarm.store.getSession(started.swarmId).coordinatorSeenSeq ?? 0;
  const realReadOnly = store.isWorkstreamReadOnly.bind(store);
  store.isWorkstreamReadOnly = (id) => id === ws.id || realReadOnly(id);
  t.after(() => { store.isWorkstreamReadOnly = realReadOnly; });
  const read = await orch.call('read_board', { channel: '*' });
  assert.ok(read.posts.length > 0);
  await orch.call('board_wait', { since: 0, mentions_only: false, timeoutMs: 50 });
  assert.equal(swarm.store.getSession(started.swarmId).coordinatorSeenSeq ?? 0, seenBefore, 'the cursor did not move');
});

test('nested Swarm grant requests surface on the mirrored agent and are answerable from the Workstream', async (t) => {
  const rt = await makeBridged(t);
  const { service, store, ws, swarm, orch } = rt;
  const { buildWorkstreamSnapshot, summarizeWorkstream } = await import('../dist-electron/workstream/workstream-view.js');

  await orch.call('CreateTask', { title: 'Fix add', deliveryTarget: 'local-main' });
  rt.personTurn('/swarm fix add');
  const started = await orch.call('StartTaskSwarm', { taskId: 'TASK-1', mode: 'swarm', objective: 'Make add return a+b.', reason: 'team' });
  const swarmId = started.swarmId;
  await orch.call('swarm', { action: 'add', name: 'backend', cli: 'codex', brief: 'fix add' });
  const member = swarm.store.findMember(swarmId, 'backend');
  await waitFor(() => mirror(store, ws.id, member.id), { label: 'mirror appears' });
  const agent = mirror(store, ws.id, member.id);

  const refused = await swarm.onRequest(member.id, {
    kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: 'npm install left-pad', command: 'npm install left-pad',
    cwd: member.cwd, signal: new AbortController().signal,
  });
  assert.equal(refused.decision, 'decline');
  const request = swarm.store.getMember(member.id).grantRequests[0];
  assert.ok(request, 'the grant request exists');

  const snapshot = await buildWorkstreamSnapshot(service, { swarm });
  const view = snapshot.agents.find((a) => a.id === agent.id);
  assert.ok(view, 'the mirrored agent is in the snapshot');
  assert.ok((view.pendingPermissions ?? []).some((p) => p.id === request.id), 'the grant request shows as a pending permission');
  assert.ok(!('key' in (view.pendingPermissions ?? []).find((p) => p.id === request.id) ?? {}), 'the key never reaches the view');
  assert.ok(summarizeWorkstream(service, ws.id).waitingOnYou >= 1, 'waitingOnYou counts it');

  const result = service.respondSwarmGrantRequest(ws.id, agent.id, request.id, true);
  assert.ok('granted' in result);
  assert.equal((swarm.store.getMember(member.id).grantRequests ?? []).length, 0);
  assert.ok((swarm.store.getMember(member.id).grants ?? [])[0]?.startsWith('sha256:'));

  // A foreign projection must fail authorization even before SQLite's composite FK guard.
  const other = store.createWorkstream({ title: 'Other', orchestratorCwd: rt.root });
  const foreign = { ...agent, id: 'foreign', workstreamId: other.id };
  const lookup = store.getAgent.bind(store);
  store.getAgent = (owner, id) => owner === other.id && id === foreign.id ? foreign : lookup(owner, id);
  assert.throws(() => service.respondSwarmGrantRequest(other.id, foreign.id, request.id, true), (error) => {
    assert.equal(error.code, 'permission_denied');
    return true;
  });
});

test('closed task completes only its own Swarm once the last busy member finishes', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { orch, service, ws, swarm, store } = await makeBridged(t, { behaviors: { reader: async () => { await gate; return 'read'; } } });
  const first = await orch.call('StartTaskSwarm', { objective: 'first' });
  await orch.call('swarm', { action: 'add', name: 'reader', brief: 'read', cli: 'codex', readOnly: true });
  const team = swarm.store.getSession(first.swarmId);
  await waitFor(() => swarm.store.findMember(team.id, 'reader')?.state === 'working');
  const second = await orch.call('StartTaskSwarm', { objective: 'second' });
  await orch.call('UpdateTask', { taskId: first.taskId, status: 'done' });
  assert.equal(team.phase, 'executing');
  release();
  await waitFor(() => team.phase === 'completed');
  await store.flushDurable();
  assert.equal((await store.db.getSwarm({ swarmId: team.id })).phase, 'completed');
  const restored = service.restoreOrchestratorSession(ws.id, service.orchestratorSessionId(ws.id));
  assert.deepEqual(restored.candidates, [second.swarmId]);
  assert.equal(restored.swarmId, second.swarmId);
  await orch.call('UpdateTask', { taskId: second.taskId, status: 'canceled' });
  assert.equal(swarm.store.getSession(second.swarmId).phase, 'completed');
});

test('an unanswered grant request does not keep a finished Swarm open and is voided on completion', async t => {
  const { orch, swarm } = await makeBridged(t, { behaviors: { backend: async () => 'edited' } });
  const started = await orch.call('StartTaskSwarm', { objective: 'audit' });
  await orch.call('swarm', { action: 'add', name: 'backend', brief: 'fix add', cli: 'codex' });
  const member = swarm.store.findMember(started.swarmId, 'backend');
  await waitFor(() => member.turnCount === 1 && member.state === 'waiting');
  const refused = await swarm.onRequest(member.id, {
    kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: 'npm install left-pad', command: 'npm install left-pad',
    cwd: member.cwd, signal: new AbortController().signal,
  });
  assert.equal(refused.decision, 'decline');
  assert.equal(member.grantRequests.length, 1);
  assert.deepEqual(await orch.call('swarm', { action: 'complete' }), { phase: 'completed' });
  assert.equal((swarm.store.getMember(member.id).grantRequests ?? []).length, 0);
  assert.equal((swarm.store.getMember(member.id).grants ?? []).length, 0);
});

test('deleting a task closes its nested Swarm; an older closed task is reconciled at startup with one board note', async t => {
  const { orch, service, ws, swarm, store } = await makeBridged(t, {});
  const first = await orch.call('StartTaskSwarm', { objective: 'first' });
  await orch.call('DeleteTask', { taskId: first.taskId });
  assert.equal(swarm.store.getSession(first.swarmId).phase, 'completed');

  // A task closed before the host could close its team (older build): only the next attach sees it.
  const second = await orch.call('StartTaskSwarm', { objective: 'second' });
  service.tasks.updateTask(ws.id, second.taskId, { status: 'done' });
  assert.equal(swarm.store.getSession(second.swarmId).phase, 'executing');
  const before = store.listBoardEvents(ws.id).length;
  service.bridge.attach(swarm);
  assert.equal(swarm.store.getSession(second.swarmId).phase, 'completed');
  const notes = store.listBoardEvents(ws.id).slice(before).filter(e => /启动时关闭了 1 个任务已结束的嵌套 Swarm/.test(e.summary));
  assert.equal(notes.length, 1);
  assert.match(notes[0].summary, new RegExp(second.taskId));
  service.bridge.attach(swarm);
  assert.equal(store.listBoardEvents(ws.id).filter(e => /启动时关闭了/.test(e.summary)).length, 1, 'nothing to report the second time');
});

test('deletion preview distinguishes pending nested dispatch from a proven unsent failure', async t => {
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const remote = {
    origin: () => 'source', findDispatch: () => undefined, attempt: () => undefined,
    dispatch: async input => { started.resolve(input); return result.promise; },
    operate: t.mock.fn(),
  };
  const { orch, service, ws } = await makeBridged(t, { remote });
  await orch.call('StartTaskSwarm', { objective: 'pending' });
  const add = orch.call('swarm', { action: 'add', name: 'transit', remoteDeviceId: 'B', cli: 'codex', brief: 'inspect' });
  await started.promise;
  const pending = service.remoteDeletionBlockers(ws.id);
  result.reject(new Error('not sent'));
  await assert.rejects(add, /not sent/);
  assert.equal(pending.length, 1);
  assert.match(pending[0], /transit.*B.*正在派发/);
  assert.deepEqual(service.remoteDeletionBlockers(ws.id), []);
  assert.equal(remote.operate.mock.callCount(), 0);
});

test('managed MCP discovers the optional device, routes to B and never substitutes a local worker', async t => {
  const device = { id: 'B', online: true, agents: [{ agentId: 'codex', available: true }] };
  const capacity = { acceptingTasks: true, maxSlots: 1, availableSlots: 1 };
  const project = { id: 'shared' };
  const binding = { id: 'binding', projectId: project.id, deviceId: device.id, state: 'ready', bindingRevision: 1 };
  const grant = { authorized: true, revision: 1 };
  const offers = [];
  const service = {
    getStatus: () => ({ connected: true, deviceId: 'A' }), dispatchOrigin: () => 'source',
    getSnapshot: () => ({ entities: { device: [device], project: [project], binding: [binding], task: offers } }),
    getTask: id => offers.find(task => task.id === id),
    findLocalDispatch: (request, target) => offers.find(t => t.requestId === request && t.targetDeviceId === target)?.id,
    supportsWorkstreamWorker: id => id === device.id, getPeerCapacity: () => capacity,
    getDeviceMetricsName: () => 'worker', getPeerPath: () => 'lan-direct',
    configuration: { getProjectGrant: () => grant, resolveProject: async () => grant },
    setBundleResultTarget: () => () => {}, subscribe: () => () => {},
    recordDispatchSource: async () => {}, transferGitBundle: async id => id === device.id,
    async send(method, args, requestId) {
      if (method === 'project.resolve') return { status: 'sent', value: project };
      assert.equal(method, 'dispatch.create');
      const task = { ...args, requestId, sourceDeviceId: 'A', id: 'job', attemptId: 'first', status: 'running' };
      offers.push(task);
      return { status: 'sent', value: task };
    },
  };
  const remote = new RemoteSwarmDispatch(service, tmpDir(t), () => true);
  t.after(() => remote.close());
  const { orch, repo, swarm } = await makeBridged(t, { remote });
  project.repositoryIdentity = { provider: 'none', objectFormat: 'sha1', initialCommit: git(repo, 'rev-parse', 'HEAD') };
  grant.mount = await inspectProjectMount(project, repo);
  const { swarmId } = await orch.call('StartTaskSwarm', { objective: 'inspect' });
  const { inputSchema } = (await orch.rpc('tools/list')).result.tools.find(tool => tool.name === 'swarm');
  assert.equal(inputSchema.properties.remoteDeviceId.type, 'string');
  assert.match(inputSchema.properties.remoteDeviceId.description, /status\.remoteDevices\.devices/);
  assert.ok(!inputSchema.required.includes('remoteDeviceId'));
  const { remoteDevices } = await orch.call('swarm', { action: 'status' });
  const target = remoteDevices.devices.find(d => d.agents.includes('codex') && d.availableSlots > 0);
  assert.equal(target.deviceId, 'B');
  const add = (name, remoteDeviceId = target.deviceId) =>
    orch.call('swarm', { action: 'add', name, remoteDeviceId, cli: 'codex', brief: 'inspect' });
  await assert.rejects(add('bad', ' '), /设备 ID 无效/);
  await assert.rejects(add('unknown', 'missing'), /未启用/);
  device.online = false;
  await assert.rejects(add('offline'), /离线/);
  device.online = true;
  grant.authorized = false;
  await assert.rejects(add('revoked'), /授权已撤销/);
  grant.authorized = true;
  capacity.availableSlots = 0;
  await assert.rejects(add('full'), /槽位/);
  assert.equal(offers.length, 0);
  capacity.availableSlots = 1;
  await add('away');
  const member = swarm.store.findMember(swarmId, 'away');
  assert.deepEqual(offers.map(task => [task.targetDeviceId, task.requestId]), [['B', member.id]]);
  assert.equal(member.remoteTaskId, 'job');
  assert.equal(member.remoteAttemptId, 'first');
  assert.ok(swarm.store.listMembers(swarmId).every(m => m.remoteDeviceId && !m.worktreePath && !m.turnCount));
  await assert.rejects(orch.call('swarm', { action: 'complete' }), /暂时不能结束/);
});

test('real MCP and Workstream closure wait for verified remote delivery and a seen coordinator receipt', async t => {
  const operations = [];
  let attempt = 'attempt';
  let state = { status: 'running', received: true, text: null };
  const remote = { origin: () => 'source', attempt: () => attempt,
    dispatch: async () => 'remote-task', status: () => state,
    operate: async (...args) => { operations.push(args); },
  };
  const { orch, swarm, ws, service, store } = await makeBridged(t, { remote });
  const { swarmId, taskId } = await orch.call('StartTaskSwarm', { objective: 'remote' });
  await orch.call('swarm', { action: 'add', name: 'away', cli: 'codex', remoteDeviceId: 'B', brief: 'inspect' });
  const member = swarm.store.findMember(swarmId, 'away');
  assert.equal(member.state, 'waiting');
  const team = swarm.store.getSession(swarmId);
  const complete = () => orch.call('swarm', { action: 'complete' });
  await assert.rejects(complete(), /暂时不能结束/);
  await orch.call('UpdateTask', { taskId, status: 'done' });
  assert.equal(team.phase, 'executing');
  for (const phase of ['approval', 'question', 'queued', 'importing', 'exit-unconfirmed']) {
    state = { status: 'snapshot-ready', phase, received: true, text: null };
    swarm.refreshRemoteMembers();
    assert.equal(swarm.tryComplete(swarmId), false);
  }
  for (const phase of ['importing', 'error']) {
    state = { status: 'stopped', exitConfirmed: true, phase, received: true, text: null };
    swarm.refreshRemoteMembers();
    assert.equal(swarm.tryComplete(swarmId), false);
  }
  state = { status: 'snapshot-ready', received: true, phase: 'imported', receiptKey: 'event:one', resultBranch: 'review', resultOid: 'a'.repeat(40) };
  for (attempt of [undefined, 'different']) {
    swarm.refreshRemoteMembers();
    assert.equal(swarm.tryComplete(swarmId), false);
  }
  attempt = 'attempt';
  assert.equal(swarm.tryComplete(swarmId), false);
  swarm.refreshRemoteMembers();
  swarm.refreshRemoteMembers();
  assert.equal(swarm.store.listPosts(swarmId).filter(post => post.text.includes('远端回执')).length, 1);
  assert.equal(team.phase, 'executing');
  assert.deepEqual(operations, []);
  await service.wakeQueue.flush(ws.id);
  await waitFor(() => team.phase === 'completed' && operations.length);
  assert.deepEqual(operations, [['remote-task', 'stop']]);
  state = { status: 'stopped', exitConfirmed: true, received: true, text: null };
  swarm.refreshRemoteMembers();
  await assert.rejects(service.deleteWorkstream(ws.id, { force: true }), /尚未确认释放/);
  const blockers = service.remoteDeletionBlockers(ws.id);
  assert.equal(blockers.length, 1, 'a nested member and its mirror are one blocker');
  assert.match(blockers[0], /away.*B.*remote-task.*待释放/);
  await swarm.retireMember(member, 'test');
  assert.deepEqual(service.remoteDeletionBlockers(ws.id), blockers);
  await assert.rejects(service.deleteWorkstream(ws.id, { force: true }), /尚未确认释放/);
  state = { ...state, status: 'released', releaseRequested: true };
  swarm.refreshRemoteMembers();
  await store.flushDurable();
  attempt = undefined;
  assert.deepEqual(service.remoteDeletionBlockers(ws.id), []);
  assert.equal((await service.deleteWorkstream(ws.id, { force: true })).deleted, true);
  assert.deepEqual(operations, [['remote-task', 'stop']]);
});
