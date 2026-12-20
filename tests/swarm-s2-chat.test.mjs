// Phase S2.5 + D7: confirmations in the main conversation, the lobby (start_swarm without a restart),
// one-time permission grants, and member worktree cleanup on kill.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';

const MCP_SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

function makeRepo(t) {
  const parent = mkdtempSync(join(tmpdir(), 'aha-swarm-chat-'));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = join(parent, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'swarm@test.local');
  git('config', 'user.name', 'Swarm Test');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return repo;
}

async function waitFor(predicate, label = 'condition', timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(20);
  }
}

function startMcp(t, credentials) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    env: { ...process.env, AHA_SWARM_URL: credentials.url, AHA_SWARM_TOKEN: credentials.token }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(() => { child.stdin.end(); child.kill(); });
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
  };
}

class IdleDriver {
  constructor(spec) { this.spec = spec; this.provider = spec.cliId; this.alive = true; this.exitConfirmed = new Promise((resolve) => { this.markExited = resolve; }); this.busy = false; this.sessionId = null; }
  async open() { this.sessionId = `fake-${this.spec.memberName}`; return this.sessionId; }
  async startTurn({ turnKey }) {
    setImmediate(() => this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText: '', diff: null, usage: null, error: null }));
    return { status: 'accepted' };
  }
  redactText(text) { return text; }
  async close() { this.alive = false; this.markExited(); }
}

/** A service whose "main conversation" turn the test controls. */
async function makeService(t, extra = {}) {
  const store = new SwarmStore();
  store.load();
  let http;
  const turn = { value: null };
  const service = new SwarmService({
    store,
    launchDriver: (spec) => new IdleDriver(spec),
    endpointUrl: () => http.url,
    availableClis: () => ['codex', 'claude'],
    coordinatorTurn: () => turn.value,
    ...extra,
  });
  http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => { await service.dispose(); await http.close(); store.close(); });
  const personTurn = (prompt = '可以，开工') => { turn.value = { origin: 'person', startedAt: Date.now() + 5, prompt }; };
  const systemTurn = () => { turn.value = { origin: 'system', startedAt: Date.now() + 5, prompt: '[board update]' }; };
  return { service, store, turn, personTurn, systemTurn };
}

test('the blueprint can be confirmed in chat, only inside a later turn the person started', async (t) => {
  const repo = makeRepo(t);
  const { service, personTurn, systemTurn, turn } = await makeService(t);
  const swarm = await service.createSwarm({ title: 'tw', objective: 'o', repoPath: repo, mode: 'teamwork', coordinatorSessionId: 'agent-session-1' });
  const coord = startMcp(t, service.coordinatorCredentials(swarm.id));
  await coord.tools();
  await coord.call('swarm', { action: 'plan', summary: 'two groups', threads: [{ title: 'A', members: ['a'] }] });

  turn.value = { origin: 'person', startedAt: Date.parse(service.requireSession(swarm.id).plan.proposedAt) - 1000, prompt: 'earlier message' };
  await assert.rejects(coord.call('swarm', { action: 'approve_plan' }), /需要人的确认/, 'a reply from before the proposal does not count');
  systemTurn();
  await assert.rejects(coord.call('swarm', { action: 'approve_plan' }), /需要人的确认/, 'a system wake cannot confirm');
  await delay(10);
  personTurn('好的，开工吧');
  assert.equal((await coord.call('swarm', { action: 'approve_plan' })).phase, 'executing');
  const approved = service.store.listPosts(swarm.id).find((p) => p.text.startsWith('[blueprint approved]'));
  assert.match(approved.text, /好的，开工吧/);
  assert.deepEqual(approved.mentions, [], 'approved in chat, the coordinator is not woken again');

});

test('a lobby conversation starts its own Swarm with start_swarm and its token becomes the coordinator', async (t) => {
  const repo = makeRepo(t);
  const starts = [];
  let service;
  const made = await makeService(t, {
    startFromLobby: async (sessionId, input) => {
      starts.push({ sessionId, ...input });
      const swarm = await service.createSwarm({ title: input.title ?? input.objective, objective: input.objective, repoPath: repo, mode: input.mode, coordinatorSessionId: sessionId });
      return { swarmId: swarm.id };
    },
  });
  service = made.service;
  const lobby = startMcp(t, service.sessionCredentials('agent-session-lobby'));
  const tools = await lobby.tools();
  assert.ok(tools.includes('start_swarm') && tools.includes('swarm') && tools.includes('post_message'), 'all tools are listed up front, so no restart is needed');
  assert.ok(!tools.includes('publish_to_main') && !tools.includes('verify'), 'D7: no host publish or verify tools exist');
  await assert.rejects(lobby.call('swarm', { action: 'status' }), /start_swarm/);

  made.systemTurn();
  await assert.rejects(lobby.call('start_swarm', { mode: 'swarm', objective: 'build it' }), /人亲自发来/);
  made.personTurn('帮我把解析器拆成三个模块并补测试');
  const started = await lobby.call('start_swarm', { mode: 'swarm', objective: 'split the parser', reason: 'three independent modules' });
  assert.equal(starts.length, 1);
  assert.match(started.instructions, /You are @coordinator/);
  assert.equal((await lobby.call('swarm', { action: 'status' })).id, started.swarmId, 'the same token now coordinates');
  assert.ok(service.store.listPosts(started.swarmId).some((p) => p.text.startsWith('[start]')));

  const again = await lobby.call('start_swarm', { mode: 'teamwork', objective: 'split the parser' });
  assert.equal(again.swarmId, started.swarmId, 'a fresh Swarm (e.g. made by /swarm) is handed back, not duplicated');
  assert.equal(again.mode, 'swarm', 'reusing a fresh Swarm reports its actual session mode, not the input');
  assert.equal(starts.length, 1);
});

test('a refused request can be granted once from chat; Git and worktree boundaries are never offered', async (t) => {
  const repo = makeRepo(t);
  const { service, personTurn } = await makeService(t);
  const swarm = await service.createSwarm({ title: 'g', objective: 'o', repoPath: repo, coordinatorSessionId: 'agent-session-g' });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const member = await service.addMember(coordinator, { name: 'api', cli: 'claude', brief: 'build' });
  const ask = (command) => service.onRequest(member.id, { kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: command, command, cwd: member.cwd, signal: new AbortController().signal });

  assert.equal((await ask('npm install left-pad')).decision, 'decline');
  assert.equal((await ask('npm install left-pad')).decision, 'decline');
  const notices = service.store.listPosts(swarm.id).filter((p) => p.text.includes('[permission]'));
  assert.equal(notices.length, 1, 'one notice per distinct request');
  assert.ok(notices[0].mentions.includes('coordinator'));
  assert.equal(service.store.getMember(member.id).pendingWakeSeqs.includes(notices[0].seq), false, 'the notice does not wake the member');
  const requestId = service.store.getMember(member.id).grantRequests[0].id;

  const coord = startMcp(t, service.coordinatorCredentials(swarm.id));
  await coord.tools();
  await assert.rejects(coord.call('swarm', { action: 'grant', name: 'api', request: requestId }), /需要人的确认/);
  await delay(10);
  personTurn('可以装');
  assert.match((await coord.call('swarm', { action: 'grant', name: 'api', request: requestId })).granted, /npm install left-pad/);
  assert.ok(service.store.listPosts(swarm.id).some((p) => p.text.includes('[permission granted]') && p.mentions.includes('api')));
  assert.equal((await ask('npm install left-pad')).decision, 'accept', 'the grant works once');
  assert.equal((await ask('npm install left-pad')).decision, 'decline', 'and only once');

  // Under default workspace-write too, Git and worktree boundaries are never grantable and cannot be bypassed by grants.
  const beforeStrict = service.store.listPosts(swarm.id).filter((p) => p.text.includes('[permission]')).length;
  assert.equal((await ask('git push origin main')).decision, 'decline');
  assert.equal((await ask('git reset --hard')).decision, 'decline');
  assert.equal((await service.onRequest(member.id, {
    kind: 'approval', method: 'item/fileChange/requestApproval', toolInput: join(repo, 'a.txt'), paths: [join(repo, 'a.txt')], cwd: member.cwd, signal: new AbortController().signal,
  })).decision, 'decline');
  assert.equal(service.store.listPosts(swarm.id).filter((p) => p.text.includes('[permission]')).length, beforeStrict, 'I1/I2 violations never generate a grant offer in workspace-write');
  // Even a pre-existing grant entry cannot override hard I1/I2 boundaries.
  service.store.runMutation(() => { service.store.getMember(member.id).grants = ['commandexecution\ngit push origin main']; });
  assert.equal((await ask('git push origin main')).decision, 'decline');

  // Refused requests with secrets are redacted before saving or posting to the board; empty-arg tools are never grantable.
  assert.equal((await ask('npm run deploy --token ghp_topsecret1234567890')).decision, 'decline');
  const secretPost = service.store.listPosts(swarm.id).filter((p) => p.text.includes('[permission]')).at(-1);
  assert.ok(secretPost && !secretPost.text.includes('ghp_topsecret1234567890'), 'secrets are redacted from board permission notices');
  const beforeEmpty = service.store.listPosts(swarm.id).filter((p) => p.text.includes('[permission]')).length;
  assert.equal((await service.onRequest(member.id, {
    kind: 'approval', method: 'mcp__unknown__op', toolInput: '', cwd: member.cwd, signal: new AbortController().signal,
  })).decision, 'decline');
  assert.equal(service.store.listPosts(swarm.id).filter((p) => p.text.includes('[permission]')).length, beforeEmpty, 'empty-arg tool requests cannot create wildcard grants');

  // Under full-auto, Git and worktree boundaries are refused without a grant offer.
  service.setMemberCeiling(swarm.id, { policy: 'full-auto', network: false });
  const before = service.store.listPosts(swarm.id).filter((p) => p.text.includes('[permission]')).length;
  assert.equal((await ask('git push origin main')).decision, 'decline');
  assert.equal(service.store.listPosts(swarm.id).filter((p) => p.text.includes('[permission]')).length, before);
});

test('kill removes a clean member worktree; a dirty one survives unless forced (D7: the person merges by hand)', async (t) => {
  const repo = makeRepo(t);
  const { service } = await makeService(t);
  const swarm = await service.createSwarm({ title: 'c', objective: 'o', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const clean = await service.addMember(coordinator, { name: 'clean', cli: 'codex', brief: 'nothing to do' });
  const dirty = await service.addMember(coordinator, { name: 'dirty', cli: 'codex', brief: 'edits' });
  const { existsSync } = await import('node:fs');
  writeFileSync(join(dirty.worktreePath, 'a.txt'), 'changed\n');
  await waitFor(() => service.store.listMembers(swarm.id).every((m) => !service.isMemberBusy(m)), 'members idle');

  // A clean member: kill removes its worktree and branch.
  assert.ok(existsSync(clean.worktreePath));
  await service.killMember(swarm.id, 'clean');
  assert.equal(service.store.getMember(clean.id).state, 'killed');
  assert.ok(!existsSync(clean.worktreePath), 'clean worktree is removed on kill');

  // A dirty member: kill without force refuses, the unmerged work stays for the person to review.
  await assert.rejects(service.killMember(swarm.id, 'dirty'), /[\s\S]*/);
  assert.notEqual(service.store.getMember(dirty.id).state, 'killed');
  assert.ok(existsSync(dirty.worktreePath), 'uncommitted work is never dropped implicitly');

  // With force the person has explicitly chosen to discard it.
  await service.killMember(swarm.id, 'dirty', { force: true });
  assert.equal(service.store.getMember(dirty.id).state, 'killed');
  assert.ok(!existsSync(dirty.worktreePath), 'forced kill discards the worktree');
});

test('kill stops an actively working member and removes its clean worktree', async (t) => {
  const repo = makeRepo(t);
  let turnStarted;
  const started = new Promise((resolve) => { turnStarted = resolve; });
  class HangingTurnDriver extends IdleDriver {
    async startTurn() {
      this.busy = true;
      turnStarted();
      return { status: 'accepted' };
    }
  }
  const { service } = await makeService(t, { launchDriver: (spec) => new HangingTurnDriver(spec) });
  const swarm = await service.createSwarm({ title: 'w', objective: 'o', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const worker = await service.addMember(coordinator, { name: 'busy', cli: 'codex', brief: 'stay working' });
  await started;
  await waitFor(() => service.store.getMember(worker.id)?.state === 'working', 'member working');

  const { existsSync } = await import('node:fs');
  assert.ok(existsSync(worker.worktreePath));
  await service.killMember(swarm.id, 'busy');
  assert.equal(service.store.getMember(worker.id).state, 'killed');
  assert.ok(!existsSync(worker.worktreePath), 'clean worktree of a stopped working member is removed on kill');
});

test('plain conversations mount only the project memory tools, and never beside a lobby', async (t) => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(cwd, '.agent-session-test-'));
  const launches = [];
  const make = (extra) => new AgentSessionManager({
    launch: (_id, workdir, events, options) => {
      launches.push({ ...options });
      return new CodexAppServerPilot(
        spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), 'normal', join(dir, 'rpc.jsonl')], { cwd: workdir, stdio: 'pipe', windowsHide: true }),
        events, 850, [], null,
      );
    },
    ...extra,
  });
  const queries = [];
  const brainPrompt = async (request) => { queries.push(request.hasQuery); return ''; };
  const plain = make({ brainMcp: () => true, brainPrompt });
  const lobby = make({ brainMcp: () => true, swarmLobby: () => true, swarmLobbyInstructions: () => '[lobby]' });
  const off = make({ brainPrompt });
  t.after(async () => { await Promise.all([plain, lobby, off].map((m) => m.dispose())); rmSync(dir, { force: true, recursive: true }); });

  const session = await plain.create({ cwd, policy: 'workspace-write' });
  assert.deepEqual([launches[0].brainMcp, launches[0].swarmLobby, launches[0].swarmId, launches[0].developerInstructions], [true, undefined, undefined, undefined]);
  assert.equal((await plain.send(session.id, { text: 'hello' })).status, 'accepted');
  await lobby.create({ cwd, policy: 'workspace-write' });
  assert.deepEqual([launches[1].brainMcp, launches[1].swarmLobby], [undefined, true]);
  const bare = await off.create({ cwd, policy: 'workspace-write' });
  assert.equal(launches[2].brainMcp, undefined);
  assert.equal((await off.send(bare.id, { text: 'hello' })).status, 'accepted');
  assert.deepEqual(queries, [true, false], 'the index only names BrainQuery when the tool is mounted');
});

test('lobby conversations mount the Swarm MCP and bind a Swarm mid-turn without a restart', async (t) => {
  const cwd = process.cwd();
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
  });
  t.after(async () => { await manager.dispose(); rmSync(dir, { force: true, recursive: true }); });
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  assert.deepEqual([launches[0].swarmLobby, launches[0].swarmId, launches[0].workstreamId, launches[0].developerInstructions], [true, undefined, undefined, '[lobby]']);

  assert.equal((await manager.send(session.id, { text: 'WAIT_FOR_INTERRUPT' })).status, 'accepted');
  await waitFor(() => manager.list()[0].status === 'running', 'running');
  assert.equal(manager.activeTurnOrigin(session.id).origin, 'person');
  assert.equal((await manager.setSwarm(session.id, 'sw_mid')).ok, true, 'start_swarm binds from inside the running turn');
  assert.equal(launches.length, 1, 'no relaunch');
  assert.equal(manager.list()[0].swarmId, 'sw_mid');
  await manager.interrupt(session.id);
  await waitFor(() => manager.list()[0].status === 'idle', 'idle');
  assert.equal(manager.activeTurnOrigin(session.id), null);
});
