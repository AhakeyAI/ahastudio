import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { AGENT_SESSION_ID, AgentSessionManager, MAX_QUEUED_MESSAGES } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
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

function setup(t, scenario = 'normal', { dir = mkdtempSync(join(cwd, '.agent-session-test-')), start, requestTimeoutMs=850 } = {}) {
  const trace = join(dir, 'rpc.jsonl');
  const manager = new AgentSessionManager({
    launch: (_id, workdir, events) => new CodexAppServerPilot(
      spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), scenario, trace], {
        cwd: workdir, stdio: 'pipe', windowsHide: true,
      }),
      events, requestTimeoutMs, [], null,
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
  // The process launch can exceed 850ms while build and UI suites are running.
  const { manager, sent, turns, status } = setup(t,'normal',{requestTimeoutMs:5000});
  const session = await manager.create({ cwd, policy: 'workspace-write', title: '保留标题' });
  assert.equal(session.status,'idle',session.error??session.status);
  const first = await manager.send(session.id, { text: 'first turn' });
  assert.equal(first.status, 'accepted', JSON.stringify(first));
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

test('direct folder completion requests shutdown but waits for OS exit before settlement', async t => {
  let listeners = 0, finished = 0, exit;
  const ended = new Promise(resolve => { exit = resolve; });
  const manager = new AgentSessionManager({
    beginDirectFolderTurn: async () => ({ finish: async () => { finished++; } }),
    launch: (_id, _cwd, events) => ({
      ...scriptedPermissionDriver('codex', events),
      exitConfirmed: { then(callback) { listeners++; return ended.then(callback); } },
    }),
  });
  t.after(() => manager.dispose());
  const session = await manager.create({ cwd, policy: 'workspace-write' });
  assert.equal((await manager.send(session.id,{text:'first'})).status,'accepted');
  await delay(20);
  assert.equal(finished,0);
  assert.equal((await manager.send(session.id,{text:'again'})).status,'not_accepted');
  exit();
  await delay(10);
  assert.equal(listeners, 1);
  assert.equal(finished, 1);
});

test('working terminal evidence is checked on enqueue and again after the queue drains',async t=>{
 const {manager,sent,status}=setup(t);
 let valid=true,checks=0;
 manager.deps.validateArtifact=async()=>{checks++;return valid};
 const {id}=await manager.create({cwd,policy:'read-only'});
 await manager.send(id,{text:'WAIT_FOR_INTERRUPT'});
 const input={text:'stale frame',artifactGuard:{instanceId:'fixture',token:'once'}};
 assert.equal((await manager.enqueue(id,input)).queued,true);
 valid=false;
 await manager.interrupt(id);
 await until(()=>status(id)==='idle');
 manager.resumeQueue(id);
 await until(()=>checks>=2||sent('turn/start').length>1);
 assert.equal(sent('turn/start').length,1);
 assert.equal((await manager.enqueue(id,input)).ok,false);
});

test('revoke after the pre-turn snapshot stops the driver before delivery and releases the lease',async t=>{
 let allowed=true,finished=0;
 const {manager,sent}=setup(t,'normal',{start:{beginDirectFolderTurn:async()=>{
   allowed=false;
   return {finish:async()=>{finished++}};
 }}});
 const {id}=await manager.create({cwd,policy:'workspace-write'});
 const result=await manager.send(id,{text:'no delivery',dispatchAllowed:()=>allowed});
 assert.equal(result.status,'not_accepted');
 assert.equal(sent('turn/start').length,0);
 assert.equal(finished,1);
});

test('gap between history check and writer lease', async t=>{
 const {roomTurn,directSnapshotTurn}=await import('../dist-electron/artifact-host/room-turn.js')
 const {WorkspaceWriteMutex}=await import('../dist-electron/agent-runtime/workspace-write-mutex.js')
 const {WorkspaceSnapshotManager}=await import('../dist-electron/snapshots/snapshot-manager.js')
 const {openProfile}=await import('../dist-electron/persistence/sqlite/client.js')
 const {mkdirSync,writeFileSync,utimesSync}=await import('node:fs')
 const dir=mkdtempSync(join((await import('node:os')).tmpdir(),'gap-')),root=dir+'/project';mkdirSync(root)
 const p=await openProfile(dir+'/profile');t.after(async()=>{await p.close();rmSync(dir,{recursive:true,force:true})})
 const m=new WorkspaceSnapshotManager(p.appState,dir+'/store'),mutex=new WorkspaceWriteMutex()
 function put(data){writeFileSync(root+'/a',data);utimesSync(root+'/a',1700000000,1700000000)}
 put('AAA');const old=(await m.capture(root)).snapshot.snapshotId
 const {manager,sent}=setup(t,'normal',{start:{beginDirectFolderTurn:async({sessionId,turnKey,expectedSnapshotId})=>{
   put('BBB')
   const lease=await directSnapshotTurn(m,mutex,root,sessionId,turnKey,expectedSnapshotId)
   return lease
 }}})
 const {id}=await manager.create({cwd:root,policy:'workspace-write'})
 const agents={createReady:async()=>({id,policy:'workspace-write',permission:{readOnly:false}}),send:async(...args)=>{
 const result=await manager.send(...args);
 assert.equal(result.status,'not_accepted');
 return result
 },close:async()=>{}}
 await assert.rejects(roomTurn(agents,root,'main',[{name:'me',text:'test'}],async()=>{},new AbortController().signal,new Set(),()=>false,()=>m.matchesWorking(root,old),undefined,()=>true,old),/未被接受|变化|失效/)
 assert.equal(sent('turn/start').length,0)
 await assert.rejects(directSnapshotTurn(m,mutex,root,id,'stale',old),/变化/)
 await (await directSnapshotTurn(m,mutex,root,id,'ordinary')).finish()
})

for (const mode of ['before-lock', 'during-save', 'revoked', 'cancelled'])
  test('direct refusal preserves the active baseline and untracked additions ' + mode, async (t) => {
    const { directSnapshotTurn } = await import('../dist-electron/artifact-host/room-turn.js');
    const { WorkspaceWriteMutex } = await import('../dist-electron/agent-runtime/workspace-write-mutex.js');
    const { WorkspaceSnapshotManager } = await import('../dist-electron/snapshots/snapshot-manager.js');
    const { openProfile } = await import('../dist-electron/persistence/sqlite/client.js');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = mkdtempSync(join((await import('node:os')).tmpdir(), 'refused-')),
      root = join(dir, 'project');
    mkdirSync(root);
    const p = await openProfile(join(dir, 'profile'));
    t.after(async () => {
      await p.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const m = new WorkspaceSnapshotManager(p.appState, join(dir, 'store')),
      mutex = new WorkspaceWriteMutex();
    const old = (await m.capture(root)).snapshot.snapshotId;
    const add = () => writeFileSync(join(root, 'new.txt'), 'synthetic');
    const capture = m.capture.bind(m);
    if (mode === 'during-save')
      m.capture = (cwd, opts) => {
        if (opts.trigger === 'pre-turn') add();
        return capture(cwd, opts);
      };
    let allowed = true;
    const { manager, sent } = setup(t, 'normal', {
      start: {
        beginDirectFolderTurn: async ({ sessionId, turnKey, expectedSnapshotId }) => {
          if (mode === 'before-lock' || mode === 'revoked') add();
          const lease = await directSnapshotTurn(m, mutex, root, sessionId, turnKey, expectedSnapshotId);
          if (mode === 'cancelled') add();
          allowed = false;
          return lease;
        },
      },
    });
    const { id } = await manager.create({ cwd: root, policy: 'workspace-write' });
    assert.equal(await m.matchesWorking(root, old), true);
    const result = await manager.send(id, {
      text: 'do not deliver',
      expectedSnapshotId: mode === 'revoked' ? undefined : old,
      dispatchAllowed: () => allowed,
    });
    assert.equal(result.status, 'not_accepted');
    assert.equal(sent('turn/start').length, 0);
    assert.deepEqual(await m.status(root), {
      baseSnapshotId: old,
      entries: [{ path: 'new.txt', status: 'added' }],
    });
    await mutex.snapshotExclusive(root, async () => {});
    assert.equal((await m.restoreSnapshot(root, old)).deletedFiles, 0);
    assert.equal(readFileSync(join(root, 'new.txt'), 'utf8'), 'synthetic');
  });

test('early driver exit before a refusal cannot activate the protection snapshot', async (t) => {
  let exit;
  const exited = new Promise((resolve) => {
    exit = resolve;
  });
  const decisions = [];
  const manager = new AgentSessionManager({
    beginDirectFolderTurn: async () => ({
      finish: async (mode) => {
        decisions.push(mode);
      },
    }),
    launch: (_id, _cwd, events) => ({
      ...scriptedPermissionDriver('codex', events),
      exitConfirmed: exited,
      startTurn: async () => {
        exit();
        await delay(10);
        return { status: 'not_accepted', reason: 'closed' };
      },
    }),
  });
  t.after(() => manager.dispose());
  const { id } = await manager.create({ cwd, policy: 'workspace-write' });
  assert.equal((await manager.send(id, { text: 'synthetic' })).status, 'not_accepted');
  assert.deepEqual(decisions, ['protect']);
});

for (const mode of ['postError','timeout','success']) test(mode==='postError' ? 'post-turn failure reaches close, prevents retries and releases after exit' : mode==='timeout'
 ? 'room timeout, early acknowledgement and late completion protect the baseline until OS exit'
 : 'normal room completion activates the edited baseline', async t=>{
 const {directSnapshotTurn}=await import('../dist-electron/artifact-host/room-turn.js');
 const {WorkspaceSnapshotManager}=await import('../dist-electron/snapshots/snapshot-manager.js');
 const {openProfile}=await import('../dist-electron/persistence/sqlite/client.js');
 const {realpathSync,mkdirSync,writeFileSync}=await import('node:fs');
 const dir=realpathSync(mkdtempSync(join((await import('node:os')).tmpdir(),'room-exit-')));
 const cwd=join(dir,'project');
 mkdirSync(cwd);
 const profile=await openProfile(join(dir,'profile'));
 const snapshots=new WorkspaceSnapshotManager(profile.appState,join(dir,'store'));
 t.after(async()=>{await profile.close();rmSync(dir,{recursive:true,force:true})});
 const old=(await snapshots.capture(cwd)).snapshot.snapshotId;
 const modes=[];
 const timeout=mode==='timeout';
 const capture=snapshots.capture.bind(snapshots);
 snapshots.capture=async (path,options)=>{
   if(mode==='postError' && options.trigger==='post-turn')throw Error('synthetic post failure');
   return capture(path,options);
 };
 const {RoomWatch}=await import('../dist-electron/artifact-host/room-watch.js');
 const {WorkspaceWriteMutex,writeScopeKey}=await import('../dist-electron/agent-runtime/workspace-write-mutex.js');
 const mutex=new WorkspaceWriteMutex(),key=writeScopeKey(cwd);
 let exit,complete,finished=0,unknown=false;
 const exited=new Promise(r=>exit=r);
 const manager=new AgentSessionManager({
  beginDirectFolderTurn:async({turnKey,sessionId})=>{
   const lease=await directSnapshotTurn(snapshots,mutex,cwd,sessionId,turnKey);
   return {finish:async mode=>{modes.push(mode);try{return await lease.finish(mode)}finally{finished++}}};
  },
  launch:(_id,_cwd,events)=>({
   ...scriptedPermissionDriver('codex',events),exitConfirmed:exited,
   startTurn:async({turnKey})=>{
    complete=()=>events.onTurnCompleted(turnKey,{turnId:turnKey,stopReason:'completed',finalText:'',diff:null,usage:null,error:null});
    return {status:'accepted'};
   },interrupt:async()=>true,
  })
 });
 t.after(()=>manager.dispose());
 const {id}=await manager.create({cwd,policy:'workspace-write'});
 assert.equal((await manager.send(id,{text:'synthetic'})).status,'accepted');
 writeFileSync(join(cwd,'edited.txt'),'edited');
 if(!timeout){
   complete();await delay(15);
   assert.equal(finished,0);
   assert.equal(mutex.tryAcquire(key,'other','rollback',()=>{}),null);
   mutex.forget('other');
   exit();await until(()=>finished===1);
   assert.deepEqual(modes,['activate']);
   const status=await snapshots.status(cwd);
   if(mode==='postError'){
     assert.deepEqual(status,{baseSnapshotId:old,entries:[{path:'edited.txt',status:'added'}]});
     assert.equal((await manager.send(id,{text:'no retry'})).status,'not_accepted');
     await assert.rejects(manager.close(id,{requireExit:true}),/写后快照保存失败/);
     const again=mutex.tryAcquire(key,'retry','rollback',()=>{});assert.ok(again);again.release();
     return;
   }
   assert.notEqual(status.baseSnapshotId,old);
   assert.deepEqual(status.entries,[]);
   exit();return;
 }
 const watch=new RoomWatch(()=>{manager.fenceWriterUntilExit(id);unknown=true;void manager.interrupt(id)},25,200);
 watch.renew();assert.equal(unknown,false);
 await until(()=>unknown);
 unknown=false;
 complete();await delay(10);
 assert.equal(finished,0);
 assert.equal(!!mutex.tryAcquire(key,'retry','retry',()=>{}),false);
 mutex.forget('retry');
 assert.deepEqual(modes,[]);
 exit();await until(()=>finished===1);
 assert.deepEqual(modes,['protect']);
 assert.deepEqual(await snapshots.status(cwd),{baseSnapshotId:old,entries:[{path:'edited.txt',status:'added'}]});
 const {snapshots:history}=await snapshots.list(cwd);
 assert.ok(history.some(s=>s.trigger==='post-turn' && s.snapshotId!==old));
 const next=mutex.tryAcquire(key,'retry','retry',()=>{});assert.ok(next);next.release();
});

for (const control of [false,true]) test('rebuild '+control+' gap between history check and writer lease', async t=>{
 const {roomTurn,directSnapshotTurn}=await import('../dist-electron/artifact-host/room-turn.js')
 const {WorkspaceWriteMutex}=await import('../dist-electron/agent-runtime/workspace-write-mutex.js')
 const {WorkspaceSnapshotManager}=await import('../dist-electron/snapshots/snapshot-manager.js')
 const {openProfile}=await import('../dist-electron/persistence/sqlite/client.js')
 const {mkdirSync,writeFileSync,utimesSync}=await import('node:fs')
 const dir=mkdtempSync(join((await import('node:os')).tmpdir(),'gap-')),root=dir+'/project';mkdirSync(root)
 const p=await openProfile(dir+'/profile');t.after(async()=>{await p.close();rmSync(dir,{recursive:true,force:true})})
 const m=new WorkspaceSnapshotManager(p.appState,dir+'/store'),mutex=new WorkspaceWriteMutex()
 function put(data){writeFileSync(root+'/a',data);utimesSync(root+'/a',1700000000,1700000000)}
 put('AAA');const old=(await m.capture(root)).snapshot.snapshotId
 const {manager,sent}=setup(t,'normal',{start:{beginDirectFolderTurn:async({sessionId,turnKey,expectedSnapshotId})=>{
   assert.equal(expectedSnapshotId,old);writeFileSync(root+'/new.txt','synthetic')
   const lease=await directSnapshotTurn(m,mutex,root,sessionId,turnKey,expectedSnapshotId)
   return lease
 }}})
 const {id}=await manager.create({cwd:root,policy:'workspace-write'})
 const agents={createReady:async()=>({id,policy:'workspace-write',permission:{readOnly:false}}),send:async(...args)=>{
 const result=await manager.send(...args);
 console.log({status:result.status});assert.equal(result.status,'not_accepted');
 return result
 },close:async()=>{}}
 assert.ok(await m.matchesWorking(root,old));if(control)writeFileSync(root+'/new.txt','synthetic');else await assert.rejects(roomTurn(agents,root,'main',[{name:'me',text:'test'}],async()=>{},new AbortController().signal,new Set(),()=>false,()=>m.matchesWorking(root,old),undefined,()=>true,old),/未被接受|变化|失效/)
 assert.equal(sent('turn/start').length,0)

 const actual=await m.status(root)
 assert.deepEqual(actual,{baseSnapshotId:old,entries:[{path:'new.txt',status:'added'}]})
 await mutex.snapshotExclusive(root,async()=>{})
 const count=(await m.restoreSnapshot(root,old)).deletedFiles
 const value=(await import('node:fs')).readFileSync(root+'/new.txt','utf8')
 console.log(JSON.stringify({control,actual,old,count,value,dispatch:sent('turn/start').length}))
 assert.equal(count,0);assert.equal(value,'synthetic')
})

for(const reason of ['completed','failed','interrupted','transport'])test('OS exit settles once after '+reason+' and releases the cross-entry writer lock',async t=>{

 const {WorkspaceWriteMutex,writeScopeKey}=await import('../dist-electron/agent-runtime/workspace-write-mutex.js');
 const mutex=new WorkspaceWriteMutex(),key=writeScopeKey(cwd);
 let exit,complete,finished=0,mode;
 const exited=new Promise(r=>exit=r);
 const manager=new AgentSessionManager({
  beginDirectFolderTurn:async({turnKey})=>{
   const lease=mutex.tryAcquire(key,turnKey,'old',()=>{});
   assert.ok(lease);
   return {finish:async disposition=>{mode=disposition;finished++;lease.release()}};
  },
  launch:(_id,_cwd,events)=>({
   ...scriptedPermissionDriver('codex',events),exitConfirmed:exited,
   startTurn:async({turnKey})=>{
    complete=()=>reason==='transport'?events.onExit('disconnect'):events.onTurnCompleted(turnKey,{turnId:turnKey,stopReason:reason,finalText:'',diff:null,usage:null,error:null});
    return {status:'accepted'};
   },interrupt:async()=>true,
  })
 });
 t.after(()=>manager.dispose());
 const {id}=await manager.create({cwd,policy:'workspace-write',roomPolicy:'workspace-write',network:true});
 assert.equal((await manager.send(id,{text:'synthetic'})).status,'accepted');

 complete();await delay(25);
 const before=mutex.tryAcquire(key,'next','next',()=>{})
 assert.equal(finished,0);assert.equal(before,null);
 mutex.forget('next');
 exit();await until(()=>finished===1);exit();await delay(10);
 assert.equal(finished,1);assert.equal(mode,reason==='completed'?'activate':'protect');
 const lease=mutex.tryAcquire(key,'next','rollback',()=>{});assert.ok(lease);lease.release();
});

test('R2 hidden writer declines a question, rejects late success and protects the lease until OS exit', async t => {
  let exit, response, stops = 0;
  const exitConfirmed = new Promise(resolve => { exit = resolve; });
  const modes = [];
  const manager = new AgentSessionManager({
    beginDirectFolderTurn: async () => ({ finish: async mode => modes.push(mode) }),
    launch: (_id, _cwd, events) => ({
      ...scriptedPermissionDriver('codex', events), exitConfirmed,
      async startTurn({ turnKey }) {
        response = await events.onRequest(turnKey, {
          kind: 'question', method: 'request_user_input', toolInput: '', signal: new AbortController().signal,
          questions: [{ id: 'q', prompt: 'Confirm?', options: [], allowOther: true, header: '' }],
        });
        events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText: 'late', diff: null, usage: null, error: null });
        return { status: 'accepted' };
      },
      async close() { stops++; },
    }),
  });
  t.after(async () => { exit(); await manager.dispose(); });
  const { id } = await manager.createReady({ cwd, policy: 'workspace-write', roomPolicy: 'workspace-write' });
  assert.equal((await manager.send(id, { text: 'synthetic' })).status, 'accepted');
  assert.deepEqual(response, { decision: 'decline' });
  assert.equal(manager.roomNeedsInput(id), true);
  assert.equal(manager.sessionBusy(id), false);
  assert.equal(manager.getTimeline(id).turns.at(-1).status, 'failed');
  assert.match(manager.getTimeline(id).turns.at(-1).error, /补充信息后重试/);
  assert.ok(stops > 0);
  const closing = manager.close(id);
  await delay(20);
  assert.deepEqual(modes, []);
  assert.ok(manager.pendingWriter(id));
  exit();
  await closing;
  assert.deepEqual(modes, ['protect']);
});

test('room confirmation stays blocked after close deadline and until late writer settlement', async t => {
  const { RoomWriterGate } = await import('../dist-electron/artifact-host/room-writer-gate.js');
  const gate = new RoomWriterGate();
  const finish = gate.begin(cwd);
  let stops=0;
  const modes = [];
  let exit;
  const exitConfirmed = new Promise(resolve => { exit = resolve; });
  const manager = new AgentSessionManager({
    beginDirectFolderTurn: async () => ({finish: async mode => { modes.push(mode); }}),
    launch: (_id, _cwd, events) => ({
      ...scriptedPermissionDriver('codex', events), exitConfirmed,
      startTurn: async () => ({status: 'accepted'}),
      close: async () => {stops++;},
    }),
  });
  t.after(() => manager.dispose());
  const {id} = await manager.create({cwd, policy:'workspace-write', roomPolicy:'workspace-write'});
  assert.equal((await manager.send(id,{text:'fixture'})).status,'accepted');
  manager.fenceWriterUntilExit(id);
  gate.markUnknown(cwd);
  assert.throws(()=>gate.confirm(cwd),/仍在等待/);
  await assert.rejects(manager.close(id,{requireExit:true}),/尚未确认退出/);
  const pending = manager.pendingWriter(id);
  assert.ok(pending);
  finish(pending);
  assert.deepEqual(modes,[]);
  assert.throws(()=>gate.confirm(cwd),/仍在等待/);
  exit();
  await pending;
  await Promise.all([manager.close(id,{requireExit:true}),manager.close(id,{requireExit:true})]);
  assert.equal(stops,1);
  assert.equal(manager.isRoomSession(id),false);
  assert.deepEqual(modes,['protect']);
  assert.ok(gate.blocked(cwd));
  gate.confirm(cwd);
  assert.equal(gate.blocked(cwd),false);
});

test('room workers never enter standalone session history, even while an idle reader is warm', async t => {
  const store = await sessionHistory();
  const start = await store.start();
  const { manager } = setup(t, 'normal', { start });
  const { id } = await manager.createReady({ cwd, policy: 'read-only', roomPolicy: 'read-only' });
  assert.equal(manager.list().length, 0);
  assert.equal((await manager.send(id, { text: 'room-only attachment contents' })).status, 'accepted');
  await until(() => manager.roomReady(id));
  await start.history.journal.flush();
  assert.deepEqual(await store.profile.history.historySessions({ kind: 'direct' }), []);
  await manager.close(id, { requireExit: true });
  await start.history.journal.flush();
  assert.deepEqual(await store.profile.history.historySessions({ kind: 'direct' }), []);
});

test('a retiring room reader keeps the exact OS process until a late exit and reaps once', async t => {
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready");process.stdin.resume()'], {stdio:'pipe'});
  t.after(()=>{ if(child.exitCode===null)child.kill(); });
  await new Promise(resolve=>child.stdout.once('data',resolve));
  const exitConfirmed = new Promise(resolve=>child.once('exit',resolve));
  let closes=0;
  const manager = new AgentSessionManager({
    launch: (_id,_cwd,events)=>({
      ...scriptedPermissionDriver('codex',events), exitConfirmed,
      get processExited(){return child.exitCode!==null},
      close: async()=>{closes++},
    }),
  });
  t.after(()=>manager.dispose());
  const {id}=await manager.createReady({cwd,policy:'read-only',roomPolicy:'read-only'});
  await assert.rejects(manager.close(id,{requireExit:true}),/尚未确认退出/);
  assert.equal(child.exitCode,null);
  assert.ok(manager.isRoomSession(id));
  assert.equal(manager.roomReady(id),false);
  child.stdin.end();
  await exitConfirmed;
  await Promise.all([manager.close(id,{requireExit:true}),manager.close(id,{requireExit:true})]);
  assert.equal(child.exitCode,0);
  assert.equal(closes,1);
  assert.equal(manager.isRoomSession(id),false);
});
