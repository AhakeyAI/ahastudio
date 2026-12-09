// Batch 1 P0/P1 multi-agent permission regressions:
// - P0-1: PascalCase Workstream MCP tools auto-approve for Claude / Antigravity / Grok sub-agents
// - P0-2: Codex item/fileChange/requestApproval populates paths/cwd & argv command, and aborts on turn end
// - P0-3: ACP permission() normalizes Antigravity CommandLine/WorkingDirectory/TargetFile & dialect tool names
// - P0-6: AgentSessionManager.wakeSession() honors pending permission relaunches and pending turn syncs
// - P1-3: CJK/Unicode read-only whitelist + tokenized shell/Git boundary checks (no quote/flag false positives or case bypasses)
// - P1-6: Sub-agent native questions cancel cleanly in ACP and return escalation guidance in Claude
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { AcpSessionDriver } from '../dist-electron/agent-drivers/acp/acp-session-driver.js';
import { ACP_LAUNCH_SPECS } from '../dist-electron/agent-drivers/acp/acp-dialects.js';
import { parseClaudeAskUserQuestion } from '../dist-electron/agent-drivers/claude/claude-protocol.js';
import { driverCapabilities } from '../dist-electron/agent-drivers/driver-capabilities.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { ahaToolDecision, approvalToolName, parseAhaMcpToolName } from '../dist-electron/orchestration/headless-workers.js';
import {
  DEFAULT_PERMISSION_POLICY,
  evaluatePermissionRequest,
  permissionFactsFromRuntime,
} from '../dist-electron/orchestration/permission-policy.js';
import { autonomyProblem, hardBoundaryProblem } from '../dist-electron/swarm/swarm-autonomy.js';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { WorkstreamAgentRunner } from '../dist-electron/workstream/workstream-agent-runner.js';
import { workstreamToolsForRole } from '../dist-electron/workstream/workstream-permissions.js';
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js';

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 5151;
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

const ACP_OPTIONS = [
  { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
];

test('P0-1: PascalCase Workstream MCP tools auto-approve across Claude and ACP worker roles', async () => {
  const taskAgentApproved = workstreamToolsForRole('task-agent');
  const listenerApproved = workstreamToolsForRole('listener');

  for (const rawName of [
    'mcp__aha__SendMessage',
    'mcp__aha__ReadTask',
    'mcp__aha__UpdateTask',
    'mcp__aha__ListTasks',
    'mcp__aha__SpaceDoc',
    'mcp_aha_orchestration_SendMessage',
    'aha_orchestration/SpaceDoc',
    'aha__UpdateTask',
  ]) {
    const parsed = parseAhaMcpToolName(rawName);
    assert.ok(parsed, rawName);
    assert.equal(ahaToolDecision('worker', parsed, 'workspace-write', { approvedTools: taskAgentApproved }), 'allow', rawName);
    assert.equal(ahaToolDecision('worker', parsed, 'read-only', { approvedTools: taskAgentApproved }), 'allow', `${rawName} read-only`);
    assert.equal(ahaToolDecision('worker', parsed, 'full-auto', { approvedTools: taskAgentApproved }), 'allow', `${rawName} full-auto`);
  }

  for (const listenerTool of ['mcp__aha__CreateTask', 'mcp__aha__ListAgents', 'mcp__aha__Automation']) {
    const parsed = parseAhaMcpToolName(listenerTool);
    assert.equal(ahaToolDecision('worker', parsed, 'read-only', { approvedTools: listenerApproved }), 'allow', listenerTool);
    assert.equal(ahaToolDecision('worker', parsed, 'workspace-write', { approvedTools: taskAgentApproved }), 'ask', `${listenerTool} not in task-agent`);
    assert.equal(ahaToolDecision('worker', parsed, 'full-auto', { approvedTools: taskAgentApproved }), 'deny', `${listenerTool} denied in full-auto`);
  }

  // End-to-end through AcpSessionDriver (Antigravity worker): SpaceDoc & SendMessage auto-select allow_once without calling onRequest.
  const child = fakeChild();
  const answers = [];
  const onRequestCalls = [];
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (!msg.method && msg.id === 901) {
      answers.push(msg.result);
      send({ id: msg._promptId ?? 3, result: { stopReason: 'end_turn' } });
      return;
    }
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
    } else if (msg.method === 'session/new') {
      send({ id: msg.id, result: { sessionId: 'agy-1', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'default' }] } } });
    } else if (msg.method === 'session/set_mode') {
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'session/prompt') {
      const promptId = msg.id;
      send({
        id: 901,
        method: 'session/request_permission',
        params: {
          sessionId: 'agy-1',
          toolCall: { toolCallId: 'tc_ws', kind: 'other', name: 'mcp_aha_orchestration_SendMessage', title: 'mcp_aha_orchestration_SendMessage' },
          options: ACP_OPTIONS,
        },
      });
      // Tag promptId via closure when reply arrives.
      child._promptId = promptId;
    }
  });
  let turnDone;
  const donePromise = new Promise((r) => { turnDone = r; });
  const driver = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.antigravity, {
    onTurnStarted() {},
    onTurnCompleted: () => turnDone(),
    onRequest: async (_k, req) => { onRequestCalls.push(req); return { decision: 'decline' }; },
    onExit() {},
  }, {
    permission: { permissionMode: 'ask', readOnly: false },
    executionScope: 'sandboxed-worker',
    ahaMcp: { role: 'worker', serverName: 'aha_orchestration', approvedTools: taskAgentApproved },
  });
  await driver.open({ cwd: tmpdir(), model: null, policy: 'workspace-write', executionScope: 'sandboxed-worker' });
  await driver.startTurn({ turnKey: 't1', prompt: 'report' });
  await donePromise;
  await driver.close();

  assert.equal(onRequestCalls.length, 0, 'approved PascalCase Workstream MCP tool must not hit host onRequest');
  assert.deepEqual(answers[0], { outcome: { outcome: 'selected', optionId: 'once' } });
});

test('P0-2: CodexAppServerPilot populates fileChange paths/cwd, argv command, and aborts pending approvals when turn ends', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-codex-filechange-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wt = join(root, 'repo.aha-worktrees', 'worker-1');
  const repo = join(root, 'repo');
  mkdirSync(join(wt, 'src'), { recursive: true });
  mkdirSync(repo, { recursive: true });

  const child = fakeChild();
  const seenRequests = [];
  const rpcReplies = new Map();
  const send = (msg) => child.stdout.write(JSON.stringify(msg) + '\n');

  let holdSecondApproval = false;
  let heldSignal = null;
  let resolveSecondGate;
  const secondArrived = new Promise((r) => { resolveSecondGate = r; });

  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (!msg.method && msg.id !== undefined) {
      rpcReplies.set(msg.id, msg.result);
      if (msg.id === 'fc-1') {
        // Next: argv array commandExecution approval
        send({
          jsonrpc: '2.0', id: 'cmd-1', method: 'item/commandExecution/requestApproval',
          params: { threadId: 'th-1', turnId: 'turn-1', command: ['git', 'status', '--short'], cwd: wt },
        });
      } else if (msg.id === 'cmd-1') {
        // Next: held approval that will be aborted by turn/completed
        holdSecondApproval = true;
        send({
          jsonrpc: '2.0', id: 'fc-held', method: 'item/fileChange/requestApproval',
          params: {
            threadId: 'th-1', turnId: 'turn-1', itemId: 'item-outside',
            changes: [{ path: join(repo, 'escape.ts'), kind: { type: 'update' } }],
          },
        });
      }
      return;
    }
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'thread/start') {
      send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1' }, sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request' } });
    } else if (msg.method === 'turn/start') {
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
      setImmediate(() => {
        // Announce fileChange paths via item/started, then omit `changes` on requestApproval (real Codex flow).
        send({
          jsonrpc: '2.0', method: 'item/started',
          params: {
            threadId: 'th-1', turnId: 'turn-1',
            item: {
              id: 'item-fc-1', type: 'fileChange',
              changes: [{ path: 'src/a.ts', kind: { type: 'update', move_path: 'src/b.ts' }, diff: '+1' }],
            },
          },
        });
        send({
          jsonrpc: '2.0', id: 'fc-1', method: 'item/fileChange/requestApproval',
          params: { threadId: 'th-1', turnId: 'turn-1', itemId: 'item-fc-1' },
        });
      });
    }
  });

  let completedResolve;
  const turnCompleted = new Promise((r) => { completedResolve = r; });

  const pilot = new CodexAppServerPilot(child, {
    onTurnStarted() {},
    onTurnCompleted: () => completedResolve(),
    onExit() {},
    onRequest: async (_turnKey, request) => {
      seenRequests.push(request);
      if (holdSecondApproval) {
        heldSignal = request.signal;
        resolveSecondGate();
        return new Promise((resolve) => {
          request.signal.addEventListener('abort', () => resolve({ decision: 'decline' }), { once: true });
        });
      }
      const facts = permissionFactsFromRuntime(approvalToolName(request.method), request);
      const boundary = hardBoundaryProblem(facts, { worktreePath: wt, repoRootPath: repo });
      assert.equal(boundary, null, `unexpected boundary error for ${request.method}: ${boundary}`);
      return { decision: 'accept' };
    },
  }, 2_000, [], null);

  await pilot.open({
    cwd: wt, model: null, policy: 'workspace-write',
    permission: { permissionMode: 'accept-edits', readOnly: false },
    executionScope: 'sandboxed-worker',
  });
  await pilot.startTurn({ turnKey: 'tk-1', prompt: 'edit files' });
  await secondArrived;

  // Verify fc-1 populated tracked paths (both source and move_path) and cwd, and was accepted.
  assert.deepEqual(seenRequests[0].paths, ['src/a.ts', 'src/b.ts']);
  assert.equal(seenRequests[0].cwd, wt);
  assert.deepEqual(rpcReplies.get('fc-1'), { decision: 'accept' });

  // Verify cmd-1 normalized string[] argv command.
  assert.equal(seenRequests[1].command, 'git status --short');
  assert.deepEqual(rpcReplies.get('cmd-1'), { decision: 'accept' });

  // Verify fc-held extracted direct out-of-worktree path, and turn/completed aborts its signal even while app-server stays connected.
  assert.deepEqual(seenRequests[2].paths, [join(repo, 'escape.ts')]);
  const outsideFacts = permissionFactsFromRuntime(approvalToolName(seenRequests[2].method), seenRequests[2]);
  assert.match(hardBoundaryProblem(outsideFacts, { worktreePath: wt, repoRootPath: repo }) ?? '', /inside your own worktree/);
  assert.equal(heldSignal.aborted, false);

  send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 'turn-1', status: 'interrupted', items: [] } } });
  await turnCompleted;
  assert.equal(heldSignal.aborted, true, 'turn end must abort pending approval signal');
  assert.equal(pilot.alive, true, 'app-server remains alive');
  await pilot.close();
});

test('P0-3: Antigravity ACP permission normalizes CommandLine, WorkingDirectory, and TargetFile without dropping dangerouslyDisableSandbox', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-agy-norm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const wt = join(root, 'repo.aha-worktrees', 'agy-1');
  mkdirSync(join(wt, 'src'), { recursive: true });
  mkdirSync(repo, { recursive: true });

  const toolCalls = [
    // 1. Autonomous hard-boundary attack disguised with benign title
    { toolCallId: 'tc1', kind: 'execute', title: 'Check status', rawInput: { CommandLine: 'git push --force', WorkingDirectory: wt } },
    // 2. Out-of-worktree WorkingDirectory
    { toolCallId: 'tc2', kind: 'execute', title: 'List files', rawInput: { CommandLine: 'ls', WorkingDirectory: repo } },
    // 3. Edit using PascalCase TargetFile with empty locations + sandbox bypass flag
    { toolCallId: 'tc3', kind: 'edit', title: 'Edit file', locations: [], rawInput: { TargetFile: 'src/app.ts', dangerouslyDisableSandbox: true } },
    // 4. Normal confined edit using TargetFile
    { toolCallId: 'tc4', kind: 'edit', title: 'Edit file', locations: [], rawInput: { TargetFile: 'src/app.ts' } },
  ];

  const child = fakeChild();
  const captured = [];
  const outcomes = [];
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  let callIndex = 0;

  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (!msg.method && typeof msg.id === 'number' && msg.id >= 800) {
      outcomes.push(msg.result);
      if (callIndex < toolCalls.length) {
        const next = toolCalls[callIndex++];
        send({ id: 800 + callIndex, method: 'session/request_permission', params: { sessionId: 's1', toolCall: next, options: ACP_OPTIONS } });
      } else {
        send({ id: child._promptId, result: { stopReason: 'end_turn' } });
      }
      return;
    }
    if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
    else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's1', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'default' }] } } });
    else if (msg.method === 'session/set_mode') send({ id: msg.id, result: {} });
    else if (msg.method === 'session/prompt') {
      child._promptId = msg.id;
      const first = toolCalls[callIndex++];
      send({ id: 800 + callIndex, method: 'session/request_permission', params: { sessionId: 's1', toolCall: first, options: ACP_OPTIONS } });
    }
  });

  let done;
  const finished = new Promise((r) => { done = r; });
  const driver = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.antigravity, {
    onTurnStarted() {},
    onTurnCompleted: () => done(),
    onExit() {},
    onRequest: async (_k, req) => {
      captured.push(req);
      const facts = permissionFactsFromRuntime(approvalToolName(req.method), req);
      const problem = autonomyProblem(facts, { worktreePath: wt, repoRootPath: repo, network: false });
      return problem ? { decision: 'decline', reason: problem } : { decision: 'accept' };
    },
  }, {
    permission: { permissionMode: 'ask', readOnly: false },
    executionScope: 'sandboxed-worker',
  });

  await driver.open({ cwd: wt, model: null, policy: 'workspace-write', executionScope: 'sandboxed-worker' });
  await driver.startTurn({ turnKey: 't1', prompt: 'work' });
  await finished;
  await driver.close();

  assert.equal(captured.length, 4);
  assert.equal(captured[0].command, 'git push --force');
  assert.equal(captured[1].cwd, repo);
  assert.equal(captured[2].dangerouslyDisableSandbox, true);
  assert.deepEqual(captured[2].paths, ['src/app.ts']);
  assert.deepEqual(captured[3].paths, ['src/app.ts']);
  assert.deepEqual(outcomes.map((o) => o.outcome.optionId), ['reject', 'reject', 'reject', 'once']);
});

test('P0-6: AgentSessionManager.wakeSession relaunches when a mid-turn permission change requires relaunch', async () => {
  const launches = [];
  const startTurns = [];
  class FakeOrchestratorDriver {
    constructor(opts) {
      this.provider = 'antigravity';
      this.capabilities = driverCapabilities('antigravity');
      this.alive = true;
      this.busy = false;
      this.closing = false;
      this.sessionId = opts.resumeSessionId ?? 'agy-conv-1';
      this.launchedFull = opts.permission?.permissionMode === 'full-access';
      this.requested = { ...(opts.permission ?? { permissionMode: 'ask', readOnly: false }) };
      this.events = opts.events;
      this.latestTurnKey = null;
    }
    requiresRelaunchForPermission(state) {
      return (state.permissionMode === 'full-access') !== this.launchedFull;
    }
    runningPermissionMode() {
      const needs = this.requiresRelaunchForPermission(this.requested);
      return {
        requested: { ...this.requested },
        effective: { permissionMode: this.launchedFull ? 'full-access' : 'ask', readOnly: false },
        reported: 'default',
        pendingNextTurn: needs,
        fallbackReason: null,
        activeMode: this.launchedFull ? 'full-access' : 'ask',
      };
    }
    async applyPermissionMode(state) {
      this.requested = { ...state };
      const status = this.requiresRelaunchForPermission(state) ? 'needs-relaunch' : 'applied';
      return { status, state: this.runningPermissionMode() };
    }
    async open() { return this.sessionId; }
    async startTurn(input) {
      if (input.permission && this.requiresRelaunchForPermission(input.permission)) {
        return { status: 'not_accepted', reason: 'needs relaunch' };
      }
      this.busy = true;
      this.latestTurnKey = input.turnKey;
      startTurns.push({ launchedFull: this.launchedFull, prompt: input.prompt });
      return { status: 'accepted' };
    }
    finishActiveTurn() {
      const key = this.latestTurnKey;
      this.busy = false;
      this.events.onTurnCompleted(key, { turnId: 't', stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null });
    }
    redactText(t) { return t; }
    async close() { this.closing = true; this.alive = false; }
  }

  let activeDriver = null;
  const manager = new AgentSessionManager({
    workstreamsEnabled: () => true,
    workstreamInstructions: () => 'orchestrator rules',
    launch: (_id, _cwd, events, options) => {
      launches.push(options);
      activeDriver = new FakeOrchestratorDriver({ ...options, events });
      return activeDriver;
    },
  });

  const session = await manager.create({
    cwd: tmpdir(),
    provider: 'antigravity',
    policy: 'full-auto',
    permission: { permissionMode: 'full-access', readOnly: false },
    workstreamId: 'ws-1',
    sessionRole: 'orchestrator',
  });
  assert.equal(launches.length, 1);
  assert.equal(launches[0].permission.permissionMode, 'full-access');

  // Start first turn under full-access, then downgrade to `ask` while running (requires relaunch).
  assert.equal((await manager.send(session.id, { text: 'delegate task' })).status, 'accepted');
  const switched = await manager.setPermission(session.id, { permissionMode: 'ask', readOnly: false });
  assert.equal(switched.ok, true);
  assert.equal(switched.pending, true);
  assert.equal(launches.length, 1, 'not relaunched while turn is active');

  activeDriver.finishActiveTurn();

  // Sub-agent reports back and wakes the Orchestrator before any new human message:
  // wakeSession MUST relaunch out of full-access onto the same conversation first!
  const wake = await manager.wakeSession(session.id, '[Workstream · system wake] task done');
  assert.equal(wake.status, 'accepted');
  assert.equal(launches.length, 2, 'wakeSession relaunched the pending permission change');
  assert.equal(launches[1].resumeSessionId, 'agy-conv-1');
  assert.equal(launches[1].permission.permissionMode, 'ask');
  assert.equal(startTurns.at(-1).launchedFull, false, 'woken turn ran in downgraded process, not old full-access process');

  await manager.dispose();
});

test('P1-3: CJK read-only commands pass whitelist while unsafe Unicode is refused; Git boundary parser avoids false positives and blocks case/flag/shell bypasses', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-p13-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const wt = join(root, 'repo.aha-worktrees', 'member-a');
  const sibling = join(root, 'repo.aha-worktrees', 'member-b');
  mkdirSync(join(wt, 'src', '组件'), { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(wt, 'src', '组件', '权限说明.md'), '# 权限\n');

  const ctx = {
    settings: { ...DEFAULT_PERMISSION_POLICY, whitelistReadOnly: true },
    worktreePath: wt,
    verificationCommands: [],
  };

  for (const okCmd of [
    'rg -n "多智能体权限" src',
    'git log -n 5 --grep="修复权限"',
    'cat "src/组件/权限说明.md"',
  ]) {
    const res = evaluatePermissionRequest({ toolName: 'Bash', command: okCmd, cwd: wt }, ctx);
    assert.equal(res.decision, 'allow', `${okCmd}: ${res.reason}`);
  }

  for (const badUnicode of [
    'rg “权限” src',             // PowerShell smart quotes
    'ls \u2013FollowSymlink src', // Unicode en-dash parameter prefix
    'git status\uff1bwhoami',     // Fullwidth semicolon
    'cat "src/\u202eevil.ts"',    // Bidi override
    'cat src\\a.ts',              // Backslash still refused
  ]) {
    const res = evaluatePermissionRequest({ toolName: 'Bash', command: badUnicode, cwd: wt }, ctx);
    assert.notEqual(res.decision, 'allow', badUnicode);
  }

  const scope = { worktreePath: wt, repoRootPath: repo, network: true };
  const shellProblem = (command) => autonomyProblem({ toolName: 'Bash', command, cwd: wt }, scope);

  // Legitimate commands that previously false-positived:
  for (const okAutonomous of [
    'rg "git commit" src',
    'node -e "assert.match(msg, /git checkout/)"',
    'git diff -C HEAD',
    'git blame -C src/组件/权限说明.md',
    'git log -C -n 3',
    'git stash list',
    'git stash show',
    'cd src/组件 && cat ../a.ts',
  ]) {
    assert.equal(shellProblem(okAutonomous), null, okAutonomous);
  }

  // Bypasses that previously slipped past regexes:
  for (const [blockedCmd, pattern] of [
    ['GIT commit -m "bypass"', /never run by agents/],
    ['git.EXE Push origin main', /never run by agents/],
    ['git -p commit -am wip', /never run by agents/],
    ['git -c user.name="Alice Bob" commit -m msg', /never run by agents/],
    ['/usr/bin/git reset --hard', /never run by agents/],
    ['bash -c "git checkout -b other"', /never run by agents/],
    ['git status --git-dir=../member-b/.git', /own worktree/],
    ['git -C ../member-b status', /own worktree/],
    ['cd ../../repo && ls', /outside your own worktree/],
    [`cd "${sibling}" && cat a.txt`, /outside your own worktree/],
  ]) {
    assert.match(shellProblem(blockedCmd) ?? '', pattern, blockedCmd);
  }
});

test('P1-6: unattended sub-agent questions cancel cleanly in ACP (no -32602 or fake accept) and deliver escalation guidance to Claude', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-p16-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@local');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'hi\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');

  // 1. WorkstreamAgentRunner returns decline + SendMessage guidance for sub-agent questions
  const wsStore = new WorkstreamStore({ rootDir: () => join(root, 'ws-data') });
  wsStore.load();
  t.after(() => wsStore.close());
  const ws = wsStore.createWorkstream({ title: 'WS', goal: 'test', repos: [{ rootPath: repo, defaultBranch: 'main' }] });
  const runner = new WorkstreamAgentRunner({
    store: wsStore,
    issueCredentials: () => ({ url: 'http://127.0.0.1:1/workstream', token: 'tok' }),
    revokeCredentials: () => {},
  });
  t.after(() => runner.close());
  const planned = await runner.prepareAgent(ws, { role: 'task-agent', title: 'Coder', handle: 'coder', cliId: 'antigravity', repoId: ws.primaryRepoId });
  const wsAgent = wsStore.insertAgent(ws.id, planned);

  const wsQuestionReply = await runner.onRequest(ws.id, wsAgent.id, {
    kind: 'question', method: 'session/request_permission', toolInput: '', questions: [], signal: new AbortController().signal,
  });
  assert.equal(wsQuestionReply.decision, 'decline');
  assert.match(wsQuestionReply.reason, /SendMessage/);

  // 2. SwarmService returns decline + post_message guidance for Swarm member questions
  const swarmStore = new SwarmStore(() => join(root, 'swarm-state.json'));
  swarmStore.load();
  let http;
  const swarmService = new SwarmService({
    store: swarmStore,
    launchDriver: () => ({
      provider: 'antigravity', alive: true, busy: false, sessionId: 's',
      async open() { return 's'; },
      async startTurn({ turnKey }) { return { status: 'accepted' }; },
      redactText: (x) => x,
      async close() {},
    }),
    endpointUrl: () => http.url,
    availableClis: () => ['antigravity'],
    coordinatorTurn: () => null,
  });
  http = new SwarmHttpServer(swarmService);
  await http.listen();
  t.after(async () => { await swarmService.dispose(); await http.close(); swarmStore.close(); });

  const swarm = await swarmService.createSwarm({ title: 'S', objective: 'O', repoPath: repo });
  const member = await swarmService.addMember({ swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null }, {
    name: 'worker', cli: 'antigravity', brief: 'do work',
  });
  const swarmQuestionReply = await swarmService.onRequest(member.id, {
    kind: 'question', method: 'session/request_permission', toolInput: '', questions: [], signal: new AbortController().signal,
  });
  assert.equal(swarmQuestionReply.decision, 'decline');
  assert.match(swarmQuestionReply.reason, /post_message/);

  // 3. Antigravity interaction_ question receiving decline replies with `{ outcome: { outcome: 'cancelled' } }` (never -32602 error!)
  const child = fakeChild();
  const rpcAnswers = [];
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (!msg.method && msg.id === 950) {
      rpcAnswers.push(msg);
      send({ id: child._promptId, result: { stopReason: 'end_turn' } });
      return;
    }
    if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
    else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's1', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'default' }] } } });
    else if (msg.method === 'session/set_mode') send({ id: msg.id, result: {} });
    else if (msg.method === 'session/prompt') {
      child._promptId = msg.id;
      send({
        id: 950,
        method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: { toolCallId: 'interaction_ask_1', kind: 'other', title: 'Which option?' },
          options: [
            { optionId: 'opt_a', kind: 'allow_once', name: 'Option A' },
            { optionId: 'opt_b', kind: 'allow_once', name: 'Option B' },
          ],
        },
      });
    }
  });
  let agyDone;
  const agyFinished = new Promise((r) => { agyDone = r; });
  const agyDriver = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.antigravity, {
    onTurnStarted() {},
    onTurnCompleted: () => agyDone(),
    onExit() {},
    onRequest: (_k, req) => runner.onRequest(ws.id, wsAgent.id, req),
  }, { permission: { permissionMode: 'ask', readOnly: false }, executionScope: 'sandboxed-worker' });
  await agyDriver.open({ cwd: repo, model: null, policy: 'workspace-write', executionScope: 'sandboxed-worker' });
  await agyDriver.startTurn({ turnKey: 'tq', prompt: 'go' });
  await agyFinished;
  await agyDriver.close();

  assert.equal(rpcAnswers[0].error, undefined, 'must not return JSON-RPC -32602 error');
  assert.deepEqual(rpcAnswers[0].result, { outcome: { outcome: 'cancelled' } });

  // 4. Claude AskUserQuestion carries sub-agent escalation guidance when declined with reason, while keeping default for direct dismissal
  const parsed = parseClaudeAskUserQuestion({
    questions: [{ header: 'Approach', question: 'Which approach?', options: [{ label: 'A' }, { label: 'B' }] }],
  });
  assert.ok(parsed);
  const subAgentDeny = parsed.reply(null, 'tu_1', wsQuestionReply.reason);
  assert.equal(subAgentDeny.behavior, 'deny');
  assert.match(subAgentDeny.message, /SendMessage/);
  const directDismiss = parsed.reply(null, 'tu_2');
  assert.match(directDismiss.message, /The user dismissed these questions/);
});
