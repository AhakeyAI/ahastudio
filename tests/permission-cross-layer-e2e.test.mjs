// Cross-layer permission E2E: raw provider frames -> real session drivers -> real worker adapters.
// No paid CLI is launched. Git-backed Swarm and Workstream workers use real temporary worktrees.
import { answerOrHold } from './helpers/held-approval.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { ClaudeSessionDriver } from '../dist-electron/agent-drivers/claude/claude-session-driver.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { planTerminalPermissionLaunch } from '../dist-electron/orchestration/agent-permissions.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { runtimeMesh } from './helpers/sqlite-runtime.mjs';
import { makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const COMMAND = 'curl https://example.com/person-only';

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 7777;
  child.exit = (code = 0) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.stdout.end();
    setImmediate(() => child.emit('close', code, null));
  };
  child.stdin.on('finish', () => child.exit(0));
  child.kill = () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.signalCode = 'SIGKILL';
      child.stdout.end();
      setImmediate(() => child.emit('close', null, 'SIGKILL'));
    }
    return true;
  };
  return child;
}

function controlSuccess(requestId, response = {}) {
  return { type: 'control_response', response: { subtype: 'success', request_id: requestId, response } };
}

function controlError(requestId, error) {
  return { type: 'control_response', response: { subtype: 'error', request_id: requestId, error } };
}

/** A scripted Claude stream-json process; approval replies are the actual host control responses. */
function scriptedClaude(spec, onTurn, options = {}) {
  const child = fakeChild();
  const replies = [];
  const modesTried = [];
  const seen = [];
  const backlog = [];
  const waiters = [];
  let io;
  const send = (message) => child.stdout.write(JSON.stringify(message) + '\n');
  const waitFor = (match) => {
    const early = backlog.findIndex(match);
    if (early >= 0) return Promise.resolve(backlog.splice(early, 1)[0]);
    return new Promise((resolve) => waiters.push({ match, resolve }));
  };
  io = {
    seen, replies, modesTried,
    async approval(id, request) {
      send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', ...request } });
      const reply = await waitFor((message) => message.type === 'control_response' && message.response?.request_id === id);
      replies.push(reply.response.response);
      return reply.response.response;
    },
    finish(text = 'done') {
      send({ type: 'result', subtype: 'success', is_error: false, result: text });
    },
  };
  createInterface({ input: child.stdin }).on('line', (line) => {
    const message = JSON.parse(line);
    seen.push(message);
    const waiter = waiters.find((entry) => entry.match(message));
    if (waiter) {
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(message);
      return;
    }
    backlog.push(message);
    if (message.type === 'control_request') {
      const request = message.request ?? {};
      if (request.subtype === 'initialize') {
        send(controlSuccess(message.request_id, { models: [], current_permission_mode: options.initialMode ?? 'default' }));
      } else if (request.subtype === 'get_settings') {
        send(controlSuccess(message.request_id, { applied: {} }));
      } else if (request.subtype === 'set_permission_mode') {
        modesTried.push(request.mode);
        if (options.refuseModes?.includes(request.mode)) {
          const reason = request.mode === 'bypassPermissions'
            ? 'Cannot set bypassPermissions because it is disabled by settings'
            : 'Cannot set permission mode to auto: auto mode disabled by settings';
          send(controlError(message.request_id, reason));
        } else {
          send(controlSuccess(message.request_id, { mode: request.mode }));
        }
      } else {
        send(controlSuccess(message.request_id, {}));
      }
    } else if (message.type === 'user') {
      setImmediate(() => onTurn(io, message));
    }
  });
  const driver = new ClaudeSessionDriver(child, spec.events, {
    sessionId: options.sessionId ?? `claude-${spec.memberName ?? spec.handle ?? 'direct'}`,
    policy: spec.policy,
    executionScope: spec.executionScope,
    acceptanceWindowMs: 25,
    gracefulCloseMs: 25,
    secrets: spec.credentials ? [spec.credentials.token] : [],
  });
  return { driver, io, child };
}

async function runWorkerApprovalScript(io, afterOrdinary = async () => {}) {
  const ordinary = await io.approval('ordinary', {
    tool_name: 'WebFetch', tool_use_id: 'ordinary-tool', input: { url: COMMAND },
  });
  await afterOrdinary();
  const camel = await io.approval('person-camel', {
    tool_name: 'WebFetch', tool_use_id: 'camel-tool', input: { url: COMMAND }, requiresUserInteraction: true,
  });
  const snake = await io.approval('person-snake', {
    tool_name: 'WebFetch', tool_use_id: 'snake-tool', input: { url: COMMAND }, requires_user_interaction: true,
  });
  const dangerous = await io.approval('dangerous', {
    tool_name: 'WebFetch', tool_use_id: 'dangerous-tool', input: { url: COMMAND, dangerouslyDisableSandbox: true },
  });
  // This consumes the original same-key grant only if neither person-only request nor the hard
  // boundary consumed it. It also proves the cache was really populated, not merely absent.
  const retry = await io.approval('ordinary-retry', {
    tool_name: 'WebFetch', tool_use_id: 'retry-tool', input: { url: COMMAND },
  });
  io.finish();
  return { ordinary, camel, snake, dangerous, retry };
}

function assertWorkerApprovalReplies(replies, expected = ['deny', 'deny', 'deny', 'deny', 'allow']) {
  assert.deepEqual(replies.map((reply) => reply.behavior), expected);
  assert.match(replies[3].message, /sandbox|escalat/iu);
}

test('raw Claude approvals cross the real Swarm adapter without sandbox grants or person-only cache reuse', async (t) => {
  const root = tmpDir(t, 'aha-permission-swarm-e2e-');
  const repo = makeRepo(root);
  const { mesh: store } = await runtimeMesh(t, root);
  const scripts = [];
  let service;
  service = new SwarmService({
    store,
    launchDriver: (spec) => {
      const scripted = scriptedClaude(spec, async (io) => {
        if (spec.events && scripts.length && scripts.at(-1).io === io && spec.memberName === 'raw') {
          if (spec.turnSeen) { io.finish('idle'); return; }
          spec.turnSeen = true;
          await runWorkerApprovalScript(io);
        } else {
          io.finish('idle');
        }
      });
      scripts.push(scripted);
      return scripted.driver;
    },
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    availableClis: () => ['claude'],
    coordinatorTurn: () => ({ origin: 'person', startedAt: Date.now() + 1_000, prompt: 'grant this once' }),
    autoCleanup: () => false,
  });
  t.after(async () => { await service.dispose(); store.close(); });
  const swarm = await service.createSwarm({
    title: 'raw permissions', objective: 'cross raw Claude approvals', repoPath: repo,
    coordinatorSessionId: 'coordinator-session', memberCeiling: { policy: 'full-auto', network: false },
  });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const member = await service.addMember(coordinator, { name: 'raw', cli: 'claude', brief: 'request approvals' });
  assert.ok(member.worktreePath, 'the raw worker runs in a real isolated worktree');

  const answered = new Set();
  const nextOffer = async (label) => {
    const find = () => store.getMember(member.id).grantRequests?.find((r) => !answered.has(r.id));
    await waitFor(find, { label });
    const offer = find();
    answered.add(offer.id);
    return offer;
  };
  service.grantFromChat(swarm.id, member.name, (await nextOffer('ordinary request')).id);
  assert.deepEqual(store.getMember(member.id).grants ?? [], [], 'the waiting request is answered itself, no retry grant is left');
  for (const spelling of ['camel', 'snake']) {
    const offer = await nextOffer(`person-only request (${spelling})`);
    assert.match(offer.reason, /only the person/);
    service.respondGrantRequest(swarm.id, member.id, offer.id, false, 'the person declined this exact request');
  }
  service.grantFromChat(swarm.id, member.name, (await nextOffer('ordinary retry')).id);

  await waitFor(() => scripts[0].io.replies.length === 5 && !service.isMemberBusy(store.getMember(member.id)), {
    label: 'Swarm raw approval sequence',
  });
  assertWorkerApprovalReplies(scripts[0].io.replies, ['allow', 'deny', 'deny', 'deny', 'allow']);
  assert.equal(answered.size, 4, 'the sandbox escape is never offered to the person');
  assert.deepEqual(store.getMember(member.id).grantRequests, [], 'nothing is left waiting');
  await assert.rejects(async () => service.grantFromChat(swarm.id, member.name, 'g-dangerous'), /没有编号/);
});

test('raw Claude approvals cross the real Workstream adapter with held person-only requests and an ungrantable sandbox escape', async (t) => {
  const root = tmpDir(t, 'aha-permission-workstream-e2e-');
  const repo = makeRepo(root);
  const scripts = [];
  const held = [];
  let grantReady = false;
  let rt;
  rt = await makeRuntime(t, {
    root, repo, availableClis: ['claude'],
    autonomy: { memberCeiling: { policy: 'full-auto', network: false } },
    extra: {
      launchDriver: (spec) => {
        const scripted = scriptedClaude(spec, (io) => runWorkerApprovalScript(
          io, () => waitFor(() => grantReady, { label: 'Workstream grant installed' }),
        ));
        scripts.push(scripted);
        return scripted.driver;
      },
    },
  });
  const orch = startMcp(rt.service.orchestratorCredentials(rt.ws.id));
  t.after(() => orch.close());
  await orch.call('CreateTask', { title: 'Raw Claude permissions', repoId: rt.ws.primaryRepoId });
  const spawned = await orch.call('SpawnAgent', { handle: 'raw', cli: 'claude', taskId: 'TASK-1', brief: 'request approvals' });
  await rt.service.runner.workspacePreparation(spawned.agentId);
  assert.ok(rt.store.getAgent(rt.ws.id, spawned.agentId).worktreePath, 'the raw worker runs in a real isolated worktree');
  const settleHolds = (async () => {
    const seen = new Set();
    while (held.length < 3) {
      const request = await waitFor(() => rt.service.runner.listPermissionRequests(rt.ws.id).find((item) => !seen.has(item.id)), {
        label: `Workstream held request ${held.length + 1}`,
      });
      seen.add(request.id);
      held.push({ request, pending: true });
      assert.equal(rt.service.runner.settle(request.id, 'decline', 'e2e-person', 'declined exact request'), true);
      if (held.length === 1) {
        rt.service.runner.grantOnce(request.id, 'e2e-person', request.agentId);
        grantReady = true;
      }
    }
  })();
  await Promise.all([
    settleHolds,
    waitFor(() => scripts[0]?.io.replies.length === 5 && rt.store.listAgents(rt.ws.id)[0]?.status === 'idle', {
      label: 'Workstream raw approval sequence',
    }),
  ]);

  assertWorkerApprovalReplies(scripts[0].io.replies);
  assert.equal(held.length, 3, 'ordinary plus two person-only requests are held; hard and cached requests are not');
  assert.ok(held.every((entry) => entry.pending), 'each held request has its own pending id');
  assert.ok(held[0].request.key, 'the ordinary request has a retryable same-key grant');
  assert.equal(held[1].request.key, null);
  assert.equal(held[2].request.key, null);
  assert.match(held[1].request.reason + held[2].request.reason, /person/iu);
  assert.equal(rt.service.runner.listPermissionRequests(rt.ws.id).length, 0);
  const agent = rt.store.listAgents(rt.ws.id)[0];
  await assert.rejects(async () => rt.service.runner.grantOnce('perm-dangerous', 'e2e-person', agent.id), /没有编号/);
});

test('Claude full-access ladder landing on default asks for the next ordinary Bash turn', async (t) => {
  const requests = [];
  const events = {
    onTurnStarted() {},
    onTimeline() {},
    onRequest: async (_key, request) => {
      requests.push(request);
      return { decision: 'decline', reason: 'ordinary Bash still requires approval' };
    },
    onTurnCompleted() {},
    onExit() {},
  };
  const spec = { events, policy: 'full-auto', executionScope: 'direct' };
  const { driver, io } = scriptedClaude(spec, async (channel) => {
    await channel.approval('next-bash', {
      tool_name: 'Bash', tool_use_id: 'next-bash-tool', input: { command: 'echo ordinary' },
    });
    channel.finish();
  }, { initialMode: 'plan', refuseModes: ['bypassPermissions', 'auto'], sessionId: 'claude-ladder-e2e' });
  t.after(() => driver.close());
  await driver.open({ cwd: tmpdir(), model: null, policy: 'full-auto', executionScope: 'direct' });
  assert.deepEqual(io.modesTried, ['bypassPermissions', 'auto', 'default']);
  const landed = driver.runningPermissionMode();
  assert.deepEqual(landed.requested, { permissionMode: 'full-access', readOnly: false });
  assert.deepEqual(landed.effective, { permissionMode: 'ask', readOnly: false });
  assert.match(landed.fallbackReason, /bypass.*auto|auto.*bypass/iu);

  assert.equal((await driver.startTurn({ turnKey: 'ordinary-next-turn', prompt: 'run ordinary Bash' })).status, 'accepted');
  await waitFor(() => io.replies.length === 1, { label: 'ordinary Bash approval after ladder fallback' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].kind, 'approval');
  assert.equal(requests[0].toolInput, 'echo ordinary');
  assert.equal(io.replies[0].behavior, 'deny');
});

class WritableThenReadOnlyDriver {
  constructor(spec, registry) {
    this.spec = spec;
    this.provider = spec.cliId;
    this.capabilities = { resume: true, steer: false, policies: ['read-only', 'workspace-write', 'full-auto'] };
    this.alive = true;
    this.exitConfirmed = new Promise((resolve) => { this.markExited = resolve; });
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.latestTurnKey = null;
    this.openInputs = [];
    this.turns = 0;
    this.closeCalls = 0;
    registry.push(this);
  }
  async open(input) {
    this.openInputs.push(input);
    this.sessionId = input.resumeSessionId ?? 'fake-writer';
    return this.sessionId;
  }
  async startTurn({ turnKey }) {
    this.busy = true;
    this.latestTurnKey = turnKey;
    this.turns += 1;
    setImmediate(() => {
      this.busy = false;
      this.spec.events.onTurnCompleted(turnKey, {
        turnId: turnKey, stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null,
      });
    });
    return { status: 'accepted' };
  }
  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() { this.closeCalls += 1; this.alive = false; this.markExited(); }
}

test('a running writable Swarm member resumes read-only after the coordinator ceiling drops', async (t) => {
  const root = tmpDir(t, 'aha-permission-downgrade-e2e-');
  const repo = makeRepo(root);
  const { mesh: store } = await runtimeMesh(t, root);
  const drivers = [];
  const service = new SwarmService({
    store,
    launchDriver: (spec) => new WritableThenReadOnlyDriver(spec, drivers),
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    availableClis: () => ['codex'],
  });
  t.after(async () => { await service.dispose(); store.close(); });
  const swarm = await service.createSwarm({
    title: 'downgrade', objective: 'enforce the new ceiling', repoPath: repo,
    memberCeiling: { policy: 'workspace-write', network: false },
  });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const member = await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'inspect' });
  await waitFor(() => store.getMember(member.id).turnCount === 1, { label: 'writable member turn' });
  assert.equal(drivers[0].spec.policy, 'workspace-write');
  store.runMutation(() => {
    const current = store.getMember(member.id);
    current.grants = ['commandexecution\nnpm install left-pad'];
    current.grantRequests = [{ id: 'g-old', key: current.grants[0], summary: 'old write grant', reason: 'test', at: new Date().toISOString() }];
  });

  assert.equal(service.setMemberCeiling(swarm.id, { policy: 'read-only', network: false }), true);
  assert.deepEqual(store.getMember(member.id).grants, []);
  assert.deepEqual(store.getMember(member.id).grantRequests, []);
  service.postMessage(coordinator, { text: '@writer continue read-only' });
  await waitFor(() => drivers.length === 2 && store.getMember(member.id).turnCount === 2, { label: 'read-only replacement turn' });
  assert.equal(drivers[0].closeCalls, 1, 'the writable driver closes before the replacement opens');
  assert.equal(drivers[1].spec.policy, 'read-only');
  assert.equal(drivers[1].openInputs[0].policy, 'read-only');
  assert.equal(drivers[1].openInputs[0].resumeSessionId, 'fake-writer');
  assert.equal(drivers[1].turns, 1);
});

test('Pi default-ask terminal planning is read-only and OpenCode readOnly handoff keeps its live driver open', async (t) => {
  const pi = planTerminalPermissionLaunch({
    agent: 'pi',
    settings: { defaultChoice: 'ask', withoutAutoChoice: 'ask', overrides: {}, customArgs: {} },
    platform: process.platform,
  });
  assert.deepEqual(pi.args, ['--tools', 'read,grep,find,ls', '--no-mcp']);
  assert.match(pi.notice, /只读工具/);

  let closeCalls = 0;
  const driver = {
    provider: 'opencode',
    capabilities: { resume: true, steer: false, policies: ['read-only', 'workspace-write', 'full-auto'] },
    alive: true,
    busy: false,
    closing: false,
    sessionId: 'opencode-live',
    latestTurnKey: null,
    models: () => [],
    async open() { return 'opencode-live'; },
    async startTurn({ turnKey }) {
      this.busy = true;
      this.latestTurnKey = turnKey;
      setImmediate(() => {
        this.busy = false;
        events.onTurnCompleted(turnKey, {
          turnId: turnKey, stopReason: 'completed', finalText: 'done', diff: null, usage: null, error: null,
        });
      });
      return { status: 'accepted' };
    },
    async close() { closeCalls += 1; this.alive = false; },
    async interrupt() { return false; },
    async waitForIdle() { return true; },
    read() { return null; },
    redactText(text) { return text; },
  };
  let events;
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, launchedEvents) => {
      events = launchedEvents;
      return driver;
    },
  });
  t.after(() => manager.dispose());
  const session = await manager.create({
    cwd: tmpdir(), provider: 'opencode', policy: 'read-only',
    permission: { permissionMode: 'ask', readOnly: true },
  });
  await manager.send(session.id, { text: 'establish a resumable turn' });
  await waitFor(() => manager.list()[0].status === 'idle', { label: 'OpenCode idle before handoff' });
  const handoff = await manager.handoffToTerminal(session.id);
  assert.equal(handoff.ok, false);
  assert.match(handoff.error, /只读|read-only/iu);
  assert.equal(closeCalls, 0, 'refusal happens before the live driver close');
  assert.equal(driver.alive, true);
  assert.equal(manager.list()[0].handoff, null);
});
