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

/** A scripted ACP agent; `permissionOptions` makes each prompt ask once before ending the turn. */
function agent(child, { sessionNew, permissionOptions = null, refuseMode = null } = {}) {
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
        send({ id, result: { stopReason: 'end_turn' } });
        return;
      }
      const requestId = 900 + seen.length;
      pending.set(requestId, (reply) => {
        answers.push(reply.result);
        send({ id, result: { stopReason: 'end_turn' } });
      });
      send({ id: requestId, method: 'session/request_permission', params: {
        sessionId: 's1', toolCall: { toolCallId: 'tc1', kind: 'execute', title: 'Run tests', rawInput: { command: 'npm test' } },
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

  // Only an "always" option: the host does not answer; the person may keep it in a direct conversation.
  const alwaysOnly = [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }];
  const person = await openDriver('grok', {
    sessionNew: { sessionId: 's1' }, permissionOptions: alwaysOnly, onRequest: async () => ({ decision: 'accept' }),
    options: { executionScope: 'direct', permission: S('full-access') }, open: { permission: S('full-access'), executionScope: 'direct' },
  });
  await person.acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await person.rec.finished;
  assert.equal(person.rec.requests.length, 1);
  assert.deepEqual(person.io.answers[0], { outcome: { outcome: 'selected', optionId: 'always' } });
  await person.acp.close();

  // A sandboxed worker never stores an "always" grant, even when the person accepts.
  const worker = await openDriver('grok', {
    sessionNew: { sessionId: 's1' }, permissionOptions: alwaysOnly, onRequest: async () => ({ decision: 'accept' }),
    options: { permission: S('ask') }, open: { permission: S('ask') },
  });
  await worker.acp.startTurn({ turnKey: 'k1', prompt: 'go' });
  await worker.rec.finished;
  assert.deepEqual(worker.io.answers[0], { outcome: { outcome: 'cancelled' } });
  await worker.acp.close();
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
