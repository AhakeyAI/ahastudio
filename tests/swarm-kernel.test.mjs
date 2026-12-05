// Swarm 2.0 kernel MVP (Phase S1): board parsing, doorbells and the ring breaker, crash-safe state,
// the role matrix over the real stdio MCP server, lossless sync/land, and the full exit path
// (host verification -> cross-CLI blind review -> person-confirmed publish) on a real Git repo.
// Agents are scripted fake drivers that act only through `swarm-mcp-server.cjs`.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { applyPeerWakeLimit, parsePostText, resolveWakeTargets } from '../dist-electron/swarm/swarm-board.js';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SWARM_STATE_FILENAME, SwarmStore } from '../dist-electron/swarm/swarm-store.js';

const MCP_SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'swarm', 'swarm-mcp-server.cjs');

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

/** A minimal MCP stdio client for `swarm-mcp-server.cjs`. */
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

async function makeSwarm(t, { repo, behaviors, verification = null, availableClis = ['codex', 'claude', 'grok'], storeFile, peerWakeLimit, autoPublish }) {
  const drivers = [];
  const store = new SwarmStore(storeFile ? () => storeFile : undefined);
  store.load();
  let http;
  const service = new SwarmService({
    store,
    launchDriver: (spec) => new FakeDriver(spec, behaviors[spec.memberName] ?? behaviors[spec.roleKind] ?? (async () => ''), drivers),
    endpointUrl: () => http.url,
    getVerificationConfig: (root) => (verification && root === repo ? verification : null),
    availableClis: () => availableClis,
    ...(peerWakeLimit ? { peerWakeLimit } : {}),
    ...(autoPublish ? { autoPublish: () => true } : {}),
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
    member('gate-review-x', { roleKind: 'blind-reviewer' }), member('gone', { state: 'killed' })];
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

test('swarm-state.json is separate, survives restarts, and a mid-turn member comes back stopped with an unknown outcome', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-swarm-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, SWARM_STATE_FILENAME);
  const store = new SwarmStore(() => file);
  store.load();
  const at = new Date().toISOString();
  const session = { id: 'sw_1', nextSeq: 1, peerWakeCounts: {}, channels: [], landingGate: {}, budget: {} };
  store.insertSession(session);
  const base = { swarmId: 'sw_1', roleKind: 'member', pendingWakeSeqs: [], lastOutcomeUnknown: false, lastError: null, updatedAt: at };
  store.insertMember({ ...base, id: 'm_work', name: 'busy', state: 'working' });
  store.insertMember({ ...base, id: 'm_wait', name: 'idle', state: 'waiting' });
  store.insertMember({ ...base, id: 'm_dead', name: 'gone', state: 'killed' });
  store.runMutation(() => store.appendPost(session, { channel: 'main', from: 'coordinator', text: 'hi', mentions: [], channelMentions: [], refs: [], isDone: false }));
  await store.flushDurable();
  store.close();
  assert.equal(existsSync(join(dir, 'orchestration-state.json')), false);

  const reopened = new SwarmStore(() => file);
  reopened.load();
  assert.equal(reopened.getMember('m_work').state, 'stopped');
  assert.equal(reopened.getMember('m_work').lastOutcomeUnknown, true);
  assert.equal(reopened.getMember('m_wait').state, 'stopped');
  assert.equal(reopened.getMember('m_wait').lastOutcomeUnknown, false);
  assert.equal(reopened.getMember('m_dead').state, 'killed');
  assert.equal(reopened.listPosts('sw_1')[0].seq, 1);
  assert.equal(reopened.getSession('sw_1').nextSeq, 2);
  reopened.close();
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
        await assert.rejects(call('publish_to_main', { summary: 's' }), /不能调用 publish_to_main/);
        await assert.rejects(call('verify', { scope: 'integration' }), /只能验证自己的快照/);
        await assert.rejects(call('post_message', { text: 'hi', verdict: 'pass' }), /只有出口盲审者/);
        seen.all = await call('post_message', { text: '@all wake up' });
        return 'checked';
      },
    },
  });
  const swarm = await service.createSwarm({ title: 'perm', objective: 'check permissions', repoPath: repo });
  const coord = startMcp({ AHA_SWARM_URL: service.coordinatorCredentials(swarm.id).url, AHA_SWARM_TOKEN: service.coordinatorCredentials(swarm.id).token });
  t.after(() => coord.close());
  assert.deepEqual((await coord.tools()).map((tool) => tool.name).sort(), ['board_wait', 'post_message', 'publish_to_main', 'read_board', 'swarm', 'verify']);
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

test('sync never touches a conflicted worktree; the member resolves it and lands cleanly', async (t) => {
  const { repo } = makeRepo(t, { 'shared.txt': 'line=base\n' });
  const { service } = await makeSwarm(t, {
    repo,
    behaviors: {
      alpha: async ({ cwd, call }) => {
        writeFileSync(join(cwd, 'shared.txt'), 'line=alpha\n');
        await call('post_message', { text: '[done] @coordinator alpha edit' });
      },
      beta: async ({ cwd, call, prompt }) => {
        if (prompt.includes('[sync conflict]')) {
          writeFileSync(join(cwd, 'shared.txt'), 'line=alpha+beta\n');
          await call('post_message', { text: '[done] @coordinator resolved shared.txt' });
          return;
        }
        writeFileSync(join(cwd, 'shared.txt'), 'line=beta\n');
        await call('post_message', { text: '[done] @coordinator beta edit' });
      },
    },
  });
  const swarm = await service.createSwarm({ title: 'sync', objective: 'sync', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'alpha', cli: 'codex', brief: 'edit' });
  await service.addMember(coordinator, { name: 'beta', cli: 'claude', brief: 'edit' });
  const idle = (name) => () => {
    const m = service.store.findMember(swarm.id, name);
    return m.state === 'waiting' && m.turnCount > 0 && !service.isMemberBusy(m) && m.pendingWakeSeqs.length === 0;
  };
  await waitFor(idle('alpha'), { label: 'alpha idle' });
  await waitFor(idle('beta'), { label: 'beta idle' });

  const landedAlpha = await service.landing.land(swarm.id, 'alpha', 'alpha edit');
  assert.equal(landedAlpha.landed, true);
  const beta = service.store.findMember(swarm.id, 'beta');
  const synced = await service.landing.sync(swarm.id, 'beta');
  assert.equal(synced.status, 'conflict');
  assert.deepEqual(synced.conflictFiles, ['shared.txt']);
  assert.equal(readFileSync(join(beta.worktreePath, 'shared.txt'), 'utf8'), 'line=beta\n', 'a conflict leaves the worktree byte-for-byte untouched');
  await assert.rejects(service.landing.land(swarm.id, 'beta'), /未解决的同步冲突/);

  await waitFor(() => posts(service, swarm.id).some((p) => p.from === 'beta' && p.text.includes('resolved')), { label: 'beta resolution' });
  await waitFor(idle('beta'), { label: 'beta idle after resolution' });
  assert.equal((await service.landing.sync(swarm.id, 'beta')).status, 'synced');
  const landedBeta = await service.landing.land(swarm.id, 'beta', 'merge both');
  assert.equal(landedBeta.landed, true);
  const session = service.requireSession(swarm.id);
  assert.equal(git(repo, 'show', `${session.integrationBranch}:shared.txt`), 'line=alpha+beta');
  assert.deepEqual(session.authorCliHistory.sort(), ['claude', 'codex']);
  assert.equal(git(repo, 'show', 'main:shared.txt'), 'line=base', 'nothing reaches main before publish');
});

test('E2E: Codex backend and Claude verifier iterate on the board, land, pass verification and a third-CLI blind review, then publish', async (t) => {
  const { repo } = makeRepo(t, {
    'calc.js': 'exports.add = (a, b) => a - b;\n',
    'check.js': "const { add } = require('./calc');\nif (add(2, 3) !== 5) { console.error('add(2, 3) = ' + add(2, 3)); process.exit(1); }\nconsole.log('ok');\n",
  });
  const runCheck = (cwd) => {
    try {
      execFileSync(process.execPath, ['check.js'], { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true });
      return null;
    } catch (error) {
      return String(error.stderr || error.message).trim();
    }
  };
  const blindPrompts = [];
  const { service, drivers } = await makeSwarm(t, {
    repo,
    verification: {
      policy: 'required',
      commands: [{ name: 'check', command: `"${process.execPath}" check.js`, timeoutMs: 30_000, required: true }],
      copyIgnored: [],
    },
    behaviors: {
      backend: async ({ cwd, call, prompt }) => {
        if (prompt.includes('@verifier') && prompt.includes('wrong')) {
          writeFileSync(join(cwd, 'calc.js'), 'exports.add = (a, b) => a + b;\n');
          await call('post_message', { text: '@verifier fixed add, please re-check' });
          return 'fixed';
        }
        writeFileSync(join(cwd, 'calc.js'), 'exports.add = (a, b) => a * b;\n');
        await call('post_message', { text: '@verifier ready for review' });
        return 'first attempt';
      },
      verifier: async ({ cwd, call, prompt }) => {
        if (!/@backend: .*(ready|fixed)/.test(prompt)) {
          await call('post_message', { text: 'standing by for @backend' });
          return 'idle';
        }
        const failure = runCheck(cwd);
        if (failure) await call('post_message', { text: `@backend add is wrong: ${failure}` });
        else await call('post_message', { text: '[done] @coordinator verified add(2, 3) === 5 in the backend worktree' });
        return 'reviewed';
      },
      'blind-reviewer': async ({ cwd, call, prompt, spec }) => {
        blindPrompts.push({ prompt, cli: spec.cliId, policy: spec.policy, tools: null });
        const failure = runCheck(cwd);
        await call('post_message', {
          text: failure ? `check fails: ${failure}` : 'Combined diff is correct; one naming nit.',
          verdict: failure ? 'reject' : 'reject',
          findings: failure
            ? [{ severity: 'P0', location: 'calc.js:1', title: 'add broken', evidence: failure }]
            : [{ severity: 'P2', location: 'calc.js:1', title: 'name the parameters', evidence: 'a, b are terse' }],
        });
        return 'reviewed';
      },
    },
  });

  const swarm = await service.createSwarm({ title: 'fix add', objective: 'Make add(a, b) return a + b.', repoPath: repo });
  const creds = service.coordinatorCredentials(swarm.id);
  const coord = startMcp({ AHA_SWARM_URL: creds.url, AHA_SWARM_TOKEN: creds.token });
  t.after(() => coord.close());
  await coord.tools();

  await coord.call('swarm', { action: 'add', name: 'backend', cli: 'codex', brief: 'Fix add in calc.js, then ask @verifier.' });
  await coord.call('swarm', { action: 'add', name: 'verifier', cli: 'claude', readOnly: true, inheritFrom: 'backend', brief: 'When @backend says ready, run node check.js and report to them.' });

  // The coordinator only waits; the two members iterate between themselves.
  let since = 0;
  const done = await waitFor(async () => {
    const { posts: news } = await coord.call('board_wait', { since, timeoutMs: 5_000 });
    if (news.length) since = news.at(-1).seq;
    return news.find((p) => p.from === 'verifier' && p.isDone);
  }, { timeoutMs: 60_000, label: 'verifier [done]' });
  assert.match(done.text, /verified/);
  const board = posts(service, swarm.id);
  assert.ok(board.some((p) => p.from === 'verifier' && p.text.startsWith('@backend add is wrong')), 'verifier rejected the first attempt directly');
  assert.ok(board.some((p) => p.from === 'backend' && p.text.startsWith('@verifier fixed')), 'backend fixed it on the verifier\'s report');
  assert.equal(board.filter((p) => p.from === 'coordinator').length, 2, 'the coordinator only sent the two briefs');

  await waitFor(() => !service.isMemberBusy(service.store.findMember(swarm.id, 'backend')), { label: 'backend idle' });
  const landed = await coord.call('swarm', { action: 'land', name: 'backend', message: 'fix add' });
  assert.equal(landed.landed, true);
  assert.equal(landed.memberSync, 'synced');
  const session = service.requireSession(swarm.id);
  assert.equal(git(repo, 'show', `${session.integrationBranch}:calc.js`), 'exports.add = (a, b) => a + b;');
  assert.equal(git(repo, 'show', 'main:calc.js'), 'exports.add = (a, b) => a - b;');

  const requested = await coord.call('publish_to_main', { summary: 'Changed: add. Verified: check.js. Risks: none. Follow-ups: none.' });
  assert.ok(['verifying', 'blind_reviewing', 'awaiting_confirmation'].includes(requested.landingGate.status));
  await waitFor(() => session.landingGate.status === 'awaiting_confirmation', { timeoutMs: 60_000, label: 'gate ready' });

  const gate = session.landingGate;
  assert.equal(gate.blindReviewStatus, 'passed', 'a P2-only reject is downgraded to pass (I5)');
  assert.equal(gate.blindReviewCliId, 'grok', 'the blind reviewer is a third CLI nobody on the team used');
  assert.equal(gate.blindReviewSingleCli, false);
  assert.equal(gate.blindReviewFindings[0].severity, 'P2');
  assert.ok(gate.verificationId);
  assert.equal(service.store.getVerification(gate.verificationId).status, 'passed');
  assert.equal(blindPrompts.length, 1);
  const brief = blindPrompts[0].prompt;
  assert.match(brief, /Host Verification Report/);
  assert.match(brief, /PASS check/);
  assert.match(brief, /Make add\(a, b\) return a \+ b\./);
  assert.doesNotMatch(brief, /ready for review|verifier|Fix add in calc\.js/, 'the blind reviewer never sees team chatter or member briefs');
  assert.equal(blindPrompts[0].policy, 'workspace-write', 'grok has no read-only tier; it reviews a disposable snapshot instead');
  const reviewer = service.store.listMembers(swarm.id).find((m) => m.roleKind === 'blind-reviewer');
  await waitFor(() => service.store.getMember(reviewer.id).state === 'killed', { label: 'reviewer retired' });
  await waitFor(() => !existsSync(reviewer.cwd), { label: 'review worktree removed' });
  const blindDriver = drivers.find((d) => d.spec.roleKind === 'blind-reviewer');
  assert.deepEqual(blindDriver.tools.sort(), ['post_message', 'read_board']);
  const teamView = service.readBoard({ swarmId: swarm.id, role: 'member', name: 'backend', memberId: service.store.findMember(swarm.id, 'backend').id }, {});
  assert.ok(teamView.every((p) => !p.blindScopeMemberId), 'members never see the blind review');

  await assert.rejects(service.landing.confirmPublish(swarm.id, '0'.repeat(40)), /过期/);
  await service.landing.confirmPublish(swarm.id, gate.headCommit);
  assert.equal(gate.status, 'published');
  assert.equal(session.phase, 'completed');
  assert.equal(git(repo, 'show', 'main:calc.js'), 'exports.add = (a, b) => a + b;');
  assert.equal(readFileSync(join(repo, 'calc.js'), 'utf8'), 'exports.add = (a, b) => a + b;\n');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.throws(() => git(repo, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'));
});

test('a failing integration verification blocks publish, and a member that exits mid-turn is never re-sent', async (t) => {
  const { repo } = makeRepo(t, { 'calc.js': 'exports.add = (a, b) => a - b;\n', 'check.js': "if (require('./calc').add(2, 3) !== 5) process.exit(1);\n" });
  let crash = true;
  const { service, drivers } = await makeSwarm(t, {
    repo,
    verification: { policy: 'required', commands: [{ name: 'check', command: `"${process.execPath}" check.js`, timeoutMs: 30_000, required: true }], copyIgnored: [] },
    behaviors: {
      builder: async ({ cwd, call }) => {
        writeFileSync(join(cwd, 'calc.js'), 'exports.add = (a, b) => a * b;\n');
        await call('post_message', { text: '[done] @coordinator changed add' });
      },
      flaky: async () => {
        if (crash) {
          crash = false;
          const me = drivers.find((d) => d.spec.memberName === 'flaky');
          me.alive = false;
          me.spec.events.onExit('provider crashed', 1);
          return new Promise(() => {});
        }
        return '';
      },
    },
  });
  const swarm = await service.createSwarm({ title: 'gate', objective: 'gate', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'builder', cli: 'codex', brief: 'change add' });
  await service.addMember(coordinator, { name: 'flaky', cli: 'claude', readOnly: true, brief: 'look' });
  await waitFor(() => posts(service, swarm.id).some((p) => p.from === 'host' && p.text.includes('[exited] @flaky')), { label: 'exit notice' });
  const flaky = service.store.findMember(swarm.id, 'flaky');
  assert.equal(flaky.state, 'stopped');
  assert.equal(flaky.lastOutcomeUnknown, true);
  assert.equal(drivers.filter((d) => d.spec.memberName === 'flaky').length, 1, 'no automatic re-send after an unknown outcome');

  await waitFor(() => service.store.findMember(swarm.id, 'builder').turnCount > 0 && !service.isMemberBusy(service.store.findMember(swarm.id, 'builder')), { label: 'builder idle' });
  await service.landing.land(swarm.id, 'builder');
  await service.landing.publishToMain(coordinator, { summary: 'try' });
  const session = service.requireSession(swarm.id);
  await waitFor(() => posts(service, swarm.id).some((p) => p.text.includes('不能发布到 main')), { timeoutMs: 60_000, label: 'gate block' });
  assert.equal(session.landingGate.status, 'idle');
  assert.equal(session.landingGate.blindReviewStatus, 'none', 'no blind review is spent on a snapshot that fails verification');
  await assert.rejects(service.landing.confirmPublish(swarm.id, session.landingGate.headCommit), /过期/);
  assert.equal(git(repo, 'show', 'main:calc.js'), 'exports.add = (a, b) => a - b;');

  // A later @flaky resumes the same provider conversation in a new process.
  service.postMessage(coordinator, { text: '@flaky continue' });
  await waitFor(() => drivers.filter((d) => d.spec.memberName === 'flaky').length === 2, { label: 'flaky relaunch' });
  const relaunched = drivers.filter((d) => d.spec.memberName === 'flaky')[1];
  await waitFor(() => relaunched.openInput, { label: 'flaky open' });
  assert.equal(relaunched.openInput.resumeSessionId, flaky.providerSessionId);
  await waitFor(() => !service.store.findMember(swarm.id, 'flaky').lastOutcomeUnknown, { label: 'unknown outcome cleared' });
});

test('the unattended permission policy confines writes, whitelists read-only inspection and denies the rest', async (t) => {
  const { repo } = makeRepo(t, { 'calc.js': 'exports.add = (a, b) => a + b;\n' });
  const probes = [];
  const probe = async (spec, request) => {
    const response = await spec.events.onRequest('probe', { kind: 'approval', toolInput: '', signal: new AbortController().signal, ...request });
    probes.push({ member: spec.memberName, method: request.method, command: request.command, paths: request.paths, decision: response.decision, reason: response.reason ?? null });
    return response;
  };
  const { service } = await makeSwarm(t, {
    repo,
    verification: { policy: 'required', commands: [{ name: 'check', command: `"${process.execPath}" check.js`, timeoutMs: 30_000, required: true }], copyIgnored: [] },
    behaviors: {
      writer: async ({ spec }) => {
        const inside = join(spec.cwd, 'calc.js');
        await probe(spec, { method: 'session/request_permission/edit', paths: [inside] }); // confined write → accept
        await probe(spec, { method: 'session/request_permission/edit', paths: [join(dirname(spec.cwd), 'outside.js')] }); // outside → decline
        await probe(spec, { method: 'session/request_permission/edit' }); // no paths → decline
        await probe(spec, { method: 'session/request_permission/execute', command: 'git status' }); // read-only command → accept
        await probe(spec, { method: 'session/request_permission/execute', command: `"${process.execPath}" check.js` }); // exact verification command → accept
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
  const swarm = await service.createSwarm({ title: 'perm', objective: 'perm', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'write' });
  await service.addMember(coordinator, { name: 'reader', cli: 'claude', readOnly: true, inheritFrom: 'writer', brief: 'read' });
  await waitFor(() => probes.length >= 13, { label: 'all probes answered' });

  const byMember = (name) => probes.filter((p) => p.member === name).map((p) => p.decision);
  assert.deepEqual(byMember('writer'), ['accept', 'decline', 'decline', 'accept', 'accept', 'decline', 'decline', 'decline', 'decline', 'accept', 'decline']);
  assert.deepEqual(byMember('reader'), ['decline', 'accept']);
  const denial = probes.find((p) => p.member === 'writer' && p.command === 'node -e "1"');
  assert.match(denial.reason ?? '', /@coordinator/, 'denials carry unattended guidance pointing at the board');
});

test('a verdictless reviewer is nudged with feedback and can still pass; persistent silence fails closed', async (t) => {
  const { repo } = makeRepo(t, { 'calc.js': 'exports.add = (a, b) => a - b;\n', 'check.js': "if (require('./calc').add(2, 3) !== 5) process.exit(1);\nconsole.log('ok');\n" });
  const reviewerPrompts = [];
  const { service } = await makeSwarm(t, {
    repo,
    verification: { policy: 'required', commands: [{ name: 'check', command: `"${process.execPath}" check.js`, timeoutMs: 30_000, required: true }], copyIgnored: [] },
    behaviors: {
      builder: async ({ cwd, call }) => {
        writeFileSync(join(cwd, 'calc.js'), 'exports.add = (a, b) => a + b;\n');
        await call('post_message', { text: '[done] @coordinator fixed add' });
      },
      'blind-reviewer': async ({ call, prompt, turn }) => {
        reviewerPrompts.push(prompt);
        if (turn === 1) return 'I will look at the diff first.'; // silent: no verdict, like a permission-killed turn
        await call('post_message', {
          text: 'Read the diff; correct. Could not run the check, host verification already passed.',
          verdict: 'pass', findings: [],
        });
        return 'reviewed';
      },
    },
  });
  const swarm = await service.createSwarm({ title: 'nudge', objective: 'nudge', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'builder', cli: 'codex', brief: 'fix add' });
  await waitFor(() => posts(service, swarm.id).some((p) => p.from === 'builder' && p.isDone), { label: 'builder done' });
  await waitFor(() => !service.isMemberBusy(service.store.findMember(swarm.id, 'builder')), { label: 'builder idle' });
  await service.landing.land(swarm.id, 'builder');
  await service.landing.publishToMain(coordinator, { summary: 'try' });
  const session = service.requireSession(swarm.id);
  await waitFor(() => session.landingGate.status === 'awaiting_confirmation', { timeoutMs: 60_000, label: 'gate green after nudge' });
  assert.equal(session.landingGate.blindReviewStatus, 'passed');
  assert.equal(session.landingGate.blindReviewNudges, 1, 'the first verdictless turn cost exactly one nudge');
  assert.equal(reviewerPrompts.length, 2);
  assert.match(reviewerPrompts[1], /ended before you called `post_message`/, 'the nudge explains what happened');
  assert.match(reviewerPrompts[1], /auto-denied/, 'the nudge teaches the permission rules');
});

const CHECK_JS = "if (require('./calc').add(2, 3) !== 5) process.exit(1);\nconsole.log('ok');\n";
const checkConfig = () => ({ policy: 'required', commands: [{ name: 'check', command: `"${process.execPath}" check.js`, timeoutMs: 30_000, required: true }], copyIgnored: [] });
const builderIdle = (service, swarmId, turns) => waitFor(() => {
  const m = service.store.findMember(swarmId, 'builder');
  return m.turnCount >= turns && !service.isMemberBusy(m);
}, { label: `builder idle after turn ${turns}` });

test('S1.5: blind review judges raw severities, and a new head drops the old publish request and nudges', async (t) => {
  const { repo } = makeRepo(t, { 'calc.js': 'exports.add = (a, b) => a - b;\n', 'check.js': CHECK_JS });
  let reviews = 0;
  const { service } = await makeSwarm(t, {
    repo,
    verification: checkConfig(),
    behaviors: {
      builder: async ({ cwd, call, turn }) => {
        writeFileSync(join(cwd, 'calc.js'), `exports.add = (a, b) => a + b;\n${'// pass\n'.repeat(turn - 1)}`);
        await call('post_message', { text: `[done] @coordinator round ${turn}` });
      },
      'blind-reviewer': async ({ call }) => {
        reviews += 1;
        const findings = reviews === 1
          ? [{ severity: 'CRITICAL', location: 'calc.js:1', title: 'unknown level', evidence: 'coerced before' }]
          : reviews === 2
            ? [{ severity: 'P0', location: 'calc.js:1', title: '', evidence: '' }, { severity: 'P2', location: 'calc.js:1', title: 'nit', evidence: 'style' }]
            : [{ severity: 'P2', location: 'calc.js:1', title: 'nit', evidence: 'style' }];
        await call('post_message', { text: `review ${reviews}`, verdict: 'reject', findings });
        return '';
      },
    },
  });
  const swarm = await service.createSwarm({ title: 'raw', objective: 'raw', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const session = service.requireSession(swarm.id);
  await service.addMember(coordinator, { name: 'builder', cli: 'codex', brief: 'fix add' });

  for (let round = 1; round <= 3; round += 1) {
    if (round > 1) service.postMessage(coordinator, { text: `@builder round ${round}` });
    await builderIdle(service, swarm.id, round);
    if (round > 1) session.landingGate.blindReviewNudges = 2; // as if the last reviewer used every nudge
    await service.landing.land(swarm.id, 'builder', `round ${round}`);
    assert.equal(session.landingGate.blindReviewNudges, 0, 'a new head gives the next reviewer fresh nudges');
    if (round > 1) {
      assert.equal(session.landingGate.publishSummary, null, 'the request made for the old head is dropped');
      assert.ok(posts(service, swarm.id).some((p) => p.text.includes('[landed]') && p.text.includes('已作废')));
    }
    await service.landing.publishToMain(coordinator, { summary: `round ${round}` });
    await waitFor(() => reviews === round && ['rejected', 'passed'].includes(session.landingGate.blindReviewStatus), { timeoutMs: 60_000, label: `review ${round}` });
    if (round < 3) {
      assert.equal(session.landingGate.blindReviewStatus, 'rejected', `review ${round}: a reject with a non-P2 raw severity is never downgraded`);
      assert.equal(session.landingGate.status, 'idle');
    }
  }
  await waitFor(() => session.landingGate.status === 'awaiting_confirmation', { timeoutMs: 60_000, label: 'P2-only reject downgraded' });
  assert.equal(session.landingGate.blindReviewStatus, 'passed');
  assert.equal(git(repo, 'show', 'main:calc.js'), 'exports.add = (a, b) => a - b;');
});

test('S1.5: a skip reason never carries over to a new head, and auto-publish needs a passed verification', async (t) => {
  const { repo } = makeRepo(t, { 'calc.js': 'exports.add = (a, b) => a - b;\n', 'check.js': CHECK_JS });
  const behaviors = {
    builder: async ({ cwd, call, turn }) => {
      writeFileSync(join(cwd, 'calc.js'), turn === 1 ? 'exports.add = (a, b) => a * b;\n' : 'exports.add = (a, b) => a + b;\n');
      await call('post_message', { text: `[done] @coordinator attempt ${turn}` });
    },
  };
  const { service } = await makeSwarm(t, { repo, verification: checkConfig(), autoPublish: true, behaviors });
  const swarm = await service.createSwarm({ title: 'skip', objective: 'skip', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const session = service.requireSession(swarm.id);
  await service.addMember(coordinator, { name: 'builder', cli: 'codex', brief: 'fix add' });
  await builderIdle(service, swarm.id, 1);
  await service.landing.land(swarm.id, 'builder');
  await service.landing.publishToMain(coordinator, { summary: 'small', skipBlindReviewReason: 'tiny change' });
  await waitFor(() => posts(service, swarm.id).some((p) => p.text.includes('不能发布到 main')), { timeoutMs: 60_000, label: 'verification block' });

  service.postMessage(coordinator, { text: '@builder fix it properly' });
  await builderIdle(service, swarm.id, 2);
  await service.landing.land(swarm.id, 'builder', 'a much bigger change');
  assert.equal(session.landingGate.skipBlindReviewReason, null);
  assert.equal(session.landingGate.publishSummary, null);
  const before = posts(service, swarm.id).length;
  await service.landing.verify(coordinator, { scope: 'integration' });
  await waitFor(() => posts(service, swarm.id).slice(before).some((p) => p.text.includes('宿主验证通过')), { timeoutMs: 60_000, label: 'verification passed' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(session.landingGate.status, 'idle', 'a passing verification alone never revives the old skip-review request');
  assert.equal(git(repo, 'show', 'main:calc.js'), 'exports.add = (a, b) => a - b;');

  // Auto-publish on a repository without host verification falls back to the person's confirmation.
  const bare = makeRepo(t, { 'calc.js': 'exports.add = (a, b) => a - b;\n' }).repo;
  const second = await makeSwarm(t, { repo: bare, autoPublish: true, behaviors });
  const swarm2 = await second.service.createSwarm({ title: 'auto', objective: 'auto', repoPath: bare });
  const coordinator2 = { swarmId: swarm2.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await second.service.addMember(coordinator2, { name: 'builder', cli: 'codex', brief: 'fix add' });
  await builderIdle(second.service, swarm2.id, 1);
  await second.service.landing.land(swarm2.id, 'builder');
  await second.service.landing.publishToMain(coordinator2, { summary: 'auto', skipBlindReviewReason: 'tiny' });
  const gate2 = second.service.requireSession(swarm2.id).landingGate;
  await waitFor(() => gate2.status === 'awaiting_confirmation', { timeoutMs: 30_000, label: 'manual confirmation' });
  assert.ok(posts(second.service, swarm2.id).some((p) => p.text.includes('自动发布需要')));
  assert.equal(git(bare, 'show', 'main:calc.js'), 'exports.add = (a, b) => a - b;');
});

test('S1.5: no turn starts while land rewrites a worktree, and a late member starts from its own brief', async (t) => {
  const { repo } = makeRepo(t, { 'calc.js': 'exports.add = (a, b) => a - b;\n' });
  const order = [];
  let latePrompt = null;
  const { service } = await makeSwarm(t, {
    repo,
    behaviors: {
      builder: async ({ cwd, call, turn }) => {
        if (turn === 1) {
          writeFileSync(join(cwd, 'calc.js'), 'exports.add = (a, b) => a + b;\n');
          await call('post_message', { text: '[done] @coordinator early history' });
        } else {
          order.push('turn 2');
        }
        return '';
      },
      late: async ({ prompt }) => { latePrompt = prompt; return ''; },
    },
  });
  const swarm = await service.createSwarm({ title: 'hold', objective: 'hold', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  await service.addMember(coordinator, { name: 'builder', cli: 'codex', brief: 'fix add' });
  await builderIdle(service, swarm.id, 1);

  const landing = service.landing.land(swarm.id, 'builder');
  service.postMessage(coordinator, { text: '@builder keep going' });
  const landed = await landing;
  order.push('land done');
  assert.equal(landed.landed, true);
  await waitFor(() => order.includes('turn 2'), { label: 'queued wake delivered after land' });
  assert.deepEqual(order, ['land done', 'turn 2'], 'the wake waited for the host Git step');

  await service.addMember(coordinator, { name: 'late', cli: 'claude', readOnly: true, channels: ['ui'], brief: 'review the ui' });
  await waitFor(() => latePrompt, { label: 'late prompt' });
  assert.match(latePrompt, /review the ui/);
  assert.doesNotMatch(latePrompt, /early history/, 'history before the brief is not replayed');
  assert.equal(posts(service, swarm.id).find((p) => p.text.includes('review the ui')).channel, 'ui');
});
