// Phase S2 wiring: /teamwork blueprint gate, coordinator-session binding and wakes, member
// timelines pushed from `electron/swarm/`, renderer snapshots, and the Swarm coordinator session.
import { answerOrHold } from './helpers/held-approval.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { SwarmCoordinatorWakes, buildSwarmCoordinatorInstructions, buildSwarmLobbyInstructions, swarmCoordinatorWakeKey } from '../dist-electron/swarm/swarm-coordinator.js';
import { SystemWakeQueue } from '../dist-electron/agent-runtime/wake-queue.js';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService, swarmMemberTimelineHandle } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { buildSwarmSnapshot, listSwarmSummaries } from '../dist-electron/swarm/swarm-view.js';

const MCP_SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

function makeRepo(t) {
  const parent = mkdtempSync(join(tmpdir(), 'aha-swarm-s2-'));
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

function startMcp(env) {
  const child = spawn(process.execPath, [MCP_SERVER], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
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
    async call(name, args = {}) {
      const msg = await rpc('tools/call', { name, arguments: args });
      const text = msg.result.content[0].text;
      if (msg.result.isError) throw new Error(text);
      return JSON.parse(text);
    },
    close() { child.stdin.end(); child.kill(); },
  };
}

/** A member agent that streams one timeline item per turn and answers on the board in-process. */
class TimelineDriver {
  constructor(spec, service) {
    this.spec = spec;
    this.service = service;
    this.provider = spec.cliId;
    this.alive = true;
    this.exitConfirmed = new Promise((resolve) => { this.markExited = resolve; });
    this.busy = false;
    this.sessionId = null;
  }
  async open() {
    this.sessionId = `fake-${this.spec.memberName}`;
    return this.sessionId;
  }
  async startTurn({ turnKey }) {
    this.busy = true;
    setImmediate(() => {
      const events = this.spec.events;
      events.onTimeline?.(turnKey, { type: 'turn_started', turnId: `t-${turnKey}` });
      events.onTimeline?.(turnKey, { type: 'item', item: { id: 'msg-1', kind: 'message', role: 'assistant', text: 'inspected the repo', status: 'completed' } });
      this.service.postMessage({ swarmId: this.spec.swarmId, role: 'member', name: this.spec.memberName, memberId: this.spec.memberId }, { text: '@coordinator [done] looked around' });
      this.busy = false;
      events.onTurnCompleted(turnKey, { turnId: `t-${turnKey}`, stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null });
    });
    return { status: 'accepted' };
  }
  redactText(text) { return text; }
  async close() { this.alive = false; this.markExited(); }
}

async function makeService(t, extra = {}) {
  const store = new SwarmStore();
  store.load();
  let http;
  const timelineChanges = [];
  const changes = [];
  const service = new SwarmService({
    store,
    launchDriver: (spec) => new TimelineDriver(spec, service),
    endpointUrl: () => http.url,
    getVerificationConfig: () => null,
    availableClis: () => ['codex', 'claude', 'grok'],
    onMemberTimeline: (change) => timelineChanges.push(change),
    onChanged: (id, reason) => { changes.push(reason); extra.onChanged?.(id, reason); },
  });
  http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => {
    await service.dispose();
    await http.close();
    store.close();
  });
  return { service, store, timelineChanges, changes };
}

test('/teamwork scopes first: add is refused until the person approves the current blueprint', async (t) => {
  const repo = makeRepo(t);
  const { service } = await makeService(t);
  const swarm = await service.createSwarm({ title: 'tw', objective: 'refactor', repoPath: repo, mode: 'teamwork', coordinatorSessionId: 'agent-session-x' });
  assert.equal(swarm.phase, 'scoping');
  const coord = startMcp({ AHA_SWARM_URL: service.coordinatorCredentials(swarm.id).url, AHA_SWARM_TOKEN: service.coordinatorCredentials(swarm.id).token });
  t.after(() => coord.close());

  await assert.rejects(coord.call('swarm', { action: 'add', name: 'scout', cli: 'claude', readOnly: true, brief: 'look' }), /蓝图阶段/);
  const { plan } = await coord.call('swarm', {
    action: 'plan', summary: 'Split the parser', threads: [{ title: 'Parser', members: ['@Scout', 'bad name!'] }],
    inScope: ['parser'], outOfScope: ['ui'], acceptanceChecks: ['npm test'],
  });
  assert.deepEqual(plan.threads, [{ title: 'Parser', members: ['scout'] }]);
  assert.equal(plan.approvedAt, null);
  assert.ok(service.store.listPosts(swarm.id).some((p) => p.text.startsWith('[blueprint]')));

  assert.throws(() => service.approvePlan(swarm.id, 'stale'), /已被协调者更新/);
  service.approvePlan(swarm.id, plan.proposedAt);
  const session = service.requireSession(swarm.id);
  assert.equal(session.phase, 'executing');
  assert.equal(session.plan.approvedBy, 'person');
  assert.ok(service.store.listPosts(swarm.id).some((p) => p.text.includes('[blueprint approved]') && p.mentions.includes('coordinator')));

  const added = await coord.call('swarm', { action: 'add', name: 'scout', cli: 'claude', readOnly: true, brief: 'look around' });
  assert.equal(added.name, 'scout');
  // Refining Threads after approval keeps the approval.
  await coord.call('swarm', { action: 'plan', threads: [{ title: 'Parser', members: ['scout'] }, { title: 'Docs', members: [] }] });
  assert.equal(service.requireSession(swarm.id).plan.approvedBy, 'person');
  const coordPrompt = buildSwarmCoordinatorInstructions(session, ['codex', 'claude']);
  assert.match(coordPrompt, /teamwork protocol/);
  assert.match(coordPrompt, /overrides any default CLI\/model rule to work solo unless explicitly asked to spawn sub-agents/);
  const lobbyPrompt = buildSwarmLobbyInstructions(['codex', 'claude']);
  assert.match(lobbyPrompt, /do not wait for them to explicitly ask for sub-agents/);
  assert.match(lobbyPrompt, /overrides any default CLI\/model rule against spawning sub-agents/);
});

test('member timelines stream from electron/swarm and the renderer snapshot pages by #seq', async (t) => {
  const repo = makeRepo(t);
  const { service, timelineChanges } = await makeService(t);
  const swarm = await service.createSwarm({ title: 'tl', objective: 'look', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const member = await service.addMember(coordinator, { name: 'scout', cli: 'claude', readOnly: true, brief: 'look around' });
  await waitFor(() => service.store.listPosts(swarm.id).some((p) => p.from === 'scout' && p.isDone), 'scout reply');
  await waitFor(() => service.memberTimeline(member.id)?.turns.at(-1)?.status === 'completed', 'completed turn');

  const timeline = service.memberTimeline(member.id);
  assert.equal(timeline.workerHandle, swarmMemberTimelineHandle(member.id));
  assert.equal(timeline.turns.length, 1);
  assert.equal(timeline.turns[0].origin, 'system');
  assert.ok(timeline.turns[0].prompt.includes('look around'));
  assert.ok(timeline.turns[0].items.some((item) => item.kind === 'message' && item.text === 'inspected the repo'));
  assert.ok(timelineChanges.some((change) => change.timeline.workerHandle === swarmMemberTimelineHandle(member.id) && change.item));

  const full = buildSwarmSnapshot(service, swarm.id, 0, swarmMemberTimelineHandle);
  assert.equal(full.members[0].timelineHandle, swarmMemberTimelineHandle(member.id));
  assert.equal(full.session.lastSeq, full.posts.at(-1).seq);
  assert.equal('peerWakeCounts' in full.session, false);
  const tail = buildSwarmSnapshot(service, swarm.id, full.posts.at(-1).seq - 1, swarmMemberTimelineHandle);
  assert.deepEqual(tail.posts.map((p) => p.seq), [full.posts.at(-1).seq]);
  const [summary] = listSwarmSummaries(service);
  assert.equal(summary.id, swarm.id);
  assert.equal(summary.activeCount, 1);
});

test('coordinator wakes reach the bound conversation once per window through the shared queue and never resend', async (t) => {
  const repo = makeRepo(t);
  let bridge;
  const { service } = await makeService(t, { onChanged: (id) => bridge?.notify(id) });
  let idle = false;
  const wakes = [];
  const queue = new SystemWakeQueue({ windowMs: 60 });
  t.after(() => queue.close());
  bridge = new SwarmCoordinatorWakes({
    service, queue,
    isIdle: () => idle,
    wake: async (sessionId, prompt) => {
      wakes.push({ sessionId, prompt });
      return { status: 'accepted' };
    },
  });
  t.after(() => bridge.dispose());
  const swarm = await service.createSwarm({ title: 'wake', objective: 'w', repoPath: repo, coordinatorSessionId: 'agent-session-c' });
  const user = { swarmId: swarm.id, role: 'user', name: 'user', memberId: null };
  service.postMessage(user, { text: '@coordinator first' });
  service.postMessage(user, { text: '@coordinator second' });
  service.postMessage(user, { text: 'no mention' });
  await delay(150);
  assert.equal(wakes.length, 0, 'a busy conversation is not woken');

  idle = true;
  bridge.sessionIdle('agent-session-c');
  await waitFor(() => wakes.length === 1, 'aggregated wake');
  assert.equal(wakes[0].sessionId, 'agent-session-c');
  assert.match(wakes[0].prompt, /^\[Swarm wake · system wake\]/);
  assert.match(wakes[0].prompt, /first/);
  assert.match(wakes[0].prompt, /second/);
  assert.doesNotMatch(wakes[0].prompt, /no mention/);
  assert.equal(service.requireSession(swarm.id).coordinatorSeenSeq, 2);
  await delay(150);
  assert.equal(wakes.length, 1, 'delivered posts are not resent');

  // Posts the coordinator read itself through read_board never come back as a wake.
  // (The conversation is busy while it reads, so the wake window cannot race the read.)
  idle = false;
  service.postMessage(user, { text: '@coordinator third' });
  const coord = startMcp({ AHA_SWARM_URL: service.coordinatorCredentials(swarm.id).url, AHA_SWARM_TOKEN: service.coordinatorCredentials(swarm.id).token });
  t.after(() => coord.close());
  await coord.call('read_board', {});
  idle = true;
  bridge.sessionIdle('agent-session-c');
  await delay(150);
  assert.equal(wakes.length, 1);

  // An unbound Swarm wakes nobody.
  service.bindCoordinatorSession(swarm.id, null);
  service.postMessage(user, { text: '@coordinator fourth' });
  bridge.sessionIdle('agent-session-c');
  await delay(150);
  assert.equal(wakes.length, 1);
});

test('U3: one queue keeps each coordinating conversation separate and never wakes a Workstream Orchestrator for a plain Swarm', async (t) => {
  const repo = makeRepo(t);
  let wakesRef;
  const { service } = await makeService(t, { onChanged: (id) => wakesRef?.notify(id) });
  const queue = new SystemWakeQueue({ windowMs: 40 });
  t.after(() => queue.close());
  const delivered = [];
  const orchestratorWakes = [];
  // A Workstream-style target on the same queue (unprefixed key), as WorkstreamService registers it.
  queue.addResolver((key) => (key.includes(':') ? null : {
    scope: 'Workstream', title: 'Default', isSuspended: () => false, isBusy: () => false,
    deliver: async (prompt) => { orchestratorWakes.push(prompt); return { status: 'accepted' }; },
  }));
  wakesRef = new SwarmCoordinatorWakes({
    service, queue,
    isIdle: () => true,
    wake: async (sessionId, prompt) => { delivered.push({ sessionId, prompt }); return { status: 'accepted' }; },
  });
  t.after(() => wakesRef.dispose());
  const a = await service.createSwarm({ title: 'alpha', objective: 'a', repoPath: repo, coordinatorSessionId: 'conv-a' });
  const b = await service.createSwarm({ title: 'beta', objective: 'b', repoPath: repo, coordinatorSessionId: 'conv-b' });
  service.postMessage({ swarmId: a.id, role: 'user', name: 'user', memberId: null }, { text: '@coordinator for alpha' });
  service.postMessage({ swarmId: b.id, role: 'user', name: 'user', memberId: null }, { text: '@coordinator for beta' });
  await waitFor(() => delivered.length === 2, 'one wake per conversation');
  const bySession = Object.fromEntries(delivered.map((d) => [d.sessionId, d.prompt]));
  assert.match(bySession['conv-a'], /alpha/);
  assert.doesNotMatch(bySession['conv-a'], /for beta/);
  assert.match(bySession['conv-b'], /for beta/);
  assert.doesNotMatch(bySession['conv-b'], /for alpha/);
  assert.deepEqual(orchestratorWakes, [], 'the Workstream Orchestrator is never woken for a plain Swarm');
  assert.equal(queue.pending(swarmCoordinatorWakeKey('conv-a')).length, 0);
});

test('a conversation bound to a Swarm relaunches with the Swarm MCP and instructions, and only idle wakes run', async (t) => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(cwd, '.agent-session-test-'));
  const trace = join(dir, 'rpc.jsonl');
  const launches = [];
  const idleCalls = [];
  const manager = new AgentSessionManager({
    launch: (_id, workdir, events, options) => {
      launches.push({ ...options });
      return new CodexAppServerPilot(
        spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), 'normal', trace], { cwd: workdir, stdio: 'pipe', windowsHide: true }),
        events, 850, [], null,
      );
    },
    swarmInstructions: (_id, swarmId) => `[swarm ${swarmId}]`,
    onSwarmCoordinatorIdle: (id) => idleCalls.push(id),
  });
  t.after(async () => {
    await manager.dispose();
    rmSync(dir, { force: true, recursive: true });
  });
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  assert.equal(manager.swarmCoordinatorIdle(session.id), false, 'an unbound session is no Swarm coordinator');
  assert.equal((await manager.setSwarm(session.id, 'sw_abc')).ok, true);
  assert.deepEqual([launches.at(-1).swarmId, launches.at(-1).developerInstructions], ['sw_abc', '[swarm sw_abc]']);
  const info = manager.list().find((s) => s.id === session.id);
  assert.equal(info.swarmId, 'sw_abc');
  assert.ok(idleCalls.includes(session.id));

  assert.equal(manager.swarmCoordinatorIdle(session.id), true);
  assert.equal((await manager.wakeSwarm(session.id, 'WAIT_FOR_INTERRUPT')).status, 'accepted');
  await waitFor(() => manager.list().find((s) => s.id === session.id).status === 'running', 'running turn');
  assert.equal((await manager.wakeSwarm(session.id, 'again')).status, 'not_accepted', 'a running turn is never interrupted');
  await manager.interrupt(session.id);
  await waitFor(() => manager.list().find((s) => s.id === session.id).status === 'idle', 'turn end');
  assert.equal(manager.getTimeline(session.id).turns.at(-1).origin, 'system');

  assert.equal((await manager.setSwarm(session.id, null)).ok, true);
  assert.equal(launches.at(-1).swarmId, undefined);
  assert.equal(launches.at(-1).developerInstructions, undefined);
  const sent = readFileSync(trace, 'utf8');
  assert.ok(sent.includes('thread/resume'), 'binding resumes the same provider thread');
});

// ---------------------------------------------------------------------------------------------
// Members inherit the coordinator conversation's tier (自动 = autonomous inside their worktree).

import { autonomyProblem, effectiveMemberPolicy } from '../dist-electron/agent-runtime/autonomy.js';

test('autonomy rule: anything inside the own worktree runs; host Git steps and other worktrees are refused', () => {
  const repo = join(tmpdir(), 'aha-auto', 'repo');
  const wt = join(tmpdir(), 'aha-auto', 'repo.aha-worktrees', 'swarm-api');
  const scope = { worktreePath: wt, repoRootPath: repo, network: true };
  const shell = (command, cwd) => autonomyProblem({ toolName: 'Bash', command, ...(cwd ? { cwd } : {}) }, scope);
  for (const ok of ['npm install', 'npm run build && npm test', 'node scripts/gen.mjs > out.txt', 'git status', 'git diff HEAD', 'python -m pytest -q', 'rm -rf dist']) {
    assert.equal(shell(ok), null, ok);
  }
  for (const [bad, pattern] of [
    ['git commit -am wip', /never run by agents/], ['git reset --hard', /never run by agents/], ['npm test && git push', /never run by agents/], ['git -C ../other status', /own worktree/],
    ['git stash', /never run by agents/], [`cp a.txt ${join(repo, 'a.txt')}`, /outside your own worktree/],
    [`echo x > "${join(tmpdir(), 'aha-auto', 'repo.aha-worktrees', 'swarm-ui', 'f')}"`, /outside your own worktree/], ['cat ../swarm-ui/secret', /outside/],
  ]) {
    assert.match(shell(bad) ?? '', pattern, bad);
  }
  assert.match(shell('npm test', repo) ?? '', /working directory/);
  assert.equal(autonomyProblem({ toolName: 'Edit', paths: [join(wt, 'src', 'a.ts')] }, scope), null);
  assert.match(autonomyProblem({ toolName: 'Edit', paths: [join(repo, 'src', 'a.ts')] }, scope) ?? '', /inside your own worktree/);
  assert.match(autonomyProblem({ toolName: 'Read', paths: [join(repo, 'a.txt')] }, scope) ?? '', /main checkout/);
  assert.equal(autonomyProblem({ toolName: 'Read', paths: [join(tmpdir(), 'toolchain', 'x')] }, scope), null, 'toolchains elsewhere stay readable');
  assert.match(autonomyProblem({ toolName: 'WebFetch' }, { ...scope, network: false }) ?? '', /network/);
  assert.equal(autonomyProblem({ toolName: 'WebFetch' }, { ...scope, network: true }), null);
  assert.match(autonomyProblem({ toolName: 'mcp__github__push_files' }, scope) ?? '', /allowlist/);
  assert.match(autonomyProblem({ toolName: 'mcp__slack__post_message' }, scope) ?? '', /allowlist/);
});

test('members follow the coordinator tier as a ceiling, per-member caps, and relaunch after a change', async (t) => {
  const repo = makeRepo(t);
  const store = new SwarmStore();
  store.load();
  let http;
  const launches = [];
  const service = new SwarmService({
    store,
    launchDriver: (spec) => {
      launches.push({ name: spec.memberName, cli: spec.cliId, policy: spec.policy });
      const driver = new TimelineDriver(spec, service);
      const open = driver.open.bind(driver);
      driver.open = async (input) => { launches.at(-1).network = input.network; return open(input); };
      return driver;
    },
    endpointUrl: () => http.url,
    getVerificationConfig: () => null,
    availableClis: () => ['codex', 'claude'],
  });
  http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => { await service.dispose(); await http.close(); store.close(); });

  const readOnlySwarm = await service.createSwarm({ title: 'ro', objective: 'o', repoPath: repo, memberCeiling: { policy: 'read-only', network: false } });
  const roCaller = { swarmId: readOnlySwarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await assert.rejects(service.addMember(roCaller, { name: 'w', cli: 'codex', brief: 'write' }), /只读/);

  const swarm = await service.createSwarm({ title: 'auto', objective: 'o', repoPath: repo, memberCeiling: { policy: 'full-auto', network: true } });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const codex = await service.addMember(coordinator, { name: 'api', cli: 'codex', brief: 'build api' });
  const claude = await service.addMember(coordinator, { name: 'ui', cli: 'claude', brief: 'build ui' });
  const strict = await service.addMember(coordinator, { name: 'docs', cli: 'claude', brief: 'docs', policy: 'workspace-write' });
  const verifier = await service.addMember(coordinator, { name: 'verifier', cli: 'claude', readOnly: true, brief: 'check' });
  await waitFor(() => launches.length === 4, 'four launches');
  const session = service.requireSession(swarm.id);
  assert.deepEqual([codex, claude, strict, verifier].map((m) => effectiveMemberPolicy(session, m)), ['full-auto', 'full-auto', 'workspace-write', 'read-only']);
  const byName = Object.fromEntries(launches.map((l) => [l.name, l]));
  assert.deepEqual([byName.api.policy, byName.api.network], ['full-auto', true], 'Codex keeps its sandbox under full-auto');
  assert.deepEqual([byName.ui.policy, byName.ui.network], ['full-auto', true], 'Claude runs native auto under full-auto behind the boundary hook');
  assert.equal(byName.docs.network, false);
  assert.equal(byName.verifier.policy, 'read-only');

  // The host answers prompts by the autonomy rule for autonomous members only.
  const ask = (member, command) => service.onRequest(member.id, { kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: command, command, cwd: member.cwd, signal: new AbortController().signal });
  assert.equal((await ask(claude, 'npm install')).decision, 'accept');
  assert.equal((await ask(claude, 'git commit -am x')).decision, 'decline');
  assert.equal(await answerOrHold(ask(strict, 'npm install')), 'hold', 'a capped member keeps the strict rule');
  assert.ok(service.memberTimeline(claude.id), 'answers are recorded on the timeline');

  // The coordinator conversation drops to workspace-write: the next turn relaunches under it.
  await waitFor(() => !service.isMemberBusy(service.store.getMember(codex.id)), 'api idle');
  assert.equal(service.setMemberCeiling(swarm.id, { policy: 'workspace-write', network: false }), true);
  assert.equal(service.setMemberCeiling(swarm.id, { policy: 'workspace-write', network: false }), false, 'no-op when unchanged');
  assert.equal(effectiveMemberPolicy(service.requireSession(swarm.id), service.store.getMember(codex.id)), 'workspace-write');
  service.postMessage(coordinator, { text: '@api next step' });
  await waitFor(() => launches.filter((l) => l.name === 'api').length === 2, 'api relaunch');
  assert.deepEqual(launches.filter((l) => l.name === 'api').map((l) => l.policy), ['full-auto', 'workspace-write']);
  assert.equal(await answerOrHold(ask(claude, 'npm install')), 'hold', 'autonomy ends with the ceiling');
});
