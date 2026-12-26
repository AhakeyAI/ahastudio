// Codex app-server permission upgrade: 5-choice thread/turn policies per execution scope, live picks
// through AgentSessionManager.setPermission, relaunch back to `own`, and auto-review denial approval.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { sessionHistory } from './helpers/session-history.mjs';
import { snapshotRunningPermission } from '../dist-electron/orchestration/agent-permissions.js';
import { CodexAppServerPilot, launchCodexPilot, codexAppServerArgs, codexMcpConfigArgs } from '../dist-electron/orchestration/codex-app-server-pilot.js';

const cwd = process.cwd();
const S = (permissionMode, readOnly = false) => ({ permissionMode, readOnly });

async function until(read, timeout = 4_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await delay(20);
  }
  assert.fail('Expected state did not appear');
}

function traceReader(trace) {
  return (method) => {
    try {
      return readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse).filter((m) => m.method === method).map((m) => m.params);
    } catch {
      return [];
    }
  };
}

function spawnMock(dir, scenario, workdir = cwd) {
  return spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), scenario, join(dir, 'rpc.jsonl')], {
    cwd: workdir, stdio: 'pipe', windowsHide: true,
  });
}

function setup(t, scenario = 'normal') {
  const dir = mkdtempSync(join(cwd, '.codex-permission-test-'));
  const launches = [];
  const manager = new AgentSessionManager({
    launch: (_id, workdir, events, options) => {
      launches.push(options);
      return new CodexAppServerPilot(spawnMock(dir, scenario, workdir), events, 850, [], null);
    },
  });
  t.after(async () => {
    await manager.dispose();
    rmSync(dir, { force: true, recursive: true });
  });
  const info = (id) => manager.list().find((session) => session.id === id);
  return { manager, launches, sent: traceReader(join(dir, 'rpc.jsonl')), info };
}

function noEvents() {
  return { onTurnStarted() {}, onTurnCompleted() {}, onRequest: async () => ({ decision: 'decline' }), onExit() {} };
}

test('a direct full-access conversation runs danger-full-access; a sandboxed worker never does', async (t) => {
  const { manager, launches, sent, info } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write', permission: S('full-access') });
  assert.equal(launches[0].executionScope, 'direct', 'a person\'s own conversation is direct');
  const [start] = sent('thread/start');
  assert.deepEqual([start.sandbox, start.approvalPolicy, start.approvalsReviewer], ['danger-full-access', 'never', undefined]);
  assert.equal((await manager.send(session.id, { text: 'go' })).status, 'accepted');
  await until(() => info(session.id).status === 'idle');
  assert.deepEqual(sent('turn/start')[0].sandboxPolicy, { type: 'dangerFullAccess' });
  assert.equal(info(session.id).policy, 'full-auto');
  assert.deepEqual(info(session.id).effectivePermission.effective, S('full-access'));

  // The same pick for a sandboxed worker only stops the prompts; the workspace sandbox stays.
  const dir = mkdtempSync(join(cwd, '.codex-permission-worker-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const worker = new CodexAppServerPilot(spawnMock(dir, 'normal'), noEvents(), 850, [], null);
  t.after(() => worker.close());
  await worker.open({ cwd, model: null, policy: 'full-auto', permission: S('full-access') });
  const [workerStart] = traceReader(join(dir, 'rpc.jsonl'))('thread/start');
  assert.deepEqual([workerStart.sandbox, workerStart.approvalPolicy], ['workspace-write', 'never']);
  assert.equal(worker.runningPermissionMode().effective.permissionMode, 'full-access');
  // A turn may narrow a direct thread to a worker, never widen a worker to direct.
  assert.equal((await worker.startTurn({ turnKey: 'w1', prompt: 'x', executionScope: 'direct' })).status, 'accepted');
  await worker.waitForIdle(2_000);
  const workerTurn = traceReader(join(dir, 'rpc.jsonl'))('turn/start')[0];
  assert.equal(workerTurn.sandboxPolicy.type, 'workspaceWrite');
});

test('a worker sends the effort it was opened with; a turn override sticks, null goes back to the CLI default', async (t) => {
  const dir = mkdtempSync(join(cwd, '.codex-worker-effort-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const worker = new CodexAppServerPilot(spawnMock(dir, 'normal'), noEvents(), 850, [], null);
  t.after(() => worker.close());
  await worker.open({ cwd, model: 'gpt-5.5', effort: 'high', policy: 'workspace-write', permission: S('auto') });
  const run = async (turnKey, extra = {}) => {
    assert.equal((await worker.startTurn({ turnKey, prompt: 'x', ...extra })).status, 'accepted');
    await worker.waitForIdle(2_000);
  };
  await run('e1');
  await run('e2', { model: 'gpt-5.5-mini', effort: 'low' });
  await run('e3');
  await run('e4', { effort: null });
  await run('e5');
  const turns = traceReader(join(dir, 'rpc.jsonl'))('turn/start');
  assert.deepEqual(turns.map((turn) => turn.effort ?? null), ['high', 'low', 'low', null, null]);
  assert.equal(turns[1].model, 'gpt-5.5-mini');
});

test('own leaves Codex on its config, auto uses the auto reviewer, and read-only overrides the mode', async (t) => {
  const { manager, sent, info } = setup(t);
  const own = await manager.create({ cwd, policy: 'workspace-write', permission: S('own') });
  const [ownStart] = sent('thread/start');
  assert.equal(ownStart.sandbox, undefined);
  assert.equal(ownStart.approvalPolicy, undefined);
  assert.equal((await manager.send(own.id, { text: 'one' })).status, 'accepted');
  await until(() => info(own.id).status === 'idle');
  const ownTurn = sent('turn/start')[0];
  assert.equal(ownTurn.sandboxPolicy, undefined, 'own sends no per-turn policy either');
  assert.equal(ownTurn.approvalPolicy, undefined);

  const auto = await manager.create({ cwd, policy: 'workspace-write', permission: S('auto') });
  const autoStart = sent('thread/start')[1];
  assert.deepEqual([autoStart.sandbox, autoStart.approvalPolicy, autoStart.approvalsReviewer], ['workspace-write', 'on-request', 'auto_review']);
  assert.equal((await manager.send(auto.id, { text: 'read only now', permission: S('auto', true) })).status, 'accepted');
  await until(() => info(auto.id).status === 'idle');
  const roTurn = sent('turn/start').at(-1);
  assert.deepEqual([roTurn.sandboxPolicy.type, roTurn.approvalPolicy, roTurn.approvalsReviewer], ['readOnly', 'on-request', 'auto_review']);
  assert.deepEqual(info(auto.id).permission, S('auto', true));
  assert.equal(info(auto.id).policy, 'read-only');
});

test('setPermission records a pick for the next turn and relaunches onto the same thread to return to own', async (t) => {
  const { manager, launches, sent, info } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  assert.equal((await manager.send(session.id, { text: 'seed' })).status, 'accepted');
  await until(() => info(session.id).status === 'idle');

  const picked = await manager.setPermission(session.id, S('auto'));
  assert.equal(picked.ok, true);
  assert.equal(picked.pending, true, 'Codex takes policies with the next turn/start');
  assert.equal(picked.effective.pendingNextTurn, true);
  assert.deepEqual(info(session.id).permission, S('auto'));
  assert.equal(launches.length, 1);
  assert.equal((await manager.send(session.id, { text: 'next' })).status, 'accepted');
  await until(() => info(session.id).status === 'idle');
  assert.equal(sent('turn/start').at(-1).approvalsReviewer, 'auto_review');
  assert.equal(info(session.id).effectivePermission.pendingNextTurn, false);

  // An explicit thread cannot go back to Codex's own config in place: relaunch and resume.
  const back = await manager.setPermission(session.id, S('own'));
  assert.equal(back.ok, true);
  assert.equal(launches.length, 2, 'the idle session was relaunched');
  assert.deepEqual(launches[1].permission, S('own'));
  assert.equal(launches[1].resumeSessionId, 'mock-thread-id', 'the relaunch rejoins the same conversation');
  const [resume] = sent('thread/resume');
  assert.equal(resume.threadId, 'mock-thread-id');
  assert.equal(resume.sandbox, undefined);
  assert.equal(info(session.id).status, 'idle');

  assert.deepEqual(await manager.setPermission(session.id, S('accept-edits')), { ok: false, error: '当前会话驱动不支持这个权限档位' });
  assert.deepEqual(info(session.id).permission, S('own'), 'a refused pick changes nothing');
});

test('an auto-review denial is shown sanitized and the person may approve one retry', async (t) => {
  const { manager, sent, info } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write', permission: S('auto') });
  assert.equal((await manager.send(session.id, { text: 'AUTO_REVIEW_DENIAL' })).status, 'accepted');
  const denial = await until(() => info(session.id).autoReviewDenial);
  assert.equal(denial.summary, 'rm -rf build');
  assert.equal(denial.rationale, 'Deletes files', 'ANSI escapes are stripped');
  assert.equal(denial.approvable, true);
  assert.equal('event' in denial, false, 'the approvable event stays host-side');
  await until(() => info(session.id).status === 'idle');

  assert.equal((await manager.approveAutoReviewDenial(session.id, 'ard_wrong')).ok, false);
  assert.deepEqual(await manager.approveAutoReviewDenial(session.id, denial.id), { ok: true });
  const [approval] = sent('thread/approveGuardianDeniedAction');
  assert.equal(approval.threadId, 'mock-thread-id');
  assert.deepEqual([approval.event.id, approval.event.status, approval.event.action.type, approval.event.action.source], ['review-1', 'denied', 'command', 'shell_tool']);
  assert.equal(info(session.id).autoReviewDenial, null);
  assert.equal((await manager.approveAutoReviewDenial(session.id, denial.id)).ok, false, 'one approval per denial');
});

test('an older Codex without approveGuardianDeniedAction refuses the approval honestly', async (t) => {
  const { manager, info } = setup(t, 'old-codex');
  const session = await manager.create({ cwd, policy: 'workspace-write', permission: S('auto') });
  await manager.send(session.id, { text: 'AUTO_REVIEW_DENIAL' });
  const denial = await until(() => info(session.id).autoReviewDenial);
  await until(() => info(session.id).status === 'idle');
  assert.deepEqual(await manager.approveAutoReviewDenial(session.id, denial.id), { ok: false, error: 'Codex 未接受这次批准' });
  assert.ok(info(session.id).autoReviewDenial, 'the denial stays visible');
});

test('stored sessions with only a policy tier load as the 5-choice state', async (t) => {
  const store = await sessionHistory();
  const entry = (n, extra) => ({
    id: `agent-session-00000000-0000-0000-0000-00000000000${n}`, title: 'x', cwd, model: null, effort: null, network: false,
    providerSessionId: `t${n}`, createdAt: n, ...extra,
  });
  await store.seed([
    entry(1, { policy: 'read-only' }), entry(2, { policy: 'workspace-write' }), entry(3, { policy: 'full-auto' }),
    entry(4, { policy: 'workspace-write', permission: S('auto') }), entry(5, { provider: 'pi', policy: 'workspace-write' }),
  ]);
  const manager = new AgentSessionManager({ launch: () => { throw new Error('not launched'); }, ...await store.start() });
  t.after(() => manager.dispose());
  const byId = Object.fromEntries(manager.list().map((session) => [session.id.at(-1), [session.permission, session.policy]]));
  assert.deepEqual(byId, {
    1: [S('ask', true), 'read-only'],
    2: [S('ask'), 'workspace-write'],
    3: [S('full-access'), 'full-auto'],
    4: [S('auto'), 'workspace-write'],
    5: [S('ask'), 'workspace-write'],
  });
});

test('direct auto hands sandbox compilation to Codex when its config is not projectable', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  for (const [scenario, simulated, projectable] of [
    ['normal', 'win32', false],
    ['managed-config', 'linux', false],
    ['old-codex', 'linux', false],
    ['normal', 'linux', true],
  ]) {
    const dir = mkdtempSync(join(cwd, '.codex-auto-sandbox-'));
    const driver = new CodexAppServerPilot(spawnMock(dir, scenario), noEvents(), 850, [], null);
    Object.defineProperty(process, 'platform', { value: simulated, configurable: true });
    try {
      await driver.open({ cwd, model: null, policy: 'workspace-write', permission: S('auto'), executionScope: 'direct' });
      assert.equal((await driver.startTurn({ turnKey: `${scenario}-auto`, prompt: 'go' })).status, 'accepted');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    const [turn] = traceReader(join(dir, 'rpc.jsonl'))('turn/start');
    assert.equal(turn.approvalPolicy, 'on-request', scenario);
    assert.equal(turn.approvalsReviewer, 'auto_review', scenario);
    if (projectable) {
      assert.equal(turn.sandboxPolicy.type, 'workspaceWrite');
      assert.deepEqual(turn.sandboxPolicy.writableRoots, ['/person/extra-root']);
    } else {
      assert.equal(turn.sandboxPolicy, undefined, `${scenario}: Codex compiles its native sandbox`);
    }
    await driver.close();
    rmSync(dir, { force: true, recursive: true });
  }

  // A worker still gets the explicit workspace sandbox even when direct auto omits its override.
  const dir = mkdtempSync(join(cwd, '.codex-auto-worker-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const worker = new CodexAppServerPilot(spawnMock(dir, 'old-codex'), noEvents(), 850, [], null);
  t.after(() => worker.close());
  await worker.open({ cwd, model: null, policy: 'full-auto', permission: S('auto'), executionScope: 'sandboxed-worker' });
  await worker.startTurn({ turnKey: 'worker-auto', prompt: 'go', executionScope: 'sandboxed-worker' });
  const [turn] = traceReader(join(dir, 'rpc.jsonl'))('turn/start');
  assert.equal(turn.sandboxPolicy.type, 'workspaceWrite');
  assert.deepEqual(turn.sandboxPolicy.writableRoots, []);
});

test('a pending switch out of Codex read-only keeps the running ceiling read-only', async (t) => {
  const { manager, info } = setup(t);
  const session = await manager.create({ cwd, policy: 'read-only', permission: S('ask', true) });
  const picked = await manager.setPermission(session.id, S('ask', false));
  assert.equal(picked.ok, true);
  assert.equal(picked.pending, true);
  assert.deepEqual(picked.effective.requested, S('ask', false));
  assert.deepEqual(picked.effective.effective, S('ask', true), 'the target has not replaced the running state');
  assert.deepEqual(picked.effective.activeMode, 'ask');
  const ceiling = snapshotRunningPermission({
    permission: info(session.id).permission, effectivePermission: info(session.id).effectivePermission, network: true,
  });
  assert.deepEqual(ceiling, { policy: 'read-only', network: false, permission: S('ask', true) });

  assert.equal((await manager.send(session.id, { text: 'next' })).status, 'accepted');
  await until(() => info(session.id).status === 'idle');
  const landed = snapshotRunningPermission({ permission: info(session.id).permission, effectivePermission: info(session.id).effectivePermission, network: true });
  assert.deepEqual(landed, { policy: 'workspace-write', network: true, permission: S('ask', false) });
});

test('direct auto never inherits a wider thread sandbox when Codex config is not projectable', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  for (const [simulated, projectable] of [['win32', false], ['linux', true]]) {
    Object.defineProperty(process, 'platform', { value: simulated, configurable: true });
    try {
      const { manager, launches, sent, info } = setup(t);
      const session = await manager.create({ cwd, policy: 'workspace-write', permission: S('full-access') });
      assert.equal((await manager.send(session.id, { text: 'wide' })).status, 'accepted');
      await until(() => info(session.id).status === 'idle');
      assert.deepEqual(sent('turn/start').at(-1).sandboxPolicy, { type: 'dangerFullAccess' });

      const picked = await manager.setPermission(session.id, S('auto'));
      assert.equal(picked.ok, true, simulated);
      if (projectable) {
        assert.equal(launches.length, 1, 'a projectable sandbox is sent with the next turn instead');
      } else {
        assert.equal(launches.length, 2, 'the thread is reopened so Codex compiles its own auto sandbox');
        assert.equal(launches[1].resumeSessionId, 'mock-thread-id');
        const [resume] = sent('thread/resume');
        assert.deepEqual([resume.sandbox, resume.approvalPolicy, resume.approvalsReviewer], ['workspace-write', 'on-request', 'auto_review']);
      }
      assert.equal((await manager.send(session.id, { text: 'auto now' })).status, 'accepted');
      await until(() => info(session.id).status === 'idle');
      const turn = sent('turn/start').at(-1);
      assert.equal(turn.approvalsReviewer, 'auto_review');
      if (projectable) assert.equal(turn.sandboxPolicy.type, 'workspaceWrite');
      else assert.equal(turn.sandboxPolicy, undefined, 'the reopened workspace-write thread keeps its native sandbox');
      assert.notDeepEqual(turn.sandboxPolicy, { type: 'dangerFullAccess' });
      assert.deepEqual(info(session.id).effectivePermission.effective, S('auto'));
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  }

  // The driver itself refuses an in-place turn that would inherit the wider sandbox.
  const dir = mkdtempSync(join(cwd, '.codex-auto-inherit-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const driver = new CodexAppServerPilot(spawnMock(dir, 'normal'), noEvents(), 850, [], null);
  t.after(() => driver.close());
  try {
    await driver.open({ cwd, model: null, policy: 'full-auto', permission: S('full-access'), executionScope: 'direct' });
    assert.equal(driver.requiresRelaunchForPermission(S('auto')), true);
    const refused = await driver.startTurn({ turnKey: 'inherit', prompt: 'go', permission: S('auto') });
    assert.equal(refused.status, 'not_accepted');
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
  assert.equal(traceReader(join(dir, 'rpc.jsonl'))('turn/start').length, 0);
});

test('Windows auto + read-only sends an explicit read-only sandbox without relaunching', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    for (const start of ['fresh', 'switched']) {
      const { manager, launches, sent, info } = setup(t);
      const session = await manager.create({
        cwd, policy: start === 'fresh' ? 'read-only' : 'workspace-write', permission: start === 'fresh' ? S('auto', true) : S('auto'),
      });
      assert.equal(info(session.id).status, 'idle', start);
      if (start === 'switched') assert.equal((await manager.setPermission(session.id, S('auto', true))).ok, true);
      assert.equal((await manager.send(session.id, { text: 'look only' })).status, 'accepted', start);
      await until(() => info(session.id).status === 'idle');
      assert.equal(launches.length, 1, `${start}: no relaunch`);
      assert.equal(sent('thread/start').length, 1, start);
      assert.equal(sent('thread/resume').length, 0, start);
      const turns = sent('turn/start');
      assert.equal(turns.length, 1, start);
      assert.equal(turns[0].sandboxPolicy.type, 'readOnly', `${start}: explicit read-only sandbox`);
      assert.equal(turns[0].approvalsReviewer, 'auto_review', start);
      assert.deepEqual(info(session.id).effectivePermission.effective, S('auto', true), start);
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('Codex checks the configured MCP tool and rejects a missing one', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-codex-required-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const tool of ['SendMessage', 'MissingTool']) {
    const pilot = new CodexAppServerPilot(spawnMock(dir, 'normal'), noEvents(), 850, [], tool);
    try {
      const opened = pilot.open({ cwd, model: null, policy: 'workspace-write' });
      if (tool === 'SendMessage') assert.ok(await opened);
      else await assert.rejects(opened, /did not expose MissingTool/);
    } finally {
      await pilot.close();
    }
  }
});

test('Codex rejects incomplete MCP configuration before resolving or spawning a CLI', () => {
  const launch = mcp => launchCodexPilot({ cwd: process.cwd(), events: noEvents(), mcp });
  assert.throws(() => launch({ approvedTools: [] }), /requiredTool/);
  assert.throws(() => launch({ requiredTool: null }), /approvedTools/);
  for (const name of [' ', ' SendMessage', 'SendMessage ', 'foo.bar', 'a=b', 'a"b']) {
    assert.throws(() => launch({ requiredTool: name, approvedTools: [] }), /requiredTool/);
    assert.throws(() => codexMcpConfigArgs('node', { env: {}, approvedTools: [name] }), /approvedTools/);
  }
  const args = codexMcpConfigArgs('node', { serverPath: 'server', env: {}, approvedTools: ['read_board-2'] });
  assert.ok(args.includes('mcp_servers.aha.tools.read_board-2.approval_mode="approve"'));
  assert.throws(() => launch({ requiredTool: null, approvedTools: [''] }), /approvedTools/);
});

test('codexAppServerArgs disables built-in multi-agent mode only when Aha MCP is attached', () => {
  const plain = codexAppServerArgs(null);
  assert.deepEqual(plain, ['app-server', '--stdio']);
  assert.equal(plain.some((arg) => arg.includes('agents.enabled')), false);
  assert.equal(plain.some((arg) => arg.includes('include_collaboration_mode_instructions')), false);
  assert.equal(plain.some((arg) => arg.includes('features.multi_agent')), false);
  const empty = codexAppServerArgs('/usr/bin/node', { serverPath: 'server', env: {}, approvedTools: [] });
  assert.ok(!empty.some(arg => arg.includes('approval_mode')));

  const mcp = {
    serverPath: '/abs/agent-mcp-server.cjs',
    env: { AHA_WS_URL: 'http://127.0.0.1:4321/workstream', AHA_WS_TOKEN: 'secret-token' },
    approvedTools: ['CreateTask', 'SpawnAgent'],
  };
  const mcpArgs = codexMcpConfigArgs('/usr/bin/node', mcp);
  const full = codexAppServerArgs('/usr/bin/node', mcp);
  assert.deepEqual(full.slice(0, 2), ['app-server', '--stdio']);
  assert.deepEqual(full.slice(2), mcpArgs);

  const hasConfigFlag = (args, flag) => args.some((arg, i) => arg === '-c' && args[i + 1] === flag);
  assert.equal(hasConfigFlag(full, 'agents.enabled=false'), true);
  assert.equal(hasConfigFlag(full, 'include_collaboration_mode_instructions=false'), true);
  assert.equal(hasConfigFlag(full, 'features.multi_agent=false'), true);
  assert.equal(hasConfigFlag(full, 'features.multi_agent_v2=false'), true);
  assert.equal(hasConfigFlag(full, 'mcp_servers.aha.enabled=true'), true);
  assert.equal(hasConfigFlag(full, 'mcp_servers.aha.required=true'), true);
  assert.equal(hasConfigFlag(full, 'mcp_servers.aha.tools.CreateTask.approval_mode="approve"'), true);
  assert.equal(hasConfigFlag(full, 'mcp_servers.aha.tools.SpawnAgent.approval_mode="approve"'), true);

  // Project memory in a plain conversation: never required, and Codex keeps its own defaults.
  const optional = codexAppServerArgs('/usr/bin/node', { ...mcp, approvedTools: ['BrainQuery', 'BrainPropose'], optional: true });
  assert.equal(hasConfigFlag(optional, 'mcp_servers.aha.enabled=true'), true);
  assert.equal(hasConfigFlag(optional, 'mcp_servers.aha.tools.BrainQuery.approval_mode="approve"'), true);
  assert.equal(optional.some((arg) => /required|agents\.enabled|multi_agent|collaboration_mode/.test(arg)), false);
});

for (const scenario of ['remote-leak', 'remote-late']) {
  test('remote Codex rejects external tools before sending any affected prompt: ' + scenario, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'isolated-codex-'));
    const worker = new CodexAppServerPilot(spawnMock(dir, scenario), noEvents(), 2000, [], null, false, true);
    t.after(async () => { await worker.close(); rmSync(dir, { recursive: true, force: true }); });
    const sent = traceReader(join(dir, 'rpc.jsonl'));
    const open = worker.open({ cwd, model: null, policy: 'workspace-write' });
    if (scenario === 'remote-leak') {
      await assert.rejects(open, /隔离/);
      assert.equal(sent('turn/start').length, 0);
    } else {
      await open;
      assert.equal((await worker.startTurn({ turnKey: 'one', prompt: 'local file' })).status, 'accepted');
      await worker.waitForIdle(2000);
      await assert.rejects(worker.startTurn({ turnKey: 'two', prompt: 'follow up' }), /隔离/);
      assert.equal(sent('turn/start').length, 1);
    }
    const start = sent('thread/start')[0];
    assert.match(start.developerInstructions, /SpaceDoc/);
    assert.deepEqual(start.config.mcp_servers, { testonly: { enabled: false }, external: { enabled: false } });
  });
}
