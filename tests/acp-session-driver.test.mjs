// ACP permission upgrade: declarative session modes (Antigravity), launch-granted full access,
// read-only via the dialect's mode (OpenCode), serialized mode writes, honest fallbacks, and
// host answers that only ever pick `allow_once`.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AcpSessionDriver } from '../dist-electron/agent-drivers/acp/acp-session-driver.js';
import { editUnifiedDiff as acpUnifiedDiff } from '../dist-electron/agent-drivers/file-edit-diff.js';
import { acpReplayTimeline } from '../dist-electron/agent-drivers/acp/acp-thread-history.js';
import { WorkerTimeline } from '../dist-electron/orchestration/worker-timeline.js';
import { classifyTurnFailure } from '../dist-electron/agent-runtime/turn-failure.js';
import { ACP_LAUNCH_SPECS, acpLaunchArgs, acpLaunchGrantsFullAccess } from '../dist-electron/agent-drivers/acp/acp-dialects.js';

const S = (permissionMode, readOnly = false) => ({ permissionMode, readOnly });
const INIT = { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: false } }, authMethods: [] };
const AGY_MODES = (ids = ['default', 'accept-edits', 'plan'], current = 'default') => ({
  sessionId: 's1', modes: { currentModeId: current, availableModes: ids.map((id) => ({ id, name: id })) },
});
const OPENCODE_SESSION = {
  sessionId: 's1',
  configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] }],
};

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 4343;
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

/**
 * A scripted ACP agent; `permissionOptions` makes each prompt ask once before ending the turn.
 * `onPrompt(text, send)` runs before a prompt settles and may return its stop reason.
 */
function agent(child, { sessionNew, permissionOptions = null, refuseMode = null, toolCall = null, reply = null, stopReason = 'end_turn', onPrompt = null } = {}) {
  const seen = [];
  const answers = [];
  const send = (message) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const pending = new Map();
  createInterface({ input: child.stdin }).on('line', (line) => {
    const message = JSON.parse(line);
    seen.push(message);
    if (!message.method && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
      return;
    }
    const { id, method, params } = message;
    if (method === 'initialize') send({ id, result: INIT });
    else if (method === 'session/new' || method === 'session/load' || method === 'session/resume') send({ id, result: sessionNew });
    else if (method === 'session/set_mode') {
      if (refuseMode && params.modeId === refuseMode) send({ id, error: { code: -32602, message: `mode ${refuseMode} refused` } });
      else send({ id, result: {} });
    } else if (method === 'session/set_config_option') {
      send({ id, result: { configOptions: sessionNew.configOptions?.map((o) => (o.id === params.configId ? { ...o, currentValue: params.value } : o)) } });
    } else if (method === 'session/prompt') {
      if (!permissionOptions) {
        for (const text of reply ?? []) send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
        const ended = onPrompt?.(params.prompt[0].text, send);
        send({ id, result: { stopReason: ended ?? stopReason } });
        return;
      }
      const requestId = 900 + seen.length;
      pending.set(requestId, (reply) => {
        answers.push(reply.result);
        send({ id, result: { stopReason: 'end_turn' } });
      });
      send({ id: requestId, method: 'session/request_permission', params: {
        sessionId: 's1',
        toolCall: toolCall ?? { toolCallId: 'tc1', kind: 'execute', title: 'Run tests', rawInput: { command: 'npm test' } },
        options: permissionOptions,
      } });
    } else if (method && id !== undefined) send({ id, result: {} });
  });
  return { seen, answers, modeWrites: () => seen.filter((m) => m.method === 'session/set_mode').map((m) => m.params.modeId) };
}

function recorder(onRequest = async () => ({ decision: 'decline' })) {
  const requests = [];
  const states = [];
  let resolve;
  let finished = new Promise((done) => { resolve = done; });
  return {
    requests, states,
    next: () => { finished = new Promise((done) => { resolve = done; }); },
    get finished() { return finished; },
    events: {
      onTurnStarted() {}, onTimeline() {},
      onRequest: (_key, request) => { requests.push(request); return onRequest(request); },
      onTurnCompleted: (_key, result) => resolve(result),
      onPermissionStateChanged: (state) => states.push(state),
      onExit() {},
    },
  };
}

async function openDriver(driver, { sessionNew, options = {}, open = {}, ...agentOptions }) {
  const child = fakeChild();
  const io = agent(child, { sessionNew, ...agentOptions });
  const rec = recorder(agentOptions.onRequest);
  const acp = new AcpSessionDriver(child, ACP_LAUNCH_SPECS[driver], rec.events, { acceptanceWindowMs: 100, ...options });
  await acp.open({ cwd: tmpdir(), model: null, policy: 'workspace-write', ...open });
  return { acp, io, rec };
}

const OPTIONS = [
  { optionId: 'always', name: 'Always', kind: 'allow_always' },
  { optionId: 'once', name: 'Once', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' },
];

test('Antigravity: a model error reported as the last reply text fails the turn; prose about errors does not', async (t) => {
  const run = async (driver, reply, stopReason) => {
    const sessionNew = driver === 'opencode' ? OPENCODE_SESSION : AGY_MODES();
    const { acp, rec } = await openDriver(driver, { sessionNew, reply, ...(stopReason ? { stopReason } : {}) });
    t.after(() => acp.close(true));
    await acp.startTurn({ turnKey: 't', prompt: 'go', policy: 'workspace-write' });
    return rec.finished;
  };
  const bad = 'INVALID_ARGUMENT (code 400): Request contains an invalid argument.';
  const failed = await run('antigravity', ['⚠ INVALID_ARG', 'UMENT (code 400): Request contains an invalid argument.  \r\n']);
  assert.deepEqual([failed.stopReason, failed.error], ['failed', bad]);
  const partial = await run('antigravity', ['任务已建好。\n\n', `⚠ ${bad}\n`]);
  assert.deepEqual([partial.stopReason, partial.error], ['failed', bad]);
  assert.match(partial.finalText, /任务已建好/);

  const quota = await run('antigravity', ['⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n']);
  assert.equal(classifyTurnFailure(quota).kind, 'usage-limit', 'a spent quota cools the CLI down');

  const individualQuota = await run('antigravity', ['⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m0s.\r\n']);
  assert.equal(individualQuota.stopReason, 'failed');
  assert.deepEqual(classifyTurnFailure(individualQuota), { kind: 'usage-limit', retryAfterMs: 150 * 60_000 });

  for (const line of [
    'RESOURCE_EXHAUSTED (code 8): quota exceeded',
    'You have exhausted your capacity on this model.',
    'agent executor error: generating: Error 500, Message: internal',
    'request failed (code 503): unavailable',
    'There was a network issue connecting to the server, please try again.',
  ]) {
    const out = await run('antigravity', [`\n⚠ ${line}\n`]);
    assert.deepEqual([out.stopReason, out.error], ['failed', line], line);
  }

  for (const reply of [
    ['日志里有这一行：\n\n⚠ ' + bad + '\n\n我已经改好了参数。'],
    ['接口返回了 ' + bad],
    ['⚠ 注意：接口可能返回 400。'],
    ['```\n⚠ ' + bad + '\n```'],
  ]) {
    const done = await run('antigravity', reply);
    assert.deepEqual([done.stopReason, done.error], ['completed', null], reply[0]);
  }
  const cancelled = await run('antigravity', [`⚠ ${bad}`], 'cancelled');
  assert.equal(cancelled.error, null, 'only an end_turn is reread');
  const other = await run('opencode', [`⚠ ${bad}`]);
  assert.deepEqual([other.stopReason, other.error], ['completed', null], 'other agents report errors their own way');
});

test('Antigravity full access is a direct-only launch flag; sandboxed workers never get it', () => {
  const spec = ACP_LAUNCH_SPECS.antigravity;
  assert.equal(acpLaunchGrantsFullAccess(spec, S('full-access'), 'direct'), true);
  assert.equal(acpLaunchGrantsFullAccess(spec, S('full-access'), 'sandboxed-worker'), false);
  assert.equal(acpLaunchGrantsFullAccess(spec, S('full-access', true), 'direct'), false, 'unsupported read-only clamps to ask');
  assert.deepEqual(acpLaunchArgs(spec, S('full-access'), 'direct'), [...spec.args, '--dangerously-skip-permissions']);
  assert.deepEqual(acpLaunchArgs(spec, S('accept-edits'), 'direct'), [...spec.args]);
  assert.deepEqual(acpLaunchArgs(spec, S('full-access'), 'sandboxed-worker'), [...spec.args]);
  for (const driver of ['grok', 'opencode']) {
    assert.deepEqual(acpLaunchArgs(ACP_LAUNCH_SPECS[driver], S('full-access'), 'direct'), [...ACP_LAUNCH_SPECS[driver].args]);
  }
});

test('Antigravity session modes are written live, serialized, and fall back to ask when unavailable', async () => {
  const { acp, io } = await openDriver('antigravity', {
    sessionNew: AGY_MODES(), options: { executionScope: 'direct', permission: S('accept-edits') },
    open: { permission: S('accept-edits'), executionScope: 'direct' },
  });
  assert.deepEqual(io.modeWrites(), ['accept-edits']);
  assert.deepEqual(acp.runningPermissionMode().effective, S('accept-edits'));

  // Two picks in a row are written in order, never interleaved.
  const [a, b] = await Promise.all([acp.applyPermissionMode(S('ask')), acp.applyPermissionMode(S('accept-edits'))]);
  assert.deepEqual([a.status, b.status], ['applied', 'applied']);
  assert.deepEqual(io.modeWrites(), ['accept-edits', 'default', 'accept-edits']);

  // Full access needs the launch flag, and `own` cannot undo a mode the host already set.
  assert.equal(acp.requiresRelaunchForPermission(S('full-access')), true);
  assert.equal((await acp.applyPermissionMode(S('full-access'))).status, 'needs-relaunch');
  assert.equal((await acp.applyPermissionMode(S('own'))).status, 'needs-relaunch');
  await acp.close();

  const missing = await openDriver('antigravity', {
    sessionNew: AGY_MODES(['default', 'plan']), options: { executionScope: 'direct' },
    open: { permission: S('accept-edits'), executionScope: 'direct' },
  });
  const state = missing.acp.runningPermissionMode();
  assert.deepEqual(state.effective, S('ask'), 'a mode the agent does not offer falls back to asking');
  assert.match(state.fallbackReason, /mode_unavailable:accept-edits/);
  assert.deepEqual(missing.io.modeWrites(), [], 'already in the ask mode, nothing to write');
  await missing.acp.close();
});

test('a launch-granted Antigravity full access leaves the remaining prompts to the person', async () => {
  const { acp, io, rec } = await openDriver('antigravity', {
    sessionNew: AGY_MODES(), permissionOptions: OPTIONS,
    options: { executionScope: 'direct', permission: S('full-access'), launchedFullAccess: true },
    open: { permission: S('full-access'), executionScope: 'direct' },
    onRequest: async () => ({ decision: 'accept' }),
  });
  assert.equal(acp.requiresRelaunchForPermission(S('full-access')), false);
  assert.equal(acp.requiresRelaunchForPermission(S('ask')), true, 'dropping the launch flag needs a new process');
  await acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await rec.finished;
  assert.equal(rec.requests.length, 1, 'what agy still asks is the person\'s');
  assert.deepEqual(io.answers[0], { outcome: { outcome: 'selected', optionId: 'once' } });
  await acp.close();
});

test('Grok full access: the host answers with allow_once only and never persists a grant', async () => {
  const direct = await openDriver('grok', {
    sessionNew: { sessionId: 's1' }, permissionOptions: OPTIONS,
    options: { executionScope: 'direct', permission: S('full-access') }, open: { permission: S('full-access'), executionScope: 'direct' },
  });
  await direct.acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await direct.rec.finished;
  assert.equal(direct.rec.requests.length, 0, 'full access answers ordinary prompts itself');
  assert.deepEqual(direct.io.answers[0], { outcome: { outcome: 'selected', optionId: 'once' } }, 'allow_always is offered first but never picked');
  await direct.acp.close();

  // Only an "always" option: nobody may grant it permanently, so it is declined without a card,
  // in a direct conversation and in a sandboxed worker alike, whatever the person would answer.
  const alwaysOnly = [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }];
  for (const scope of ['direct', 'worker']) {
    const options = scope === 'direct' ? { executionScope: 'direct', permission: S('full-access') } : { permission: S('ask') };
    const run = await openDriver('grok', {
      sessionNew: { sessionId: 's1' }, permissionOptions: alwaysOnly, onRequest: async () => ({ decision: 'accept' }),
      options, open: { ...options },
    });
    await run.acp.startTurn({ turnKey: 'k1', prompt: 'go' });
    await run.rec.finished;
    assert.equal(run.rec.requests.length, 0, `${scope}: no card can turn a generic accept into allow_always`);
    assert.deepEqual(run.io.answers[0], { outcome: { outcome: 'selected', optionId: 'no' } }, scope);
    await run.acp.close();
  }
});

test('Grok ask sends every prompt to the person; unsupported auto falls back to ask', async () => {
  const { acp, io, rec } = await openDriver('grok', {
    sessionNew: { sessionId: 's1' }, permissionOptions: OPTIONS, onRequest: async () => ({ decision: 'decline' }),
    options: { executionScope: 'direct' }, open: { permission: S('auto'), executionScope: 'direct' },
  });
  const state = acp.runningPermissionMode();
  assert.deepEqual(state.effective, S('ask'));
  assert.equal(state.fallbackReason, 'unsupported_mode:auto');
  await acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await rec.finished;
  assert.equal(rec.requests.length, 1);
  assert.deepEqual(io.answers[0], { outcome: { outcome: 'selected', optionId: 'no' } });
  await acp.close();
});

test('direct coordinator Aha allowlist never answers with allow_always on its own', async () => {
  const alwaysOnly = [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }];
  const { acp, io, rec } = await openDriver('grok', {
    sessionNew: { sessionId: 's1' }, permissionOptions: alwaysOnly,
    toolCall: { toolCallId: 'tc1', kind: 'tool', title: 'mcp__aha__swarm', rawInput: { action: 'status' } },
    options: { executionScope: 'direct', permission: S('full-access'), ahaMcp: { role: 'coordinator', approvedTools: [] } },
    open: { permission: S('full-access'), executionScope: 'direct' },
    onRequest: async () => ({ decision: 'accept' }),
  });
  await acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await rec.finished;
  assert.equal(rec.requests.length, 0, 'without allow_once neither the machine nor the person can approve');
  assert.deepEqual(io.answers[0], { outcome: { outcome: 'selected', optionId: 'no' } });
  await acp.close();
});

test('an ACP human-only dialect warning reaches the host as personOnly', async () => {
  const options = [
    { optionId: 'always', name: 'Always', kind: 'allow_always', _meta: { 'agy.security.warning': { message: 'A person must decide' } } },
    { optionId: 'once', name: 'Once', kind: 'allow_once' },
    { optionId: 'no', name: 'No', kind: 'reject_once' },
  ];
  const { acp, rec } = await openDriver('antigravity', {
    sessionNew: AGY_MODES(), permissionOptions: options, onRequest: async () => ({ decision: 'accept' }),
    options: { executionScope: 'direct', permission: S('ask') }, open: { permission: S('ask'), executionScope: 'direct' },
  });
  await acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await rec.finished;
  assert.equal(rec.requests.length, 1);
  assert.equal(rec.requests[0].personOnly, true);
  assert.match(rec.requests[0].message, /person must decide/);
  await acp.close();
});

test('ACP rejects ask when the native catalog has no equivalent mode', async () => {
  const { acp, io } = await openDriver('antigravity', {
    sessionNew: AGY_MODES(['accept-edits', 'plan'], 'accept-edits'),
    options: { executionScope: 'direct', permission: S('accept-edits') },
    open: { permission: S('accept-edits'), executionScope: 'direct' },
  });
  await assert.rejects(acp.applyPermissionMode(S('ask')), /没有提供与「逐项确认」对应的模式/);
  assert.deepEqual(io.modeWrites(), [], 'no RPC claims a mode change that cannot happen');
  const state = acp.runningPermissionMode();
  assert.deepEqual(state.requested, S('accept-edits'));
  assert.deepEqual(state.effective, S('accept-edits'));
  assert.equal(state.pendingNextTurn, false);
  await acp.close();
});

test('OpenCode read-only switches to its plan mode and refuses prompts without asking', async () => {
  const { acp, io, rec } = await openDriver('opencode', {
    sessionNew: OPENCODE_SESSION, permissionOptions: OPTIONS,
    options: { executionScope: 'direct' }, open: { permission: S('full-access', true), executionScope: 'direct' },
  });
  const writes = io.seen.filter((m) => m.method === 'session/set_config_option').map((m) => m.params.value);
  assert.deepEqual(writes, ['plan']);
  await acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await rec.finished;
  assert.equal(rec.requests.length, 0);
  assert.deepEqual(io.answers[0], { outcome: { outcome: 'selected', optionId: 'no' } });
  // Leaving read-only returns to the agent's normal mode live.
  assert.equal((await acp.applyPermissionMode(S('ask'))).status, 'applied');
  assert.deepEqual(io.seen.filter((m) => m.method === 'session/set_config_option').map((m) => m.params.value), ['plan', 'build']);
  await acp.close();
});

test('a refused mode write keeps the old mode and reports the failure', async () => {
  const { acp, io } = await openDriver('antigravity', {
    sessionNew: AGY_MODES(), refuseMode: 'accept-edits', options: { executionScope: 'direct' }, open: { executionScope: 'direct' },
  });
  await assert.rejects(acp.applyPermissionMode(S('accept-edits')), /refused/);
  assert.deepEqual(acp.runningPermissionMode().effective, S('ask'), 'the agent refused, so the old mode held');
  assert.equal(acp.requiresRelaunchForPermission(S('ask')), false, 'a refusal is an answer, not an unknown state');
  assert.deepEqual(io.modeWrites(), ['accept-edits']);
  await acp.close();
});

test('ACP keeps a reported current mode with an empty catalog and refuses a switch it cannot confirm', async () => {
  const sessionNew = { sessionId: 's1', modes: { currentModeId: 'accept-edits', availableModes: [] } };
  const { acp, io } = await openDriver('antigravity', {
    sessionNew, options: { executionScope: 'direct' }, open: { permission: S('own'), executionScope: 'direct' },
  });
  assert.equal(acp.runningPermissionMode().reported, 'accept-edits', 'the reported mode is kept without a catalog');
  await assert.rejects(acp.applyPermissionMode(S('ask')), /当前没有提供与「逐项确认」对应的模式/);
  const state = acp.runningPermissionMode();
  assert.deepEqual(state.effective, S('own'), 'a refused tightening never claims to have landed');
  assert.equal(state.reported, 'accept-edits');
  assert.deepEqual(io.modeWrites(), []);
  await acp.close();
});

test('ACP without native modes reports accept-edits as ask, since the host still asks for edits', async () => {
  const { acp, rec } = await openDriver('antigravity', {
    sessionNew: { sessionId: 's1' }, permissionOptions: OPTIONS, onRequest: async () => ({ decision: 'decline' }),
    options: { executionScope: 'direct' }, open: { permission: S('accept-edits'), executionScope: 'direct' },
  });
  const state = acp.runningPermissionMode();
  assert.deepEqual(state.effective, S('ask'));
  assert.match(state.fallbackReason, /mode_unavailable:accept-edits/);
  assert.equal(state.pendingNextTurn, false, 'a settled fallback is not pending');
  assert.equal(state.reported, null);
  await acp.startTurn({ turnKey: 'k1', prompt: 'edit' });
  await rec.finished;
  assert.equal(rec.requests.length, 1, 'ordinary edits still reach the person');
  await acp.close();
});

test('an Antigravity permission asked as a question never offers or returns allow_always', async () => {
  const interaction = { toolCallId: 'interaction_1', kind: 'other', title: 'Continue?' };
  const asked = [];
  const both = await openDriver('antigravity', {
    sessionNew: { sessionId: 's1' }, toolCall: interaction, permissionOptions: OPTIONS,
    onRequest: async (request) => { asked.push(request); return { answers: { q1: ['Once'] } }; },
    options: { executionScope: 'direct' }, open: { permission: S('ask'), executionScope: 'direct' },
  });
  await both.acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await both.rec.finished;
  assert.equal(asked[0].kind, 'question');
  assert.deepEqual(asked[0].questions[0].options.map((option) => option.label), ['Once', 'No'], 'the persistent choice is not offered');
  assert.deepEqual(both.io.answers[0], { outcome: { outcome: 'selected', optionId: 'once' } });
  await both.acp.close();

  // A reply naming the persistent option is refused, never echoed back.
  const echoed = await openDriver('antigravity', {
    sessionNew: { sessionId: 's1' }, toolCall: interaction, permissionOptions: OPTIONS,
    onRequest: async () => ({ answers: { q1: ['Always'] } }),
    options: { executionScope: 'direct' }, open: { permission: S('ask'), executionScope: 'direct' },
  });
  await echoed.acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await echoed.rec.finished;
  assert.notDeepEqual(echoed.io.answers[0], { outcome: { outcome: 'selected', optionId: 'always' } });
  await echoed.acp.close();

  // With only a persistent choice there is no question to ask: the host declines it.
  const alwaysOnly = await openDriver('antigravity', {
    sessionNew: { sessionId: 's1' }, toolCall: interaction,
    permissionOptions: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
    onRequest: async () => ({ answers: { q1: ['Always'] } }),
    options: { executionScope: 'direct' }, open: { permission: S('ask'), executionScope: 'direct' },
  });
  await alwaysOnly.acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await alwaysOnly.rec.finished;
  assert.equal(alwaysOnly.rec.requests.length, 0);
  assert.deepEqual(alwaysOnly.io.answers[0], { outcome: { outcome: 'selected', optionId: 'no' } });
  await alwaysOnly.acp.close();
});

// ACP agents without a system-prompt field get the session rules inside a prompt, so a compaction can
// summarize them away: the next message must carry them again.
const RULES = 'You are @orchestrator. Never merge without asking.';
const compaction = (status, extra = {}) => ({
  method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'compaction_update', compactionId: 'c1', status, ...extra } },
});
const grokExtension = (sessionUpdate, extra = {}) => ({
  method: '_x.ai/session_notification', params: { sessionId: 's1', update: { sessionUpdate, ...extra } },
});

async function openWithRules(t, driver, agentOptions = {}) {
  const sessionNew = driver === 'opencode' ? OPENCODE_SESSION : { sessionId: 's1' };
  const opened = await openDriver(driver, { sessionNew, open: { developerInstructions: RULES }, ...agentOptions });
  t.after(() => opened.acp.close(true));
  let compacted = 0;
  const notices = [];
  opened.rec.events.onContextCompacted = () => { compacted += 1; };
  opened.rec.events.onTimeline = (_key, event) => { if (event.type === 'notice') notices.push(event.text); };
  let turn = 0;
  const run = async (start) => {
    opened.rec.next();
    assert.equal((await start(`k${++turn}`)).status, 'accepted');
    return opened.rec.finished;
  };
  return {
    ...opened, notices,
    get compacted() { return compacted; },
    say: (prompt, attachments) => run((turnKey) => opened.acp.startTurn({ turnKey, prompt, attachments })),
    compact: () => run((turnKey) => opened.acp.compactThread(turnKey)),
    /** What each prompt carried: `rules+text`, or the bare text. */
    sent: () => opened.io.seen.filter((m) => m.method === 'session/prompt').map(({ params: { prompt: [{ text }] } }) => (
      text.startsWith(RULES) ? `rules+${text.split('\n\n').at(-1)}` : text)),
  };
}

for (const driver of ['grok', 'opencode', 'antigravity']) {
  test(`${driver}: /compact makes the next message carry the session rules again, once`, async (t) => {
    const s = await openWithRules(t, driver);
    await s.say('one');
    await s.say('two');
    await s.compact();
    await s.say('three');
    await s.say('four');
    assert.deepEqual(s.sent(), ['rules+one', 'two', '/compact', 'rules+three', 'four']);
    assert.equal(s.compacted, 1);
  });
}

test('an agent that takes the rules as a system prompt never gets them in a message', async (t) => {
  const child = fakeChild();
  const io = agent(child, { sessionNew: { sessionId: 's1' } });
  const original = INIT.agentCapabilities;
  INIT.agentCapabilities = { ...original, _meta: { antigravity: { systemPrompt: { append: true } } } };
  t.after(() => { INIT.agentCapabilities = original; });
  const rec = recorder();
  const acp = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.antigravity, rec.events, { acceptanceWindowMs: 100 });
  t.after(() => acp.close(true));
  await acp.open({ cwd: tmpdir(), model: null, policy: 'workspace-write', developerInstructions: RULES });
  for (const start of [() => acp.compactThread('k1'), () => acp.startTurn({ turnKey: 'k2', prompt: 'hi' })]) {
    rec.next();
    await start();
    await rec.finished;
  }
  assert.deepEqual(io.seen.filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text), ['/compact', 'hi']);
});

test('a /compact that failed or was refused does not repeat the rules', async (t) => {
  const s = await openWithRules(t, 'opencode', {
    onPrompt: (text, send) => {
      if (text !== '/compact') return undefined;
      send(compaction('in_progress'));
      send(compaction('failed', { error: { code: -32000, message: 'context too large' } }));
      return 'refusal';
    },
  });
  await s.say('one');
  await s.compact();
  await s.say('two');
  assert.deepEqual(s.sent(), ['rules+one', '/compact', 'two']);
  assert.equal(s.compacted, 0);
  assert.equal(s.notices.at(-1), '压缩上下文失败：context too large');
});

test('OpenCode: compactions it runs on its own are announced only to clients that ask, and bring the rules back', async (t) => {
  const s = await openWithRules(t, 'opencode', {
    onPrompt: (text, send) => {
      if (text !== 'long') return;
      send(compaction('in_progress'));
      send(compaction('completed'));
    },
  });
  const { clientCapabilities } = s.io.seen.find((m) => m.method === 'initialize').params;
  assert.deepEqual(clientCapabilities.session, { compaction: {} });
  await s.say('one');
  await s.say('long');
  await s.say('three');
  await s.say('four');
  assert.deepEqual(s.sent(), ['rules+one', 'long', 'rules+three', 'four']);
  assert.equal(s.compacted, 1);
  assert.deepEqual(s.notices, ['正在压缩上下文…', '上下文已压缩']);
});

test('Grok: its own compaction events bring the rules back; a failed or cancelled one does not', async (t) => {
  const script = {
    long: ['auto_compact_started', 'auto_compact_completed'],
    broken: ['auto_compact_started', ['auto_compact_failed', { error: 'summary failed' }]],
    stopped: ['auto_compact_started', 'auto_compact_cancelled'],
    other: ['turn_completed', 'hook_execution'],
  };
  const s = await openWithRules(t, 'grok', {
    onPrompt: (text, send) => { for (const event of script[text] ?? []) send(grokExtension(...[event].flat())); },
  });
  for (const text of ['one', 'long', 'three', 'broken', 'five', 'stopped', 'seven', 'other', 'nine']) await s.say(text);
  assert.deepEqual(s.sent(), ['rules+one', 'long', 'rules+three', 'broken', 'five', 'stopped', 'seven', 'other', 'nine']);
  assert.equal(s.compacted, 1);
  assert.deepEqual(s.notices, [
    '正在压缩上下文…', '上下文已压缩', '正在压缩上下文…', '压缩上下文失败：summary failed', '正在压缩上下文…', '压缩上下文已取消',
  ]);
});

test('a compaction between turns, or in the very turn that carried the rules, still brings them back', async (t) => {
  let send;
  const s = await openWithRules(t, 'grok', {
    onPrompt: (text, write) => { send = write; if (text.endsWith('one')) send(grokExtension('auto_compact_completed')); },
  });
  await s.say('one');
  await s.say('two');
  await s.say('three');
  send(grokExtension('auto_compact_completed'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await s.say('four');
  await s.say('five');
  assert.deepEqual(s.sent(), ['rules+one', 'rules+two', 'three', 'rules+four', 'five']);
  assert.equal(s.compacted, 2);
});

test('another session\'s compaction is ignored', async (t) => {
  const s = await openWithRules(t, 'grok', {
    onPrompt: (_text, send) => send({ method: '_x.ai/session_notification', params: { sessionId: 'child', update: { sessionUpdate: 'auto_compact_completed' } } }),
  });
  await s.say('one');
  await s.say('two');
  assert.deepEqual(s.sent(), ['rules+one', 'two']);
  assert.equal(s.compacted, 0);
});

test('repeated rules wait for a plain message: a slash command or skill must stay first in its prompt', async (t) => {
  const s = await openWithRules(t, 'opencode');
  await s.say('one');
  await s.compact();
  await s.say('/review src');
  await s.say('check it', [{ type: 'skill', name: 'review', path: '/skills/review/SKILL.md' }]);
  await s.say('/home/me/app.ts is broken');
  await s.say('thanks');
  assert.deepEqual(s.sent(), ['rules+one', '/compact', '/review src', '/review check it', 'rules+/home/me/app.ts is broken', 'thanks']);
});

const AGY_BEFORE = [...Array.from({ length: 30 }, (_, i) => `// line ${i + 1}`), 'exports.add = (a, b) => a - b;', ''].join('\n');
const AGY_AFTER = AGY_BEFORE.replace('a - b', 'a + b');
const AGY_EDIT = { Path: 'C:\\repo\\calc.js', Replacement: 'exports.add = (a, b) => a + b;', Target: 'exports.add = (a, b) => a - b;' };
const AGY_BIG = Array.from({ length: 400 }, (_, i) => `row ${i} ${'x'.repeat(20)}`).join('\n') + '\n';
/** As captured from `agy acp`: the first report has the input only, the completion carries whole-file texts. */
const AGY_UPDATES = [
  { sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'read', title: 'File calc.js', status: 'in_progress', rawInput: { Path: 'C:\\repo\\calc.js' } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'r1', kind: 'read', title: 'File /C:/repo/calc.js', status: 'completed', rawInput: { Path: 'C:\\repo\\calc.js' }, content: [{ type: 'content', content: { type: 'text', text: 'body' } }] },
  { sessionUpdate: 'tool_call', toolCallId: 'e1', kind: 'edit', title: 'File calc.js', status: 'in_progress', rawInput: AGY_EDIT },
  { sessionUpdate: 'tool_call_update', toolCallId: 'e1', kind: 'edit', title: 'File /C:/repo/calc.js', status: 'completed', rawInput: AGY_EDIT, rawOutput: {}, content: [{ type: 'diff', path: '/C:/repo/calc.js', oldText: AGY_BEFORE, newText: AGY_AFTER }] },
  { sessionUpdate: 'tool_call', toolCallId: 'w1', kind: 'edit', title: 'File big.txt', status: 'in_progress', rawInput: { Content: AGY_BIG, Overwrite: true, Path: 'C:\\repo\\big.txt' } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'w1', kind: 'edit', title: 'File /C:/repo/big.txt', status: 'completed', rawInput: { Content: AGY_BIG, Overwrite: true, Path: 'C:\\repo\\big.txt' }, rawOutput: {}, content: [{ type: 'diff', path: '/C:/repo/big.txt', newText: AGY_BIG }] },
  { sessionUpdate: 'tool_call', toolCallId: 'f1', kind: 'edit', title: 'File calc.js', status: 'in_progress', rawInput: { Edits: [{ Replacement: 'b\nb2', Target: 'a' }, { Replacement: 'd', Target: 'c' }], Path: 'C:\\repo\\calc.js' } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'f1', kind: 'edit', title: 'File /C:/repo/calc.js', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'no edits were applied' } }] },
];

function checkAgyEdits(items) {
  const by = Object.fromEntries(items.map((item) => [item.id, item]));
  assert.equal(by['tool:r1'].kind, 'tool_call', 'a read with the same title stays a read');
  const edit = by['tool:e1'];
  assert.equal(edit.kind, 'file_change');
  assert.equal(edit.status, 'completed');
  assert.deepEqual(edit.files.map(({ path, change, added, removed }) => ({ path, change, added, removed })), [{ path: 'C:/repo/calc.js', change: 'update', added: 1, removed: 1 }]);
  assert.match(edit.files[0].diff, /^@@ -28,4 \+28,4 @@$/m, 'the hunk sits at its real line');
  const write = by['tool:w1'];
  assert.deepEqual([write.kind, write.files[0].change, write.files[0].added, write.files[0].truncated], ['file_change', 'add', 400, false]);
  const failed = by['tool:f1'];
  assert.deepEqual([failed.kind, failed.status, failed.error, failed.files[0].added, failed.files[0].removed], ['file_change', 'failed', 'no edits were applied', 3, 2]);
}

test('Antigravity edits and writes become file changes with the real diff, live and replayed', async () => {
  const { acp, rec } = await openDriver('antigravity', {
    sessionNew: AGY_MODES(),
    onPrompt: (_text, send) => { for (const update of AGY_UPDATES) send({ method: 'session/update', params: { sessionId: 's1', update } }); },
  });
  const timeline = new WorkerTimeline({ workerHandle: 'w', cliId: 'antigravity', model: null, readOnly: false });
  timeline.beginTurn({ dispatchId: 'k', prompt: 'go' });
  const live = [];
  rec.events.onTimeline = (_key, event) => { timeline.apply(event); if (event.type === 'item' && event.item.id === 'tool:e1') live.push(event.item); };
  await acp.startTurn({ turnKey: 'k', prompt: 'go' });
  await rec.finished;
  assert.deepEqual([live[0].kind, live[0].status, live[0].files[0].path], ['file_change', 'running', AGY_EDIT.Path], 'the row shows while the edit runs');
  checkAgyEdits(timeline.snapshot().turns[0].items);
  await acp.close();

  checkAgyEdits(acpReplayTimeline('s', 'antigravity', {
    providerSessionId: 's1', readOnly: false, updates: [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'go' } }, ...AGY_UPDATES],
  }).turns[0].items);
});

const FULL = Array.from({ length: 400 }, (_, i) => `row ${i} ${'x'.repeat(20)}`).join('\n') + '\n';
const FULL_TEXT = { type: 'content', content: { type: 'text', text: 'ok' } };
/** As captured from `grok agent stdio`: the first report has no kind or diff, and a diff holds only the replaced text. */
const GROK_UPDATES = [
  { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'read_file', rawInput: { target_file: 'C:\\repo\\calc.js' } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'r1', kind: 'read', title: 'Read', rawInput: { variant: 'ReadFile', target_file: 'C:\\repo\\calc.js' } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed', content: [FULL_TEXT] },
  { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'search_replace', rawInput: { file_path: 'C:\\repo\\calc.js', old_string: 'a - b', new_string: 'a + b' } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'e1', kind: 'edit', title: 'Edit calc.js', rawInput: { variant: 'SearchReplace', file_path: 'C:\\repo\\calc.js' }, content: [{ type: 'diff', path: 'C:\\repo\\calc.js', oldText: 'a - b', newText: 'a + b', _meta: { old_line: 31, new_line: 31 } }] },
  { sessionUpdate: 'tool_call', toolCallId: 'w1', title: 'write', rawInput: { file_path: 'C:\\repo\\big.txt', content: FULL } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'w1', kind: 'edit', title: 'Write big.txt', content: [{ type: 'diff', path: 'C:\\repo\\big.txt', oldText: '', newText: FULL }] },
  { sessionUpdate: 'tool_call_update', toolCallId: 'w1', status: 'completed', content: [{ type: 'diff', path: 'C:\\repo\\big.txt', oldText: '', newText: FULL }] },
  { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed', content: [{ type: 'diff', path: 'C:\\repo\\calc.js', oldText: 'a - b', newText: 'a + b', _meta: { details: [
    { old_string: 'a - b', new_string: 'a + b', old_line: 31, new_line: 31 }, { old_string: 'a - b', new_string: 'a + b', old_line: 40, new_line: 40 },
  ] } }] },
];
/** As captured from `opencode acp`: the first report is empty, an edit's diff comes on completion and a write never has one. */
const OPENCODE_UPDATES = [
  { sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'read', title: 'read', status: 'pending', rawInput: {} },
  { sessionUpdate: 'tool_call_update', toolCallId: 'r1', kind: 'read', title: 'read', status: 'in_progress', rawInput: { path: 'C:\\repo\\calc.js' } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed', content: [FULL_TEXT] },
  { sessionUpdate: 'tool_call', toolCallId: 'e1', kind: 'edit', title: 'edit', status: 'pending', rawInput: {} },
  { sessionUpdate: 'tool_call', toolCallId: 'w1', kind: 'edit', title: 'write', status: 'pending', rawInput: {} },
  { sessionUpdate: 'tool_call_update', toolCallId: 'e1', kind: 'edit', title: 'edit', status: 'in_progress', rawInput: { path: 'C:\\repo\\calc.js', oldString: 'a - b', newString: 'a + b' } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'w1', kind: 'edit', title: 'write', status: 'in_progress', rawInput: { path: 'C:\\repo\\big.txt', content: FULL } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'w1', status: 'completed', content: [FULL_TEXT] },
  { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed', content: [FULL_TEXT, { type: 'diff', path: 'C:\\repo\\calc.js', oldText: AGY_BEFORE, newText: AGY_AFTER }] },
  { sessionUpdate: 'tool_call', toolCallId: 'f1', kind: 'edit', title: 'edit', status: 'pending', rawInput: {} },
  { sessionUpdate: 'tool_call_update', toolCallId: 'f1', kind: 'edit', title: 'edit', status: 'in_progress', rawInput: { path: 'C:\\repo\\calc.js', oldString: 'x', newString: 'y' } },
  { sessionUpdate: 'tool_call_update', toolCallId: 'f1', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'oldString not found' } }] },
];

for (const [driver, updates, hunks, stats] of [
  ['grok', GROK_UPDATES, ['@@ -31,1 +31,1 @@', '@@ -40,1 +40,1 @@'], [2, 2]],
  ['opencode', OPENCODE_UPDATES, ['@@ -28,4 +28,4 @@'], [1, 1]],
]) {
  test(`${driver} edits opened as plain tool calls turn into file changes in place`, async () => {
    const check = (items) => {
      assert.deepEqual(items.map((item) => item.id), driver === 'grok' ? ['tool:r1', 'tool:e1', 'tool:w1'] : ['tool:r1', 'tool:e1', 'tool:w1', 'tool:f1']);
      const [read, edit, write, failed] = items;
      assert.equal(read.kind, 'tool_call');
      assert.deepEqual([edit.kind, edit.status, edit.files[0].path, edit.files[0].change, edit.files[0].added, edit.files[0].removed], ['file_change', 'completed', 'C:\\repo\\calc.js', 'update', ...stats]);
      assert.deepEqual(edit.files[0].diff.split('\n').filter((line) => line.startsWith('@@')), hunks);
      assert.deepEqual([write.kind, write.status, write.files[0].change, write.files[0].added], ['file_change', 'completed', 'add', 400]);
      assert.equal('args' in write || Boolean(write.fullText?.args), false, 'nothing of the plain call is left');
      if (failed) assert.deepEqual([failed.kind, failed.status, failed.error], ['file_change', 'failed', 'oldString not found']);
    };
    const { acp, rec } = await openDriver(driver, {
      sessionNew: driver === 'opencode' ? OPENCODE_SESSION : AGY_MODES(),
      onPrompt: (_text, send) => { for (const update of updates) send({ method: 'session/update', params: { sessionId: 's1', update } }); },
    });
    const stored = new Map();
    const timeline = new WorkerTimeline({
      workerHandle: 'w', cliId: driver, model: null, readOnly: false,
      history: {
        turn() {}, item() {},
        text: ({ itemId, field, chunks }) => { if (chunks.length) stored.set(`${itemId}:${field}`, chunks.join('')); else stored.delete(`${itemId}:${field}`); },
      },
    });
    timeline.beginTurn({ dispatchId: 'k', prompt: 'go' });
    rec.events.onTimeline = (_key, event) => timeline.apply(event);
    await acp.startTurn({ turnKey: 'k', prompt: 'go' });
    await rec.finished;
    check(timeline.snapshot().turns[0].items);
    assert.equal(stored.has('tool:w1:args'), false, 'the full arguments of the plain call leave history');
    await acp.close();

    if (driver === 'opencode') {
      check(acpReplayTimeline('s', driver, {
        providerSessionId: 's1', readOnly: false, updates: [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'go' } }, ...updates],
      }).turns[0].items);
    }
  });
}

test('ACP unified diffs keep separate hunks, new files, deletions and very large rewrites', () => {
  const hunks = (diff) => diff.split('\n').filter((line) => line.startsWith('@@'));
  const lines = Array.from({ length: 40 }, (_, i) => `l${i + 1}`);
  const changed = lines.map((line, i) => (i === 4 || i === 29 ? `${line}!` : line));
  assert.deepEqual(hunks(acpUnifiedDiff('a', lines.join('\n'), changed.join('\n'))), ['@@ -2,7 +2,7 @@', '@@ -27,7 +27,7 @@']);
  assert.deepEqual(hunks(acpUnifiedDiff('a', null, 'x\ny\n')), ['@@ -0,0 +1,2 @@']);
  assert.deepEqual(hunks(acpUnifiedDiff('a', 'x\ny\n', '')), ['@@ -1,2 +0,0 @@']);
  assert.deepEqual(hunks(acpUnifiedDiff('a', 'x\n', 'x\n')), []);
  const many = Array.from({ length: 5_000 }, (_, i) => `a${i}`);
  const rewritten = acpUnifiedDiff('a', many.join('\n'), many.map((line) => `${line}!`).join('\n'));
  assert.deepEqual(hunks(rewritten), ['@@ -1,5000 +1,5000 @@']);
});
