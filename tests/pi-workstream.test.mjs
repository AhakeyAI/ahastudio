import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { directoryGuard } from '../dist-electron/artifact-host/room-turn.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

import {
  PI_BRIDGE_CONFIG_ENV, createPiBridgeEnv, stagePiAhaBridge, stagePiInstructionsFile,
} from '../dist-electron/agent-drivers/pi/pi-aha-bridge.js';
import { parsePiListModelsOutput, probePiModels } from '../dist-electron/agent-drivers/pi/pi-models.js';
import { PI_THINKING_LEVELS, PiSessionDriver, piRpcArgs } from '../dist-electron/agent-drivers/pi/pi-session-driver.js';
import { parseAgentModelSetting } from '../dist-electron/agent-runtime/model-settings.js';
import { resolveWorkerLaunchConfig } from '../dist-electron/orchestration/worker-launch-catalog.js';
import {
  AGENT_DRIVER_CAPABILITIES, driverCapabilities,
} from '../dist-electron/agent-drivers/driver-capabilities.js';
import {
  headlessWorkerCommand, launchHeadlessWorkerDriver,
} from '../dist-electron/agent-drivers/driver-registry.js';
import { resolveAgentCommand } from '../dist-electron/agent-drivers/agent-process.js';
import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js';
import { toolDefsFor } from '../dist-electron/agent-runtime/tool-defs.js';
import { hardBoundaryProblem } from '../dist-electron/agent-runtime/autonomy.js';
import {
  HEADLESS_WORKER_DRIVERS, headlessWorkerSupports, isHeadlessWorkerDriver,
} from '../dist-electron/orchestration/headless-workers.js';
import {
  evaluatePermissionRequest, isReadPermissionTool,
} from '../dist-electron/orchestration/permission-policy.js';
import {
  canServeAsOrchestrator, driverPolicyFor,
} from '../dist-electron/workstream/workstream-agent-runner.js';
import { WORKSTREAM_TOOL_DEFS } from '../dist-electron/workstream/workstream-tool-defs.js';
import { workstreamToolsForRole } from '../dist-electron/workstream/workstream-permissions.js';

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 77_001;
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    setImmediate(() => child.exit(0));
    return true;
  };
  child.exit = (code = 0, signal = null) => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.stdout.end();
    child.stderr.end();
    child.emit('close', code, signal);
  };
  return child;
}

function wire(child, onMessage) {
  const seen = [];
  let buf = '';
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      seen.push(msg);
      onMessage?.(msg);
    }
  });
  const send = (record) => child.stdout.write(`${JSON.stringify(record)}\n`);
  return { seen, send };
}

function recorder(onRequest, hardBoundaryChecker) {
  const timeline = [];
  const requests = [];
  const exits = [];
  let finishTurn;
  let finished = new Promise((resolve) => { finishTurn = resolve; });
  const resetFinished = () => { finished = new Promise((resolve) => { finishTurn = resolve; }); };
  const events = {
    ...(hardBoundaryChecker ? { hardBoundaryChecker } : {}),
    onTurnStarted: () => {},
    onTimeline: (_key, event) => timeline.push(event),
    onTurnCompleted: (_key, result) => finishTurn(result),
    onRequest: async (_key, req) => {
      requests.push(req);
      return onRequest ? onRequest(req) : { decision: 'accept' };
    },
    onExit: (reason, code) => exits.push({ reason, code }),
  };
  return { timeline, requests, exits, events, get finished() { return finished; }, resetFinished };
}

async function until(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('Pi capabilities, headless worker registration, read-only find policy, and RPC launch args', () => {
  assert.ok(HEADLESS_WORKER_DRIVERS.includes('pi'));
  assert.equal(isHeadlessWorkerDriver('pi'), true);
  assert.equal(headlessWorkerCommand('pi'), 'pi');
  assert.equal(canServeAsOrchestrator('pi'), true);
  assert.equal(driverCapabilities('pi').orchestration, true);
  assert.equal(driverCapabilities('pi').acceptsDeveloperContext, true);
  assert.equal(driverCapabilities('pi').asksNoApprovals, false);
  assert.equal(driverCapabilities('pi').readOnlyNeedsRelaunch, true);
  assert.equal(driverCapabilities('pi').policyNeedsRelaunch, false);
  assert.deepEqual(AGENT_DRIVER_CAPABILITIES.pi.policies, ['workspace-write', 'read-only', 'full-auto']);

  assert.equal(headlessWorkerSupports('pi', 'read-only'), true);
  assert.equal(headlessWorkerSupports('pi', 'workspace-write'), true);
  assert.equal(headlessWorkerSupports('pi', 'full-auto'), true);
  assert.equal(driverPolicyFor('pi', 'read-only'), 'read-only');
  assert.equal(driverPolicyFor('pi', 'full-auto'), 'workspace-write', 'sandbox-less Pi stays host-gated under full-auto');

  assert.equal(isReadPermissionTool('find'), true);
  const verdict = evaluatePermissionRequest(
    { toolName: 'find', paths: ['src'], cwd: 'C:\\repo\\wt' },
    { settings: { whitelistReadOnly: true, whitelistVerification: false, unattended: false, autoDenyAlertThreshold: 3 }, worktreePath: 'C:\\repo\\wt', verificationCommands: [] },
  );
  assert.equal(verdict.decision, 'allow');

  assert.deepEqual(
    piRpcArgs({
      policy: 'workspace-write', executionScope: 'sandboxed-worker',
      bridgeExtensionPath: '/rt/bridge.mjs', hasAhaTools: true, appendSystemPromptFile: '/rt/p.md', sessionFile: '/s.jsonl',
    }),
    ['--mode', 'rpc', '--no-extensions', '--no-approve', '--no-mcp', '--extension', '/rt/bridge.mjs', '--append-system-prompt', '/rt/p.md', '--session', '/s.jsonl'],
  );
  assert.deepEqual(
    piRpcArgs({
      policy: 'read-only', executionScope: 'sandboxed-worker',
      bridgeExtensionPath: '/rt/bridge.mjs', hasAhaTools: true,
    }),
    ['--mode', 'rpc', '--no-extensions', '--no-approve', '--no-mcp', '--tools', 'read,grep,find,ls,mcp__aha__*', '--extension', '/rt/bridge.mjs'],
  );
  assert.deepEqual(
    piRpcArgs({
      policy: 'read-only', executionScope: 'direct',
      bridgeExtensionPath: '/rt/bridge.mjs', hasAhaTools: true,
    }),
    ['--mode', 'rpc', '--tools', 'read,grep,find,ls,mcp__aha__*', '--no-mcp', '--extension', '/rt/bridge.mjs'],
  );
});

test('pi-aha-bridge extension: registers control-plane tools, wipes env token, handshakes, and fail-closes tool_call gate', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-pi-bridge-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const token = 'pi-bridge-secret-token-12345';
  const calls = [];
  const server = new AgentControlPlaneServer();
  server.mount({
    prefix: 'workstream',
    toolPattern: /^[A-Za-z0-9_]+$/,
    authenticate: (bearer) => (bearer === token ? { id: 'agent-1' } : null),
    dispatch: async (_caller, tool, args) => {
      calls.push({ tool, args });
      if (tool === '_context') {
        const names = ['SendMessage', 'ReadTask'];
        return { tools: names, toolDefs: toolDefsFor(WORKSTREAM_TOOL_DEFS, names), errorFormat: 'json' };
      }
      if (tool === 'SendMessage') return { delivered: 'queued', to: args.sessionId };
      throw Object.assign(new Error('not found'), { code: 'not_found' });
    },
    failure: (error) => ({ status: 400, body: { ok: false, code: 'not_found', error: error instanceof Error ? error.message : String(error) } }),
  });
  await server.listen();
  t.after(() => server.close());

  const bridgePath = stagePiAhaBridge(dir);
  assert.ok(existsSync(bridgePath));
  assert.equal(stagePiAhaBridge(dir), bridgePath, 'idempotent re-staging keeps path');

  const { sentinel, env } = createPiBridgeEnv({
    gate: true,
    mcp: { url: server.url('workstream'), token, requiredTool: 'SendMessage' },
  });

  // Load the staged ESM extension directly in a clean env/Symbol slot.
  const keptSymbol = Symbol.for('aha.piBridge.config.v1');
  const prevKept = globalThis[keptSymbol];
  delete globalThis[keptSymbol];
  process.env[PI_BRIDGE_CONFIG_ENV] = env[PI_BRIDGE_CONFIG_ENV];
  t.after(() => {
    delete process.env[PI_BRIDGE_CONFIG_ENV];
    if (prevKept === undefined) delete globalThis[keptSymbol];
    else globalThis[keptSymbol] = prevKept;
  });

  const registeredTools = new Map();
  const handlers = new Map();
  const fakePi = {
    registerTool: (def) => registeredTools.set(def.name, def),
    on: (name, fn) => handlers.set(name, fn),
  };

  const mod = await import(`${pathToFileURL(bridgePath).href}?t=${Date.now()}`);
  await mod.default(fakePi);

  assert.equal(process.env[PI_BRIDGE_CONFIG_ENV], undefined, 'bridge deletes its config env var immediately');
  assert.ok(registeredTools.has('mcp__aha__SendMessage'));
  assert.ok(registeredTools.has('mcp__aha__ReadTask'));
  assert.equal(registeredTools.get('mcp__aha__SendMessage').exposure, 'direct');

  // Invoke registered tool -> real loopback HTTP control plane round-trip.
  const okResult = await registeredTools.get('mcp__aha__SendMessage').execute('call-1', { sessionId: 'orchestrator', message: 'done' }, undefined);
  assert.equal(okResult.isError, undefined);
  assert.match(okResult.content[0].text, /"delivered": "queued"/);
  assert.equal(calls.some((c) => c.tool === 'SendMessage' && c.args.message === 'done'), true);

  const errResult = await registeredTools.get('mcp__aha__ReadTask').execute('call-2', { taskId: 'TASK-999' }, undefined);
  assert.equal(errResult.isError, true);
  assert.match(errResult.content[0].text, /"code": "not_found"/);

  // Verify session_start readiness handshake.
  const statuses = [];
  handlers.get('session_start')({ type: 'session_start' }, {
    ui: { setStatus: (key, value) => statuses.push({ key, value: JSON.parse(value) }) },
  });
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].key, sentinel);
  assert.deepEqual(statuses[0].value, { ready: true, gate: true, tools: ['SendMessage', 'ReadTask'] });

  // Verify tool_call gate: allow, deny with reason, and fail-closed on cancellation / invalid JSON.
  const toolCall = handlers.get('tool_call');
  const seenInputs = [];
  const allowOutcome = await toolCall({ toolName: 'edit', input: { path: 'a.ts' } }, {
    cwd: dir,
    ui: {
      input: async (title, payload) => {
        seenInputs.push({ title, payload: JSON.parse(payload) });
        return JSON.stringify({ allow: true });
      },
    },
  });
  assert.equal(allowOutcome, undefined);
  assert.equal(seenInputs[0].title, sentinel);
  assert.deepEqual(seenInputs[0].payload, { toolName: 'edit', input: { path: 'a.ts' }, cwd: dir });

  const denyOutcome = await toolCall({ toolName: 'bash', input: { command: 'git commit -m x' } }, {
    cwd: dir,
    ui: { input: async () => JSON.stringify({ allow: false, reason: 'git commit forbidden' }) },
  });
  assert.deepEqual(denyOutcome, { block: true, reason: 'git commit forbidden' });

  const cancelOutcome = await toolCall({ toolName: 'bash', input: { command: 'rm -rf .' } }, {
    cwd: dir,
    ui: { input: async () => undefined },
  });
  assert.equal(cancelOutcome.block, true, 'cancelled dialog fails closed');

  const malformedOutcome = await toolCall({ toolName: 'bash', input: { command: 'echo 1' } }, {
    cwd: dir,
    ui: { input: async () => 'not-json' },
  });
  assert.equal(malformedOutcome.block, true, 'malformed JSON fails closed');
});

test('PiSessionDriver: handshake fail-closed, direct live permission modes, worker boundaries, powershell/MCP timeline, and secret redaction', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-pi-driver-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worktree = join(dir, 'wt');
  const mainRepo = join(dir, 'main');
  const promptFile = stagePiInstructionsFile(dir, 'rules');
  assert.ok(existsSync(promptFile));

  // 1. Fail-closed when requiredTool is missing from bridge handshake.
  {
    const child = fakeChild();
    const rec = recorder();
    const sentinel = 'sentinel-missing-tool';
    const io = wire(child, (msg) => {
      if (msg.type === 'get_state') {
        io.send({ type: 'extension_ui_request', id: 's1', method: 'setStatus', statusKey: sentinel, statusText: JSON.stringify({ ready: true, gate: true, tools: ['ListTasks'] }) });
        io.send({ id: msg.id, type: 'response', command: 'get_state', success: true, data: { sessionFile: 's.jsonl' } });
      }
    });
    const driver = new PiSessionDriver(child, rec.events, {
      policy: 'workspace-write', executionScope: 'sandboxed-worker', bridgeSentinel: sentinel,
      ahaMcp: { role: 'worker', requiredTool: 'SendMessage', approvedTools: ['SendMessage'] },
    });
    await assert.rejects(driver.open({ cwd: worktree, model: null, policy: 'workspace-write' }), /缺少必需工具 SendMessage/);
    await driver.close();
  }

  // 2. Worker gate: approved Aha tool passes, hard boundary blocks git commit & main repo, valid command hits onRequest, secrets redacted, powershell & MCP rendered.
  {
    const child = fakeChild();
    const secret = 'tok-super-secret-999';
    const sentinel = 'sentinel-worker-12345';
    const rec = recorder(
      async (req) => (req.command === 'npm test' ? { decision: 'accept' } : { decision: 'decline', reason: 'person said no' }),
      (facts) => hardBoundaryProblem(facts, { worktreePath: worktree, repoRootPath: mainRepo }),
    );
    const uiReplies = [];
    const io = wire(child, (msg) => {
      if (msg.type === 'get_state') {
        io.send({ type: 'extension_ui_request', id: 's1', method: 'setStatus', statusKey: sentinel, statusText: JSON.stringify({ ready: true, gate: true, tools: ['SendMessage', 'ReadTask'] }) });
        io.send({ id: msg.id, type: 'response', command: 'get_state', success: true, data: { sessionFile: 'w.jsonl', isStreaming: false } });
      } else if (msg.type === 'get_available_models') {
        io.send({ id: msg.id, type: 'response', command: msg.type, success: true, data: { models: [] } });
      } else if (msg.type === 'prompt') {
        io.send({ id: msg.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
      } else if (msg.type === 'extension_ui_response') {
        uiReplies.push(msg);
      }
    });

    const driver = new PiSessionDriver(child, rec.events, {
      policy: 'workspace-write', executionScope: 'sandboxed-worker', bridgeSentinel: sentinel,
      ahaMcp: { role: 'worker', requiredTool: 'SendMessage', approvedTools: ['SendMessage', 'ReadTask'] },
      secrets: [secret, sentinel],
      cleanupFiles: [promptFile],
    });
    await driver.open({ cwd: worktree, model: null, policy: 'workspace-write' });
    assert.equal((await driver.startTurn({ turnKey: 't1', prompt: 'work' })).status, 'accepted');

    // Approved Aha tool -> auto-allowed without hitting onRequest.
    io.send({ type: 'extension_ui_request', id: 'g1', method: 'input', title: sentinel, placeholder: JSON.stringify({ toolName: 'mcp__aha__SendMessage', input: { sessionId: 'orchestrator', message: 'hi' }, cwd: worktree }) });
    // Hard boundary: git commit -> blocked directly without hitting onRequest.
    io.send({ type: 'extension_ui_request', id: 'g2', method: 'input', title: sentinel, placeholder: JSON.stringify({ toolName: 'powershell', input: { command: 'git commit -m hack' }, cwd: worktree }) });
    // Hard boundary: write outside worktree into mainRepo -> blocked directly.
    io.send({ type: 'extension_ui_request', id: 'g3', method: 'input', title: sentinel, placeholder: JSON.stringify({ toolName: 'write', input: { path: join(mainRepo, 'x.ts') }, cwd: worktree }) });
    // Valid command inside worktree -> reaches onRequest and accepted.
    io.send({ type: 'extension_ui_request', id: 'g4', method: 'input', title: sentinel, placeholder: JSON.stringify({ toolName: 'powershell', input: { command: 'npm test' }, cwd: worktree }) });
    // Declined command -> returns person's decline reason.
    io.send({ type: 'extension_ui_request', id: 'g5', method: 'input', title: sentinel, placeholder: JSON.stringify({ toolName: 'bash', input: { command: 'curl https://evil.test' }, cwd: worktree }) });

    await until(() => uiReplies.length === 5);
    const replyById = Object.fromEntries(uiReplies.map((r) => [r.id, JSON.parse(r.value)]));
    assert.equal(replyById.g1.allow, true);
    assert.equal(replyById.g2.allow, false);
    assert.match(replyById.g2.reason, /git commit/);
    assert.equal(replyById.g3.allow, false);
    assert.match(replyById.g3.reason, /worktree/);
    assert.equal(replyById.g4.allow, true);
    assert.equal(replyById.g5.allow, false);
    assert.equal(replyById.g5.reason, 'person said no');
    assert.deepEqual(rec.requests.map((r) => [r.method, r.command]), [
      ['pi/powershell', 'npm test'],
      ['pi/bash', 'curl https://evil.test'],
    ]);

    // Timeline rendering for powershell, MCP tool, and secret redaction.
    io.send({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'powershell', args: { command: `echo ${secret}` } });
    io.send({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'powershell', args: { command: `echo ${secret}` }, result: { content: [{ type: 'text', text: `out ${secret}` }] }, isError: false });
    io.send({ type: 'tool_execution_start', toolCallId: 'c2', toolName: 'mcp__aha__SendMessage', args: { sessionId: 'orchestrator', message: 'done' } });
    io.send({ type: 'message_start', message: { role: 'assistant' } });
    io.send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: `token=${secret} gate=${sentinel}` } });
    io.send({ type: 'agent_settled' });
    const done = await rec.finished;

    assert.equal(done.finalText.includes(secret), false, 'finalText redacted');
    assert.equal(done.finalText.includes(sentinel), false, 'sentinel redacted');
    assert.equal(driver.read('t1').text.includes(secret), false, 'output buffer redacted');
    const cmdItems = rec.timeline.filter((e) => e.type === 'item' && e.item.kind === 'command');
    assert.ok(cmdItems.length >= 1, 'powershell renders as command item');
    assert.equal(cmdItems.at(-1).item.command.includes(secret), false, 'command args redacted');
    assert.equal(cmdItems.at(-1).item.output.includes(secret), false, 'command output redacted');
    const mcpItem = rec.timeline.find((e) => e.type === 'item' && e.item.kind === 'tool_call' && e.item.tool === 'SendMessage');
    assert.ok(mcpItem);
    assert.equal(mcpItem.item.toolType, 'mcp');
    assert.equal(mcpItem.item.server, 'aha');

    await driver.close();
    assert.equal(existsSync(promptFile), false, 'ephemeral instructions file unlinked on close');
  }

  // 3. Direct session: live mode switching (ask -> accept-edits -> full-access) without relaunch.
  {
    const child = fakeChild();
    const sentinel = 'sentinel-direct-1';
    const rec = recorder(async () => ({ decision: 'decline', reason: 'not approved' }));
    const uiReplies = [];
    const io = wire(child, (msg) => {
      if (msg.type === 'get_state') {
        io.send({ type: 'extension_ui_request', id: 's1', method: 'setStatus', statusKey: sentinel, statusText: JSON.stringify({ ready: true, gate: true, tools: [] }) });
        io.send({ id: msg.id, type: 'response', command: 'get_state', success: true, data: { sessionFile: 'd.jsonl', isStreaming: false } });
      } else if (msg.type === 'get_available_models') {
        io.send({ id: msg.id, type: 'response', command: msg.type, success: true, data: { models: [] } });
      } else if (msg.type === 'prompt') {
        io.send({ id: msg.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
      } else if (msg.type === 'extension_ui_response') {
        uiReplies.push(msg);
      }
    });
    const driver = new PiSessionDriver(child, rec.events, {
      policy: 'workspace-write', permission: { permissionMode: 'ask', readOnly: false },
      executionScope: 'direct', bridgeSentinel: sentinel,
    });
    await driver.open({ cwd: dir, model: null, policy: 'workspace-write', permission: { permissionMode: 'ask', readOnly: false } });
    await driver.startTurn({ turnKey: 'd1', prompt: 'hi' });

    // In `ask`: confined read auto-allows, edit asks (and is declined by recorder).
    io.send({ type: 'extension_ui_request', id: 'd-read', method: 'input', title: sentinel, placeholder: JSON.stringify({ toolName: 'read', input: { path: join(dir, 'a.ts') }, cwd: dir }) });
    io.send({ type: 'extension_ui_request', id: 'd-edit-ask', method: 'input', title: sentinel, placeholder: JSON.stringify({ toolName: 'edit', input: { path: join(dir, 'a.ts') }, cwd: dir }) });
    await until(() => uiReplies.length === 2);
    assert.equal(JSON.parse(uiReplies[0].value).allow, true);
    assert.equal(JSON.parse(uiReplies[1].value).allow, false);

    // Live switch to accept-edits: no relaunch, confined edit auto-allows, bash still asks.
    const sw1 = await driver.applyPermissionMode({ permissionMode: 'accept-edits', readOnly: false });
    assert.equal(sw1.status, 'applied');
    io.send({ type: 'extension_ui_request', id: 'd-edit-acc', method: 'input', title: sentinel, placeholder: JSON.stringify({ toolName: 'edit', input: { path: join(dir, 'a.ts') }, cwd: dir }) });
    io.send({ type: 'extension_ui_request', id: 'd-bash-acc', method: 'input', title: sentinel, placeholder: JSON.stringify({ toolName: 'bash', input: { command: 'echo hi' }, cwd: dir }) });
    await until(() => uiReplies.length === 4);
    assert.equal(JSON.parse(uiReplies[2].value).allow, true);
    assert.equal(JSON.parse(uiReplies[3].value).allow, false);

    // Live switch to full-access: no relaunch, bash auto-allows.
    const sw2 = await driver.applyPermissionMode({ permissionMode: 'full-access', readOnly: false });
    assert.equal(sw2.status, 'applied');
    io.send({ type: 'extension_ui_request', id: 'd-bash-full', method: 'input', title: sentinel, placeholder: JSON.stringify({ toolName: 'bash', input: { command: 'echo hi' }, cwd: dir }) });
    await until(() => uiReplies.length === 5);
    assert.equal(JSON.parse(uiReplies[4].value).allow, true);

    // Toggling readOnly still requests relaunch.
    const sw3 = await driver.applyPermissionMode({ permissionMode: 'full-access', readOnly: true });
    assert.equal(sw3.status, 'needs-relaunch');
    await driver.close();
  }
});

test('real local Pi CLI smoke test: bridge extension loads, registers Workstream tools in writable and read-only worker modes (zero quota)', {
  skip: resolveAgentCommand('pi') === null ? 'pi CLI not installed locally' : false,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-pi-real-smoke-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workDir = join(dir, 'repo');
  const userDataDir = join(dir, 'userdata');
  writeFileSync(join(dir, 'marker.txt'), 'ok', 'utf8');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(workDir, { recursive: true });

  const token = 'real-pi-smoke-token-abc123';
  let contextHits = 0;
  const server = new AgentControlPlaneServer();
  server.mount({
    prefix: 'workstream',
    toolPattern: /^[A-Za-z0-9_]+$/,
    authenticate: (bearer) => (bearer === token ? { id: 'pi-worker-1' } : null),
    dispatch: async (_caller, tool) => {
      if (tool === '_context') {
        contextHits += 1;
        const tools = [...workstreamToolsForRole('task-agent')];
        return { tools, toolDefs: toolDefsFor(WORKSTREAM_TOOL_DEFS, tools), errorFormat: 'json' };
      }
      return { ok: true };
    },
    failure: (error) => ({ status: 400, body: { ok: false, error: String(error) } }),
  });
  await server.listen();
  t.after(() => server.close());

  for (const policy of ['workspace-write', 'read-only']) {
    const rec = recorder();
    const driver = launchHeadlessWorkerDriver('pi', workDir, rec.events, {
      userDataDir,
      policy,
      permission: policy === 'read-only' ? { permissionMode: 'ask', readOnly: true } : { permissionMode: 'ask', readOnly: false },
      developerInstructions: 'You are a Workstream sub-agent.',
      mcp: {
        command: process.execPath,
        args: [],
        env: { AHA_AGENT_URL: server.url('workstream'), AHA_AGENT_TOKEN: token },
        requiredTool: 'SendMessage',
        approvedTools: [...workstreamToolsForRole('task-agent')],
        secrets: [token],
      },
    });
    t.after(() => driver.close(true).catch(() => {}));
    const sessionFile = await driver.open({ cwd: workDir, model: null, policy });
    assert.ok(sessionFile && sessionFile.endsWith('.jsonl'), `real Pi (${policy}) opened session: ${sessionFile}`);
    await driver.close();
    assert.equal(driver.processExited, true, `real Pi (${policy}) confirmed OS exit`);
  }
  assert.equal(contextHits, 2, 'both writable and read-only real Pi workers fetched /_context via pi-aha-bridge');
});

test('Pi model catalog parsing, CLI thinking args, and provider/model validation', async () => {
  const sample = [
    '\u001b[1mprovider      model            context  max-out  thinking  images\u001b[0m',
    'deepseek      deepseek-flash   1M       384K     yes       yes',
    'deepseek      deepseek-v4-pro  1M       384K     no        no',
    'openai-codex  gpt-5.6-luna     272K     128K     yes       yes',
    'openai-codex  gpt-5.6-luna     272K     128K     yes       yes',
    '',
  ].join('\n');
  const parsed = parsePiListModelsOutput(sample);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], {
    id: 'deepseek/deepseek-flash',
    model: 'deepseek/deepseek-flash',
    displayName: 'deepseek-flash',
    description: 'deepseek',
    isDefault: false,
    efforts: PI_THINKING_LEVELS.map((value) => ({ value, description: '' })),
    defaultEffort: null,
    images: true,
  });
  assert.deepEqual(parsed[1].efforts, []);
  assert.equal(parsed[1].images, false);
  assert.deepEqual(parsePiListModelsOutput('No models available. Run `pi auth login` to configure a provider.'), []);

  const launch = resolveWorkerLaunchConfig({ cliId: 'pi', model: 'openai-codex/gpt-5.6-luna', effort: 'high' });
  assert.deepEqual(launch.extraArgs, ['--model', 'openai-codex/gpt-5.6-luna', '--thinking', 'high']);
  const launchOff = resolveWorkerLaunchConfig({ cliId: 'pi', effort: 'off' });
  assert.deepEqual(launchOff.extraArgs, ['--thinking', 'off']);

  assert.equal(parseAgentModelSetting('task', { cliId: 'pi', model: 'gpt-5.4', effort: 'high', mode: 'fixed' }).ok, false);
  assert.equal(parseAgentModelSetting('task', { cliId: 'pi', model: 'openai/', effort: null, mode: 'fixed' }).ok, false);
  assert.equal(parseAgentModelSetting('task', { cliId: 'pi', model: '/gpt-5.4', effort: null, mode: 'fixed' }).ok, false);
  assert.equal(parseAgentModelSetting('task', { cliId: 'pi', model: 'openai/gpt-5.4', effort: 'off', mode: 'fixed' }).ok, true);
  assert.equal(parseAgentModelSetting('task', { cliId: 'pi', model: 'openrouter/anthropic/claude-sonnet-4', effort: 'xhigh', mode: 'fixed' }).ok, true);
});

test('real local Pi offline model probe returns valid provider/model entries when pi is installed', async (t) => {
  if (!resolveAgentCommand('pi')) {
    t.skip('pi CLI is not installed in this environment');
    return;
  }
  const models = await probePiModels({ timeoutMs: 10_000 });
  assert.ok(Array.isArray(models));
  for (const entry of models) {
    assert.ok(entry.id.includes('/'), `expected provider/model format, got ${entry.id}`);
    assert.equal(entry.model, entry.id);
    assert.ok(entry.description.length > 0);
  }
});

test('R2 Pi room gate requires a working bridge and limits native edits to the project writer without prompts', async t => {
  assert.deepEqual(piRpcArgs({ policy: 'read-only', roomPolicy: 'read-only', executionScope: 'direct', hasAhaTools: true }),
    ['--mode', 'rpc', '--no-extensions', '--no-approve', '--no-mcp', '--tools', 'read,grep,find,ls']);
  const main = piRpcArgs({ policy: 'workspace-write', roomPolicy: 'workspace-write', executionScope: 'direct' });
  assert.equal(main[main.indexOf('--tools') + 1], 'read,grep,find,ls,edit,write');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aha-room-pi-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'project');
  mkdirSync(cwd);
  for (const [policy, gate] of [['workspace-write', true], ['read-only', true], ['workspace-write', false]]) {
    const child = fakeChild();
    const rec = recorder();
    const sentinel = 'room-fixture';
    const replies = new Map();
    const io = wire(child, msg => {
      if (msg.type === 'extension_ui_response') {
        replies.set(msg.id, JSON.parse(msg.value));
        return;
      }
      if (msg.type === 'get_state') {
        io.send({ type: 'extension_ui_request', id: 'ready', method: 'setStatus', statusKey: sentinel,
          statusText: JSON.stringify({ ready: true, gate, tools: [] }) });
      }
      io.send({ id: msg.id, type: 'response', command: msg.type, success: true,
        data: { sessionFile: 'room.jsonl', sessionId: 'room', messageCount: 0, pendingMessageCount: 0, isCompacting: false, isStreaming: false, models: [], disposition: 'started' } });
    });
    const driver = new PiSessionDriver(child, rec.events, { policy, executionScope: 'direct', bridgeSentinel: sentinel });
    try {
      const opened = driver.open({ cwd, model: null, policy, roomPolicy: policy, roomRoot: (await directoryGuard(cwd)).roomRoot });
      if (!gate) {
        await assert.rejects(opened, /桥接/);
        continue;
      }
      await opened;
      await driver.startTurn({ turnKey: 'room', prompt: 'hi' });
      for (const [toolName, path, allow] of [
        ['grep', 'a', true], ['find', 'a', true], ['ls', 'a', true],
        ['web_search', 'a', false], ['fetch', 'a', false], ['mcp__aha__read', 'a', false],
        ['read', 'a', true], ['write', 'a', policy === 'workspace-write'], ['edit', '../b', false], ['bash', 'a', false],
      ]) {
        io.send({ type: 'extension_ui_request', id: toolName, method: 'input', title: sentinel,
          placeholder: JSON.stringify({ toolName, input: { path }, cwd }) });
        await until(() => replies.has(toolName));
        assert.equal(replies.get(toolName).allow, allow);
      }
      if (policy === 'workspace-write') {
        renameSync(cwd, join(base, 'moved'));
        mkdirSync(cwd);
        io.send({ type: 'extension_ui_request', id: 'replaced', method: 'input', title: sentinel,
          placeholder: JSON.stringify({ toolName: 'write', input: { path: 'a' }, cwd }) });
        await until(() => replies.has('replaced'));
        assert.equal(replies.get('replaced').allow, false);
        assert.match(replies.get('replaced').reason, /项目目录已失效/);
      }
      assert.deepEqual(rec.requests, []);
      io.send({ type: 'agent_end', messages: [] });
    } finally {
      await driver.close();
    }
  }
});
