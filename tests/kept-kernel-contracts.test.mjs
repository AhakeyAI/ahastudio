// Recovered contract & unit tests for kept shared kernel modules:
// - Multi-CLI drivers (ClaudeSessionDriver, AcpSessionDriver, CodexAppServerPilot) & ahaToolDecision
// - Secret redaction (ahaMcpSecrets, StreamingSecretRedactor, RedactedOutputBuffer, stderr tails)
// - Headless worker control tables parity with src/lib/session-capabilities.ts
// - WorkerTimeline secret redaction, output capping, archive trimming, and WorkerTimelinePatchCoalescer
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

import { nativeDriverEntries } from '../dist-electron/agent-drivers/driver-registry.js';
import { AcpSessionDriver } from '../dist-electron/agent-drivers/acp/acp-session-driver.js';
import { ACP_LAUNCH_SPECS } from '../dist-electron/agent-drivers/acp/acp-dialects.js';
import { AgentProcessHandle } from '../dist-electron/agent-drivers/agent-process.js';
import { CLAUDE_AHA_MCP_HOOK_ID } from '../dist-electron/agent-drivers/claude/claude-protocol.js';
import { ClaudeSessionDriver } from '../dist-electron/agent-drivers/claude/claude-session-driver.js';
import { AGENT_DRIVER_CAPABILITIES } from '../dist-electron/agent-drivers/driver-capabilities.js';
import {
  RedactedOutputBuffer,
  StreamingSecretRedactor,
  ahaMcpSecrets,
  redactAgentQuestions,
  redactSecrets,
  redactTimelineEvent,
} from '../dist-electron/agent-drivers/secret-redaction.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import {
  HEADLESS_WORKER_DRIVERS,
  ahaToolDecision,
  headlessWorkerControlsError,
} from '../dist-electron/orchestration/headless-workers.js';
import {
  TIMELINE_LIMITS,
  WorkerTimeline,
  WorkerTimelinePatchCoalescer,
  trimTimelineSnapshot,
} from '../dist-electron/orchestration/worker-timeline.js';

const here = dirname(fileURLToPath(import.meta.url));
const cwd = process.cwd();
const stderrSecret = 'pilot-stderr-credential-example-987654';

function makeFakeChild(onMessage) {
  const child = new EventEmitter();
  child.pid = 2_000_000_000;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    if (child.exitCode === null) {
      child.exitCode = 0;
      child.stdout.end();
      setImmediate(() => child.emit('close', 0, null));
    }
    return true;
  };
  const written = [];
  const backlog = [];
  const waiters = [];
  const send = (msg) => child.stdout.write(`${JSON.stringify(msg)}\n`);
  createInterface({ input: child.stdin }).on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    written.push(msg);
    const waiterIdx = waiters.findIndex((w) => w.match(msg));
    if (waiterIdx >= 0) {
      const [waiter] = waiters.splice(waiterIdx, 1);
      waiter.resolve(msg);
      return;
    }
    backlog.push(msg);
    onMessage?.(msg, { send, written, waitFor });
  });
  function waitFor(match) {
    const idx = backlog.findIndex(match);
    if (idx >= 0) return Promise.resolve(backlog.splice(idx, 1)[0]);
    return new Promise((resolve) => waiters.push({ match, resolve }));
  }
  return { child, written, send, waitFor };
}

function makeStderrChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, pid: null, kill() {},
  });
}

function recordCodexExit(exits) {
  return {
    onTurnStarted() {},
    onTurnCompleted() {},
    onRequest: async () => ({ decision: 'decline' }),
    onExit(reason, code) { exits.push({ reason, code }); },
  };
}

function longestLeakedFragment(text, secret) {
  let worst = 0;
  for (let i = 0; i < secret.length; i += 1) {
    for (let j = Math.max(i + 8, i + worst + 1); j <= secret.length; j += 1) {
      if (text.includes(secret.slice(i, j))) worst = j - i;
      else break;
    }
  }
  return worst;
}

async function until(read, timeout = 4_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await delay(20);
  }
  assert.fail('Expected condition did not appear in time');
}

async function openCodexDriver(t, { scenario = 'normal', onRequest, ...open } = {}) {
  const dir = mkdtempSync(join(cwd, '.codex-driver-test-'));
  const trace = join(dir, 'rpc.jsonl');
  const child = spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), scenario, trace], {
    cwd, stdio: 'pipe', windowsHide: true,
  });
  const turns = [];
  const requests = [];
  const session = new CodexAppServerPilot(child, {
    onTurnStarted() {},
    onTurnCompleted: (turnKey, result) => turns.push({ turnKey, ...result }),
    onRequest: async (_turnKey, request) => {
      requests.push(request);
      return onRequest ? onRequest(request) : { decision: 'decline' };
    },
    onExit() {},
  }, 850);
  t.after(async () => {
    await session.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const opened = session.open({ cwd, model: null, policy: 'read-only', ...open });
  const sent = (method) => readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
    .filter((message) => message.method === method).map((message) => message.params);
  return { session, opened, turns, requests, sent };
}

// ---------------------------------------------------------------------------
// Kernel 1: Custom MCP allowlists across Claude, ACP, and Codex drivers
// ---------------------------------------------------------------------------

test('ahaToolDecision honors explicit Swarm/Workstream approvedTools without legacy dispatch contract', () => {
  const swarmMemberTools = ['swarm', 'post_message', 'read_board', 'board_wait'];
  for (const tool of swarmMemberTools) {
    assert.equal(ahaToolDecision('worker', tool, 'workspace-write', { approvedTools: swarmMemberTools }), 'allow');
    assert.equal(ahaToolDecision('worker', tool, 'full-auto', { approvedTools: swarmMemberTools }), 'allow');
  }
  assert.equal(ahaToolDecision('worker', 'report_done', 'workspace-write', { approvedTools: swarmMemberTools }), 'ask');
  assert.equal(ahaToolDecision('worker', 'report_done', 'full-auto', { approvedTools: swarmMemberTools }), 'deny');
  assert.equal(ahaToolDecision('worker', 'post_message', 'workspace-write', { approvedTools: [] }), 'ask');
  assert.equal(ahaToolDecision('worker', 'post_message', 'full-auto', { approvedTools: [] }), 'deny');
  assert.equal(ahaToolDecision('coordinator', 'swarm', 'full-auto', { approvedTools: [] }), 'allow');
});

test('ClaudeSessionDriver supports custom approvedTools and requiredTool=null', async () => {
  const replies = {};
  let completed = 0;
  const hostRequests = [];
  const fake = makeFakeChild(async (msg, io) => {
    if (msg.type === 'control_request') {
      const sub = msg.request?.subtype;
      if (sub === 'initialize') {
        io.send({
          type: 'control_response',
          response: { subtype: 'success', request_id: msg.request_id, response: { current_permission_mode: 'default', models: [] } },
        });
      } else if (sub === 'set_permission_mode') {
        io.send({
          type: 'control_response',
          response: { subtype: 'success', request_id: msg.request_id, response: { mode: msg.request.mode } },
        });
      } else {
        io.send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      }
      return;
    }
    if (msg.type === 'user') {
      io.send({
        type: 'control_request',
        request_id: 'hook-1',
        request: { subtype: 'hook_callback', callback_id: CLAUDE_AHA_MCP_HOOK_ID, tool_use_id: 'tu_1', input: { tool_name: 'mcp__aha__swarm', tool_input: {} } },
      });
      replies.allowHook = (await io.waitFor((m) => m.type === 'control_response' && m.response?.request_id === 'hook-1')).response.response;

      io.send({
        type: 'control_request',
        request_id: 'hook-2',
        request: { subtype: 'hook_callback', callback_id: CLAUDE_AHA_MCP_HOOK_ID, tool_use_id: 'tu_2', input: { tool_name: 'mcp__aha__report_done', tool_input: {} } },
      });
      replies.askHook = (await io.waitFor((m) => m.type === 'control_response' && m.response?.request_id === 'hook-2')).response.response;

      io.send({
        type: 'control_request',
        request_id: 'perm-1',
        request: { subtype: 'can_use_tool', tool_name: 'mcp__aha__report_done', tool_use_id: 'tu_2', input: {} },
      });
      replies.reportPerm = (await io.waitFor((m) => m.type === 'control_response' && m.response?.request_id === 'perm-1')).response.response;

      io.send({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
    }
  });

  const driver = new ClaudeSessionDriver(
    fake.child,
    {
      onTurnStarted() {},
      onTurnCompleted() { completed += 1; },
      onRequest: async (_turnKey, req) => {
        hostRequests.push(req.method);
        return { decision: 'decline', reason: 'not in Swarm allowlist' };
      },
      onExit() {},
    },
    {
      sessionId: 'swarm-claude-1',
      policy: 'workspace-write',
      ahaMcp: { role: 'worker', requiredTool: null, approvedTools: ['swarm', 'post_message'] },
    },
  );

  const sessionId = await driver.open({ cwd, model: null, policy: 'workspace-write' });
  assert.equal(sessionId, 'swarm-claude-1');
  assert.equal(fake.written.some((m) => m.request?.subtype === 'mcp_status'), false);

  const delivery = await driver.startTurn({ turnKey: 'swarm-turn-1', prompt: 'hello' });
  assert.equal(delivery.status, 'accepted');
  await driver.waitForIdle(5_000);
  assert.equal(completed, 1);

  assert.equal(replies.allowHook?.hookSpecificOutput?.permissionDecision, 'allow');
  assert.deepEqual(replies.askHook, {}, 'unapproved tool falls through to can_use_tool');
  assert.equal(replies.reportPerm?.behavior, 'deny');
  assert.deepEqual(hostRequests, ['claude/mcp__aha__report_done']);
  await driver.close();
});

test('AcpSessionDriver supports custom approvedTools', async () => {
  const hostRequests = [];
  const replies = {};
  let completed = 0;
  const fake = makeFakeChild(async (msg, io) => {
    if (msg.method === 'initialize') {
      io.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === 'session/new') {
      io.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-swarm-1' } });
    } else if (msg.method === 'session/prompt') {
      io.send({
        jsonrpc: '2.0',
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: 'acp-swarm-1',
          toolCall: { toolCallId: 'tc-1', title: 'aha__post_message', kind: 'other', rawInput: { text: 'hi' } },
          options: [
            { optionId: 'allow-once', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      replies.allow = (await io.waitFor((m) => m.id === 'perm-1' && !m.method)).result;

      io.send({
        jsonrpc: '2.0',
        id: 'perm-2',
        method: 'session/request_permission',
        params: {
          sessionId: 'acp-swarm-1',
          toolCall: { toolCallId: 'tc-2', title: 'aha__report_done', kind: 'other', rawInput: {} },
          options: [
            { optionId: 'allow-once', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      replies.deny = (await io.waitFor((m) => m.id === 'perm-2' && !m.method)).result;

      io.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  });

  const driver = new AcpSessionDriver(
    fake.child,
    ACP_LAUNCH_SPECS.grok,
    {
      onTurnStarted() {},
      onTurnCompleted() { completed += 1; },
      onRequest: async (_turnKey, req) => {
        hostRequests.push(req.method);
        return { decision: 'decline', reason: 'not approved' };
      },
      onExit() {},
    },
    { ahaMcp: { role: 'worker', serverName: 'aha', approvedTools: ['post_message'] } },
  );

  assert.equal(await driver.open({ cwd, model: null, policy: 'workspace-write' }), 'acp-swarm-1');
  assert.equal((await driver.startTurn({ turnKey: 'acp-turn-1', prompt: 'hello' })).status, 'accepted');
  await driver.waitForIdle(5_000);
  assert.equal(completed, 1);
  assert.equal(replies.allow?.outcome?.optionId, 'allow-once');
  assert.equal(replies.deny?.outcome?.optionId, 'reject-once');
  assert.equal(hostRequests.length, 1);
  await driver.close();
});

test('direct driver construction rejects incomplete or malformed tool lists immediately', () => {
  const claude = ahaMcp => new ClaudeSessionDriver(makeFakeChild().child, {}, { ahaMcp });
  const acp = ahaMcp => new AcpSessionDriver(makeFakeChild().child, ACP_LAUNCH_SPECS.grok, {}, { ahaMcp });
  assert.throws(() => claude({ role: 'worker', approvedTools: [] }), /requiredTool/);
  for (const approvedTools of [undefined, 'SendMessage', [42], [' send'], ['send '], ['send.message'], Array(1)]) {
    const config = { role: 'worker', requiredTool: null, approvedTools };
    assert.throws(() => claude(config), /approvedTools/);
    assert.throws(() => acp(config), /approvedTools/);
  }
});

test('Claude and ACP require explicit MCP configuration before spawning', () => {
  for (const [config, expected] of [[{ requiredTool: null }, /approvedTools/], [{ approvedTools: [] }, /requiredTool/]]) {
    const entries = nativeDriverEntries({ coordinatorMcp: () => config });
    for (const id of ['claude', 'antigravity', 'grok']) {
      const entry = entries.find(driver => driver.id === id);
      assert.throws(() => entry.launch('test', cwd, {}, { policy: 'workspace-write', workstreamId: 'ws' }), expected);
    }
  }
});

test('Antigravity asks the host for a tool list that never changes; Claude and Grok keep the refreshed one', () => {
  const asked = {};
  const entries = nativeDriverEntries({ coordinatorMcp: (id, options) => { asked[id] = options; throw new Error('stop before spawning'); } });
  for (const id of ['claude', 'antigravity', 'grok']) {
    assert.throws(() => entries.find((entry) => entry.id === id).launch(id, cwd, {}, { policy: 'workspace-write', workstreamId: 'ws' }), /stop before spawning/);
  }
  assert.deepEqual(asked, { claude: { workstreamId: 'ws' }, antigravity: { workstreamId: 'ws', fixedToolList: true }, grok: { workstreamId: 'ws' } });
});

test('CodexAppServerPilot supports requiredMcpTool=null without checking legacy report_done', async () => {
  const fake = makeFakeChild((msg, io) => {
    if (msg.method === 'initialize') {
      io.send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'thread/start') {
      io.send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { thread: { id: 'codex-swarm-1' }, approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' } },
      });
    }
  });
  const pilot = new CodexAppServerPilot(fake.child, recordCodexExit([]), 5_000, [], null);
  assert.equal(await pilot.open({ cwd, model: null, policy: 'workspace-write' }), 'codex-swarm-1');
  assert.equal(fake.written.some((m) => m.method === 'mcpServerStatus/list'), false);
  assert.equal(pilot.redactText('clean text'), 'clean text');
  await pilot.close();
});

// ---------------------------------------------------------------------------
// Kernel 1: Secret redaction & streaming buffer safety
// ---------------------------------------------------------------------------

test('ahaMcpSecrets, redactSecrets, timeline/question redaction, and AgentProcessHandle boundary safety', async () => {
  assert.deepEqual(ahaMcpSecrets(undefined), []);
  assert.deepEqual(ahaMcpSecrets(undefined, ['explicit-1', '', 'explicit-1', 'explicit-2']), ['explicit-1', 'explicit-2']);
  assert.deepEqual(
    ahaMcpSecrets(
      {
        AHA_WORKER_TOKEN: 'w-tok',
        AHA_SESSION_TOKEN: '',
        AHA_AGENT_HOOK_TOKEN: 'h-tok',
        AHA_SWARM_TOKEN: 'swarm-tok-abcdef',
        AHA_UNRELATED: 'ignored',
      },
      ['swarm-tok-abcdef', 'custom-secret-1234', ''],
    ),
    ['w-tok', 'h-tok', 'swarm-tok-abcdef', 'custom-secret-1234'],
  );

  assert.equal(redactSecrets('a=tok_extended b=tok', ['tok', 'tok_extended']), 'a=<redacted> b=<redacted>');
  assert.equal(redactSecrets('untouched', ['']), 'untouched');
  const overlapOnce = redactSecrets('Bearer long_swarm_token_xyz and short=red', ['long_swarm_token_xyz', 'red']);
  assert.equal(overlapOnce, 'Bearer <redacted> and short=<redacted>');
  assert.equal(redactSecrets(overlapOnce, ['long_swarm_token_xyz', 'red']), overlapOnce);
  assert.equal(redactSecrets(redactSecrets('k=ed', ['ed']), ['ed']), 'k=<redacted>');
  const metaSecret = 'tok$1+(a)[b]?.*\\end';
  assert.equal(redactSecrets(`val=${metaSecret}!`, [metaSecret]), 'val=<redacted>!');

  const combinedSecrets = ahaMcpSecrets({ AHA_SWARM_TOKEN: 'swarm-tok-abcdef' }, ['custom-secret-1234']);
  const redactedEvent = JSON.stringify(redactTimelineEvent({
    type: 'item',
    item: { id: 'cmd-1', kind: 'command', command: 'curl -H "x-token: swarm-tok-abcdef"', output: 'err custom-secret-1234', status: 'completed' },
  }, combinedSecrets));
  assert.equal(redactedEvent.includes('swarm-tok-abcdef'), false);
  assert.equal(redactedEvent.includes('custom-secret-1234'), false);
  assert.ok(redactedEvent.includes('<redacted>'));

  const redactedQuestions = redactAgentQuestions([{
    id: 'q1', header: 'Header swarm-tok-abcdef', prompt: 'Prompt custom-secret-1234', allowOther: false,
    options: [{ label: 'Opt swarm-tok-abcdef', description: 'Desc custom-secret-1234' }],
  }], combinedSecrets);
  assert.equal(redactedQuestions[0].options[0].label, 'Opt <redacted>');
  assert.equal(redactedQuestions[0].options[0].description, 'Desc <redacted>');

  const tok = 'aha_swarm_secret_token_9876543210abcdef';
  const fakeChild = makeStderrChild();
  const handle = new AgentProcessHandle(fakeChild, [tok]);
  fakeChild.stderr.write(tok + 'z'.repeat(4096 - 10));
  await delay(20);
  const stderrTail = handle.stderrTail((text) => redactSecrets(text, [tok]));
  assert.equal(stderrTail.includes(tok.slice(-10)), false, 'boundary-straddling secret suffix must not leak');
  assert.ok(stderrTail.length <= 4096);
});

test('StreamingSecretRedactor never emits a secret fragment across any chunk split', () => {
  const long = 'a1b2c3d4'.repeat(8);
  const short = long.slice(0, 20);
  const secrets = [long, short, 'tok-<red'];
  const body = `start ${long} mid ${short}x ${long}${long} tail <redacted> tok-<red end `;
  const source = body + long.slice(0, 40);
  const expected = redactSecrets(body, secrets) + '<redacted>';
  for (let size = 1; size <= 70; size += 1) {
    const stream = new StreamingSecretRedactor(secrets);
    let out = '';
    for (let i = 0; i < source.length; i += size) {
      out += stream.push(source.slice(i, i + size));
      assert.equal(longestLeakedFragment(out, long), 0, `chunk size ${size}: emitted a fragment before flush`);
    }
    const flushed = out + stream.flush();
    assert.equal(longestLeakedFragment(flushed, long), 0, `chunk size ${size}: fragment after flush`);
    assert.equal(flushed, expected, `chunk size ${size}`);
  }
  assert.equal(new StreamingSecretRedactor([]).push('no secrets'), 'no secrets');
});

test('RedactedOutputBuffer keeps cursors stable while secrets stream in and the front is trimmed', () => {
  const secret = 'f0e1d2c3'.repeat(8);
  const source = Array.from({ length: 40 }, (_, i) => `line ${i} ${secret}\n`).join('');
  const buffer = new RedactedOutputBuffer([secret], 256);
  let cursor = 0;
  let collected = '';
  for (let i = 0; i < source.length; i += 7) {
    buffer.append(source.slice(i, i + 7));
    const page = buffer.slice(cursor, 50, false);
    assert.equal(page.truncated, false);
    collected += page.text;
    cursor = page.nextCursor;
    assert.equal(longestLeakedFragment(page.text, secret), 0);
  }
  buffer.settle();
  for (let page = buffer.slice(cursor, 50, false); page.text; page = buffer.slice(cursor, 50, false)) {
    collected += page.text;
    cursor = page.nextCursor;
  }
  assert.equal(collected, redactSecrets(source, [secret]));
  const screen = buffer.slice(0, 1, true);
  assert.ok(screen.text.length <= 256);
  assert.equal(longestLeakedFragment(screen.text, secret), 0);
});

test('stderr tails of AgentProcessHandle and CodexAppServerPilot never leak a cut-off secret', async () => {
  const secret = 'a1b2c3d4'.repeat(8);
  let worstHandle = 0;
  let worstCodex = 0;
  for (let pad = 0; pad < 65; pad += 1) {
    const payload = (secret + '\n').repeat(200) + 'y'.repeat(pad);

    const child = makeStderrChild();
    const handle = new AgentProcessHandle(child, [secret]);
    child.stderr.write(payload.slice(0, 1_000));
    child.stderr.write(payload.slice(1_000));
    await new Promise((resolve) => setImmediate(resolve));
    worstHandle = Math.max(worstHandle, longestLeakedFragment(handle.stderrTail(), secret));

    const fake = makeFakeChild(() => {});
    let exitSummary = '';
    const pilot = new CodexAppServerPilot(fake.child, {
      onTurnStarted() {}, onTurnCompleted() {}, onRequest: async () => ({ decision: 'decline' }),
      onExit(summary) { exitSummary = summary; },
    }, 5_000, [secret], null);
    fake.child.stderr.write(Buffer.from(payload));
    await new Promise((resolve) => setImmediate(resolve));
    fake.child.exitCode = 1;
    fake.child.emit('close', 1, null);
    await pilot.close().catch(() => {});
    assert.match(exitSummary, /Codex stderr:/);
    worstCodex = Math.max(worstCodex, longestLeakedFragment(exitSummary, secret));
  }
  assert.equal(worstHandle, 0, 'AgentProcessHandle stderr tail leaked a secret fragment');
  assert.equal(worstCodex, 0, 'Codex stderr tail leaked a secret fragment');
});

// ---------------------------------------------------------------------------
// Headless worker controls parity (electron/orchestration/headless-workers.ts <-> src/lib/session-capabilities.ts)
// ---------------------------------------------------------------------------

test('headless worker control tables and renderer capability mirror stay in step', async (t) => {
  for (const driver of HEADLESS_WORKER_DRIVERS) {
    const caps = AGENT_DRIVER_CAPABILITIES[driver];
    for (const policy of ['read-only', 'workspace-write', 'full-auto']) {
      assert.equal(headlessWorkerControlsError(driver, { policy }) === null, caps.policies.includes(policy), `${driver} ${policy}`);
    }
    assert.equal(headlessWorkerControlsError(driver, { network: true }) === null, caps.network, `${driver} network`);
    assert.equal(headlessWorkerControlsError(driver, { network: false }), null, 'turning network off is always allowed');
  }
  assert.match(headlessWorkerControlsError('grok', { policy: 'read-only' }), /Grok headless Workers do not support the read-only policy/);
  assert.match(headlessWorkerControlsError('antigravity', { policy: 'read-only' }), /Antigravity/);
  assert.match(headlessWorkerControlsError('claude', { network: true }), /cannot enable network access/);
  assert.equal(headlessWorkerControlsError('codex', { policy: 'full-auto', network: true }), null);

  const dir = mkdtempSync(join(tmpdir(), 'aha-sess-caps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = readFileSync(join(here, '..', 'src', 'lib', 'session-capabilities.ts'), 'utf8');
  const outFile = join(dir, 'session-capabilities.mjs');
  writeFileSync(outFile, ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText);
  const caps = await import(pathToFileURL(outFile).href);
  for (const driver of HEADLESS_WORKER_DRIVERS) {
    assert.deepEqual(caps.headlessWorkerControls(driver), {
      policies: AGENT_DRIVER_CAPABILITIES[driver].policies,
      network: AGENT_DRIVER_CAPABILITIES[driver].network,
      supportsSteer: AGENT_DRIVER_CAPABILITIES[driver].supportsSteer,
    }, `renderer mirror for ${driver}`);
  }
  for (const driver of ['opencode', 'pi', null, 'unknown']) {
    assert.equal(caps.headlessWorkerControls(driver), null, String(driver));
  }
});

// ---------------------------------------------------------------------------
// CodexAppServerPilot unit tests & WorkerTimeline / Coalescer
// ---------------------------------------------------------------------------

test('CodexAppServerPilot close reuses a bounded wait when neither child error nor close arrives', { timeout: 7_000 }, async () => {
  const child = makeStderrChild();
  child.pid = 1;
  const exits = [];
  let signals = 0;
  child.kill = (signal) => {
    assert.equal(signal, 'SIGKILL');
    signals += 1;
    return true;
  };
  const session = new CodexAppServerPilot(child, recordCodexExit(exits));
  const closing = session.close();
  assert.equal(session.close(true), closing);
  await closing;
  assert.equal(signals, 1);
  assert.equal(session.alive, false);
  assert.equal(child.stderr.destroyed, true);
  assert.match(exits[0].reason, /Timed out waiting for Codex app-server to close/);
});

test('CodexAppServerPilot maps each policy to sandbox/approval modes and switches policy/model per turn', async (t) => {
  const { session, opened, turns, sent } = await openCodexDriver(t, { policy: 'workspace-write', model: 'gpt-a' });
  await opened;
  const start = sent('thread/start')[0];
  assert.deepEqual([start.sandbox, start.approvalPolicy, start.model], ['workspace-write', 'on-request', 'gpt-a']);

  assert.equal((await session.startTurn({ turnKey: 'one', prompt: 'first' })).status, 'accepted');
  await until(() => turns.length === 1);
  assert.equal((await session.startTurn({
    turnKey: 'two', prompt: 'second', policy: 'full-auto', model: 'gpt-b', effort: 'high',
  })).status, 'accepted');
  await until(() => turns.length === 2);
  assert.equal((await session.startTurn({ turnKey: 'three', prompt: 'third' })).status, 'accepted');
  await until(() => turns.length === 3);

  const [first, second, third] = sent('turn/start');
  assert.deepEqual([first.sandboxPolicy.type, first.approvalPolicy, first.model], ['workspaceWrite', 'on-request', undefined]);
  assert.deepEqual(
    [second.sandboxPolicy.type, second.sandboxPolicy.networkAccess, second.approvalPolicy, second.model, second.effort],
    ['workspaceWrite', false, 'never', 'gpt-b', 'high'],
  );
  assert.equal(third.approvalPolicy, 'never');
});

test('CodexAppServerPilot fails open before any turn if Codex does not grant the requested sandbox', async (t) => {
  const { session, opened, sent } = await openCodexDriver(t, { scenario: 'sandbox-mismatch', policy: 'read-only' });
  await assert.rejects(opened, /did not confirm the requested read-only sandbox/);
  assert.equal(session.sessionId, null);
  assert.equal((await session.startTurn({ turnKey: 'one', prompt: 'nope' })).status, 'not_accepted');
  assert.equal(sent('turn/start').length, 0);
});

test('CodexAppServerPilot resume continues the thread and reports per-turn usage without a baseline', async (t) => {
  const { session, opened, turns, sent } = await openCodexDriver(t, { resumeSessionId: 'mock-thread-id', policy: 'workspace-write' });
  assert.equal(await opened, 'mock-thread-id');
  assert.equal(sent('thread/start').length, 0);
  const resume = sent('thread/resume')[0];
  assert.deepEqual([resume.threadId, resume.sandbox, resume.excludeTurns], ['mock-thread-id', 'workspace-write', true]);

  await session.startTurn({ turnKey: 'one', prompt: 'continue' });
  await until(() => turns.length === 1);
  assert.deepEqual(turns[0].usage, { inputTokens: 11, outputTokens: 3 });
});

test('CodexAppServerPilot answers questions through onRequest and blanks secret or declined ones', async (t) => {
  const { session, opened, turns, requests } = await openCodexDriver(t, {
    onRequest: (request) => (request.kind === 'question' && requests.length === 1
      ? { answers: { db: ['SQLite'] } } : { decision: 'decline' }),
  });
  await opened;
  await session.startTurn({ turnKey: 'one', prompt: 'ASK_A_QUESTION' });
  await until(() => turns.length === 1);
  assert.equal(requests[0].kind, 'question');
  assert.equal(turns[0].finalText, 'answer: {"db":{"answers":["SQLite"]}}');
  assert.ok(requests[0].signal.aborted);

  await session.startTurn({ turnKey: 'two', prompt: 'ASK_A_QUESTION MULTI' });
  await until(() => turns.length === 2);
  assert.equal(requests[1].questions[0].multiSelect, true);
  assert.equal(turns[1].finalText, 'answer: {}');

  await session.startTurn({ turnKey: 'three', prompt: 'ASK_A_QUESTION SECRET' });
  await until(() => turns.length === 3);
  assert.equal(requests.length, 2, 'a secret question is never forwarded');
  assert.equal(turns[2].finalText, 'answer: {}');
});

test('CodexAppServerPilot includes bounded redacted stderr on startup failure and process exit', async () => {
  const child = makeStderrChild();
  const exits = [];
  const session = new CodexAppServerPilot(child, recordCodexExit(exits), 850, [stderrSecret]);
  const opening = session.open({ cwd, model: null, policy: 'read-only' });
  child.stderr.write(Buffer.from('discarded-prefix ' + 'a'.repeat(5_000)));
  child.stderr.write(Buffer.from('\nTOML denied credential=' + stderrSecret.slice(0, 10)));
  child.stderr.write(Buffer.from(stderrSecret.slice(10) + '\n末尾'));
  child.stdout.write(JSON.stringify({
    id: 1, error: { code: -32602, message: 'initialization rejected: ' + stderrSecret },
  }) + '\n');
  const checkSummary = (summary) => {
    assert.doesNotMatch(summary, /discarded-prefix|pilot-stderr-credential-example/);
    assert.match(summary, /TOML denied credential=<redacted>\n末尾/);
    assert.ok(Buffer.byteLength(summary.split('Codex stderr:\n')[1]) <= 4_096);
    return true;
  };
  await assert.rejects(opening, (error) => checkSummary(error.message));
  assert.equal(session.alive, true);
  child.exitCode = 1;
  child.emit('close', 1, null);
  await session.close();
  assert.equal(exits.length, 1);
  assert.equal(exits[0].code, 1);
  checkSummary(exits[0].reason);
});

test('WorkerTimeline redacts secrets split across deltas, caps oversized output, and trims archives', () => {
  const timeline = new WorkerTimeline({
    workerHandle: 'w', cliId: 'codex', model: null, readOnly: true,
    redact: (text) => text.replaceAll(stderrSecret, '<redacted>'),
  });
  timeline.beginTurn({ dispatchId: 'd1', prompt: 'prompt with ' + stderrSecret });
  timeline.apply({ type: 'turn_started', turnId: 't1' });
  timeline.apply({ type: 'item', item: { id: 'c', kind: 'command', command: 'echo' } });
  timeline.apply({ type: 'delta', id: 'c', kind: 'command', field: 'output', delta: stderrSecret.slice(0, 9) });
  timeline.apply({ type: 'delta', id: 'c', kind: 'command', field: 'output', delta: stderrSecret.slice(9) + '\n' });
  let snapshot = timeline.snapshot();
  assert.equal(snapshot.turns[0].prompt, 'prompt with <redacted>');
  assert.equal(snapshot.turns[0].items[0].output, '<redacted>\n');
  timeline.apply({ type: 'delta', id: 'c', kind: 'command', field: 'output', delta: 'x'.repeat(TIMELINE_LIMITS.output + 10) + 'TAIL' });
  snapshot = timeline.snapshot();
  const command = snapshot.turns[0].items[0];
  assert.equal(command.outputTruncated, true);
  assert.ok(command.output.endsWith('TAIL'));
  assert.ok(command.output.length <= TIMELINE_LIMITS.output + 20);
  timeline.completeTurn({ turnId: 't1', status: 'completed' });
  assert.equal(timeline.snapshot().turns[0].items[0].status, 'completed');
  const archived = timeline.archive(8 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(archived)) <= 8 * 1024);
  assert.equal(archived.turns[0].itemsTrimmed, true);
  const tiny = trimTimelineSnapshot(timeline.snapshot(), 1024);
  assert.ok(tiny.turns.length >= 1);
});

test('WorkerTimelinePatchCoalescer merges streamed deltas into one detached patch per 30ms window', async () => {
  const sent = [];
  const coalescer = new WorkerTimelinePatchCoalescer((patch) => sent.push(patch), 30);
  const timeline = new WorkerTimeline({
    workerHandle: 'w', cliId: 'codex', model: 'gpt', readOnly: true, onPatch: (change) => coalescer.push(change),
  });
  timeline.beginTurn({ dispatchId: 'd1', prompt: 'go' });
  for (let i = 0; i < 200; i += 1) {
    timeline.apply({ type: 'delta', id: 'm', kind: 'message', field: 'text', delta: String(i % 10) });
  }
  timeline.apply({ type: 'delta', id: 'r', kind: 'reasoning', field: 'summary', delta: 'think' });
  assert.equal(sent.length, 0);
  await delay(10);
  assert.equal(sent.length, 0);
  await delay(60);
  assert.equal(sent.length, 1);
  const [patch] = sent;
  assert.equal(patch.workerHandle, 'w');
  assert.equal(patch.seq, timeline.getHeader().seq);
  assert.equal(patch.turns.length, 1);
  assert.equal(patch.turns[0].key, 'd1#1');
  assert.deepEqual(patch.turns[0].items.map((item) => item.id), ['m', 'r']);
  assert.equal(patch.turns[0].items[0].text.length, 200);
  timeline.apply({ type: 'delta', id: 'm', kind: 'message', field: 'text', delta: '!' });
  patch.turns[0].items[0].text = 'mutated';
  assert.equal(timeline.snapshot().turns[0].items[0].text.length, 201, 'patches are detached copies');
  coalescer.dispose();
  await delay(60);
  assert.equal(sent.length, 1, 'dispose drops pending patches and timers');
  timeline.apply({ type: 'delta', id: 'm', kind: 'message', field: 'text', delta: '?' });
  await delay(60);
  assert.equal(sent.length, 1);
});
