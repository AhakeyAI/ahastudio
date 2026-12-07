// Workstreams W1b: the zero-intrusion bridge to a real SwarmService (docs/workstreams-plan-a-architecture.md
// §5.2.1, §5.3.2): StartTaskSwarm hot-binds the Orchestrator's existing token, Swarm posts are projected
// into the Workstream board once, members are mirrored, `@coordinator` posts join the unified wake queue,
// and the landing gate is written back onto the task, with chat confirmations behind the person-turn guard.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { delay, git, makeRepo, makeRuntime, McpToolError, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const SWARM_MCP = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'swarm', 'swarm-mcp-server.cjs');

/** A Swarm member's MCP client over the real `swarm-mcp-server.cjs`. */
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
    this.alive = false;
    this.mcp?.close();
  }
}

const CALC = { 'calc.js': 'exports.add = (a, b) => a - b;\n', 'check.js': "if (require('./calc').add(2, 3) !== 5) process.exit(1);\nconsole.log('ok');\n" };

async function makeBridged(t, { autonomy, behaviors = {}, verification = false } = {}) {
  const root = tmpDir(t, 'aha-ws-bridge-');
  const repo = makeRepo(root, CALC);
  const rt = await makeRuntime(t, { root, repo, autonomy });
  const swarmStore = new SwarmStore();
  swarmStore.load();
  let swarmHttp;
  const swarm = new SwarmService({
    store: swarmStore,
    launchDriver: (spec) => new SwarmMemberDriver(spec, behaviors[spec.memberName] ?? (async ({ call }) => { await call('post_message', { text: 'standing by' }); return 'idle'; })),
    endpointUrl: () => swarmHttp.url,
    getVerificationConfig: () => (verification
      ? { policy: 'required', commands: [{ name: 'check', command: `"${process.execPath}" check.js`, timeoutMs: 30_000, required: true }], copyIgnored: [] }
      : null),
    availableClis: () => ['codex', 'claude', 'grok'],
    ...rt.service.swarmHooks(),
  });
  swarmHttp = new SwarmHttpServer(swarm);
  await swarmHttp.listen();
  rt.service.attachSwarm(swarm);
  t.after(async () => {
    await swarm.dispose();
    await swarmHttp.close();
    swarmStore.close();
  });
  const orch = startMcp(rt.service.orchestratorCredentials(rt.ws.id));
  t.after(() => orch.close());
  await orch.tools();
  return { ...rt, root, repo, swarm, orch };
}

function mirror(store, wsId, swarmMemberId) {
  return store.listAgents(wsId, { includeArchived: true }).find((a) => a.swarmMemberId === swarmMemberId);
}

// ---------------------------------------------------------------------------------------------

test('StartTaskSwarm hot-binds the same Orchestrator token; posts project once, members mirror, @coordinator wakes queue, and the gate drives the task to in_review and done', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const rt = await makeBridged(t, {
    verification: true,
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
  assert.match(started.instructions, /You are @coordinator of the AhaStudio Swarm/);
  assert.match(started.instructions, /Workstream link: this Swarm delivers TASK-1/);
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
  assert.match(wakes.find((w) => w.includes('[done] fixed add')), /\[P1\]\[swarm-post\] \[Swarm Fix add\]/);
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

  // The same token drives read_board / post_message / land / verify / publish_to_main.
  const board = await orch.call('read_board', {});
  assert.ok(board.posts.some((p) => p.seq === donePost.seq));
  assert.ok((await orch.call('post_message', { text: 'landing now' })).seq > donePost.seq);
  await waitFor(() => !swarm.isMemberBusy(swarm.store.findMember(swarmId, 'backend')), { label: 'backend idle' });
  assert.equal((await orch.call('swarm', { action: 'land', name: 'backend', message: 'fix add' })).landed, true);
  const verified = await orch.call('verify', { scope: 'integration' });
  assert.ok(verified.verificationId);
  await orch.call('publish_to_main', { summary: 'Changed: add. Verified: check.js. Risks: none. Follow-ups: none.', skipBlindReviewReason: 'host check covers this one-line fix' });
  await waitFor(() => service.tasks.readTask(ws.id, 'TASK-1').landingGate?.status === 'awaiting_confirmation', { timeoutMs: 60_000, label: 'gate awaiting' });
  task = service.tasks.readTask(ws.id, 'TASK-1');
  assert.equal(task.status, 'in_review', 'the gate waiting for the person pushes the task into review');
  const head = task.landingGate.headCommit;
  assert.equal(head, swarm.requireSession(swarmId).landingGate.headCommit);
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.kind === 'landing' && e.taskId === 'TASK-1' && /等待人确认/.test(e.summary)));

  // publish_to_main(confirmHead) needs a person turn after the gate started waiting.
  rt.systemTurn();
  await assert.rejects(orch.call('publish_to_main', { confirmHead: head }), (error) => error.data?.reason === 'person_turn_required');
  rt.turn.value = { origin: 'person', startedAt: Date.parse(task.landingGate.awaitingSince) - 1_000, prompt: '早先的消息' };
  await assert.rejects(orch.call('publish_to_main', { confirmHead: head }), (error) => error.data?.reason === 'person_turn_required');
  assert.equal(git(repo, 'show', 'main:calc.js'), 'exports.add = (a, b) => a - b;');
  await delay(10);
  rt.personTurn('确认，合吧');
  assert.equal((await orch.call('publish_to_main', { confirmHead: head })).landingGate.status, 'published');
  await waitFor(() => service.tasks.readTask(ws.id, 'TASK-1').status === 'done', { label: 'task done' });
  assert.equal(service.tasks.readTask(ws.id, 'TASK-1').landingGate.status, 'published');
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.kind === 'landing' && /已发布到本地 main/.test(e.summary)));
  assert.equal(git(repo, 'show', 'main:calc.js'), 'exports.add = (a, b) => a + b;');
  // Auto cleanup ends the member: killed → archived 'computer-deleted'.
  await waitFor(() => mirror(store, ws.id, backend.id)?.archived === 'computer-deleted', { timeoutMs: 30_000, label: 'mirror archived' });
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
  assert.equal((await orch.call('swarm', { action: 'status' })).id, byPerson.swarmId, 'the Orchestrator token is re-pointed in place');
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
  assert.ok(swarm.store.findMember(swarmId, 'helper').grants.includes('bash\nnpm install zod'));

  await waitFor(() => !swarm.isMemberBusy(swarm.store.findMember(swarmId, 'helper')), { label: 'helper idle again' });
  await orch.call('swarm', { action: 'kill', name: 'helper', force: true });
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
  await assert.rejects(orch.call('publish_to_main', { confirmHead: 'abc' }), /还没有等待人确认/);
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
  await refused('publish_to_main', { summary: 'ship', confirmHead: 'abcdef1' });
  await refused('verify', { scope: 'integration' });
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
  assert.deepEqual(swarm.store.getSession(started.swarmId).memberCeiling, { policy: 'read-only', network: false });
  assert.deepEqual(service.store.getWorkstream(ws.id).autonomy.memberCeiling, { policy: 'read-only', network: false });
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

test('P1-05: nested Swarm chat publish_to_main enforces parent task deliveryTarget === local-main (blocks pr-only and none)', async (t) => {
  const rt = await makeBridged(t);
  const { orch, service, ws, swarm } = rt;

  for (const target of ['pr-only', 'none']) {
    const task = service.tasks.createTask(ws.id, {
      title: `Task ${target}`, repoId: ws.repos[0].repoId, deliveryTarget: target, executionMode: 'swarm',
    });
    const started = await orch.call('StartTaskSwarm', {
      taskId: task.id, objective: `Objective ${target}`, mode: 'swarm',
    });
    // StartTaskSwarm promotes untargeted 'none' tasks to 'local-main'; explicitly enforce target='none' post-start too.
    if (target === 'none') {
      service.tasks.updateTask(ws.id, task.id, { deliveryTarget: 'none' });
    }
    const fakeHead = 'b'.repeat(40);
    swarm.store.runMutation(() => {
      const s = swarm.store.getSession(started.swarmId);
      s.landingGate.status = 'awaiting_confirmation';
      s.landingGate.headCommit = fakeHead;
      s.landingGate.awaitingSince = new Date(Date.now() - 5_000).toISOString();
    });
    rt.personTurn('confirm');

    await assert.rejects(
      () => orch.call('publish_to_main', { summary: 'Attempt initial publish on non-local-main' }),
      /local-main/,
      `initial publish_to_main must be blocked for deliveryTarget=${target}`,
    );
    await assert.rejects(
      () => orch.call('publish_to_main', { confirmHead: fakeHead }),
      /local-main/,
      `confirmHead publish_to_main must be blocked for deliveryTarget=${target}`,
    );
  }
});
