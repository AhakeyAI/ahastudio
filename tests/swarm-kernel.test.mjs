// Swarm 2.0 kernel MVP (Phase S1): board parsing, doorbells and the ring breaker, crash-safe state,
// the role matrix over the real stdio MCP server, lossless sync/land, and the full exit path
// (host verification -> cross-CLI blind review -> person-confirmed publish) on a real Git repo.
// Agents are scripted fake drivers that act only through `agent-mcp-server.cjs` (Swarm plane).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { applyPeerWakeLimit, parsePostText, resolveWakeTargets } from '../dist-electron/swarm/swarm-board.js';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { buildSwarmSnapshot } from '../dist-electron/swarm/swarm-view.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';

const MCP_SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function makeRepo(t, files) {
  const parent = mkdtempSync(join(tmpdir(), 'aha-swarm-s1-'));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = join(parent, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'swarm@test.local');
  git(repo, 'config', 'user.name', 'Swarm Test');
  git(repo, 'config', 'core.autocrlf', 'false');
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return { parent, repo };
}

async function waitFor(predicate, { timeoutMs = 30_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A minimal MCP stdio client for `agent-mcp-server.cjs` (Swarm plane). */
function startMcp(env) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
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
    rpc,
    async tools() {
      await rpc('initialize', { protocolVersion: '2024-11-05' });
      return (await rpc('tools/list')).result.tools;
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

/** Scripted agent: each turn runs `behavior` with an MCP client bound to the member's own token. */
class FakeDriver {
  constructor(spec, behavior, registry) {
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
    registry.push(this);
  }

  async open(input) {
    this.openInput = input;
    this.mcp = startMcp({ AHA_SWARM_URL: this.spec.credentials.url, AHA_SWARM_TOKEN: this.spec.credentials.token });
    this.tools = (await this.mcp.tools()).map((tool) => tool.name);
    if (!this.tools.includes(this.spec.requiredTool)) throw new Error(`required tool ${this.spec.requiredTool} missing`);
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
        finalText = (await this.behavior({ prompt, turn, cwd: this.spec.cwd, call: (n, a) => this.mcp.call(n, a), spec: this.spec })) ?? '';
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      this.busy = false;
      this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'end_turn', finalText, diff: null, usage: null, error });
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

async function makeSwarm(t, { behaviors, availableClis = ['codex', 'claude', 'grok'], peerWakeLimit, remote, brainPrompt, extra = {} }) {
  const drivers = [];
  const store = new SwarmStore();
  store.load();
  let http;
  const service = new SwarmService({
    brainPrompt,
    store,
    launchDriver: (spec) => new FakeDriver(spec, behaviors[spec.memberName] ?? behaviors[spec.roleKind] ?? (async () => ''), drivers),
    endpointUrl: () => http.url,
    availableClis: () => availableClis,
    remote,
    ...(peerWakeLimit ? { peerWakeLimit } : {}),
    ...extra,
  });
  http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => {
    await service.dispose();
    await http.close();
    store.close();
  });
  return { service, store, drivers, http };
}

test('a pending Swarm placement cannot escape downgrade or be retired before exit', async t => {
  const { repo } = makeRepo(t, { 'README.md': 'remote' });
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const state = { status: 'running', text: null };
  const remote = { origin: () => 'source', attempt: () => 'attempt',
    async dispatch(input) { started.resolve(input); return gate.promise; },
    status: () => state,
    async operate(id, op) { assert.equal(op, 'stop'); state.stopRequested = true; },
  };
  const { service, drivers } = await makeSwarm(t, { repo, availableClis: [], remote });
  const swarm = await service.createSwarm({ title: 'remote', objective: 'test', repoPath: repo });
  const caller = { role: 'coordinator', swarmId: swarm.id, name: 'coordinator', memberId: null };
  const adding = service.addMember(caller, { name: 'scout', cli: 'codex', brief: 'test', remoteDeviceId: 'B' });
  const { memberId } = await started.promise;
  service.setMemberCeiling(swarm.id, { policy: 'read-only', network: false });
  assert.equal(service.remoteRevoked(memberId), true);
  await assert.rejects(service.suspendSwarm(swarm.id), /派发尚未确认/);
  gate.resolve('task');
  await adding;
  assert.equal(state.stopRequested, true);
  assert.equal(service.remoteRevoked(memberId), true);
  assert.match(service.postMessage(caller, { text: '@scout continue' }).skipped[0].reason, /权限已降低/);
  await assert.rejects(service.killMember(swarm.id, 'scout', { force: true }), /尚未确认退出/);
  await assert.rejects(service.suspendSwarm(swarm.id), /尚未确认退出/);
  assert.notEqual(service.store.getMember(memberId).state, 'killed');
  state.status = 'stopped';
  state.exitConfirmed = true;
  await service.killMember(swarm.id, 'scout');
  assert.equal(service.store.getMember(memberId).state, 'killed');
  assert.equal(drivers.length, 0);
});

test('Swarm MCP discovers and dispatches a remote-only CLI under a read-only cap', async t => {
  const { repo } = makeRepo(t, { 'README.md': 'remote' });
  const sent = [];
  const remote = { origin: () => 'source', attempt: () => 'attempt',
    listDevices: () => ({ devices: [{ deviceId: 'B', availableSlots: 1, agents: ['codex'] }] }),
    dispatch: async input => { sent.push(input); return 'peer-task'; },
    status: () => ({ status: 'running', text: null }),
    operate: async (...args) => sent.push(args),
  };
  const brainPrompt = t.mock.fn(async () => 'member-private-index');
  const { service, drivers } = await makeSwarm(t, { repo, availableClis: [], remote, brainPrompt });
  const swarm = await service.createSwarm({ title: 'remote', objective: 'test', repoPath: repo });
  const { url, token } = service.coordinatorCredentials(swarm.id);
  const coord = startMcp({ AHA_SWARM_URL: url, AHA_SWARM_TOKEN: token });
  t.after(() => coord.close());
  const tool = (await coord.tools()).find(tool => tool.name === 'swarm');
  assert.equal(tool.inputSchema.properties.remoteDeviceId.type, 'string');
  const { remoteDevices } = await coord.call('swarm', { action: 'status' });
  const args = { action: 'add', cli: 'codex', name: 'scout', brief: 'read', policy: 'read-only' };
  await assert.rejects(coord.call('swarm', { ...args, remoteDeviceId: ' ' }), /设备 ID/);
  await coord.call('swarm', { ...args, remoteDeviceId: remoteDevices.devices[0].deviceId });
  assert.equal(sent[0].deviceId, 'B');
  assert.equal(sent[0].permission.readOnly, true);
  const snapshot = buildSwarmSnapshot(service, swarm.id, 0, id => id);
  assert.equal(snapshot.members.find(member => member.name === 'scout').remoteTaskId, 'peer-task');
  await coord.call('post_message', { text: '@scout continue' });
  assert.equal(sent[1][1], 'supplement');
  assert.equal(sent[1][3], '@scout continue');
  assert.equal(brainPrompt.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(sent), /member-private-index|MemoryRead|MemoryRemember|MemoryForget/);
  service.deps.remote = undefined;
  await assert.rejects(service.killMember(swarm.id, 'scout'), /跨设备服务不可用/);
  assert.notEqual(service.store.findMember(swarm.id, 'scout').state, 'killed');
  assert.equal(drivers.length, 0);
});

test('member receives project hints only on a fresh thread and never in its local timeline', async t => {
  const { repo } = makeRepo(t, { 'a.txt': 'a\n' });
  const calls = [], prompts = [];
  const brainPrompt = async req => { calls.push(req); return 'member-private-index\n'; };
  const { service, store } = await makeSwarm(t, {
    repo, brainPrompt,
    behaviors: { scout: async ({ prompt }) => { prompts.push(prompt); return 'done'; } },
  });
  const swarm = await service.createSwarm({ title: 'scope', objective: 'compare options', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'scout', cli: 'claude', readOnly: true, brief: 'inspect parser' });
  const member = store.listMembers(swarm.id)[0];
  const idle = n => waitFor(() => prompts.length === n && store.getMember(member.id).state === 'waiting', { label: 'member waiting' });
  await idle(1);
  let acknowledged = false;
  brainPrompt.correction = id => id === member.id ? { text: 'changed-reference\n', accepted() { acknowledged = true; } } : undefined;
  service.postMessage(coordinator, { text: '@scout continue' });
  await idle(2);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].target, { kind: 'member', id: member.id, swarmId: swarm.id });
  assert.match(calls[0].text, /inspect parser[\s\S]+compare options/);
  assert.match(prompts[0], /member-private-index/);
  assert.doesNotMatch(prompts[1], /member-private-index/);
  assert.match(prompts[1], /changed-reference/);
  assert.ok(acknowledged);
  assert.doesNotMatch(JSON.stringify(service.memberTimeline(member.id)), /member-private-index|changed-reference/);
});

function posts(service, swarmId) {
  return service.store.listPosts(swarmId);
}

// ---------------------------------------------------------------------------------------------

test('board parsing, doorbell routing and the ring breaker follow §5.2', () => {
  const parsed = parsePostText('@backend [done] fixed per #3 and #12, cc @#ui @ALL email a@b.com #x');
  assert.deepEqual(parsed.mentions, ['backend', 'all']);
  assert.deepEqual(parsed.channelMentions, ['ui']);
  assert.deepEqual(parsed.refs, [3, 12]);
  assert.equal(parsed.isDone, true);
  assert.equal(parsePostText('not [done] yet').isDone, false);

  const member = (name, extra = {}) => ({ name, state: 'waiting', roleKind: 'member', channels: [], ...extra });
  const members = [member('backend'), member('audit-1'), member('audit-2'), member('ui-dev', { channels: ['ui'] }),
    member('gone', { state: 'killed' })];
  const asMember = { swarmId: 's', role: 'member', name: 'backend', memberId: 'm1' };
  const routed = resolveWakeTargets({ author: asMember, parsed: parsePostText('@audit @#ui @all @gate-review-x @gone @coordinator @backend'), members });
  assert.deepEqual(routed.members.sort(), ['audit-1', 'audit-2', 'ui-dev']);
  assert.equal(routed.coordinator, true);
  assert.deepEqual(routed.skipped.map((s) => s.target).sort(), ['@all', '@gate-review-x', '@gone']);
  const asCoordinator = { swarmId: 's', role: 'coordinator', name: 'coordinator', memberId: null };
  assert.deepEqual(resolveWakeTargets({ author: asCoordinator, parsed: parsePostText('@all'), members }).members.sort(),
    ['audit-1', 'audit-2', 'backend', 'ui-dev']);

  // I4: an unknown-outcome member is resumed only by the coordinator or the person.
  const unknown = [member('flaky', { lastOutcomeUnknown: true })];
  const peerWake = resolveWakeTargets({ author: asMember, parsed: parsePostText('@flaky go on'), members: unknown });
  assert.deepEqual(peerWake.members, []);
  assert.match(peerWake.skipped[0].reason, /unknown outcome/);
  assert.deepEqual(resolveWakeTargets({ author: asCoordinator, parsed: parsePostText('@flaky go on'), members: unknown }).members, ['flaky']);

  const session = { peerWakeCounts: {} };
  for (let i = 0; i < 3; i += 1) assert.deepEqual(applyPeerWakeLimit(session, asMember, ['audit-1'], 3).allowed, ['audit-1']);
  assert.deepEqual(applyPeerWakeLimit(session, asMember, ['audit-1'], 3), { allowed: [], tripped: ['audit-1'] });
  applyPeerWakeLimit(session, asCoordinator, [], 3);
  assert.deepEqual(session.peerWakeCounts, {});
});

test('the role matrix is enforced by the host over the real MCP server', async (t) => {
  const { repo } = makeRepo(t, { 'a.txt': 'a\n' });
  const seen = {};
  const { service } = await makeSwarm(t, {
    repo,
    behaviors: {
      scout: async ({ call }) => {
        seen.tools = (await call('swarm', { action: 'status' })).members.map((m) => m.name);
        await assert.rejects(call('swarm', { action: 'add', name: 'x', cli: 'codex', brief: 'b' }), /swarm\(action="status"\)/);
        // D7: the host offers no publish/verify/sync/land tools at all — they are unknown tools now.
        await assert.rejects(call('publish_to_main', { summary: 's' }), /Unknown Swarm tool/);
        await assert.rejects(call('verify', { scope: 'integration' }), /Unknown Swarm tool/);
        seen.all = await call('post_message', { text: '@all wake up' });
        return 'checked';
      },
    },
  });
  const swarm = await service.createSwarm({ title: 'perm', objective: 'check permissions', repoPath: repo });
  const coord = startMcp({ AHA_SWARM_URL: service.coordinatorCredentials(swarm.id).url, AHA_SWARM_TOKEN: service.coordinatorCredentials(swarm.id).token });
  t.after(() => coord.close());
  // D7.1: the coordinator sees the five managed Git tools; v1 publish / verify / sync / land stay absent.
  assert.deepEqual((await coord.tools()).map((tool) => tool.name).sort(), ['GitCleanup', 'GitCommit', 'GitMerge', 'GitMergePreview', 'GitPush', 'board_wait', 'post_message', 'read_board', 'swarm']);
  await coord.call('swarm', { action: 'add', name: 'scout', cli: 'claude', readOnly: true, brief: 'look around' });
  await waitFor(() => seen.all, { label: 'scout turn' });
  assert.deepEqual(seen.all.woke, []);
  assert.deepEqual(seen.all.skipped.map((s) => s.target), ['@all']);
  await assert.rejects(coord.call('swarm', { action: 'add', name: 'writer', cli: 'claude', workspace: 'inherit', brief: 'b' }), /独立 worktree/);
  await assert.rejects(coord.call('swarm', { action: 'add', name: 'coordinator', cli: 'claude', brief: 'b' }), /保留/);
  await assert.rejects(coord.call('swarm', { action: 'add', name: 'reader', cli: 'grok', readOnly: true, brief: 'b' }), /read-only/);

  const bad = startMcp({ AHA_SWARM_URL: service.coordinatorCredentials(swarm.id).url, AHA_SWARM_TOKEN: 'f'.repeat(64) });
  t.after(() => bad.close());
  assert.deepEqual(await bad.tools(), []);
});

test('members ping each other directly until the ring breaker hands the loop to the coordinator', async (t) => {
  const { repo } = makeRepo(t, { 'a.txt': 'a\n' });
  const { service, drivers } = await makeSwarm(t, {
    repo,
    peerWakeLimit: 3,
    behaviors: {
      ping: async ({ call }) => { await call('post_message', { text: '@pong your turn' }); },
      pong: async ({ call }) => { await call('post_message', { text: '@ping back to you' }); },
    },
  });
  const swarm = await service.createSwarm({ title: 'loop', objective: 'loop', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'pong', cli: 'claude', readOnly: true, brief: 'wait for ping' });
  await service.addMember(coordinator, { name: 'ping', cli: 'codex', readOnly: true, brief: 'start pinging' });
  const notice = await waitFor(() => posts(service, swarm.id).find((p) => p.from === 'host' && p.text.includes('[ping-pong limit]')), { label: 'ring breaker' });
  assert.ok(notice.mentions.includes('coordinator'));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const peerPosts = posts(service, swarm.id).filter((p) => p.from === 'ping' || p.from === 'pong');
  // 3 allowed wakes + the brief-woken first turns; afterwards nobody is woken again.
  assert.ok(peerPosts.length <= 6, `expected the loop to stop, saw ${peerPosts.length} peer posts`);
  assert.ok(drivers.every((d) => !d.busy));
  assert.ok(service.store.listMembers(swarm.id).every((m) => m.state === 'waiting' && m.pendingWakeSeqs.length === 0));
});

test('the unattended accept-edits policy confines writes, whitelists read-only inspection and denies the rest', async (t) => {
  const { repo } = makeRepo(t, { 'calc.js': 'exports.add = (a, b) => a + b;\n' });
  const probes = [];
  const probe = async (spec, request) => {
    const response = await spec.events.onRequest('probe', { kind: 'approval', toolInput: '', signal: new AbortController().signal, ...request });
    probes.push({ member: spec.memberName, method: request.method, command: request.command, paths: request.paths, decision: response.decision, reason: response.reason ?? null });
    return response;
  };
  const { service } = await makeSwarm(t, {
    repo,
    behaviors: {
      writer: async ({ spec }) => {
        const inside = join(spec.cwd, 'calc.js');
        await probe(spec, { method: 'session/request_permission/edit', paths: [inside] }); // confined write → accept
        await probe(spec, { method: 'session/request_permission/edit', paths: [join(dirname(spec.cwd), 'outside.js')] }); // outside → decline
        await probe(spec, { method: 'session/request_permission/edit' }); // no paths → decline
        await probe(spec, { method: 'session/request_permission/execute', command: 'git status' }); // read-only command → accept
        await probe(spec, { method: 'session/request_permission/execute', command: `"${process.execPath}" check.js` }); // D7: no verification whitelist, a test run is declined at workspace-write
        await probe(spec, { method: 'session/request_permission/execute', command: 'git status && echo hi' }); // chaining → decline
        await probe(spec, { method: 'session/request_permission/execute', command: 'node -e "1"' }); // not whitelisted → decline
        await probe(spec, { method: 'session/request_permission/move', paths: [inside] }); // move is not a plain edit → decline
        await probe(spec, { method: 'session/request_permission/other', paths: [inside] }); // unknown tool → decline
        await probe(spec, { method: 'item/fileChange/requestApproval', paths: [inside] }); // Codex file change → accept
        await probe(spec, { method: 'item/permissions/requestApproval', paths: [inside] }); // sandbox escalation → decline
        await spec.events; // keep lint quiet about async shape
        return '';
      },
      reader: async ({ spec }) => {
        await probe(spec, { method: 'session/request_permission/edit', paths: [join(spec.cwd, 'calc.js')] }); // read-only member write → decline
        await probe(spec, { method: 'session/request_permission/read', paths: [join(spec.cwd, 'calc.js')] }); // read inside → accept
        return '';
      },
    },
  });
  const swarm = await service.createSwarm({
    title: 'perm', objective: 'perm', repoPath: repo,
    memberCeiling: { policy: 'workspace-write', network: false, permission: { permissionMode: 'accept-edits', readOnly: false } },
  });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'write' });
  await service.addMember(coordinator, { name: 'reader', cli: 'claude', readOnly: true, inheritFrom: 'writer', brief: 'read' });
  await waitFor(() => probes.length >= 13, { label: 'all probes answered' });

  const byMember = (name) => probes.filter((p) => p.member === name).map((p) => p.decision);
  assert.deepEqual(byMember('writer'), ['accept', 'decline', 'decline', 'accept', 'decline', 'decline', 'decline', 'decline', 'decline', 'accept', 'decline']);
  assert.deepEqual(byMember('reader'), ['decline', 'accept']);
  const denial = probes.find((p) => p.member === 'writer' && p.command === 'node -e "1"');
  assert.match(denial.reason ?? '', /@coordinator/, 'denials carry unattended guidance pointing at the board');
});

test('pre-D7 snapshots with legacy blindScopeMemberId posts stay isolated from ordinary members', async (t) => {
  const { repo } = makeRepo(t, { 'a.txt': 'a\n' });
  const now = new Date().toISOString();
  const fixture = {
    version: 1,
    sessions: [{
      id: 'sw_legacyblind',
      mode: 'swarm',
      phase: 'executing',
      title: 'legacy blind',
      objective: 'test blind isolation',
      repoRootPath: repo,
      targetBranch: 'main',
      channels: [{ name: 'main', topic: 'general', createdBy: 'host', archived: false, createdAt: now }],
      peerWakeCounts: {},
      budget: { maxTurnsWarning: 200, totalTurns: 0, startedAt: now, warnedAt: null },
      nextSeq: 4,
      createdAt: now,
      updatedAt: now,
      hostId: 'local',
    }],
    members: [
      {
        id: 'mem_worker',
        swarmId: 'sw_legacyblind',
        name: 'backend',
        roleKind: 'member',
        state: 'waiting',
        cliId: 'codex',
        model: null,
        effort: null,
        authorCliHistory: ['codex'],
        readOnly: true,
        workspaceMode: 'inherit',
        cwd: repo,
        worktreePath: null,
        branch: null,
        ownsBranch: false,
        baseCommit: null,
        channels: [],
        brief: 'work on feature',
        providerSessionId: null,
        lastSeenSeq: 0,
        pendingWakeSeqs: [],
        lastOutcomeUnknown: false,
        lastError: null,
        lastTurnText: null,
        turnCount: 0,
        postsThisTurn: 0,
        createdAt: now,
        updatedAt: now,
        killedAt: null,
      },
      {
        id: 'mem_blind',
        swarmId: 'sw_legacyblind',
        name: 'blind-1',
        roleKind: 'member',
        state: 'killed',
        cliId: 'claude',
        model: null,
        effort: null,
        authorCliHistory: [],
        readOnly: true,
        workspaceMode: 'inherit',
        cwd: repo,
        worktreePath: null,
        branch: null,
        ownsBranch: false,
        baseCommit: null,
        channels: [],
        brief: 'blind review',
        providerSessionId: null,
        lastSeenSeq: 0,
        pendingWakeSeqs: [],
        lastOutcomeUnknown: false,
        lastError: null,
        lastTurnText: null,
        turnCount: 0,
        postsThisTurn: 0,
        createdAt: now,
        updatedAt: now,
        killedAt: null,
      },
    ],
    posts: [
      {
        seq: 1,
        swarmId: 'sw_legacyblind',
        channel: 'main',
        from: 'coordinator',
        text: '@backend public brief',
        mentions: ['backend'],
        channelMentions: [],
        refs: [],
        isDone: false,
        createdAt: now,
      },
      {
        seq: 2,
        swarmId: 'sw_legacyblind',
        channel: 'main',
        from: 'blind-1',
        text: '@backend SECRET_BLIND_REVIEW_FINDING_DO_NOT_LEAK',
        mentions: ['backend'],
        channelMentions: [],
        refs: [],
        isDone: true,
        blindScopeMemberId: 'mem_blind',
        createdAt: now,
      },
      {
        seq: 3,
        swarmId: 'sw_legacyblind',
        channel: 'main',
        from: 'coordinator',
        text: '@backend follow-up public note',
        mentions: ['backend'],
        channelMentions: [],
        refs: [],
        isDone: false,
        createdAt: now,
      },
    ],
  };
  const store = new SwarmStore();
  const session = { ...fixture.sessions[0], nextSeq: 1 };
  store.insertSession(session);
  for (const m of fixture.members) store.insertMember(m);
  for (const p of fixture.posts) store.appendPost(session, p);
  t.after(() => store.close());

  const capturedPrompts = [];
  let http;
  const service = new SwarmService({
    store,
    launchDriver: (spec) => new FakeDriver(spec, async ({ prompt }) => {
      capturedPrompts.push(prompt);
      return 'ack';
    }, []),
    endpointUrl: () => http.url,
    availableClis: () => ['codex', 'claude'],
  });
  http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => {
    await service.dispose();
    await http.close();
  });

  assert.equal(store.getSession('sw_legacyblind').phase, 'executing');
  assert.equal(store.getMember('mem_blind').state, 'killed');

  const memberCaller = { swarmId: 'sw_legacyblind', role: 'member', name: 'backend', memberId: 'mem_worker' };
  const coordCaller = { swarmId: 'sw_legacyblind', role: 'coordinator', name: 'coordinator', memberId: null };
  const userCaller = { swarmId: 'sw_legacyblind', role: 'user', name: 'user', memberId: null };

  // 1. Ordinary member readBoard excludes the legacy blind-scoped post.
  const memberRead = service.readBoard(memberCaller, { since: 0 });
  assert.deepEqual(memberRead.map((p) => p.seq), [1, 3]);
  assert.equal(memberRead.some((p) => p.text.includes('SECRET_BLIND_REVIEW_FINDING')), false);

  // 2. Ordinary member boardWait (both mentionsOnly true and false) excludes the legacy blind-scoped post.
  const waitedMentions = await service.boardWait(memberCaller, { since: 1, mentionsOnly: true, timeoutMs: 50 });
  assert.deepEqual(waitedMentions.map((p) => p.seq), [3]);
  const waitedAll = await service.boardWait(memberCaller, { since: 1, mentionsOnly: false, timeoutMs: 50 });
  assert.deepEqual(waitedAll.map((p) => p.seq), [3]);

  // 3. Turn prompt delivery to the ordinary member excludes the legacy blind-scoped post.
  service.postMessage(coordCaller, { text: '@backend please check public updates' });
  await waitFor(() => capturedPrompts.length > 0, { label: 'backend turn prompt delivered' });
  assert.equal(capturedPrompts[0].includes('SECRET_BLIND_REVIEW_FINDING'), false);
  assert.ok(capturedPrompts[0].includes('follow-up public note'));

  // 4. Coordinator and user history views can still inspect the historical blind-scoped post.
  const coordSeqs = service.readBoard(coordCaller, { since: 0 }).map((p) => p.seq);
  const userSeqs = service.readBoard(userCaller, { since: 0 }).map((p) => p.seq);
  assert.deepEqual(coordSeqs.slice(0, 4), [1, 2, 3, 4]);
  assert.deepEqual(userSeqs.slice(0, 4), [1, 2, 3, 4]);
});

test('a writable Antigravity member draws exactly one host risk notice; other CLIs none', async (t) => {
  const { repo } = makeRepo(t, { 'README.md': 'x' });
  const { service } = await makeSwarm(t, { repo, behaviors: {}, availableClis: ['codex', 'claude', 'antigravity'] });
  const swarm = await service.createSwarm({ title: 'warn', objective: 'o', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'agy', cli: 'antigravity', brief: 'write code' });
  await service.addMember(coordinator, { name: 'cdx', cli: 'codex', brief: 'write code' });
  await service.addMember(coordinator, { name: 'cld', cli: 'claude', brief: 'write code' });
  await service.addMember(coordinator, { name: 'agyro', cli: 'antigravity', readOnly: true, brief: 'look' }).catch(() => {});
  const notices = posts(service, swarm.id).filter((p) => p.from === 'host' && p.text.includes('[风险提示]'));
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes('@agy'), notices[0]?.text);
  assert.ok(notices[0].text.includes('写入主检出'), notices[0]?.text);
});

test('swarm(action=add) rejects an unknown policy instead of silently widening the member', async (t) => {
  const { repo } = makeRepo(t, { 'README.md': 'x' });
  const { service } = await makeSwarm(t, { repo, behaviors: {}, availableClis: ['codex', 'claude'] });
  const swarm = await service.createSwarm({ title: 'pol', objective: 'o', repoPath: repo });
  const coord = startMcp({ AHA_SWARM_URL: service.coordinatorCredentials(swarm.id).url, AHA_SWARM_TOKEN: service.coordinatorCredentials(swarm.id).token });
  t.after(() => coord.close());
  await assert.rejects(coord.call('swarm', { action: 'add', name: 'writer', cli: 'codex', brief: 'b', policy: 'yolo' }), /yolo/);
  assert.equal(service.store.listMembers(swarm.id).filter((m) => m.name === 'writer').length, 0, 'no member was created');
});

test('respondGrantRequest allow grants once, hashes keys, wakes the member, and matches the next identical request', async (t) => {
  const { repo } = makeRepo(t, { 'README.md': 'x' });
  const { service, store } = await makeSwarm(t, { repo, behaviors: {}, availableClis: ['codex', 'claude'] });
  const swarm = await service.createSwarm({ title: 'g', objective: 'o', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const member = await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'write' });
  const ask = (command) => service.onRequest(member.id, {
    kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: command, command,
    cwd: member.cwd, signal: new AbortController().signal,
  });

  assert.equal((await ask('npm install left-pad')).decision, 'decline');
  const pending = store.getMember(member.id).grantRequests;
  assert.equal(pending.length, 1);
  assert.ok(pending[0].key.startsWith('sha256:'), 'the persisted key is hashed');
  assert.ok(!pending[0].key.includes('npm install'), 'the key never holds the command text');

  const result = service.respondGrantRequest(swarm.id, member.id, pending[0].id, true);
  assert.ok('granted' in result);
  assert.equal(store.getMember(member.id).grantRequests.length, 0, 'the request is consumed');
  const grants = store.getMember(member.id).grants;
  assert.equal(grants.length, 1);
  assert.ok(grants[0].startsWith('sha256:'));
  assert.ok(store.getMember(member.id).pendingWakeSeqs.length > 0, 'the member is woken');
  assert.ok(posts(service, swarm.id).some((p) => p.from === 'host' && p.text.includes('[permission granted]') && p.text.includes('人在界面上')));

  assert.equal((await ask('npm install left-pad')).decision, 'accept', 'the next identical request is accepted once');
  assert.equal((await ask('npm install left-pad')).decision, 'decline', 'the grant is one-shot');
});

test('respondGrantRequest deny drops the request without a grant or a wake, and read-only tiers cannot be granted', async (t) => {
  const { repo } = makeRepo(t, { 'README.md': 'x' });
  const { service, store } = await makeSwarm(t, { repo, behaviors: {}, availableClis: ['codex', 'claude'] });
  const swarm = await service.createSwarm({ title: 'g', objective: 'o', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const member = await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'write' });
  const ask = (command) => service.onRequest(member.id, {
    kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: command, command,
    cwd: member.cwd, signal: new AbortController().signal,
  });

  await ask('npm install left-pad');
  const first = store.getMember(member.id).grantRequests[0];
  const wakesBefore = store.getMember(member.id).pendingWakeSeqs.length;
  const denied = service.respondGrantRequest(swarm.id, member.id, first.id, false, '太危险');
  assert.ok('declined' in denied);
  assert.equal(store.getMember(member.id).grantRequests.length, 0);
  assert.deepEqual(store.getMember(member.id).grants ?? [], []);
  assert.equal(store.getMember(member.id).pendingWakeSeqs.length, wakesBefore, 'a decline never wakes the member');
  const declinePost = posts(service, swarm.id).find((p) => p.from === 'host' && p.text.includes('[permission declined]'));
  assert.ok(declinePost, 'the coordinator is told');
  assert.ok(declinePost.text.includes('@coordinator'));

  await ask('npm install right-pad');
  const second = store.getMember(member.id).grantRequests[0];
  // The service-level downgrade path also clears pending requests, so pin the tier directly here:
  // this test only cares that the grant guard refuses a read-only tier.
  store.runMutation(() => { service.requireSession(swarm.id).memberCeiling = { policy: 'read-only', network: false }; });
  assert.throws(() => service.respondGrantRequest(swarm.id, member.id, second.id, true), /只读/);
});

test('a legacy plaintext-key grant request still matches the next identical request once approved', async (t) => {
  const { repo } = makeRepo(t, { 'README.md': 'x' });
  const { service, store } = await makeSwarm(t, { repo, behaviors: {}, availableClis: ['codex', 'claude'] });
  const swarm = await service.createSwarm({ title: 'g', objective: 'o', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const member = await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'write' });
  store.runMutation(() => {
    member.grantRequests = [{ id: 'gabc12', key: 'commandexecution\nnpm install left-pad', summary: 'legacy', reason: 'test', at: new Date().toISOString() }];
  });
  service.respondGrantRequest(swarm.id, member.id, 'gabc12', true);
  const grants = store.getMember(member.id).grants;
  assert.equal(grants.length, 1);
  assert.ok(grants[0].startsWith('sha256:'), 'the legacy key is hashed on approval');
  assert.ok(!grants[0].includes('npm install'));
  const again = await service.onRequest(member.id, {
    kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: 'npm install left-pad', command: 'npm install left-pad',
    cwd: member.cwd, signal: new AbortController().signal,
  });
  assert.equal(again.decision, 'accept', 'the next identical request matches the migrated grant');
});

test('members share the turn admission: over the cap they wait, a usage limit cools the CLI down, a silent turn is reported as stalled', async (t) => {
  const { AgentAdmission } = await import('../dist-electron/agent-runtime/admission.js');
  const { repo } = makeRepo(t, { 'a.txt': 'a\n' });
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 1, maxRunningPerCli: 0 }) });
  const order = [];
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const { service, store } = await makeSwarm(t, {
    repo, extra: { admission },
    behaviors: {
      one: async () => { order.push('one'); await hold; throw new Error('usage limit reached, try again in 3 minutes'); },
      two: async () => { order.push('two'); return 'read'; },
    },
  });
  const swarm = await service.createSwarm({ title: 'cap', objective: 'read', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'one', cli: 'codex', readOnly: true, brief: 'first' });
  await waitFor(() => order.length === 1);
  await service.addMember(coordinator, { name: 'two', cli: 'claude', readOnly: true, brief: 'second' });
  const two = store.findMember(swarm.id, 'two');
  await waitFor(() => admission.waitReason(two.id) === 'capacity');
  assert.equal(two.state, 'waiting');
  assert.equal(two.pendingWakeSeqs.length, 1, 'the wake stays pending');

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(service.sweepStalled(20), ['one']);
  assert.deepEqual(service.sweepStalled(20), [], 'one notice per turn');
  assert.ok(posts(service, swarm.id).some((p) => /@coordinator \[stalled\] @one/.test(p.text)));

  release();
  await waitFor(() => order.length === 2 && store.findMember(swarm.id, 'two').turnCount === 1);
  assert.ok(posts(service, swarm.id).some((p) => /@coordinator \[limit\] @one 的 codex 报告了用量限额，约 3 分钟/.test(p.text)));
  service.postMessage(coordinator, { text: '@one again' });
  const one = store.findMember(swarm.id, 'one');
  await waitFor(() => admission.waitReason(one.id) === 'cooldown');
  assert.equal(one.turnCount, 1);
  // The person asking for the member directly lifts the cool-down.
  service.postMessage({ swarmId: swarm.id, role: 'user', name: 'user', memberId: null }, { text: '@one please retry' });
  await waitFor(() => store.findMember(swarm.id, 'one').turnCount === 2);
});

test('A2: a member waiting on the person releases its running slot and takes it back ahead of the queue once answered', async (t) => {
  const { AgentAdmission } = await import('../dist-electron/agent-runtime/admission.js');
  const { repo } = makeRepo(t, { 'a.txt': 'a\n' });
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 1, maxRunningPerCli: 0 }) });
  const order = [];
  const results = {};
  let answer = null;
  let releaseBusy;
  const busyHold = new Promise((resolve) => { releaseBusy = resolve; });
  let drivers = [];
  const made = await makeSwarm(t, {
    repo,
    extra: {
      admission,
      onMemberRequest: () => new Promise((resolve) => { answer = resolve; }),
    },
    behaviors: {
      asker: async ({ spec, cwd }) => {
        const driver = drivers.find((d) => d.spec === spec);
        results.asker = await spec.events.onRequest(driver.latestTurnKey, {
          kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: 'deploy now', command: 'deploy now',
          personOnly: true, cwd, signal: new AbortController().signal,
        });
        order.push('asker');
        return 'asked';
      },
      busy: async () => { order.push('busy'); await busyHold; return 'busy done'; },
      later: async () => { order.push('later'); return 'later done'; },
    },
  });
  drivers = made.drivers;
  const { service, store } = made;
  const swarm = await service.createSwarm({ title: 'park', objective: 'approvals', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'asker', cli: 'codex', readOnly: true, brief: 'ask' });
  const asker = store.findMember(swarm.id, 'asker');
  await waitFor(() => answer !== null, { label: 'request reached the person' });
  await waitFor(() => admission.snapshot().running === 0, { label: 'parked member released its slot' });
  assert.equal(service.isMemberParked(asker.id), true);
  assert.equal(store.getMember(asker.id).state, 'working', 'the process and turn stay alive');

  await service.addMember(coordinator, { name: 'busy', cli: 'claude', readOnly: true, brief: 'work' });
  await waitFor(() => order.includes('busy'), { label: 'another member runs meanwhile' });
  await service.addMember(coordinator, { name: 'later', cli: 'codex', readOnly: true, brief: 'later' });
  const later = store.findMember(swarm.id, 'later');
  await waitFor(() => admission.waitReason(later.id) === 'capacity', { label: 'later queued' });

  answer({ decision: 'accept' });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(results.asker, undefined, 'the answer waits for a slot');
  assert.equal(admission.waitReason(asker.id), 'capacity');

  releaseBusy();
  await waitFor(() => order.includes('later'), { label: 'everyone ran' });
  assert.deepEqual(results.asker, { decision: 'accept' });
  assert.ok(order.indexOf('asker') < order.indexOf('later'), `the parked member resumes first: ${order.join(',')}`);
  await waitFor(() => admission.snapshot().running === 0 && admission.snapshot().waiting.length === 0, { label: 'no slot leaked' });
  assert.equal(service.isMemberParked(asker.id), false);
});
