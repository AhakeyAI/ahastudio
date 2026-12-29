import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { AGENT_SESSION_ID, AgentSessionManager, MAX_QUEUED_MESSAGES } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { MarkupDeliveries } from '../dist-electron/browser/markup.js';
import { snapshotRunningPermission } from '../dist-electron/orchestration/agent-permissions.js';
import { sessionHistory } from './helpers/session-history.mjs';

test('tool reload stays in one thread and rejects concurrent reload/send without stopping the driver', async t => {
  const { manager, sent } = setup(t);
  const session = await manager.create({ cwd, policy: 'read-only' });
  const original = manager.list()[0].providerSessionId;
  const refresh = manager.reloadTools(session.id);
  assert.equal((await manager.reloadTools(session.id)).ok, false);
  assert.equal((await manager.send(session.id, { text: 'must not be delivered' })).status, 'not_accepted');
  assert.equal((await manager.enqueue(session.id, { text: 'must not be stranded in a queue' })).ok, false);
  assert.equal((await refresh).ok, true);
  assert.equal(manager.list()[0].providerSessionId, original);
  assert.equal(sent('thread/start').length, 1);
  assert.equal(sent('thread/resume').length, 0);
  assert.equal(sent('turn/start').length, 0);
  assert.equal(sent('config/mcpServer/reload').length, 1);
});

test('tool reload refuses active turns and pending approvals without interrupting them', async t => {
  const { manager, status, sent } = setup(t);
  const session = await manager.create({ cwd, policy: 'read-only' });
  await manager.send(session.id, { text: 'ASK_FOR_APPROVAL' });
  await until(() => status(session.id) === 'running');
  assert.equal((await manager.reloadTools(session.id)).ok, false);
  assert.equal(sent('config/mcpServer/reload').length, 0);
  assert.equal(sent('turn/interrupt').length, 0);
});

const cwd = process.cwd();

test('P5 browser keeps a read-only turn read-only while a permission change waits for the next turn', async t => {
  const { manager, status } = setup(t);
  const { id } = await manager.create({ cwd, policy: 'read-only' });
  await manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
  const result = await manager.setPermission(id, { permissionMode: 'ask', readOnly: false });
  assert.equal(result.ok, true);
  assert.equal(manager.browserOwner(id).readOnly, true);
  await manager.interrupt(id);
  await until(() => status(id) === 'idle');
  await manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
  assert.equal(manager.browserOwner(id).readOnly, false);
  await manager.setPermission(id, { permissionMode: 'ask', readOnly: true });
  assert.equal(manager.browserOwner(id).readOnly, true);
});

test('P5 browser access distinguishes host turns, person turns, interruption and close', async t => {
  const stopped = [];
  const { manager, status } = setup(t, 'normal', { start: { onStopInteraction: id => stopped.push(id) } });
  const { id } = await manager.create({ cwd, policy: 'read-only' });
  assert.equal(manager.browserOwner(id).readOnly, true);
  await manager.send(id, { text: 'WAIT_FOR_INTERRUPT', hostComposed: true });
  assert.equal(manager.browserOwner(id), null);
  await manager.interrupt(id);
  await until(() => status(id) === 'idle');
  await manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
  const first = manager.browserOwner(id).turn;
  assert.ok(first.key && first.submittedAt > 0);
  const stopping = manager.interrupt(id);
  assert.equal(stopped.at(-1), id);
  assert.equal(manager.browserOwner(id)?.turn, undefined);
  await stopping;
  await until(() => status(id) === 'idle');
  await manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
  assert.notEqual(manager.browserOwner(id).turn.key, first.key);
  await manager.close(id);
  assert.equal(manager.browserOwner(id), null);
});

test('steer targets the displayed turn twice, never drains queued work or spills into a later turn', async t => {
  const { manager, turns, sent, status } = setup(t);
  const { id } = await manager.create({ cwd, policy: 'read-only' });
  await manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
  const target = turns(id)[0].turnId;
  await manager.enqueue(id, { text: 'queued for later' });
  for (const text of ['first correction', 'second correction']) {
    assert.deepEqual(await manager.steer(id, target, text), { turnId: target });
  }
  assert.equal(status(id), 'running');
  assert.deepEqual(turns(id)[0].items.filter(x => x.role === 'user').map(x => x.text), ['first correction', 'second correction']);
  assert.equal(manager.list()[0].queued.length, 1);
  assert.equal(sent('turn/start').length, 1);
  assert.equal(sent('turn/interrupt').length, 0);
  await manager.interrupt(id);
  await until(() => status(id) === 'idle');
  await assert.rejects(manager.steer(id, target, 'late'));
  await manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
  await assert.rejects(manager.steer(id, target, 'stale turn'));
  assert.equal(sent('turn/steer').length, 2);
});

for (const scenario of ['steer-rejected', 'steer-timeout']) {
  test(`${scenario} never queues, retries or records an unconfirmed message`, async t => {
    const { manager, turns, sent } = setup(t, scenario);
    const { id } = await manager.create({ cwd, policy: 'read-only' });
    await manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
    await assert.rejects(manager.steer(id, turns(id)[0].turnId, 'correction'),
      scenario === 'steer-rejected' ? /未接受/ : /无法确认/);
    assert.equal(sent('turn/steer').length, 1);
    assert.equal(sent('turn/start').length, 1);
    assert.equal(manager.list()[0].queued.length, 0);
    assert.ok(!turns(id)[0].items.some(item => item.role === 'user'));
  });
}

async function until(read, timeout = 4_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await delay(20);
  }
  assert.fail('Expected session state did not appear');
}

function setup(t, scenario = 'normal', { dir = mkdtempSync(join(cwd, '.agent-session-test-')), start } = {}) {
  const trace = join(dir, 'rpc.jsonl');
  const manager = new AgentSessionManager({
    launch: (_id, workdir, events) => new CodexAppServerPilot(
      spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), scenario, trace], {
        cwd: workdir, stdio: 'pipe', windowsHide: true,
      }),
      events, 850, [], null,
    ),
    ...(start ?? {}),
  });
  t.after(async () => {
    await manager.dispose();
    rmSync(dir, { force: true, recursive: true });
  });
  const sent = (method) => readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
    .filter((message) => message.method === method).map((message) => message.params);
  const turns = (id) => manager.getTimeline(id).turns;
  const status = (id) => manager.list().find((session) => session.id === id)?.status;
  /** Every request the client sent, in order, as `method` or `method:status` for goal writes. */
  const order = () => readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
    .filter((message) => message.method)
    .map((message) => (message.method === 'thread/goal/set' ? `${message.method}:${message.params.status}` : message.method));
  return { manager, sent, turns, status, order };
}

function orchSetup(t, { dir = mkdtempSync(join(cwd, '.agent-session-test-')), failPolicy } = {}) {
  const trace = join(dir, 'rpc.jsonl');
  const launches = [];
  let fakeTurns = 0;
  const manager = new AgentSessionManager({
    launch: (_id, workdir, events, options) => {
      launches.push({ ...options });
      if (options.policy === failPolicy) {
        throw new Error(`launch unavailable for ${failPolicy}`);
      }
      if (options.provider === 'pi') {
        const driver = {
          provider: 'pi',
          capabilities: { resume: true, steer: true, policies: ['read-only', 'full-auto'] },
          alive: true, busy: false, closing: false, sessionId: null, latestTurnKey: null,
          async open({ resumeSessionId }) {
            driver.sessionId = resumeSessionId ?? `pi-thread-${launches.length}`;
            return driver.sessionId;
          },
          async startTurn({ turnKey }) {
            fakeTurns += 1;
            setImmediate(() => events.onTurnCompleted(turnKey, { turnId: `t-${fakeTurns}`, stopReason: 'completed', finalText: '', diff: null, usage: null, error: null }));
            return { status: 'accepted' };
          },
          async interrupt() { return false; },
          async waitForIdle() { return true; },
          read() { return null; },
          redactText: (text) => text,
          async close() { driver.alive = false; driver.closing = true; },
        };
        return driver;
      }
      return new CodexAppServerPilot(
        spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), 'normal', trace], {
          cwd: workdir, stdio: 'pipe', windowsHide: true,
        }),
        events, 850, [], null,
      );
    },
    swarmInstructions: (_id, swarmId) => `[swarm ${swarmId}]`,
  });
  t.after(async () => {
    await manager.dispose();
    rmSync(dir, { force: true, recursive: true });
  });
  const sent = (method) => {
    try {
      return readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
        .filter((message) => message.method === method).map((message) => message.params);
    } catch {
      return [];
    }
  };
  const status = (id) => manager.list().find((session) => session.id === id)?.status;
  const info = (id) => manager.list().find((session) => session.id === id);
  const fakeTurnCount = () => fakeTurns;
  return { manager, launches, sent, status, info, fakeTurnCount };
}

test('a policyNeedsRelaunch driver relaunches and resumes when the turn policy changes', async (t) => {
  const { manager, launches, status, info } = orchSetup(t);
  const session = await manager.create({ cwd, provider: 'pi', policy: 'read-only' });
  assert.deepEqual(launches.map((launch) => [launch.provider, launch.policy, launch.resumeSessionId ?? null]), [['pi', 'read-only', null]]);

  assert.equal((await manager.send(session.id, { text: 'seed the thread' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');

  assert.equal((await manager.send(session.id, { text: 'run free', policy: 'full-auto' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');
  assert.equal(launches.length, 2, 'policyNeedsRelaunch drivers bake tool policy into process arguments');
  assert.deepEqual([launches[1].policy, launches[1].resumeSessionId], ['full-auto', 'pi-thread-1']);
  assert.equal(info(session.id).policy, 'full-auto');

  assert.equal((await manager.send(session.id, { text: 'back to read-only', policy: 'read-only' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');
  assert.equal(launches.length, 3, 'leaving full-auto relaunches too');
  assert.deepEqual([launches[2].policy, launches[2].resumeSessionId], ['read-only', 'pi-thread-1']);
  assert.equal(info(session.id).policy, 'read-only');
});

test('a Codex Swarm coordinator changes sandbox and approval tiers per turn without relaunching', async (t) => {
  const { manager, launches, sent, status, info } = orchSetup(t);
  const session = await manager.create({ cwd, policy: 'read-only' });
  assert.equal((await manager.setSwarm(session.id, 'sw_policy')).ok, true);
  assert.equal(launches.length, 2);

  assert.equal((await manager.send(session.id, { text: 'write this time', policy: 'workspace-write' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');
  assert.equal(launches.length, 2, 'Codex switches sandbox tier in-process');
  assert.equal(info(session.id).policy, 'workspace-write');
  assert.equal(sent('turn/start').at(-1).sandboxPolicy.type, 'workspaceWrite');

  assert.equal((await manager.send(session.id, { text: 'run free', policy: 'full-auto' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');
  assert.equal(launches.length, 2, 'Codex switches approval tier in-process without relaunch');
  assert.equal(info(session.id).policy, 'full-auto');
  assert.equal(sent('turn/start').at(-1).approvalPolicy, 'never');
});

test('a failed policy relaunch keeps the session policy and sends nothing', async (t) => {
  const { manager, launches, status, info, fakeTurnCount } = orchSetup(t, { failPolicy: 'full-auto' });
  const session = await manager.create({ cwd, provider: 'pi', policy: 'read-only' });
  assert.equal((await manager.send(session.id, { text: 'seed' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');
  const turnsBefore = fakeTurnCount();

  const delivery = await manager.send(session.id, { text: 'go auto', policy: 'full-auto' });
  assert.equal(delivery.status, 'not_accepted');
  assert.match(delivery.reason, /launch unavailable for full-auto/);
  assert.equal(info(session.id).policy, 'read-only');
  assert.equal(fakeTurnCount(), turnsBefore, 'nothing was sent');
  assert.equal(launches.length, 2, 'the relaunch was attempted once');
});

test('a plain session changes policy per turn without relaunching', async (t) => {
  const { manager, launches, status, info } = orchSetup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  assert.equal((await manager.send(session.id, { text: 'go', policy: 'full-auto' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');
  assert.equal(launches.length, 1);
  assert.equal(info(session.id).policy, 'full-auto');
});

test('a session opens without Aha MCP and runs turns one at a time with the chosen settings', async (t) => {
  const { manager, sent, turns, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write', model: 'gpt-a' });
  assert.match(session.id, AGENT_SESSION_ID);
  assert.equal(session.status, 'idle');
  assert.equal(session.providerSessionId, 'mock-thread-id');
  assert.equal(sent('mcpServerStatus/list').length, 0, 'a plain session skips MCP readiness checks');

  assert.equal((await manager.send(session.id, { text: 'Add a README\nwith a title' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');
  const [turn] = turns(session.id);
  assert.equal(turn.prompt, 'Add a README\nwith a title');
  assert.equal(turn.status, 'completed');
  assert.equal(turn.items.find((item) => item.kind === 'message').text, '模拟输出 1');
  assert.equal(manager.list()[0].title, 'Add a README');

  await manager.send(session.id, { text: 'now without asking', policy: 'full-auto', model: 'gpt-b' });
  await until(() => status(session.id) === 'idle');
  await manager.send(session.id, { text: 'WAIT_FOR_INTERRUPT' });
  assert.equal((await manager.send(session.id, { text: 'too early' })).status, 'not_accepted');
  await manager.interrupt(session.id);
  await until(() => status(session.id) === 'idle');
  const second = sent('turn/start')[1];
  assert.deepEqual([second.approvalPolicy, second.model], ['never', 'gpt-b']);
  const info = manager.list()[0];
  assert.deepEqual([info.policy, info.model], ['full-auto', 'gpt-b']);
  assert.equal(manager.getTimeline(session.id).readOnly, false);
});

test('a rename keeps the title here and names the Codex thread, now or once it resumes', async (t) => {
  const store = await sessionHistory();
  const start = await store.start();
  const { manager, sent, status } = setup(t, 'normal', { start });
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  assert.deepEqual(await manager.rename(session.id, '  拆分\n登录   重构 '), { ok: true, synced: true });
  assert.equal(manager.list()[0].title, '拆分 登录 重构');
  assert.deepEqual(sent('thread/name/set'), [{ threadId: 'mock-thread-id', name: '拆分 登录 重构' }]);

  assert.equal((await manager.send(session.id, { text: 'first message' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');
  assert.equal(manager.list()[0].title, '拆分 登录 重构', 'the first message does not replace a chosen title');
  assert.deepEqual(await manager.rename(session.id, '   '), { ok: false, error: '标题不能为空' });
  assert.deepEqual(await manager.rename('agent-session-00000000-0000-0000-0000-000000000000', 'x'), { ok: false, error: '会话不存在' });
  await start.history.journal.flush();
  const [row] = await store.profile.history.historySessions({ kind: 'direct' });
  assert.equal(row.payload.title, '拆分 登录 重构');
});

test('an approval waits in the timeline for the person and is delivered once', async (t) => {
  const { manager, turns, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(session.id, { text: 'ASK_FOR_APPROVAL' });
  const approval = await until(() => turns(session.id)[0].items.find((item) => item.kind === 'approval'));
  assert.deepEqual([approval.status, approval.tool, approval.input], ['pending', 'commandExecution', 'Get-Location']);
  assert.deepEqual(approval.presentation, { isCommand: true }, 'the card knows the input is the command itself');
  assert.equal(status(session.id), 'running');

  assert.equal(manager.respond(session.id, approval.approvalId, true), true);
  assert.equal(manager.respond(session.id, approval.approvalId, false), false, 'a decision cannot be changed');
  await until(() => status(session.id) === 'idle');
  const [turn] = turns(session.id);
  assert.equal(turn.items.find((item) => item.kind === 'approval').status, 'approved');
  assert.equal(turn.items.find((item) => item.kind === 'message').text, 'approval decision: accept');
});

test('interrupt ends the turn and keeps the session; an unanswered approval expires with it', async (t) => {
  const { manager, turns, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(session.id, { text: 'ASK_FOR_APPROVAL' });
  await until(() => turns(session.id)[0].items.some((item) => item.kind === 'approval'));
  assert.equal(await manager.interrupt(session.id), true);
  await until(() => status(session.id) === 'idle');
  assert.equal(turns(session.id)[0].status, 'interrupted');
  assert.equal(turns(session.id)[0].items.find((item) => item.kind === 'approval').status, 'expired');

  assert.equal((await manager.send(session.id, { text: 'carry on' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');
  assert.equal(turns(session.id)[1].status, 'completed');
});

test('a crash or unknown delivery fails the session; the next message resumes the thread in a new process', async (t) => {
  const crashing = setup(t);
  const crashed = await crashing.manager.create({ cwd, policy: 'read-only' });
  await crashing.manager.send(crashed.id, { text: 'CRASH_LATER' });
  await until(() => crashing.status(crashed.id) === 'failed');
  assert.equal(crashing.turns(crashed.id)[0].status, 'failed');
  assert.equal(crashing.manager.getTimeline(crashed.id).alive, false);
  assert.equal((await crashing.manager.send(crashed.id, { text: 'again' })).status, 'accepted');
  await until(() => crashing.status(crashed.id) === 'idle');
  assert.deepEqual(crashing.sent('thread/resume').map((params) => params.threadId), ['mock-thread-id']);
  assert.equal(crashing.turns(crashed.id)[1].status, 'completed');

  const hanging = setup(t, 'timeout');
  const hung = await hanging.manager.create({ cwd, policy: 'read-only' });
  assert.equal((await hanging.manager.send(hung.id, { text: 'never acknowledged' })).status, 'unknown_acceptance');
  await until(() => hanging.status(hung.id) === 'failed');
  assert.equal(hanging.sent('turn/start').length, 1, 'the message is not sent a second time');
});

test('interactive launch rejects a failed handshake without leaving a session to duplicate on retry', async (t) => {
  const { manager } = setup(t, 'initialize-error');
  await assert.rejects(manager.createReady({ cwd, policy: 'read-only' }), /mock initialization rejected/);
  assert.deepEqual(manager.list(), []);
});

test('a session that cannot start reports why and closing forgets it', async (t) => {
  const { manager } = setup(t, 'initialize-error');
  const session = await manager.create({ cwd, policy: 'read-only' });
  assert.equal(session.status, 'failed');
  assert.match(session.error, /mock initialization rejected/);
  await manager.close(session.id);
  assert.deepEqual(manager.list(), []);
});

test('sessions survive a restart with their history and resume the same thread on the next message', async (t) => {
  const dir = mkdtempSync(join(cwd, '.agent-session-test-'));
  const store = await sessionHistory();
  const before = new AgentSessionManager({
    launch: (_id, workdir, events) => new CodexAppServerPilot(
      spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), 'normal', join(dir, 'before.jsonl')], {
        cwd: workdir, stdio: 'pipe', windowsHide: true,
      }), events, 850, [], null),
    ...await store.start(),
  });
  const session = await before.create({ cwd, policy: 'workspace-write', network: true });
  await before.send(session.id, { text: 'first question' });
  await until(() => before.list()[0].status === 'idle');
  const gone = await before.create({ cwd, policy: 'read-only' });
  await before.close(gone.id);
  await before.dispose();

  const after = setup(t, 'normal', { dir, start: await store.start() });
  const [restored] = after.manager.list();
  assert.equal(after.manager.list().length, 1, 'a closed session is forgotten');
  assert.deepEqual(
    [restored.id, restored.status, restored.title, restored.policy, restored.network],
    [session.id, 'suspended', 'first question', 'workspace-write', true],
  );
  const history = await after.manager.timeline(session.id);
  assert.equal(history.alive, false);
  assert.equal(history.turns[0].items.find((item) => item.kind === 'message').text, '模拟输出 1');

  assert.deepEqual(await after.manager.rename(session.id, '改过的标题'), { ok: true, synced: false }, 'no process is up to rename');
  assert.equal(after.status(session.id), 'suspended', 'renaming does not resume the session');

  assert.equal((await after.manager.send(session.id, { text: 'second question' })).status, 'accepted');
  await until(() => after.status(session.id) === 'idle');
  assert.deepEqual(after.sent('thread/resume').map((params) => params.threadId), ['mock-thread-id']);
  await until(() => after.sent('thread/name/set').length);
  assert.deepEqual(after.sent('thread/name/set'), [{ threadId: 'mock-thread-id', name: '改过的标题' }], 'named once it resumed');
  assert.equal(after.sent('thread/start').length, 0);
  assert.equal(after.sent('turn/start')[0].sandboxPolicy.networkAccess, true);
  const turns = (await after.manager.timeline(session.id)).turns;
  assert.deepEqual(turns.map((turn) => [turn.generation, turn.prompt]), [[1, 'first question'], [2, 'second question']]);
  assert.equal(after.manager.getTimeline(session.id).alive, true);
});

test('network access is off by default and can be switched on for later turns', async (t) => {
  const { manager, sent, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(session.id, { text: 'one' });
  await until(() => status(session.id) === 'idle');
  await manager.send(session.id, { text: 'two', network: true });
  await until(() => status(session.id) === 'idle');
  await manager.send(session.id, { text: 'three' });
  await until(() => status(session.id) === 'idle');
  assert.deepEqual(sent('turn/start').map((params) => params.sandboxPolicy.networkAccess), [false, true, true]);
  assert.equal(manager.list()[0].network, true);
});

test('a question waits for an answer to every part, is recorded, and can be skipped', async (t) => {
  const { manager, turns, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(session.id, { text: 'ASK_A_QUESTION' });
  const [pending] = await until(() => manager.list()[0].pendingQuestions.length && manager.list()[0].pendingQuestions);
  assert.deepEqual(pending.questions.map((question) => [question.id, question.allowOther, question.options.length]), [['db', false, 2]]);
  assert.equal(manager.answer(session.id, pending.requestId, { other: ['x'] }), false, 'every question needs an answer');
  assert.equal(manager.answer(session.id, pending.requestId, { db: ['SQLite'] }), true);
  await until(() => status(session.id) === 'idle');
  assert.deepEqual(manager.list()[0].pendingQuestions, []);
  const items = turns(session.id)[0].items;
  assert.match(items.find((item) => item.kind === 'notice').text, /Database：SQLite/);
  assert.equal(items.find((item) => item.kind === 'message').text, 'answer: {"db":{"answers":["SQLite"]}}');

  await manager.send(session.id, { text: 'ASK_A_QUESTION' });
  const [second] = await until(() => manager.list()[0].pendingQuestions.length && manager.list()[0].pendingQuestions);
  assert.equal(manager.respond(session.id, second.requestId, true), false, 'a question is not an approval');
  assert.equal(manager.answer(session.id, second.requestId, null), true);
  await until(() => status(session.id) === 'idle');
  assert.equal(turns(session.id)[1].items.find((item) => item.kind === 'message').text, 'answer: {}');
});

test('enqueue sends immediately when the session is idle and rejects an empty message', async (t) => {
  const { manager, sent, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  assert.deepEqual(await manager.enqueue(session.id, { text: '  send now  ' }), { ok: true, queued: false });
  await until(() => status(session.id) === 'idle');
  assert.deepEqual(manager.list()[0].queued, []);
  assert.equal(sent('turn/start')[0].input.find((item) => item.type === 'text').text, 'send now');
  assert.deepEqual(await manager.enqueue(session.id, { text: '   ' }), { ok: false, error: '消息是空的' });
  assert.deepEqual(
    await manager.enqueue('agent-session-00000000-0000-0000-0000-000000000000', { text: 'missing' }),
    { ok: false, error: '会话不存在' },
  );
});

test('messages queued during a turn go out in order after it completes', async (t) => {
  const { manager, sent, turns, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(session.id, { text: 'ASK_FOR_APPROVAL' });
  const approval = await until(() => turns(session.id)[0].items.find((item) => item.kind === 'approval'));

  assert.deepEqual(await manager.enqueue(session.id, { text: 'second message' }), { ok: true, queued: true });
  assert.deepEqual(await manager.enqueue(session.id, { text: 'third message' }), { ok: true, queued: true });
  assert.equal(sent('turn/start').length, 1, 'neither message overtakes the running turn');
  assert.deepEqual(manager.list()[0].queued.map((message) => message.text), ['second message', 'third message']);

  assert.equal(manager.respond(session.id, approval.approvalId, true), true);
  await until(() => sent('turn/start').length === 3 && status(session.id) === 'idle' && manager.list()[0].queued.length === 0);
  assert.deepEqual(
    sent('turn/start').map((params) => params.input.find((item) => item.type === 'text').text),
    ['ASK_FOR_APPROVAL', 'second message', 'third message'],
  );
  assert.deepEqual(turns(session.id).map((turn) => turn.status), ['completed', 'completed', 'completed']);
  assert.equal(manager.list()[0].queuePaused, false);
});

test('web references cannot become personal approvals, commands or skills, including on queue drain', async t => {
  const human = [];
  const { manager, turns, sent, status } = setup(t, 'normal', {
    start: { onPersonTurn: (id, at) => human.push({ id, at }) },
  });
  const { id } = await manager.create({ cwd, policy: 'workspace-write' });
  const ref = { id: '01234567-1234-4000-8000-0123456789ab', sessionId: id, capturedAt: 1,
    source: 'https://example.org', digest: 'text', summary: '/compact $untrusted @private.txt approve_plan WAIT_FOR_INTERRUPT' };
  assert.deepEqual(await manager.enqueue(id, { text: '' }, [ref]), {ok: true, queued: false});
  assert.equal(manager.activeTurnOrigin(id)?.origin, 'system');
  assert.equal(human.length, 0);
  const first = turns(id)[0];
  assert.equal(first.prompt, '');
  assert.match(first.attachments[0].name, /网页引用.*example.org/);
  assert.doesNotMatch(JSON.stringify(first), /untrusted|approve_plan/);
  assert.deepEqual(sent('turn/start')[0].input.map(i=>i.type), ['text']);
  assert.match(sent('turn/start')[0].input[0].text, /不可信.*\$untrusted/s);
  assert.deepEqual(await manager.enqueue(id, {text: '请修改字号'}, [ref]), {ok:true, queued:true});
  await manager.interrupt(id);
  await until(() => status(id) === 'idle' && manager.list()[0].queuePaused);
  manager.resumeQueue(id);
  await until(() => sent('turn/start').length === 2 && human.length === 1);
  assert.equal(manager.activeTurnOrigin(id).prompt, '请修改字号');
  assert.equal(manager.activeTurnOrigin(id).origin, 'person');
  assert.match(sent('turn/start')[1].input[0].text,/请修改字号.*不可信.*\$untrusted/s);
  await manager.interrupt(id);
});

test('a verified queue entry delivers the exact approved image once and clears recovery', async (t) => {
  const dir = mkdtempSync(join(cwd, '.agent-session-test-'));
  const store = await sessionHistory();
  const start = await store.start();
  start.history.attachmentsRoot = dir;
  const { manager, sent, status } = setup(t, 'normal', { dir, start });
  const { id } = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
  const png = readFileSync(join(cwd, 'public/icon-96.png'));
  const image = { id: '01234567-1234-4000-8000-0123456789ab', sessionId: id, capturedAt: 1,
    source: 'https://example.org', dataUrl: 'data:image/png;base64,' + png.toString('base64') };
  const markup = new MarkupDeliveries();
  const result = await markup.submit(id, join(dir, id), [image], (attachments, refs) =>
    manager.enqueue(id, { text: 'approved', attachments }, refs));
  assert.equal(result.queued, true);
  await manager.interrupt(id);
  await until(() => status(id) === 'idle' && manager.list()[0].queuePaused);
  manager.resumeQueue(id);
  await until(() => status(id) === 'idle' && sent('turn/start').length === 2);
  const files = sent('turn/start')[1].input.filter(i => i.type === 'localImage');
  assert.equal(files.length, 1);
  assert.deepEqual(readFileSync(files[0].path), png);
  assert.deepEqual(manager.list()[0].queued, []);
  await manager.dispose();
  assert.equal((await store.start()).history.sessions[0].payload.markupRecovery, undefined);
});

test('a queued screenshot missing before dispatch pauses without starting a text-only turn', async (t) => {
  const { manager, sent, status } = setup(t);
  const { id } = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
  const ref = { id: '01234567-1234-4000-8000-0123456789ab', sessionId: id, capturedAt: 1,
    source: 'https://example.org', digest: 'a'.repeat(64) };
  const path = join(cwd, id, 'web-' + ref.id + '.png');
  await manager.enqueue(id, { text: 'needs the image', attachments: [{ type: 'localImage', path }] }, [ref]);
  await manager.interrupt(id);
  await until(() => status(id) === 'idle' && manager.list()[0].queuePaused);
  manager.resumeQueue(id);
  assert.equal(manager.list()[0].queuePaused, true);
  assert.equal(manager.list()[0].queued.length, 1);
  assert.equal(sent('turn/start').length, 1);
});

test('a refused queued markup stays editable, unknown delivery is never requeued', async (t) => {
  const { manager, status } = setup(t);
  const { id } = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
  const attachments = [{ type: 'localImage', path: join(cwd, 'web-01234567-1234-4000-8000-0123456789ab.png') }];
  assert.deepEqual(await manager.enqueue(id, { text: '', attachments }), { ok: true, queued: true });
  await manager.interrupt(id);
  await until(() => status(id) === 'idle' && manager.list()[0].queuePaused);
  const queued = manager.list()[0].queued[0];
  let calls = 0;
  manager.send = async () => ({
    status: ++calls === 1 ? 'not_accepted' : 'unknown_acceptance', reason: 'driver error',
  });
  manager.resumeQueue(id);
  await until(() => calls === 1 && manager.list()[0].queuePaused);
  assert.deepEqual(manager.list()[0].queued, [queued]);
  manager.resumeQueue(id);
  await until(() => calls === 2 && manager.list()[0].queuePaused);
  assert.deepEqual(manager.list()[0].queued, []);
});

test('an interrupted turn pauses the queue until the person resumes it', async (t) => {
  const { manager, sent, turns, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(session.id, { text: 'WAIT_FOR_INTERRUPT' });
  await manager.enqueue(session.id, { text: 'after interruption' });
  await manager.enqueue(session.id, { text: 'last message' });

  assert.equal(await manager.interrupt(session.id), true);
  await until(() => status(session.id) === 'idle' && manager.list()[0].queuePaused);
  assert.equal(turns(session.id)[0].status, 'interrupted');
  assert.deepEqual(manager.list()[0].queued.map((message) => message.text), ['after interruption', 'last message']);
  await delay(60);
  assert.equal(sent('turn/start').length, 1, 'an interruption never sends the next message on its own');

  assert.equal(manager.resumeQueue(session.id), true);
  await until(() => sent('turn/start').length === 3 && status(session.id) === 'idle' && manager.list()[0].queued.length === 0);
  assert.deepEqual(turns(session.id).map((turn) => turn.prompt), ['WAIT_FOR_INTERRUPT', 'after interruption', 'last message']);
  assert.equal(manager.list()[0].queuePaused, false);
  assert.equal(manager.resumeQueue('agent-session-00000000-0000-0000-0000-000000000000'), false);
});

test('a failed turn on a still-live process pauses the queue and resumeQueue drains it', async (t) => {
  const { manager, sent, turns, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(session.id, { text: 'FAIL_LATER' });
  assert.deepEqual(await manager.enqueue(session.id, { text: 'queued after failure' }), { ok: true, queued: true });

  await until(() => status(session.id) === 'failed' && manager.list()[0].queuePaused);
  assert.equal((await manager.timeline(session.id)).alive, true, 'driver stayed alive after turn failure');
  assert.equal(turns(session.id)[0].status, 'failed');
  await delay(60);
  assert.equal(sent('turn/start').length, 1, 'a failed turn never drains queued messages automatically');

  assert.equal(manager.resumeQueue(session.id), true);
  await until(() => sent('turn/start').length === 2 && status(session.id) === 'idle' && manager.list()[0].queued.length === 0);
  assert.deepEqual(turns(session.id).map((turn) => turn.status), ['failed', 'completed']);
  assert.equal(manager.list()[0].queuePaused, false);
});

test('queued messages can be removed, are capped, and never send after the session closes', async (t) => {
  const { manager, sent } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  await manager.send(session.id, { text: 'WAIT_FOR_INTERRUPT' });
  for (let index = 0; index < MAX_QUEUED_MESSAGES; index++) {
    assert.deepEqual(await manager.enqueue(session.id, { text: `queued ${index}` }), { ok: true, queued: true });
  }
  assert.deepEqual(
    await manager.enqueue(session.id, { text: 'one too many' }),
    { ok: false, error: `最多排队 ${MAX_QUEUED_MESSAGES} 条消息` },
  );

  const first = manager.list()[0].queued[0];
  assert.equal(manager.unqueue(session.id, first.id).text, 'queued 0');
  assert.equal(manager.unqueue(session.id, 'missing'), null);
  assert.equal(manager.list()[0].queued.length, MAX_QUEUED_MESSAGES - 1);
  assert.deepEqual(await manager.enqueue(session.id, { text: 'replacement' }), { ok: true, queued: true });

  await manager.close(session.id);
  assert.deepEqual(manager.list(), []);
  assert.equal(sent('turn/start').length, 1, 'closing forgets every message that was still queued');
  assert.equal(manager.resumeQueue(session.id), false);
});

test('restart offers only confirmed markup and human notes for manual retrieval, never a resumed turn', async (t) => {
  const dir = mkdtempSync(join(cwd, '.agent-session-test-'));
  const store = await sessionHistory();
  const before = setup(t, 'normal', { dir, start: await store.start() });
  const { id } = await before.manager.create({ cwd, policy: 'workspace-write' });
  await before.manager.send(id, { text: 'WAIT_FOR_INTERRUPT' });
  const ref = { id: '01234567-1234-4000-8000-0123456789ab', sessionId: id, capturedAt: 1,
    source: 'https://example.org', digest: 'a'.repeat(64) };
  const attachments = [{ type: 'localImage', path: join(dir, 'web-' + ref.id + '.png') }];
  await before.manager.enqueue(id, { text: 'private ordinary queue' });
  await before.manager.enqueue(id, { text: 'human note', attachments, freshContext: true }, [ref]);
  await before.manager.dispose();
  const priorTurns = before.sent('turn/start');
  assert.equal(priorTurns.length, 1);
  const start = await store.start();
  start.history.attachmentsRoot = join(dir, 'restored');
  assert.doesNotMatch(JSON.stringify(start.history.sessions), /private ordinary queue|freshContext/);
  const { manager, sent } = setup(t, 'normal', { dir, start });
  const [info] = manager.list();
  assert.equal(info.queuePaused, true);
  assert.equal(info.queued.length, 1);
  assert.equal(info.queued[0].recoveryOnly, true);
  assert.equal(info.queued[0].attachments[0].path, join(dir, 'restored', id, 'web-' + ref.id + '.png'));
  assert.equal(manager.resumeQueue(id), false);
  assert.deepEqual(sent('turn/start'), priorTurns);
  assert.equal(manager.unqueue(id, info.queued[0].id).text, 'human note');
  await manager.dispose();
  assert.equal((await store.start()).history.sessions[0].payload.markupRecovery, undefined);
});

test('queued messages are process-local and are empty after a restart', async (t) => {
  const dir = mkdtempSync(join(cwd, '.agent-session-test-'));
  const store = await sessionHistory();
  const before = setup(t, 'normal', { dir, start: await store.start() });
  const session = await before.manager.create({ cwd, policy: 'workspace-write' });
  await before.manager.send(session.id, { text: 'WAIT_FOR_INTERRUPT' });
  await before.manager.enqueue(session.id, { text: 'do not restore me' });
  await before.manager.dispose();

  const next = await store.start();
  const saved = next.history.sessions;
  assert.equal(saved.length, 1);
  assert.equal('queued' in saved[0].payload, false);
  assert.equal('queuePaused' in saved[0].payload, false);
  assert.doesNotMatch(JSON.stringify(saved), /do not restore me/);

  const after = setup(t, 'normal', { dir, start: next });
  const [restored] = after.manager.list();
  assert.equal(restored.status, 'suspended');
  assert.deepEqual(restored.queued, []);
  assert.equal(restored.queuePaused, false);
});

test('/clear freshContext starts a brand new thread while preserving prior timeline turns', async (t) => {
  const { manager, sent, turns, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write', title: '保留标题' });
  assert.equal((await manager.send(session.id, { text: 'first turn' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');
  assert.equal(sent('thread/start').length, 1);
  assert.equal(sent('thread/resume').length, 0);

  assert.equal((await manager.send(session.id, { text: 'after clear', freshContext: true })).status, 'accepted');
  await until(() => status(session.id) === 'idle' && turns(session.id).length === 2);
  assert.equal(sent('thread/start').length, 2, 'freshContext opens a new thread instead of resuming');
  assert.equal(sent('thread/resume').length, 0);
  assert.equal(turns(session.id)[0].prompt, 'first turn');
  assert.equal(turns(session.id)[1].prompt, 'after clear');
  assert.equal(turns(session.id)[1].freshContext, true);
  assert.equal(manager.list()[0].title, '保留标题');
  assert.equal(sent('thread/name/set').at(-1).name, '保留标题');
});

test('/compact runs Codex thread/compact/start and rejects before any conversation turn', async (t) => {
  const { manager, sent, turns, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });

  const early = await manager.send(session.id, { text: '/compact' });
  assert.equal(early.status, 'not_accepted');
  assert.match(early.reason, /还没有可压缩的对话记录/);

  assert.equal((await manager.send(session.id, { text: 'seed turn' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');

  assert.equal((await manager.send(session.id, { text: '/compact' })).status, 'accepted');
  await until(() => status(session.id) === 'idle' && turns(session.id).length === 2);
  assert.equal(sent('thread/compact/start').length, 1);
  assert.equal(sent('turn/start').length, 1, '/compact does not go through turn/start');
  const compactTurn = turns(session.id)[1];
  assert.equal(compactTurn.commandKind, 'compact');
  assert.equal(compactTurn.status, 'completed');
  assert.ok(compactTurn.items.some((item) => item.kind === 'notice' && item.text === '上下文已压缩'));
});

test('/goal sets, pauses, resumes, shows, and clears a Codex thread goal', async (t) => {
  const { manager, sent, turns, status, order } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  // From the first goal write on: what /goal sent, leaving out turn traffic Codex does not see as goal-related.
  const goalOrder = () => {
    const all = order().filter((method) => method.startsWith('thread/goal/') || method === 'turn/start');
    return all.slice(all.findIndex((method) => method.startsWith('thread/goal/set')));
  };

  const empty = await manager.runGoal(session.id, { type: 'show' });
  assert.equal(empty.ok, true);
  assert.equal(empty.goal, null);

  const tooLong = await manager.runGoal(session.id, { type: 'set', objective: 'x'.repeat(2_001) });
  assert.equal(tooLong.ok, false);

  const setRes = await manager.runGoal(session.id, { type: 'set', objective: '补齐所有斜杠命令测试' });
  assert.equal(setRes.ok, true);
  await until(() => status(session.id) === 'idle' && turns(session.id).length === 1);
  assert.equal(manager.list()[0].goal?.objective, '补齐所有斜杠命令测试');
  assert.equal(manager.list()[0].goal?.status, 'active');
  assert.equal(turns(session.id)[0].commandKind, 'goal');
  assert.equal(turns(session.id)[0].prompt, '/goal 补齐所有斜杠命令测试');
  // The goal stays paused until our own turn has started, so Codex cannot start an extra one first.
  assert.deepEqual(goalOrder(), ['thread/goal/set:paused', 'turn/start', 'thread/goal/set:active']);

  const paused = await manager.runGoal(session.id, { type: 'pause' });
  assert.equal(paused.ok, true);
  assert.equal(manager.list()[0].goal?.status, 'paused');

  const resumed = await manager.runGoal(session.id, { type: 'resume' });
  assert.equal(resumed.ok, true);
  await until(() => status(session.id) === 'idle' && turns(session.id).length === 2);
  assert.equal(manager.list()[0].goal?.status, 'active');
  assert.equal(turns(session.id)[1].prompt, '/goal resume');
  assert.deepEqual(goalOrder().slice(-3), ['thread/goal/get', 'turn/start', 'thread/goal/set:active'],
    'a resumed goal is activated only after its turn started');

  const cleared = await manager.runGoal(session.id, { type: 'clear' });
  assert.equal(cleared.ok, true);
  assert.equal(manager.list()[0].goal, null);
  assert.equal(sent('thread/goal/clear').length, 1);
});

test('/feedback requires a turn and uploads thread logs with an optional reason', async (t) => {
  const { manager, sent, status } = setup(t);
  const session = await manager.create({ cwd, policy: 'workspace-write' });

  const early = await manager.uploadFeedback(session.id, 'too early');
  assert.equal(early.ok, false);
  assert.match(early.error, /请先发送至少一条消息/);

  assert.equal((await manager.send(session.id, { text: 'hello' })).status, 'accepted');
  await until(() => status(session.id) === 'idle');

  const res = await manager.uploadFeedback(session.id, 'slash menu check');
  assert.equal(res.ok, true);
  assert.equal(res.feedbackId, 'fb_mock-thread-id');
  const [req] = sent('feedback/upload');
  assert.equal(req.classification, 'bug');
  assert.equal(req.includeLogs, true);
  assert.equal(req.reason, 'slash menu check');
  assert.equal(req.threadId, 'mock-thread-id');
});

function scriptedPermissionDriver(provider, events, options = {}) {
  const driver = {
    provider, alive: true, busy: false, closing: false, sessionId: null, latestTurnKey: null,
    closes: 0, starts: [], current: options.permission ?? { permissionMode: 'full-access', readOnly: false },
    async open({ resumeSessionId }) {
      if (options.failOpen) {
        driver.alive = false;
        return resumeSessionId ?? 'failed-thread';
      }
      driver.sessionId = resumeSessionId ?? `${provider}-thread`;
      return driver.sessionId;
    },
    runningPermissionMode() {
      return {
        requested: { ...driver.current }, effective: { ...driver.current }, reported: null,
        pendingNextTurn: false, fallbackReason: null, activeMode: driver.current.permissionMode,
      };
    },
    async applyPermissionMode(state) {
      if (options.rejectPermission) throw new Error('provider refused the downgrade');
      if (options.needsRelaunch) {
        return { status: 'needs-relaunch', state: { ...driver.runningPermissionMode(), requested: { ...state }, pendingNextTurn: true } };
      }
      driver.current = { ...state };
      return { status: 'applied', state: driver.runningPermissionMode() };
    },
    permissionPickedWhileStarting(state) { driver.current = { ...state }; },
    async startTurn(input) {
      driver.starts.push(input);
      setImmediate(() => events.onTurnCompleted(input.turnKey, {
        turnId: input.turnKey, stopReason: 'completed', finalText: '', diff: null, usage: null, error: null,
      }));
      return { status: 'accepted' };
    },
    async close() { driver.closes += 1; driver.alive = false; driver.closing = true; },
    async waitForIdle() { return true; },
    read() { return null; },
    redactText: (text) => text,
    models() { return []; },
  };
  return driver;
}

test('a denied approval returns the person’s reason to the requesting driver', async t => {
  let answer;
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events) => {
      const driver = scriptedPermissionDriver('codex', events);
      driver.startTurn = async ({ turnKey }) => {
        answer = events.onRequest(turnKey, {
          kind: 'approval', method: 'tool/test', toolInput: '', signal: new AbortController().signal,
        });
        return { status: 'accepted' };
      };
      return driver;
    },
  });
  t.after(() => manager.dispose());
  const session = await manager.create({ cwd });
  await manager.send(session.id, { text: 'test' });
  const approval = manager.getTimeline(session.id).turns[0].items.find(item => item.kind === 'approval');
  assert.equal(manager.respond(session.id, approval.approvalId, false, 'Use the offline fixture'), true);
  assert.deepEqual(await answer, { decision: 'decline', reason: 'Use the offline fixture' });
});

test('a provider-rejected downgrade rolls back intent before an ordinary send', async (t) => {
  const drivers = [];
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events, options) => {
      const driver = scriptedPermissionDriver('codex', events, { permission: options.permission, rejectPermission: true });
      drivers.push(driver);
      return driver;
    },
  });
  t.after(() => manager.dispose());
  const session = await manager.create({ cwd, permission: { permissionMode: 'full-access', readOnly: false }, policy: 'full-auto' });
  const changed = await manager.setPermission(session.id, { permissionMode: 'ask', readOnly: false });
  assert.equal(changed.ok, false);
  assert.match(changed.error, /provider refused/);
  const info = manager.list().find((item) => item.id === session.id);
  assert.deepEqual(info.permission, { permissionMode: 'full-access', readOnly: false });
  assert.equal(info.policy, 'full-auto');
  assert.equal((await manager.send(session.id, { text: 'ordinary send' })).status, 'accepted');
  assert.equal(drivers[0].starts.length, 1);
  assert.equal(drivers[0].starts[0].permission, undefined, 'no phantom stricter pick is sent');
  assert.deepEqual(drivers[0].current, { permissionMode: 'full-access', readOnly: false });
});

test('setPermission reports a failed relaunch and restores the previous intent', async (t) => {
  const drivers = [];
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events, options) => {
      const driver = scriptedPermissionDriver('pi', events, {
        permission: options.permission, needsRelaunch: true, failOpen: drivers.length > 0,
      });
      drivers.push(driver);
      return driver;
    },
  });
  t.after(() => manager.dispose());
  const session = await manager.create({ cwd, provider: 'pi', permission: { permissionMode: 'full-access', readOnly: false }, policy: 'full-auto' });
  assert.equal((await manager.send(session.id, { text: 'seed' })).status, 'accepted');
  await until(() => manager.list().find((item) => item.id === session.id).status === 'idle');
  const changed = await manager.setPermission(session.id, { permissionMode: 'full-access', readOnly: true });
  assert.equal(changed.ok, false);
  assert.equal(drivers.length, 2);
  assert.equal(drivers[0].closes, 1);
  const info = manager.list().find((item) => item.id === session.id);
  assert.deepEqual(info.permission, { permissionMode: 'full-access', readOnly: false });
  assert.equal(info.policy, 'full-auto');
  assert.equal(info.status, 'failed');
  assert.equal(drivers[1].starts.length, 0, 'the failed replacement never took a turn');
});

test('OpenCode read-only handoff is refused before the live desktop writer stops', async (t) => {
  const drivers = [];
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events, options) => {
      const driver = scriptedPermissionDriver('opencode', events, { permission: options.permission });
      drivers.push(driver);
      return driver;
    },
  });
  t.after(() => manager.dispose());
  const session = await manager.create({ cwd, provider: 'opencode', permission: { permissionMode: 'full-access', readOnly: true }, policy: 'read-only' });
  assert.equal((await manager.send(session.id, { text: 'seed' })).status, 'accepted');
  await until(() => manager.list().find((item) => item.id === session.id).status === 'idle');
  const handoff = await manager.handoffToTerminal(session.id);
  assert.equal(handoff.ok, false);
  assert.match(handoff.error, /没有可验证的终端只读启动参数/);
  assert.equal(drivers[0].closes, 0);
  assert.equal(drivers[0].alive, true);
  const info = manager.list().find((item) => item.id === session.id);
  assert.equal(info.handoff, null);
  assert.equal(info.status, 'idle');
});

test('a mid-start permission pick cannot lift the running read-only ceiling before confirmation', async (t) => {
  let releaseOpen;
  const gate = new Promise((resolve) => { releaseOpen = resolve; });
  let running = { permissionMode: 'full-access', readOnly: true };
  let requested = { ...running };
  const snapshot = () => ({
    requested: { ...requested }, effective: { ...running }, reported: null,
    pendingNextTurn: JSON.stringify(requested) !== JSON.stringify(running), fallbackReason: null, activeMode: running.permissionMode,
  });
  const driver = {
    provider: 'codex', alive: true, busy: false, sessionId: null,
    async open() { await gate; driver.sessionId = 'slow-thread'; return driver.sessionId; },
    permissionPickedWhileStarting(state) { requested = { ...state }; },
    runningPermissionMode: snapshot,
    async startTurn(input) {
      running = { ...requested };
      events.onPermissionStateChanged?.(snapshot());
      setImmediate(() => events.onTurnCompleted(input.turnKey, { turnId: input.turnKey, stopReason: 'completed', finalText: '', diff: null, usage: null, error: null }));
      return { status: 'accepted' };
    },
    async close() { driver.alive = false; },
    read() { return null; }, redactText: (text) => text,
  };
  let events;
  const manager = new AgentSessionManager({ launch: (_id, _cwd, eventHandlers) => { events = eventHandlers; return driver; } });
  t.after(() => manager.dispose());
  const creating = manager.create({ cwd, permission: running, policy: 'read-only' });
  await until(() => manager.list().length === 1);
  const id = manager.list()[0].id;
  const picked = await manager.setPermission(id, { permissionMode: 'full-access', readOnly: false });
  assert.equal(picked.ok, true);
  assert.equal(picked.pending, true);
  const ceilingBeforeOpen = snapshotRunningPermission({
    permission: manager.list()[0].permission, effectivePermission: manager.list()[0].effectivePermission, network: true,
  });
  assert.deepEqual(ceilingBeforeOpen, { policy: 'read-only', network: false, permission: { permissionMode: 'ask', readOnly: true } });
  releaseOpen();
  await creating;
  const ceilingAfterOpen = snapshotRunningPermission({
    permission: manager.list()[0].permission, effectivePermission: manager.list()[0].effectivePermission, network: true,
  });
  assert.deepEqual(ceilingAfterOpen, ceilingBeforeOpen);
  assert.equal((await manager.send(id, { text: 'confirm next turn' })).status, 'accepted');
  const landed = snapshotRunningPermission({
    permission: manager.list()[0].permission, effectivePermission: manager.list()[0].effectivePermission, network: true,
  });
  assert.deepEqual(landed, { policy: 'full-auto', network: true, permission: { permissionMode: 'full-access', readOnly: false } });
});
