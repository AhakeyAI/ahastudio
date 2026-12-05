// Contract tests for the 4 decoupled Golden Kernels (Phase S0):
// proves a Swarm-style consumer can drive each kernel through its narrow interfaces
// without importing or instantiating OrchestrationService or OrchestrationStore.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { AcpSessionDriver } from '../dist-electron/agent-drivers/acp/acp-session-driver.js';
import { ACP_LAUNCH_SPECS } from '../dist-electron/agent-drivers/acp/acp-dialects.js';
import { AgentProcessHandle } from '../dist-electron/agent-drivers/agent-process.js';
import { CLAUDE_AHA_MCP_HOOK_ID } from '../dist-electron/agent-drivers/claude/claude-protocol.js';
import { ClaudeSessionDriver } from '../dist-electron/agent-drivers/claude/claude-session-driver.js';
import { launchHeadlessWorkerDriver, nativeDriverEntries } from '../dist-electron/agent-drivers/driver-registry.js';
import {
  RedactedOutputBuffer,
  StreamingSecretRedactor,
  ahaMcpSecrets,
  redactAgentQuestions,
  redactSecrets,
  redactTimelineEvent,
} from '../dist-electron/agent-drivers/secret-redaction.js';
import {
  buildAdversarialReviewTask,
  buildRunAdversarialReviewTask,
  evaluateAdversarialVerdict,
  formatHostVerificationForReview,
  formatReviewVerdictForBoard,
  summarizeVerificationForReview,
} from '../dist-electron/orchestration/adversarial-review.js';
import { cleanupBranchOid, executeCleanup, isVerificationWorktreePath } from '../dist-electron/orchestration/cleanup-git-executor.js';
import { CleanupAttention, CleanupOutbox } from '../dist-electron/orchestration/cleanup-outbox.js';
import { CodexAppServerPilot, launchCodexPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { ahaToolDecision } from '../dist-electron/orchestration/headless-workers.js';
import { PermissionApprovalManager } from '../dist-electron/orchestration/permission-approvals.js';
import { evaluatePermissionRequest } from '../dist-electron/orchestration/permission-policy.js';
import {
  beginDurableRequest,
  finishDurableRequest,
  requestPayloadHash,
} from '../dist-electron/orchestration/request-idempotency.js';
import { OrchestrationVerificationService } from '../dist-electron/orchestration/verification-service.js';
import { WorkerNativeQuestionManager } from '../dist-electron/orchestration/worker-native-questions.js';
import { prepareWorkerWorktreePlacement } from '../dist-electron/orchestration/worker-worktree-placement.js';
import {
  SnapshotReadOnlyError,
  VersionedSnapshotRepository,
} from '../dist-electron/persistence/versioned-snapshot-repository.js';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function makeTempRepo(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Swarm S0 Test']);
  git(repo, ['config', 'user.email', 'swarm-s0@test.local']);
  writeFileSync(join(repo, 'app.txt'), 'hello\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  return { root, repo, head };
}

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

// ---------------------------------------------------------------------------
// Kernel 1: Multi-CLI Session & Process Drivers
// ---------------------------------------------------------------------------

test('Kernel 1: ahaToolDecision honors explicit Swarm approvedTools without legacy dispatch contract', () => {
  const swarmMemberTools = ['swarm', 'post_message', 'read_board', 'board_wait', 'verify'];
  for (const tool of swarmMemberTools) {
    assert.equal(
      ahaToolDecision('worker', tool, 'workspace-write', { approvedTools: swarmMemberTools }),
      'allow',
    );
    assert.equal(
      ahaToolDecision('worker', tool, 'full-auto', { approvedTools: swarmMemberTools }),
      'allow',
    );
  }
  // Legacy report_done and coordinator-only publish_to_main are NOT allowed when explicit allowlist excludes them.
  assert.equal(
    ahaToolDecision('worker', 'report_done', 'workspace-write', { approvedTools: swarmMemberTools }),
    'ask',
  );
  assert.equal(
    ahaToolDecision('worker', 'publish_to_main', 'full-auto', { approvedTools: swarmMemberTools }),
    'deny',
  );
  // Empty explicit allowlist denies/asks everything for workers, while coordinator stays allowed.
  assert.equal(ahaToolDecision('worker', 'post_message', 'workspace-write', { approvedTools: [] }), 'ask');
  assert.equal(ahaToolDecision('worker', 'post_message', 'full-auto', { approvedTools: [] }), 'deny');
  assert.equal(ahaToolDecision('coordinator', 'publish_to_main', 'full-auto', { approvedTools: [] }), 'allow');
});

test('Kernel 1: ClaudeSessionDriver supports Swarm custom approvedTools and requiredTool=null', async () => {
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

  // Opens cleanly without polling mcp_status for legacy `report_done`.
  const sessionId = await driver.open({ cwd: process.cwd(), model: null, policy: 'workspace-write' });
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

test('Kernel 1: AcpSessionDriver supports Swarm custom approvedTools', async () => {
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
    {
      ahaMcp: { role: 'worker', serverName: 'aha', approvedTools: ['post_message'] },
    },
  );

  const sessionId = await driver.open({ cwd: process.cwd(), model: null, policy: 'workspace-write' });
  assert.equal(sessionId, 'acp-swarm-1');

  const delivery = await driver.startTurn({ turnKey: 'acp-turn-1', prompt: 'hello' });
  assert.equal(delivery.status, 'accepted');
  await driver.waitForIdle(5_000);
  assert.equal(completed, 1);

  assert.equal(replies.allow?.outcome?.optionId, 'allow-once');
  assert.equal(replies.deny?.outcome?.optionId, 'reject-once');
  assert.equal(hostRequests.length, 1);

  await driver.close();
});

test('Kernel 1: CodexAppServerPilot supports requiredMcpTool=null without checking legacy report_done', async () => {
  const fake = makeFakeChild((msg, io) => {
    if (msg.method === 'initialize') {
      io.send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'thread/start') {
      io.send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          thread: { id: 'codex-swarm-1' },
          approvalPolicy: 'on-request',
          sandbox: { type: 'workspaceWrite' },
        },
      });
    }
  });
  const pilot = new CodexAppServerPilot(
    fake.child,
    {
      onTurnStarted() {},
      onTurnCompleted() {},
      onRequest: async () => ({ decision: 'decline' }),
      onExit() {},
    },
    5_000,
    [],
    null,
  );

  const threadId = await pilot.open({ cwd: process.cwd(), model: null, policy: 'workspace-write' });
  assert.equal(threadId, 'codex-swarm-1');
  assert.equal(fake.written.some((m) => m.method === 'mcpServerStatus/list'), false);
  assert.equal(pilot.redactText('clean text'), 'clean text');
  await pilot.close();
});

test('Kernel 1: ahaMcpSecrets supports AHA_SWARM_TOKEN and explicit extra secrets without leaking overlapping or empty values', async () => {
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

  // Longest-first single-pass replacement prevents shorter secrets from partially rewriting longer
  // secrets, avoids corrupting `<redacted>` when an explicit secret is a substring of it, handles
  // regex metacharacters, and stays idempotent under repeated redaction.
  assert.equal(redactSecrets('a=tok_extended b=tok', ['tok', 'tok_extended']), 'a=<redacted> b=<redacted>');
  assert.equal(redactSecrets('untouched', ['']), 'untouched');
  const overlapOnce = redactSecrets('Bearer long_swarm_token_xyz and short=red', ['long_swarm_token_xyz', 'red']);
  assert.equal(overlapOnce, 'Bearer <redacted> and short=<redacted>');
  assert.equal(redactSecrets(overlapOnce, ['long_swarm_token_xyz', 'red']), overlapOnce);
  assert.equal(redactSecrets(redactSecrets('k=ed', ['ed']), ['ed']), 'k=<redacted>');
  const metaSecret = 'tok$1+(a)[b]?.*\\end';
  assert.equal(redactSecrets(`val=${metaSecret}!`, [metaSecret]), 'val=<redacted>!');

  const timelineEvent = {
    type: 'item',
    item: {
      id: 'cmd-1',
      kind: 'command',
      command: 'curl -H "x-token: swarm-tok-abcdef"',
      output: 'err custom-secret-1234',
      status: 'completed',
    },
  };
  const combinedSecrets = ahaMcpSecrets({ AHA_SWARM_TOKEN: 'swarm-tok-abcdef' }, ['custom-secret-1234']);
  const redacted = redactTimelineEvent(timelineEvent, combinedSecrets);
  const serialized = JSON.stringify(redacted);
  assert.equal(serialized.includes('swarm-tok-abcdef'), false);
  assert.equal(serialized.includes('custom-secret-1234'), false);
  assert.ok(serialized.includes('<redacted>'));

  const redactedQuestions = redactAgentQuestions(
    [
      {
        id: 'q1',
        header: 'Header swarm-tok-abcdef',
        prompt: 'Prompt custom-secret-1234',
        allowOther: false,
        options: [{ label: 'Opt swarm-tok-abcdef', description: 'Desc custom-secret-1234' }],
      },
    ],
    combinedSecrets,
  );
  const serializedQuestions = JSON.stringify(redactedQuestions);
  assert.equal(serializedQuestions.includes('swarm-tok-abcdef'), false);
  assert.equal(serializedQuestions.includes('custom-secret-1234'), false);
  assert.equal(redactedQuestions[0].options[0].label, 'Opt <redacted>');
  assert.equal(redactedQuestions[0].options[0].description, 'Desc <redacted>');

  // AgentProcessHandle must not leak the trailing suffix of a secret straddling the 4 KiB stderr tail cut.
  const tok = 'aha_swarm_secret_token_9876543210abcdef';
  const fakeChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    pid: null,
    kill() {},
  });
  const handle = new AgentProcessHandle(fakeChild, [tok]);
  fakeChild.stderr.write(tok + 'z'.repeat(4096 - 10));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const stderrTail = handle.stderrTail((text) => redactSecrets(text, [tok]));
  assert.equal(stderrTail.includes(tok.slice(-10)), false, 'boundary-straddling secret suffix must not leak');
  assert.ok(stderrTail.length <= 4096);
});

/** Longest run of `secret` characters (any substring of length >= 8) that appears in `text`. */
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

function makeStderrChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, pid: null, kill() {},
  });
}

test('Kernel 1: StreamingSecretRedactor never emits a secret fragment across any chunk split', () => {
  const long = 'a1b2c3d4'.repeat(8);
  const short = long.slice(0, 20);
  const secrets = [long, short, 'tok-<red'];
  const body = `start ${long} mid ${short}x ${long}${long} tail <redacted> tok-<red end `;
  // The stream ends inside a secret: that unfinished prefix stays held and is masked on flush.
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
  const plain = new StreamingSecretRedactor([]);
  assert.equal(plain.push('no secrets'), 'no secrets');
});

test('Kernel 1: RedactedOutputBuffer keeps cursors stable while secrets stream in and the front is trimmed', () => {
  const secret = 'f0e1d2c3'.repeat(8);
  const source = Array.from({ length: 40 }, (_, i) => `line ${i} ${secret}\n`).join('');
  const buffer = new RedactedOutputBuffer([secret], 256);
  let cursor = 0;
  let collected = '';
  for (let i = 0; i < source.length; i += 7) {
    buffer.append(source.slice(i, i + 7));
    const page = buffer.slice(cursor, 50, false);
    assert.equal(page.truncated, false, 'reader keeps up, so nothing it asked for was trimmed');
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
  assert.equal(screen.text.length <= 256, true);
  assert.equal(longestLeakedFragment(screen.text, secret), 0);
});

test('Kernel 1: stderr tails of AgentProcessHandle and CodexAppServerPilot never leak a cut-off secret', async () => {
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

test('Kernel 1: launchHeadlessWorkerDriver, nativeDriverEntries, and launchCodexPilot redact AHA_SWARM_TOKEN and explicit mcp.secrets end-to-end', async (t) => {
  const swarmToken = 'aha_swarm_secret_token_9876543210abcdef';
  const customSecret = 'aha_explicit_custom_secret_fedcba012345';
  const hostLeakedSwarmToken = 'host_env_swarm_token_must_be_stripped';

  const binDir = mkdtempSync(join(tmpdir(), 'aha-swarm-secrets-'));
  const savedPath = process.env.PATH;
  const savedHostSwarmToken = process.env.AHA_SWARM_TOKEN;
  const drivers = [];

  t.after(async () => {
    for (const driver of drivers) {
      try {
        await driver.close();
      } catch {
        // Best-effort cleanup of test stub processes.
      }
    }
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedHostSwarmToken === undefined) delete process.env.AHA_SWARM_TOKEN;
    else process.env.AHA_SWARM_TOKEN = savedHostSwarmToken;
    rmSync(binDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const installLauncher = (commandName, scriptFileName, scriptBody) => {
    const scriptPath = join(binDir, scriptFileName);
    mkdirSync(join(scriptPath, '..'), { recursive: true });
    writeFileSync(scriptPath, scriptBody, 'utf8');
    if (process.platform === 'win32') {
      const cmdPath = join(binDir, `${commandName}.cmd`);
      writeFileSync(cmdPath, `@"%dp0%\\${scriptFileName.replace(/\//g, '\\')}" %*\r\n`, 'utf8');
    } else {
      const shQuote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
      const shPath = join(binDir, commandName);
      writeFileSync(shPath, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(scriptPath)} "$@"\n`, { mode: 0o700 });
    }
  };

  const claudeTrace = join(binDir, 'claude-trace.json');
  installLauncher(
    'claude',
    'stub-claude.cjs',
    `const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(claudeTrace)}, JSON.stringify({ argv: process.argv.slice(2), hasHostSwarm: 'AHA_SWARM_TOKEN' in process.env }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    const sub = msg.request && msg.request.subtype;
    if (sub === 'set_model' && msg.request.model === 'bad-secret-model') {
      process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'bad model ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} } }) + '\\n');
      return;
    }
    const body = sub === 'initialize' ? { current_permission_mode: 'default', models: [] }
      : sub === 'set_permission_mode' ? { mode: msg.request.mode } : {};
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: body } }) + '\\n');
    return;
  }
  if (msg.type === 'user') {
    const first = msg.message && Array.isArray(msg.message.content) && msg.message.content[0] && msg.message.content[0].text;
    if (first === 'crash') {
      process.stderr.write('claude crash ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} + '\\n');
      process.exit(1);
    }
    process.stderr.write('claude stderr ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} + '\\n');
    process.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'cl-q-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu-q-1', input: { questions: [{ header: 'H ' + ${JSON.stringify(swarmToken)}, question: 'Q ' + ${JSON.stringify(customSecret)}, options: [{ label: 'L ' + ${JSON.stringify(swarmToken)}, description: 'D ' + ${JSON.stringify(customSecret)} }] }] } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { id: 'cm-1', content: [{ type: 'text', text: 'claude out ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} }] } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'claude done ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} }) + '\\n');
  }
});
`,
  );

  const grokTrace = join(binDir, 'grok-trace.json');
  installLauncher(
    'grok',
    'stub-grok.cjs',
    `const fs = require('node:fs');
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    fs.writeFileSync(${JSON.stringify(grokTrace)}, JSON.stringify({ mcpServers: msg.params && msg.params.mcpServers, hasHostSwarm: 'AHA_SWARM_TOKEN' in process.env }));
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sec-1', models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'm1' }, { modelId: 'bad-secret-model', name: 'bad' }] } } }) + '\\n');
  } else if (msg.method === 'session/set_model' && msg.params && msg.params.modelId === 'bad-secret-model') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'bad acp model ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    const first = msg.params && Array.isArray(msg.params.prompt) && msg.params.prompt[0] && msg.params.prompt[0].text;
    if (first === 'crash') {
      process.stderr.write('grok crash ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} + '\\n');
      process.exit(1);
    }
    process.stderr.write('grok stderr ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'acp-q-1', method: 'elicitation/create', params: { mode: 'form', message: 'Ask ' + ${JSON.stringify(customSecret)}, requestedSchema: { type: 'object', properties: { ans: { type: 'string', title: 'T ' + ${JSON.stringify(swarmToken)}, enum: ['Opt ' + ${JSON.stringify(swarmToken)}] } }, required: ['ans'] } } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sec-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'grok out ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} } } } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
  }
});
`,
  );

  const codexTrace = join(binDir, 'codex-trace.json');
  installLauncher(
    'codex',
    'node_modules/@openai/codex/bin/codex.js',
    `const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(codexTrace)}, JSON.stringify({ argv: process.argv.slice(2), hasHostSwarm: 'AHA_SWARM_TOKEN' in process.env }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'codex-sec-1' }, approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' } } }) + '\\n');
  } else if (msg.method === 'turn/start') {
    const firstText = msg.params && Array.isArray(msg.params.input) && msg.params.input[0] && msg.params.input[0].text;
    if (firstText === 'crash') {
      process.stderr.write('codex crash ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} + '\\n');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-sec-1' } } }) + '\\n');
    process.stderr.write('codex stderr ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/goal/updated', params: { threadId: 'codex-sec-1', goal: { objective: 'Goal ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)}, status: 'active' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'cx-q-1', method: 'item/tool/requestUserInput', params: { threadId: 'codex-sec-1', turnId: 'turn-sec-1', questions: [{ id: 'q1', header: 'H', question: 'Q', options: [{ label: 'L ' + ${JSON.stringify(swarmToken)}, description: 'D ' + ${JSON.stringify(customSecret)} }] }] } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'codex-sec-1', turnId: 'turn-sec-1', itemId: 'm1', delta: 'codex out ' + ${JSON.stringify(swarmToken)} + ' ' + ${JSON.stringify(customSecret)} } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/diff/updated', params: { threadId: 'codex-sec-1', turnId: 'turn-sec-1', diff: '+' + ${JSON.stringify(swarmToken)} + '\\n+' + ${JSON.stringify(customSecret)} } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'codex-sec-1', turn: { id: 'turn-sec-1', status: 'completed', items: [] } } }) + '\\n');
  }
});
`,
  );

  process.env.PATH = `${binDir}${delimiter}${savedPath ?? ''}`;
  process.env.AHA_SWARM_TOKEN = hostLeakedSwarmToken;

  const assertScrubbed = (label, value) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    assert.equal(text.includes(swarmToken), false, `${label} leaked AHA_SWARM_TOKEN`);
    assert.equal(text.includes(customSecret), false, `${label} leaked explicit mcp.secrets`);
    assert.ok(text.includes('<redacted>'), `${label} should contain <redacted> placeholder`);
  };

  const readPaginated = (driver, turnKey, pageSize = 16) => {
    let cursor = 0;
    let joined = '';
    for (let i = 0; i < 64; i += 1) {
      const slice = driver.read(turnKey, cursor, pageSize, false);
      assert.ok(slice, `paginated read(${turnKey}) returned null`);
      assert.equal(slice.text.includes(swarmToken.slice(0, 12)), false, `paginated chunk leaked swarmToken prefix`);
      assert.equal(slice.text.includes(customSecret.slice(0, 12)), false, `paginated chunk leaked customSecret prefix`);
      joined += slice.text;
      cursor = slice.nextCursor;
      if (!slice.hasMore) break;
    }
    return joined;
  };

  // 1. Claude headless worker via launchHeadlessWorkerDriver (including paginated read, question, delivery error & crash stderr)
  {
    const timeline = [];
    let completion = null;
    let capturedQuestion = null;
    let resolveExit;
    const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
    const driver = launchHeadlessWorkerDriver(
      'claude',
      binDir,
      {
        onTurnStarted() {},
        onTurnCompleted(_k, result) { completion = result; },
        onTimeline(_k, ev) { timeline.push(ev); },
        onRequest: async (_k, req) => {
          if (req.kind === 'question') capturedQuestion = req.questions;
          return { decision: 'decline' };
        },
        onExit(summary) { resolveExit(summary); },
      },
      {
        policy: 'workspace-write',
        mcp: {
          command: process.execPath,
          args: ['swarm-mcp.cjs'],
          env: { AHA_SWARM_TOKEN: swarmToken },
          requiredTool: null,
          approvedTools: ['swarm'],
          secrets: [customSecret],
        },
      },
    );
    drivers.push(driver);
    await driver.open({ cwd: binDir, model: null, policy: 'workspace-write' });

    const badDelivery = await driver.startTurn({ turnKey: 'cl-bad', prompt: 'hi', model: 'bad-secret-model' });
    assert.equal(badDelivery.status, 'not_accepted');
    assertScrubbed('claude delivery.reason', badDelivery.reason);

    const delivery = await driver.startTurn({ turnKey: 'cl-sec-1', prompt: 'hi' });
    assert.equal(delivery.status, 'accepted');
    assert.equal(await driver.waitForIdle(5_000), true);
    assertScrubbed('claude finalText', completion?.finalText ?? '');
    assertScrubbed('claude timeline', timeline);
    assertScrubbed('claude read()', driver.read('cl-sec-1')?.text ?? '');
    assertScrubbed('claude paginated read()', readPaginated(driver, 'cl-sec-1'));
    assert.equal(readPaginated(driver, 'cl-sec-1'), driver.read('cl-sec-1')?.text ?? '');
    assertScrubbed('claude question', capturedQuestion);
    assertScrubbed('claude redactText()', driver.redactText(`${swarmToken} ${customSecret}`));

    const trace = JSON.parse(readFileSync(claudeTrace, 'utf8'));
    assert.equal(trace.hasHostSwarm, false, 'host AHA_SWARM_TOKEN must not leak into child env');
    const cfgIdx = trace.argv.indexOf('--mcp-config');
    assert.ok(cfgIdx >= 0);
    assert.equal(trace.argv[cfgIdx + 1].includes(customSecret), false, 'explicit mcp.secrets must not serialize into --mcp-config');

    const crashDelivery = await driver.startTurn({ turnKey: 'cl-sec-crash', prompt: 'crash' });
    assert.equal(crashDelivery.status, 'unknown_acceptance');
    const exitSummary = await exitPromise;
    assertScrubbed('claude crash stderr', exitSummary ?? '');
    assert.ok(String(exitSummary).includes('claude crash'));
    await driver.close();
  }

  // 2. ACP (Grok) headless worker via launchHeadlessWorkerDriver (including paginated read, question, delivery error & crash stderr)
  {
    const timeline = [];
    let completion = null;
    let capturedQuestion = null;
    let resolveExit;
    const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
    const driver = launchHeadlessWorkerDriver(
      'grok',
      binDir,
      {
        onTurnStarted() {},
        onTurnCompleted(_k, result) { completion = result; },
        onTimeline(_k, ev) { timeline.push(ev); },
        onRequest: async (_k, req) => {
          if (req.kind === 'question') capturedQuestion = req.questions;
          return { decision: 'decline' };
        },
        onExit(summary) { resolveExit(summary); },
      },
      {
        policy: 'workspace-write',
        mcp: {
          command: process.execPath,
          args: ['swarm-mcp.cjs'],
          env: { AHA_SWARM_TOKEN: swarmToken },
          approvedTools: ['swarm'],
          secrets: [customSecret],
        },
      },
    );
    drivers.push(driver);
    await driver.open({ cwd: binDir, model: null, policy: 'workspace-write' });

    const badDelivery = await driver.startTurn({ turnKey: 'acp-bad', prompt: 'hi', model: 'bad-secret-model' });
    assert.equal(badDelivery.status, 'not_accepted');
    assertScrubbed('acp delivery.reason', badDelivery.reason);

    const delivery = await driver.startTurn({ turnKey: 'acp-sec-1', prompt: 'hi' });
    assert.equal(delivery.status, 'accepted');
    assert.equal(await driver.waitForIdle(5_000), true);
    assertScrubbed('acp finalText', completion?.finalText ?? '');
    assertScrubbed('acp timeline', timeline);
    assertScrubbed('acp read()', driver.read('acp-sec-1')?.text ?? '');
    assertScrubbed('acp paginated read()', readPaginated(driver, 'acp-sec-1'));
    assert.equal(readPaginated(driver, 'acp-sec-1'), driver.read('acp-sec-1')?.text ?? '');
    assertScrubbed('acp question', capturedQuestion);
    assertScrubbed('acp redactText()', driver.redactText(`${swarmToken} ${customSecret}`));

    const trace = JSON.parse(readFileSync(grokTrace, 'utf8'));
    assert.equal(trace.hasHostSwarm, false, 'host AHA_SWARM_TOKEN must not leak into ACP child env');
    assert.equal(JSON.stringify(trace.mcpServers).includes(customSecret), false, 'explicit mcp.secrets must not serialize into ACP mcpServers');

    const crashDelivery = await driver.startTurn({ turnKey: 'acp-sec-crash', prompt: 'crash' });
    assert.equal(crashDelivery.status, 'unknown_acceptance');
    const exitSummary = await exitPromise;
    assertScrubbed('acp crash stderr', exitSummary ?? '');
    assert.ok(String(exitSummary).includes('grok crash'));
    await driver.close();
  }

  // 3. Codex pilot via launchCodexPilot (including paginated read, question options, goal objective & crash stderr)
  {
    const timeline = [];
    let completion = null;
    let capturedQuestion = null;
    let capturedGoal = null;
    let resolveExit;
    const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
    const pilot = launchCodexPilot({
      cwd: binDir,
      mcp: {
        serverPath: 'swarm-mcp.cjs',
        env: { AHA_SWARM_TOKEN: swarmToken },
        requiredTool: null,
        approvedTools: ['swarm'],
        secrets: [customSecret],
      },
      events: {
        onTurnStarted() {},
        onTurnCompleted(_k, result) { completion = result; },
        onTimeline(_k, ev) { timeline.push(ev); },
        onGoalChanged(goal) { capturedGoal = goal; },
        onRequest: async (_k, req) => {
          if (req.kind === 'question') capturedQuestion = req.questions;
          return { decision: 'decline' };
        },
        onExit(summary) { resolveExit(summary); },
      },
    });
    drivers.push(pilot);
    await pilot.open({ cwd: binDir, model: null, policy: 'workspace-write' });
    const delivery = await pilot.startTurn({ turnKey: 'codex-sec-1', prompt: 'hi' });
    assert.equal(delivery.status, 'accepted');
    assert.equal(await pilot.waitForIdle(5_000), true);
    assertScrubbed('codex finalText', completion?.finalText ?? '');
    assertScrubbed('codex diff', completion?.diff ?? '');
    assertScrubbed('codex timeline', timeline);
    assertScrubbed('codex read()', pilot.read('codex-sec-1')?.text ?? '');
    assertScrubbed('codex paginated read()', readPaginated(pilot, 'codex-sec-1'));
    assert.equal(readPaginated(pilot, 'codex-sec-1'), pilot.read('codex-sec-1')?.text ?? '');
    assertScrubbed('codex question options', capturedQuestion);
    assertScrubbed('codex goal objective', capturedGoal);
    assertScrubbed('codex redactText()', pilot.redactText(`${swarmToken} ${customSecret}`));

    const trace = JSON.parse(readFileSync(codexTrace, 'utf8'));
    assert.equal(trace.hasHostSwarm, false, 'host AHA_SWARM_TOKEN must not leak into Codex child env');
    assert.equal(trace.argv.join(' ').includes(customSecret), false, 'explicit mcp.secrets must not serialize into Codex -c args');

    // Trigger an unexpected crash with secrets on stderr and prove exit summary redacts both.
    const crashDelivery = await pilot.startTurn({ turnKey: 'codex-sec-crash', prompt: 'crash' });
    assert.equal(crashDelivery.status, 'unknown_acceptance');
    const exitSummary = await exitPromise;
    assertScrubbed('codex crash stderr', exitSummary ?? '');
    assert.ok(String(exitSummary).includes('codex crash'));
    await pilot.close();
  }

  // 4. Coordinator launch path via nativeDriverEntries({ coordinatorMcp })
  {
    const entries = nativeDriverEntries({
      coordinatorMcp: () => ({
        command: process.execPath,
        args: ['swarm-mcp.cjs'],
        env: { AHA_SWARM_TOKEN: swarmToken },
        requiredTool: null,
        secrets: [customSecret],
      }),
    });
    for (const id of ['claude', 'grok']) {
      const entry = entries.find((e) => e.id === id);
      assert.ok(entry);
      const driver = entry.launch(
        `coord-${id}`,
        binDir,
        {
          onTurnStarted() {},
          onTurnCompleted() {},
          onRequest: async () => ({ decision: 'decline' }),
          onExit() {},
        },
        { orchestration: true, policy: 'workspace-write' },
      );
      drivers.push(driver);
      assertScrubbed(`coordinator ${id} redactText()`, driver.redactText(`${swarmToken} ${customSecret}`));
      await driver.close();
    }
  }
});

// ---------------------------------------------------------------------------
// Kernel 2: Git Cleanup Outbox & Pure Git Cleanup Executor
// ---------------------------------------------------------------------------

test('Kernel 2: CleanupOutbox + executeCleanup work with a minimal Swarm CleanupOutboxStore (no OrchestrationStore)', async (t) => {
  const { repo } = makeTempRepo(t, 'aha-swarm-k2-');
  const placed = await prepareWorkerWorktreePlacement({
    baseCwd: repo,
    taskId: 'swarm-member-1',
    name: 'parser',
    worktree: true,
  });
  assert.ok(placed.worktreePath && placed.branch);
  const branchOid = await cleanupBranchOid(repo, placed.branch);
  assert.ok(branchOid);

  const entries = new Map();
  let flushCount = 0;
  const minimalStore = {
    listCleanupEntries: () => [...entries.values()].map((e) => ({ ...e })),
    saveCleanupEntry: (entry) => { entries.set(entry.id, { ...entry }); },
    completeCleanupEntry: (entry, completedAt) => {
      entries.set(entry.id, { ...entry, status: 'done', updatedAt: completedAt });
    },
    runMutation: (fn) => fn(),
    flushDurable: async () => { flushCount += 1; },
    // Intentionally omits `appendObservationFact`.
  };

  const outbox = new CleanupOutbox({
    store: minimalStore,
    now: () => 1_700_000_000_000,
    disposed: () => false,
    guard: () => {},
    lock: (_entry, fn) => fn(),
    execute: executeCleanup,
  });

  // Dirty worktree is refused safely without force and recorded as needs_attention.
  writeFileSync(join(placed.worktreePath, 'uncommitted.txt'), 'wip\n', 'utf8');
  await assert.rejects(
    outbox.submit({
      kind: 'worker.release',
      runId: 'swarm-1',
      dispatchId: 'member-1',
      repoRootPath: repo,
      worktreePath: placed.worktreePath,
      worktreeBranch: placed.branch,
      deleteBranch: true,
      expectedBranchOid: branchOid,
      allowUnmerged: false,
    }, false),
    CleanupAttention,
  );
  const dirtyEntry = [...entries.values()][0];
  assert.equal(dirtyEntry.status, 'needs_attention');

  // Dismiss works cleanly even without `appendObservationFact`.
  const dismissed = await outbox.resolve(dirtyEntry.id, 'dismiss');
  assert.equal(dismissed.status, 'dismissed');

  // Clean worktree + matching CAS OID deletes both worktree and owned branch.
  rmSync(join(placed.worktreePath, 'uncommitted.txt'));
  const result = await outbox.submit({
    kind: 'worker.release',
    runId: 'swarm-1',
    dispatchId: 'member-1',
    repoRootPath: repo,
    worktreePath: placed.worktreePath,
    worktreeBranch: placed.branch,
    deleteBranch: true,
    expectedBranchOid: branchOid,
    allowUnmerged: false,
  }, false);
  assert.deepEqual(result, { removed: true, removedBranch: true });
  assert.equal(existsSync(placed.worktreePath), false);
  assert.equal(await cleanupBranchOid(repo, placed.branch), undefined);
  assert.ok(flushCount >= 2);
  assert.equal(isVerificationWorktreePath(repo, join(repo, '..', 'repo.aha-worktrees', '_verify-swarm-1-deadbeef')), true);
});

// ---------------------------------------------------------------------------
// Kernel 3: VerificationService narrow Host, Adversarial Review P2 downgrade +
//           Host Verification injection, Permission Policy, Native Questions
// ---------------------------------------------------------------------------

test('Kernel 3: OrchestrationVerificationService runs against a minimal VerificationStore and custom announceVerification', async (t) => {
  const { repo, head } = makeTempRepo(t, 'aha-swarm-k3-');
  const records = new Map();
  let seq = 0;
  let flushCalls = 0;
  const order = [];
  const cleanupIntents = [];

  const minimalStore = {
    isReadOnly: () => false,
    listVerifications: (filter = {}) =>
      [...records.values()].filter(
        (r) => (!filter.runId || r.runId === filter.runId) && (!filter.scope || r.scope === filter.scope),
      ),
    getVerification: (id) => records.get(id),
    createVerification: (input) => {
      const rec = {
        ...input,
        id: `sv-${++seq}`,
        status: 'queued',
        results: [],
        createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
        startedAt: null,
        endedAt: null,
        announcedAt: null,
        hostId: 'local',
      };
      records.set(rec.id, rec);
      return { ...rec };
    },
    updateVerification: (id, patch) => {
      const cur = records.get(id);
      if (!cur) return undefined;
      const next = { ...cur, ...patch, ...(patch.results ? { results: patch.results.map((r) => ({ ...r })) } : {}) };
      records.set(id, next);
      return { ...next };
    },
    runMutation: (fn) => fn(),
    flushDurable: async () => {
      flushCalls += 1;
      order.push('flush');
    },
  };

  let config = {
    policy: 'required',
    commands: [{ name: 'ok-check', command: `"${process.execPath}" -e "console.log('swarm-ok')"`, timeoutMs: 15_000, required: true }],
    copyIgnored: [],
  };

  const service = new OrchestrationVerificationService({
    store: minimalStore,
    cleanup: {
      submit: async (intent) => {
        cleanupIntents.push(intent);
        rmSync(intent.worktreePath, { recursive: true, force: true });
        return { removed: true, removedBranch: false };
      },
    },
    getConfig: (repoPath) => (repoPath === repo ? config : null),
    emitChanged: () => {},
    announceVerification: (record) => {
      order.push(`announce-mutate:${record.id}:${record.status}`);
      return () => {
        order.push(`announce-post-flush:${record.id}:${record.status}`);
      };
    },
    retryHint: '修复后用 verify 重跑。',
    disposed: () => false,
    now: () => 1_700_000_100_000,
  });
  t.after(() => service.dispose());

  const queued = service.enqueue({
    scope: 'run',
    runId: 'swarm-1',
    dispatchId: null,
    snapshotOid: head,
    repoRootPath: repo,
    trigger: 'manual',
    actor: 'coordinator',
  });
  const settled = await service.waitFor(queued.id);
  assert.equal(settled?.status, 'passed');
  assert.ok(settled?.announcedAt, 'announcedAt must be stamped automatically');
  assert.equal(cleanupIntents.length, 1);
  assert.equal(cleanupIntents[0].kind, 'verify_worktree.cleanup');
  assert.ok(flushCalls >= 2);
  // Confirm announceVerification mutated before flush and post-flush callback fired after flush.
  const mutateIdx = order.indexOf(`announce-mutate:${queued.id}:passed`);
  const postIdx = order.indexOf(`announce-post-flush:${queued.id}:passed`);
  assert.ok(mutateIdx >= 0 && postIdx > mutateIdx);
  assert.ok(order.slice(mutateIdx, postIdx).includes('flush'));

  // requirePassed succeeds on the verified snapshot.
  const passed = service.requirePassed(
    { scope: 'run', runId: 'swarm-1', dispatchId: null, snapshotOid: head, repoRootPath: repo },
    '发布到 main',
  );
  assert.equal(passed.id, queued.id);

  // Failing config produces `failed` and uses custom `retryHint` (no legacy `report_done` text).
  config = {
    policy: 'required',
    commands: [{ name: 'fail-check', command: `"${process.execPath}" -e "console.error('broken'); process.exit(1)"`, timeoutMs: 15_000, required: true }],
    copyIgnored: [],
  };
  const failing = service.enqueue({
    scope: 'run',
    runId: 'swarm-1',
    dispatchId: null,
    snapshotOid: head,
    repoRootPath: repo,
    trigger: 'manual',
    actor: 'coordinator',
  });
  const failed = await service.waitFor(failing.id);
  assert.equal(failed?.status, 'failed');
  assert.throws(
    () => service.requirePassed({ scope: 'run', runId: 'swarm-1', dispatchId: null, snapshotOid: head, repoRootPath: repo }, '发布到 main'),
    (err) => err?.code === 'operation_rejected' && err.message.includes('修复后用 verify 重跑。') && !err.message.includes('report_done'),
  );

  // Startup recovery announces an unannounced settled record exactly once.
  const unannounced = {
    ...failed,
    id: 'sv-recovered',
    announcedAt: null,
    worktreeName: null,
  };
  records.set(unannounced.id, unannounced);
  await service.recover();
  await service.recover();
  assert.equal(order.filter((e) => e === 'announce-post-flush:sv-recovered:failed').length, 1);
  assert.ok(records.get('sv-recovered')?.announcedAt);
});

test('Kernel 3: evaluateAdversarialVerdict P2-only reject downgrade enforces all fail-closed boundaries', () => {
  const p2 = [{ severity: 'P2', location: 'src/a.ts:10', title: 'Naming nit', evidence: 'Could clarify name' }];
  const p1 = [{ severity: 'P1', location: 'src/a.ts:20', title: 'Null crash', evidence: 'Throws on empty input' }];

  // Default (v1): explicit reject with P2-only stays reject.
  const v1Reject = evaluateAdversarialVerdict({ verdict: 'reject', findings: p2 });
  assert.equal(v1Reject.effectiveVerdict, 'reject');
  assert.equal(v1Reject.downgradedFromP2OnlyReject, false);

  // Swarm 2.0 I5 (`downgradeP2OnlyReject: true`): explicit P2-only reject downgrades to pass.
  const downgraded = evaluateAdversarialVerdict({ verdict: 'reject', findings: p2, downgradeP2OnlyReject: true });
  assert.equal(downgraded.effectiveVerdict, 'pass');
  assert.equal(downgraded.downgradedFromP2OnlyReject, true);
  assert.equal(downgraded.advisoryFindings.length, 1);

  // Edge cases that MUST stay fail-closed `reject` even when `downgradeP2OnlyReject: true`:
  // 1. Explicit reject with ZERO findings (unstructured rejection).
  const emptyFindingsReject = evaluateAdversarialVerdict({ verdict: 'reject', findings: [], downgradeP2OnlyReject: true });
  assert.equal(emptyFindingsReject.effectiveVerdict, 'reject');
  assert.equal(emptyFindingsReject.downgradedFromP2OnlyReject, false);

  // 2. Missing verdict with P2 findings.
  const missingVerdict = evaluateAdversarialVerdict({ verdict: null, findings: p2, downgradeP2OnlyReject: true });
  assert.equal(missingVerdict.effectiveVerdict, 'reject');
  assert.equal(missingVerdict.downgradedFromP2OnlyReject, false);

  // 3. Explicit reject with P1 + P2 findings.
  const mixedReject = evaluateAdversarialVerdict({ verdict: 'reject', findings: [...p1, ...p2], downgradeP2OnlyReject: true });
  assert.equal(mixedReject.effectiveVerdict, 'reject');
  assert.equal(mixedReject.downgradedFromP2OnlyReject, false);

  // 4. Explicit reject with P2 findings but mutated workspace or verification failure.
  const mutated = evaluateAdversarialVerdict({ verdict: 'reject', findings: p2, mutatedWorkspace: true, downgradeP2OnlyReject: true });
  assert.equal(mutated.effectiveVerdict, 'reject');
  assert.equal(mutated.downgradedFromP2OnlyReject, false);

  const unverified = evaluateAdversarialVerdict({ verdict: 'reject', findings: p2, verificationFailed: true, downgradeP2OnlyReject: true });
  assert.equal(unverified.effectiveVerdict, 'reject');
  assert.equal(unverified.downgradedFromP2OnlyReject, false);

  // 5. Unknown severity (e.g. CRITICAL) MUST NOT be coerced to P2 and downgraded to pass.
  const unknownSeverity = evaluateAdversarialVerdict({
    verdict: 'reject',
    findings: [{ severity: 'CRITICAL', location: 'src/auth.ts:1', title: 'Auth bypass', evidence: 'Missing check' }],
    downgradeP2OnlyReject: true,
  });
  assert.equal(unknownSeverity.effectiveVerdict, 'reject');
  assert.equal(unknownSeverity.downgradedFromP2OnlyReject, false);

  // 6. Malformed/dropped P0 item alongside a P2 MUST NOT downgrade to pass.
  const malformedBlocking = evaluateAdversarialVerdict({
    verdict: 'reject',
    findings: [{ severity: 'P0', location: 'src/auth.ts:1', title: '', evidence: '' }, ...p2],
    downgradeP2OnlyReject: true,
  });
  assert.equal(malformedBlocking.effectiveVerdict, 'reject');
  assert.equal(malformedBlocking.downgradedFromP2OnlyReject, false);

  // 7. A P0 finding after 25 P2 findings MUST NOT be truncated out by MAX_FINDINGS (both reject downgrade and pass override).
  const manyP2PlusP0 = [
    ...Array.from({ length: 25 }, (_, i) => ({
      severity: 'P2',
      location: `src/f${i}.ts:1`,
      title: `Nit ${i}`,
      evidence: `Minor style ${i}`,
    })),
    { severity: 'P0', location: 'src/core.ts:99', title: 'Data loss', evidence: 'Truncates file' },
  ];
  const rejectWithLateP0 = evaluateAdversarialVerdict({ verdict: 'reject', findings: manyP2PlusP0, downgradeP2OnlyReject: true });
  assert.equal(rejectWithLateP0.effectiveVerdict, 'reject');
  assert.equal(rejectWithLateP0.downgradedFromP2OnlyReject, false);
  assert.equal(rejectWithLateP0.blockingFindings.length, 1);

  const passWithLateP0 = evaluateAdversarialVerdict({ verdict: 'pass', findings: manyP2PlusP0 });
  assert.equal(passWithLateP0.effectiveVerdict, 'reject');
  assert.equal(passWithLateP0.overriddenByBlockingFindings, true);
  assert.equal(passWithLateP0.blockingFindings.length, 1);

  // Board formatting surfaces the P2 downgrade explicitly.
  const boardText = formatReviewVerdictForBoard({
    targetRole: 'integration',
    reviewRound: 1,
    maxRounds: 1,
    evaluation: downgraded,
    escalated: false,
    mutatedWorkspace: false,
    summary: 'Only minor style suggestions.',
    isRunReview: true,
  });
  assert.ok(boardText.includes('downgraded to PASS'));
  assert.ok(boardText.includes('Advisory Findings (P2'));
});

test('Kernel 3: host verification evidence injects cleanly into blind-review briefs with custom reportInstruction', () => {
  const evidence = summarizeVerificationForReview({
    id: 'verify-123',
    status: 'passed',
    snapshotOid: 'a'.repeat(40),
    configHash: '1234567890abcdef',
    results: [
      { name: 'typecheck', command: 'npm run typecheck', required: true, exitCode: 0, durationMs: 1200, timedOut: false, outputTail: '' },
      { name: 'lint', command: 'npm run lint', required: false, exitCode: 1, durationMs: 500, timedOut: false, outputTail: 'warn' },
    ],
  });
  assert.equal(evidence.status, 'passed');
  const formatted = formatHostVerificationForReview(evidence);
  assert.ok(formatted?.includes('Status: passed'));
  assert.ok(formatted?.includes('PASS typecheck'));
  assert.ok(formatted?.includes('WARN lint (optional): exit 1'));
  assert.equal(formatted?.includes('PASS lint'), false, 'failed optional command must not be labeled PASS');

  const runBrief = buildRunAdversarialReviewTask({
    runId: 'swarm-1',
    runObjective: 'Refactor parser module',
    diff: {
      isGitRepo: true,
      repoPath: '/repo',
      branch: 'aha/run/swarm-1',
      baseCommit: 'b'.repeat(40),
      targetCommit: 'a'.repeat(40),
      commitsAhead: 2,
      commits: [{ sha: '1234567', subject: 'feat: parser' }],
      changedFiles: ['src/parser.ts'],
      diffStat: 'src/parser.ts | 10 +++++-----',
      diff: '',
      diffTruncated: false,
      recommendedReviewTier: 'L1',
      tierReason: '1 changed file',
    },
    integratedWorkers: [],
    reviewRound: 1,
    maxRounds: 1,
    mcpEnabled: true,
    hostVerification: evidence,
    reportInstruction: '- When finished, submit your verdict to @coordinator using `post_message`.',
  });
  assert.ok(runBrief.taskSpec.includes('post_message'));
  assert.equal(runBrief.taskSpec.includes('report_done'), false);
  assert.ok(runBrief.taskContext.background?.includes('Host Verification Report'));
  assert.ok(runBrief.taskContext.background?.includes('verify-123'));

  const workerBrief = buildAdversarialReviewTask({
    targetRole: 'parser',
    targetDispatchId: 'member-1',
    targetTaskSpec: 'Implement parser',
    diff: {
      isGitRepo: true,
      worktreePath: '/wt',
      branch: 'aha/worker/parser',
      baseCommit: 'b'.repeat(40),
      headCommit: 'a'.repeat(40),
      snapshotOid: 'a'.repeat(40),
      stagedDivergentFiles: [],
      commitsAhead: 1,
      commits: [],
      uncommittedFiles: [],
      changedFiles: ['src/parser.ts'],
      diffStat: 'src/parser.ts | 5 +++++',
      diff: '',
      diffTruncated: false,
      recommendedReviewTier: 'L1',
      tierReason: '1 changed file',
    },
    reviewRound: 1,
    maxRounds: 1,
    mcpEnabled: true,
    hostVerification: evidence,
    reportInstruction: '- Submit findings via `post_message`.',
  });
  assert.ok(workerBrief.taskContext.background?.includes('Host Verification Report'));
  assert.equal(workerBrief.taskSpec.includes('report_done'), false);
});

test('Kernel 3: permission policy custom blockedInstruction and WorkerNativeQuestionManager work without OrchestrationStore', async () => {
  const decision = evaluatePermissionRequest(
    { toolName: 'Bash', command: 'rm -rf /tmp/foo' },
    {
      settings: { whitelistReadOnly: true, whitelistVerification: false, unattended: true, autoDenyAlertThreshold: 3 },
      worktreePath: '/wt',
      verificationCommands: [],
      blockedInstruction: 'If blocked, post @coordinator on the board naming the exact permission needed.',
    },
  );
  assert.equal(decision.decision, 'deny');
  assert.ok(decision.guidance.includes('post @coordinator on the board'));
  assert.equal(decision.guidance.includes('report_done'), false);

  const questions = new WorkerNativeQuestionManager({
    hasOpenApprovalForDispatch: () => false,
  });
  const ac = new AbortController();
  const pending = questions.holdQuestion(
    { id: 'member-1', taskId: 'swarm-1', runId: 'swarm-1', assigneeHandle: 'codex-member-1', status: 'working' },
    {
      provider: 'codex',
      method: 'item/tool/requestUserInput',
      questions: [
        {
          id: 'q1',
          header: 'Target',
          prompt: 'Which mode?',
          allowOther: false,
          options: [{ label: 'fast', description: 'Fast mode' }, { label: 'safe', description: 'Safe mode' }],
        },
      ],
      signal: ac.signal,
    },
  );
  const open = questions.listOpenQuestions({ runId: 'swarm-1' });
  assert.equal(open.length, 1);
  assert.throws(() => questions.answer({ id: open[0].requestId, answers: { q1: ['invalid'] } }), /not an option/);
  questions.answer({ id: open[0].requestId, answers: { q1: ['safe'] } });
  assert.deepEqual(await pending, { answers: { q1: ['safe'] } });
});

test('Kernel 3: PermissionApprovalManager drives Swarm members (status="working") without OrchestrationStore or AgentStatusStore', async (t) => {
  const worktree = mkdtempSync(join(tmpdir(), 'aha-swarm-perm-wt-'));
  t.after(() => rmSync(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const alerts = [];
  const changed = [];
  const member = {
    id: 'member-parser',
    taskId: 'swarm-1',
    runId: 'swarm-1',
    assigneeHandle: 'swarm-parser',
    cliId: 'claude',
    status: 'working',
  };

  let policySettings = {
    whitelistReadOnly: true,
    whitelistVerification: false,
    unattended: true,
    autoDenyAlertThreshold: 2,
  };
  const approvals = new PermissionApprovalManager({
    evaluatePolicy: (_target, facts) =>
      evaluatePermissionRequest(facts, {
        settings: policySettings,
        worktreePath: worktree,
        verificationCommands: [],
        blockedInstruction: 'Post @coordinator on the Swarm board with the exact command needed.',
      }),
    autoDenyAlertThreshold: () => policySettings.autoDenyAlertThreshold,
    onAutoDenyAlert: (alert) => alerts.push(alert),
    onApprovalChanged: (approval) => changed.push(approval),
  });
  t.after(() => approvals.dispose());

  const ac = new AbortController();
  // Whitelisted read-only command auto-approves cleanly.
  const allowed = await approvals.holdCodexRequest(member, {
    method: 'item/commandExecution/requestApproval',
    toolInput: 'git status',
    command: 'git status',
    cwd: worktree,
    signal: ac.signal,
  });
  assert.deepEqual(allowed, { allow: true });
  assert.equal(approvals.consecutiveAutoDenials(member.assigneeHandle), 0);

  const swarmTok = 'aha_swarm_secret_token_9876543210abcdef';
  const customTok = 'aha_explicit_custom_secret_fedcba012345';
  const driverRedact = (text) => redactSecrets(text, [swarmTok, customTok]);

  // Two consecutive unattended denials trigger onAutoDenyAlert without any v1 mailbox or OrchestrationStore,
  // and redact driver secrets from raw `command` before recording args/toolInput/alerts.
  const deny1 = await approvals.holdCodexRequest(member, {
    method: 'item/commandExecution/requestApproval',
    toolInput: 'rm -rf /tmp/x',
    command: 'rm -rf /tmp/x',
    cwd: worktree,
    signal: ac.signal,
    redact: driverRedact,
  });
  assert.equal(deny1.allow, false);
  assert.ok(deny1.reason?.includes('Post @coordinator on the Swarm board'));
  assert.equal(alerts.length, 0);

  const deny2 = await approvals.holdCodexRequest(member, {
    method: 'item/commandExecution/requestApproval',
    toolInput: 'curl https://example.com/<redacted>',
    command: `curl https://example.com/${swarmTok}?k=${customTok}`,
    cwd: worktree,
    signal: ac.signal,
    redact: driverRedact,
  });
  assert.equal(deny2.allow, false);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].streak, 2);
  assert.equal(alerts[0].target.id, 'member-parser');
  assert.equal(alerts[0].args.includes(swarmTok), false, 'auto-deny alert args must redact AHA_SWARM_TOKEN');
  assert.equal(alerts[0].args.includes(customTok), false, 'auto-deny alert args must redact explicit secrets');
  assert.ok(alerts[0].args.includes('<redacted>'));
  assert.equal(alerts[0].approval.toolInput.includes(swarmTok), false);
  assert.equal(alerts[0].approval.toolInput.includes(customTok), false);

  // Switch off unattended -> manual hold, list, approve, and deny work standalone (and redact held payload too).
  policySettings = { ...policySettings, unattended: false };
  const heldPromise = approvals.holdCodexRequest(member, {
    method: 'item/commandExecution/requestApproval',
    toolInput: `npm publish --opt ${swarmTok}`,
    message: `details ${customTok}`,
    command: `npm publish --opt ${swarmTok}`,
    cwd: worktree,
    signal: ac.signal,
    redact: driverRedact,
  });
  const pendingList = approvals.listOpenApprovals({ runId: 'swarm-1' });
  assert.equal(pendingList.length, 1);
  assert.equal(pendingList[0].provider, 'claude');
  assert.equal(pendingList[0].toolInput.includes(swarmTok), false);
  assert.equal(pendingList[0].message.includes(customTok), false);
  approvals.approve({ id: pendingList[0].approvalId, from: 'user' });
  assert.deepEqual(await heldPromise, { allow: true });
  assert.equal(approvals.listOpenApprovals({ runId: 'swarm-1' }).length, 0);
  assert.ok(changed.some((a) => a.status === 'approved' && a.resolvedBy === 'user'));
  assert.equal(JSON.stringify(changed).includes(swarmTok), false);
  assert.equal(JSON.stringify(changed).includes(customTok), false);
});

test('Kernel 3: OrchestrationVerificationService cleans up worktree and resolves waitFor even if announceVerification throws', async (t) => {
  const { repo, head } = makeTempRepo(t, 'aha-swarm-k3-err-');
  const records = new Map();
  let seq = 0;
  const cleanupIntents = [];

  const minimalStore = {
    isReadOnly: () => false,
    listVerifications: (filter = {}) =>
      [...records.values()].filter(
        (r) => (!filter.runId || r.runId === filter.runId) && (!filter.scope || r.scope === filter.scope),
      ),
    getVerification: (id) => records.get(id),
    createVerification: (input) => {
      const rec = {
        ...input,
        id: `sv-err-${++seq}`,
        status: 'queued',
        results: [],
        createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
        startedAt: null,
        endedAt: null,
        announcedAt: null,
        hostId: 'local',
      };
      records.set(rec.id, rec);
      return { ...rec };
    },
    updateVerification: (id, patch) => {
      const cur = records.get(id);
      if (!cur) return undefined;
      const next = { ...cur, ...patch };
      records.set(id, next);
      return { ...next };
    },
    runMutation: (fn) => fn(),
    flushDurable: async () => {},
  };

  const service = new OrchestrationVerificationService({
    store: minimalStore,
    cleanup: {
      submit: async (intent) => {
        cleanupIntents.push(intent);
        rmSync(intent.worktreePath, { recursive: true, force: true });
        return { removed: true, removedBranch: false };
      },
    },
    getConfig: (repoPath) =>
      repoPath === repo
        ? {
            policy: 'required',
            commands: [{ name: 'ok', command: `"${process.execPath}" -e "process.exit(0)"`, timeoutMs: 15_000, required: true }],
            copyIgnored: [],
          }
        : null,
    emitChanged: () => {},
    announceVerification: () => () => {
      throw new Error('simulated post-flush notifier failure');
    },
    disposed: () => false,
    now: () => 1_700_000_200_000,
  });
  t.after(() => service.dispose());

  const queued = service.enqueue({
    scope: 'run',
    runId: 'swarm-err',
    dispatchId: null,
    snapshotOid: head,
    repoRootPath: repo,
    trigger: 'manual',
    actor: 'coordinator',
  });
  const settled = await service.waitFor(queued.id);
  assert.equal(settled?.status, 'passed');
  assert.equal(cleanupIntents.length, 1, 'detached verification worktree must still be cleaned up');
});

// ---------------------------------------------------------------------------
// Kernel 4: VersionedSnapshotRepository + Durable Request Idempotency
// ---------------------------------------------------------------------------

test('Kernel 4: VersionedSnapshotRepository supports standalone swarm-state.json with generational backups, migrations, and read-only degradation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-swarm-k4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const file = join(dir, 'swarm-state.json');

  // 1. Write, generational backups in swarm-state-backups/, and recovery from generational backup.
  let sessions = [{ id: 'sw-1', title: 'Initial' }];
  const repo1 = new VersionedSnapshotRepository({
    resolveFile: () => file,
    version: 1,
    exportSnapshot: () => ({ version: 1, sessions }),
    resetState: () => { sessions = []; },
    logPrefix: '[swarm]',
    migrationLabel: 'swarm state',
  });
  repo1.runMutation(() => {
    sessions = [{ id: 'sw-1', title: 'Saved v1' }];
    repo1.persist();
  });
  await repo1.flushDurable();
  repo1.close();
  assert.equal(existsSync(file), true);
  assert.equal(existsSync(`${file}.bak`), true);

  // Reloading creates a generational backup in `swarm-state-backups/`.
  let loaded = null;
  const repo2 = new VersionedSnapshotRepository({
    resolveFile: () => file,
    version: 1,
    exportSnapshot: () => ({ version: 1, sessions: loaded ?? [] }),
    resetState: () => { loaded = []; },
    logPrefix: '[swarm]',
  });
  assert.equal(repo2.load((parsed) => { loaded = parsed.sessions ?? []; }), null);
  assert.deepEqual(loaded, [{ id: 'sw-1', title: 'Saved v1' }]);
  repo2.close();
  const backupDir = join(dir, 'swarm-state-backups');
  assert.equal(readdirSync(backupDir).filter((n) => n.startsWith('swarm-state-')).length, 1);

  // Corrupt primary AND .bak -> recovers from swarm-state-backups/ and quarantines corrupt primary.
  writeFileSync(file, '{corrupt', 'utf8');
  writeFileSync(`${file}.bak`, '{corrupt-bak', 'utf8');
  let recoveredSessions = [];
  const repo3 = new VersionedSnapshotRepository({
    resolveFile: () => file,
    version: 1,
    exportSnapshot: () => ({ version: 1, sessions: recoveredSessions }),
    resetState: () => { recoveredSessions = []; },
    logPrefix: '[swarm]',
  });
  const notice = repo3.load((parsed) => { recoveredSessions = parsed.sessions ?? []; });
  assert.ok(notice?.includes('swarm-state-backups'));
  assert.equal(repo3.getPersistenceHealth().status, 'recovered_from_backup');
  assert.deepEqual(recoveredSessions, [{ id: 'sw-1', title: 'Saved v1' }]);
  assert.ok(readdirSync(dir).some((n) => n.startsWith('swarm-state.json.corrupt-')));
  repo3.close();

  // 2. Schema migration v1 -> v2 preserves `swarm-state.v1.json`.
  let migratedSessions = [];
  const repoV2 = new VersionedSnapshotRepository({
    resolveFile: () => file,
    version: 2,
    migrations: {
      1: (state) => ({
        ...state,
        sessions: state.sessions.map((s) => ({ ...s, migrated: true })),
      }),
    },
    exportSnapshot: () => ({ version: 2, sessions: migratedSessions }),
    resetState: () => { migratedSessions = []; },
    logPrefix: '[swarm]',
    migrationLabel: 'swarm state',
  });
  repoV2.load((parsed) => { migratedSessions = parsed.sessions ?? []; });
  assert.equal(existsSync(join(dir, 'swarm-state.v1.json')), true);
  assert.deepEqual(migratedSessions, [{ id: 'sw-1', title: 'Saved v1', migrated: true }]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 2);
  repoV2.close();

  // 3. Newer snapshot (v2 opened by v1 code) degrades cleanly to read-only with visible history.
  let roSessions = [];
  const repoOld = new VersionedSnapshotRepository({
    resolveFile: () => file,
    version: 1,
    exportSnapshot: () => ({ version: 1, sessions: roSessions }),
    resetState: () => { roSessions = []; },
    logPrefix: '[swarm]',
  });
  repoOld.load((parsed) => { roSessions = parsed.sessions ?? []; });
  assert.equal(repoOld.isReadOnly(), true);
  assert.equal(repoOld.getPersistenceHealth().readOnlyReason, 'newer_snapshot');
  assert.equal(repoOld.getPersistenceHealth().historyAvailable, true);
  assert.equal(roSessions.length, 1);
  await assert.rejects(repoOld.flushDurable(), (err) => err instanceof SnapshotReadOnlyError && err.code === 'state_read_only');
  repoOld.close();
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 2);

  // 4. Corrupt primary + valid older-schema .bak -> quarantines corrupt primary, migrates .bak v1 -> v2, reports recovered_from_backup.
  const dirBakMig = mkdtempSync(join(tmpdir(), 'aha-swarm-k4-bakmig-'));
  t.after(() => rmSync(dirBakMig, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const bakMigFile = join(dirBakMig, 'swarm-state.json');
  writeFileSync(bakMigFile, '{corrupt-primary', 'utf8');
  writeFileSync(`${bakMigFile}.bak`, JSON.stringify({ version: 1, sessions: [{ id: 'sw-bak', title: 'From bak' }] }), 'utf8');
  let bakMigSessions = [];
  const repoBakMig = new VersionedSnapshotRepository({
    resolveFile: () => bakMigFile,
    version: 2,
    migrations: {
      1: (state) => ({
        ...state,
        sessions: state.sessions.map((s) => ({ ...s, migratedFromBak: true })),
      }),
    },
    exportSnapshot: () => ({ version: 2, sessions: bakMigSessions }),
    resetState: () => { bakMigSessions = []; },
    logPrefix: '[swarm]',
    migrationLabel: 'swarm state',
  });
  const bakMigNotice = repoBakMig.load((parsed) => { bakMigSessions = parsed.sessions ?? []; });
  assert.ok(bakMigNotice?.includes('swarm-state.json.bak'));
  assert.equal(repoBakMig.getPersistenceHealth().status, 'recovered_from_backup');
  assert.equal(existsSync(join(dirBakMig, 'swarm-state.v1.json')), true);
  assert.ok(readdirSync(dirBakMig).some((n) => n.startsWith('swarm-state.json.corrupt-')));
  assert.deepEqual(bakMigSessions, [{ id: 'sw-bak', title: 'From bak', migratedFromBak: true }]);
  assert.equal(JSON.parse(readFileSync(bakMigFile, 'utf8')).version, 2);
  repoBakMig.close();
});

test('Kernel 4: beginDurableRequest / finishDurableRequest enforce crash-safe idempotency on standalone Swarm store (including defensive-copy stores)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-swarm-idemp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const file = join(dir, 'swarm-state.json');

  function openLedger() {
    let receipts = [];
    const repo = new VersionedSnapshotRepository({
      resolveFile: () => file,
      version: 1,
      exportSnapshot: () => ({ version: 1, receipts }),
      resetState: () => { receipts = []; },
    });
    repo.load((parsed) => { receipts = parsed.receipts ?? []; });
    const store = {
      // Defensive copies on both read and write — proves helpers never rely on aliasing a mutable array.
      getReceipts: () => receipts.map((r) => ({ ...r })),
      setReceipts: (next) => { receipts = next.map((r) => ({ ...r })); },
      now: () => 1_700_000_000_000,
      persist: () => repo.persist(),
      flushDurable: () => repo.flushDurable(),
    };
    return { repo, store };
  }

  const hashA = requestPayloadHash({ action: 'land', member: 'parser' });
  const hashB = requestPayloadHash({ action: 'land', member: 'verifier' });

  const first = openLedger();
  assert.equal(await beginDurableRequest(first.store, 'land:req-1', hashA), 'new');
  await finishDurableRequest(first.store, 'land:req-1', true);
  assert.equal(await beginDurableRequest(first.store, 'land:req-2', hashA), 'new'); // left started (simulated crash)
  assert.equal(await beginDurableRequest(first.store, 'land:req-3', hashA), 'new');
  await finishDurableRequest(first.store, 'land:req-3', false); // failed before side effects -> removed
  first.repo.close();

  const restarted = openLedger();
  // Completed request replays cleanly.
  assert.equal(await beginDurableRequest(restarted.store, 'land:req-1', hashA), 'completed');
  // Reused key with different payload -> request_mismatch.
  await assert.rejects(
    beginDurableRequest(restarted.store, 'land:req-1', hashB),
    (err) => err?.code === 'request_mismatch',
  );
  // Interrupted request -> request_outcome_unknown (never blindly replayed).
  await assert.rejects(
    beginDurableRequest(restarted.store, 'land:req-2', hashA),
    (err) => err?.code === 'request_outcome_unknown',
  );
  // Pre-side-effect failure was cleared so retry runs fresh.
  assert.equal(await beginDurableRequest(restarted.store, 'land:req-3', hashA), 'new');
  restarted.repo.close();
});
