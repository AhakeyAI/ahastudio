import assert from 'node:assert/strict';
import { answerOrHold } from './helpers/held-approval.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workerGitEnvironment } from '../dist-electron/git/worker-git.js';

import { makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

test('Workstream records a main checkout status change during an isolated worker turn', async t => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const { store, service, ws } = await makeRuntime(t, {
    root, repo, behaviors: { writer: async () => { writeFileSync(join(repo, 'changed.txt'), 'during turn'); } },
  });
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.call('CreateTask', { title: 'Audit a turn', repoId: ws.primaryRepoId });
  await orch.call('SpawnAgent', { handle: 'writer', cli: 'claude', taskId: 'TASK-1', brief: 'audit fixture' });
  const agent = await waitFor(() => store.listAgents(ws.id).find(a => a.handle === 'writer' && a.lastBoundaryAudit));
  assert.match(agent.lastBoundaryAudit, /工作树状态已变化/);
  assert.equal(store.listBoardEvents(ws.id).filter(e => e.summary.includes('[回合审计]')).length, 1);
});

test('worker Git rejects commits and pushes including previously configured push destinations', t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-worker-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const remote = join(root, 'remote.git');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true });
  git('init', '-q', cwd);
  git('init', '-q', '--bare', remote);
  git('-C', cwd, 'config', 'user.name', 'Test');
  git('-C', cwd, 'config', 'user.email', 'worker@localhost');
  git('-C', cwd, 'commit', '--allow-empty', '-qm', 'initial');
  for (const name of ['origin', 'backup']) git('-C', cwd, 'remote', 'add', name, remote);
  const blocked = 'aha-blocked://push-disabled';
  const key = 'remote.origin.pushurl';
  git('-C', cwd, 'config', key, remote);
  if (git('-C', cwd, '-c', key + '=', '-c', key + '=' + blocked, 'remote', 'get-url', '--push', '--all', 'origin').trim() !== blocked) {
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const env = workerGitEnvironment(cwd, root);
      assert.ok(env.GIT_CONFIG_COUNT, 'the worker still launches with its Git environment');
      assert.ok(warnings.some(w => w.includes('origin')), 'a warning names the remote whose push URL stays unblocked');
    } finally {
      console.warn = warn;
    }
    git('-C', cwd, 'config', '--unset-all', key);
  }
  const env = { ...process.env, ...workerGitEnvironment(cwd, root) };
  const guarded = (...args) => spawnSync('git', args, { cwd, env, windowsHide: true, encoding: 'utf8' });
  assert.equal(guarded('status', '--porcelain').status, 0);
  const commit = guarded('commit', '--allow-empty', '-m', 'probe');
  assert.notEqual(commit.status, 0);
  assert.match(commit.stderr, /Use the GitCommit tool/);
  for (const name of ['origin', 'backup']) {
    const push = guarded('push', name, 'HEAD:refs/heads/probe');
    assert.notEqual(push.status, 0);
    assert.match(push.stderr, /Pushing is disabled|aha-blocked/);
  }
  assert.equal(git('--git-dir', remote, 'for-each-ref'), '');
});

test('worker Git blocks pushes to unnamed destinations and survives a corrupt GIT_CONFIG_COUNT', t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-worker-git-push-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const remote = join(root, 'remote.git');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true });
  git('init', '-q', cwd);
  git('init', '-q', '--bare', remote);
  git('-C', cwd, 'config', 'user.name', 'Test');
  git('-C', cwd, 'config', 'user.email', 'worker@localhost');
  git('-C', cwd, 'commit', '--allow-empty', '-qm', 'initial');
  const env = { ...process.env, ...workerGitEnvironment(cwd, root) };
  const push = spawnSync('git', ['push', remote, 'HEAD:refs/heads/x'], { cwd, env, windowsHide: true, encoding: 'utf8' });
  assert.notEqual(push.status, 0);
  assert.match(push.stderr, /Pushing is disabled/);
  assert.equal(git('--git-dir', remote, 'for-each-ref'), '');

  const before = process.env.GIT_CONFIG_COUNT;
  process.env.GIT_CONFIG_COUNT = 'abc';
  t.after(() => { if (before === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = before; });
  const env2 = workerGitEnvironment(cwd, root);
  assert.equal(env2.GIT_CONFIG_KEY_0, 'core.hooksPath');
  assert.match(env2.GIT_CONFIG_COUNT, /^\d+$/);
});

test('review follow-ups: Claude PreToolUse enforces network=false, external MCP ask, direct read-only mutating Bash deny, and multi-repo/~ boundaries', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { createInterface } = await import('node:readline');
  const { mkdirSync } = await import('node:fs');
  const { ClaudeSessionDriver } = await import('../dist-electron/agent-drivers/claude/claude-session-driver.js');
  const { CLAUDE_AHA_MCP_HOOK_ID, CLAUDE_READ_ONLY_HOOK_ID } = await import('../dist-electron/agent-drivers/claude/claude-protocol.js');
  const { hardBoundaryProblem, networkBoundaryProblem } = await import('../dist-electron/agent-runtime/autonomy.js');

  const root = mkdtempSync(join(tmpdir(), 'aha-review-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoA = join(root, 'repo-a');
  const wtA = join(root, 'repo-a.aha-worktrees', 'worker-a');
  const repoB = join(root, 'repo-b');
  const wsData = join(root, 'workstreams');
  const fakeHome = join(root, 'home');
  for (const dir of [repoA, wtA, repoB, wsData, join(fakeHome, '.ssh'), join(fakeHome, '.cache')]) {
    mkdirSync(dir, { recursive: true });
  }

  const scope = { worktreePath: wtA, repoRootPath: repoA, forbiddenRoots: [repoA, repoB, wsData], homeDir: fakeHome };
  // Multi-repo, workstreams dir, and ~/.ssh are blocked; benign ~/.cache and worktree paths pass.
  assert.match(hardBoundaryProblem({ toolName: 'Bash', command: `cat "${join(repoB, 'secret.ts')}"`, cwd: wtA }, scope) ?? '', /outside your own worktree/);
  assert.match(hardBoundaryProblem({ toolName: 'Bash', command: `rm "${join(wsData, 'index.json')}"`, cwd: wtA }, scope) ?? '', /outside your own worktree/);
  assert.match(hardBoundaryProblem({ toolName: 'Bash', command: 'cat ~/.ssh/id_rsa', cwd: wtA }, scope) ?? '', /outside your own worktree/);
  assert.match(hardBoundaryProblem({ toolName: 'Read', paths: ['~/.ssh/id_rsa'], cwd: wtA }, scope) ?? '', /protected directory/);
  assert.equal(hardBoundaryProblem({ toolName: 'Bash', command: 'ls ~/.cache', cwd: wtA }, scope), null);

  // Network boundary blocks WebFetch and curl/iwr when network=false, passes when network=true.
  assert.match(networkBoundaryProblem({ toolName: 'WebFetch' }, false) ?? '', /network access is off/);
  assert.match(networkBoundaryProblem({ toolName: 'Bash', command: 'curl https://example.com' }, false) ?? '', /network access is off/);
  assert.equal(networkBoundaryProblem({ toolName: 'Bash', command: 'curl https://example.com' }, true), null);

  function spawnFakeClaude(mode) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.pid = 7777;
    child.kill = () => { child.signalCode = 'SIGKILL'; setImmediate(() => child.emit('close', null, 'SIGKILL')); return true; };
    const replies = new Map();
    const send = (obj) => child.stdout.write(JSON.stringify(obj) + '\n');
    createInterface({ input: child.stdin }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.type === 'control_request') {
        const sub = msg.request?.subtype;
        if (sub === 'initialize') send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { current_permission_mode: mode, models: [] } } });
        else send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      } else if (msg.type === 'control_response') {
        replies.set(msg.response?.request_id, msg.response?.response);
      }
    });
    return { child, send, replies };
  }

  const waitReply = async (replies, id) => {
    const deadline = Date.now() + 2_000;
    while (!replies.has(id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.ok(replies.has(id), `missing reply for ${id}`);
    return replies.get(id);
  };

  // 1) Claude auto worker PreToolUse hook: blocks curl/WebFetch when network=false, asks on external MCP, passes Aha MCP through.
  const w = spawnFakeClaude('auto');
  const workerDriver = new ClaudeSessionDriver(w.child, {
    hardBoundaryChecker: (facts) => hardBoundaryProblem(facts, scope) ?? networkBoundaryProblem(facts, false),
    onTurnStarted() {}, onTurnCompleted() {}, onExit() {}, onRequest: async () => ({ decision: 'decline' }),
  }, {
    sessionId: 'cl-auto-w', policy: 'full-auto', permission: { permissionMode: 'auto', readOnly: false }, executionScope: 'sandboxed-worker',
    ahaMcp: { role: 'worker', requiredTool: null, approvedTools: ['SendMessage'] },
  });
  t.after(() => workerDriver.close());
  await workerDriver.open({ cwd: wtA, model: null, policy: 'full-auto', permission: { permissionMode: 'auto', readOnly: false }, executionScope: 'sandboxed-worker' });

  w.send({ type: 'control_request', request_id: 'h-web', request: { subtype: 'hook_callback', callback_id: 'aha-worker-boundary', input: { tool_name: 'WebFetch', tool_input: { url: 'https://example.com' } } } });
  assert.equal((await waitReply(w.replies, 'h-web')).hookSpecificOutput?.permissionDecision, 'deny');

  w.send({ type: 'control_request', request_id: 'h-curl', request: { subtype: 'hook_callback', callback_id: 'aha-worker-boundary', input: { tool_name: 'Bash', tool_input: { command: 'curl -s https://example.com' } } } });
  assert.equal((await waitReply(w.replies, 'h-curl')).hookSpecificOutput?.permissionDecision, 'deny');

  w.send({ type: 'control_request', request_id: 'h-ext-mcp', request: { subtype: 'hook_callback', callback_id: 'aha-worker-boundary', input: { tool_name: 'mcp__github__create_issue', tool_input: {} } } });
  assert.equal((await waitReply(w.replies, 'h-ext-mcp')).hookSpecificOutput?.permissionDecision, 'ask');

  w.send({ type: 'control_request', request_id: 'h-aha-pass', request: { subtype: 'hook_callback', callback_id: 'aha-worker-boundary', input: { tool_name: 'mcp__aha__SendMessage', tool_input: {} } } });
  assert.deepEqual(await waitReply(w.replies, 'h-aha-pass'), {});

  w.send({ type: 'control_request', request_id: 'h-aha-gate', request: { subtype: 'hook_callback', callback_id: CLAUDE_AHA_MCP_HOOK_ID, input: { tool_name: 'mcp__aha__SendMessage', tool_input: {} } } });
  assert.equal((await waitReply(w.replies, 'h-aha-gate')).hookSpecificOutput?.permissionDecision, 'allow');

  // 2) Direct read-only session: whitelisted `git diff` passes through {}, mutating `git commit` is denied at PreToolUse hook.
  const d = spawnFakeClaude('plan');
  const directDriver = new ClaudeSessionDriver(d.child, {
    onTurnStarted() {}, onTurnCompleted() {}, onExit() {}, onRequest: async () => ({ decision: 'decline' }),
  }, { sessionId: 'cl-ro-d', policy: 'read-only', executionScope: 'direct' });
  t.after(() => directDriver.close());
  await directDriver.open({ cwd: repoA, model: null, policy: 'read-only', executionScope: 'direct' });

  d.send({ type: 'control_request', request_id: 'd-diff', request: { subtype: 'hook_callback', callback_id: CLAUDE_READ_ONLY_HOOK_ID, input: { tool_name: 'Bash', tool_input: { command: 'git diff' } } } });
  assert.deepEqual(await waitReply(d.replies, 'd-diff'), {});

  d.send({ type: 'control_request', request_id: 'd-mut', request: { subtype: 'hook_callback', callback_id: CLAUDE_READ_ONLY_HOOK_ID, input: { tool_name: 'Bash', tool_input: { command: 'git commit -m bypass' } } } });
  assert.equal((await waitReply(d.replies, 'd-mut')).hookSpecificOutput?.permissionDecision, 'deny');
});

test('review follow-ups: Codex workers distinguish auto_review vs full-access never, idle Codex ceiling lands immediately, killed Swarm grants clear, and readOnly verifiers read sibling worktrees', async (t) => {
  const { snapshotRunningPermission, workerPermissionState, codexPermissionPolicy } = await import('../dist-electron/orchestration/agent-permissions.js');
  const { RuntimeSwarms } = await import('../dist-electron/workstream/runtime-swarms.js');
  const { SwarmService } = await import('../dist-electron/swarm/swarm-service.js');
  const { buildWorkstreamSnapshot } = await import('../dist-electron/workstream/workstream-view.js');

  // 1) Idle Codex Coordinator switched to `auto` lands immediately; starting/running pending picks still stay at `ask`.
  const autoState = { permissionMode: 'auto', readOnly: false };
  const askState = { permissionMode: 'ask', readOnly: false };
  const idleCodex = snapshotRunningPermission({
    status: 'idle',
    permission: autoState,
    effectivePermission: { requested: autoState, effective: askState, reported: 'workspace-write/on-request', pendingNextTurn: true, fallbackReason: null, activeMode: 'ask' },
  });
  assert.deepEqual(idleCodex.permission, autoState);
  assert.equal(idleCodex.policy, 'full-auto');

  const runningCodex = snapshotRunningPermission({
    status: 'running',
    permission: autoState,
    effectivePermission: { requested: autoState, effective: askState, reported: 'workspace-write/on-request', pendingNextTurn: true, fallbackReason: null, activeMode: 'ask' },
  });
  assert.deepEqual(runningCodex.permission, askState);

  // 2) workerPermissionState distinguishes `auto` (`auto_review`) from `full-access` (`never`), and honors 5-choice policyCap.
  const fullCeiling = snapshotRunningPermission({ permission: { permissionMode: 'full-access', readOnly: false } });
  assert.deepEqual(workerPermissionState(idleCodex, { readOnly: false }), { permissionMode: 'auto', readOnly: false });
  assert.deepEqual(codexPermissionPolicy(workerPermissionState(idleCodex, { readOnly: false }), 'sandboxed-worker'), {
    approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review',
  });
  assert.deepEqual(workerPermissionState(fullCeiling, { readOnly: false, policyCap: 'auto' }), { permissionMode: 'auto', readOnly: false });
  assert.deepEqual(workerPermissionState(fullCeiling, { readOnly: false }), { permissionMode: 'full-access', readOnly: false });
  assert.deepEqual(codexPermissionPolicy(workerPermissionState(fullCeiling, { readOnly: false }), 'sandboxed-worker'), {
    approvalPolicy: 'never', sandbox: 'workspace-write',
  });

  // 3) Swarm: Codex member opens with `permission: { permissionMode: 'auto' }`, readOnly verifier reads sibling writer worktree, and killed member clears & refuses grantRequests.
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  // P2: the Swarm lives in the Workstream's records, so its members are the Workstream's agents.
  const swarmStore = new RuntimeSwarms({ store: rt.store, ownerFor: () => rt.ws.id });
  swarmStore.load();
  const opened = [];
  const turns = [];
  const swarmService = new SwarmService({
    store: swarmStore,
    launchDriver: (spec) => {
      let markExited;
      return {
        provider: spec.cliId, alive: true, busy: false, sessionId: `s-${spec.memberName}`,
        exitConfirmed: new Promise((resolve) => { markExited = resolve; }),
        async open(input) { opened.push({ name: spec.memberName, specPermission: spec.permission, openPermission: input.permission }); return `s-${spec.memberName}`; },
        // Turns stay open: an approval only exists inside a running turn.
        async startTurn() { turns.push(spec.memberName); return { status: 'accepted' }; },
        redactText: (x) => x,
        async close() { markExited(); },
      };
    },
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    availableClis: () => ['codex', 'claude'],
    autoCleanup: () => false,
  });
  t.after(() => swarmService.dispose());

  const swarm = await swarmService.createSwarm({ title: 'Auto', objective: 'Ship', repoPath: repo, memberCeiling: idleCodex });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const writer = await swarmService.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'code' });
  const verifier = await swarmService.addMember(coordinator, { name: 'verifier', cli: 'claude', brief: 'review', readOnly: true });
  // Until the turn is sent, a ceiling change relaunches the member and voids its requests.
  await waitFor(() => turns.includes('writer'), { label: 'writer turn running' });
  assert.deepEqual(opened.find((o) => o.name === 'writer').openPermission, { permissionMode: 'auto', readOnly: false });

  writeFileSync(join(writer.cwd, 'feature.ts'), 'export const x = 1;\n');
  const signal = new AbortController().signal;
  const readSibling = await swarmService.onRequest(verifier.id, {
    kind: 'approval', method: 'claude/Read', toolInput: join(writer.cwd, 'feature.ts'), paths: [join(writer.cwd, 'feature.ts')], cwd: verifier.cwd, signal,
  });
  assert.equal(readSibling.decision, 'accept', 'readOnly Swarm verifier can read sibling active writer worktree');
  const writeSibling = await swarmService.onRequest(verifier.id, {
    kind: 'approval', method: 'claude/Edit', toolInput: join(writer.cwd, 'feature.ts'), paths: [join(writer.cwd, 'feature.ts')], cwd: verifier.cwd, signal,
  });
  assert.equal(writeSibling.decision, 'decline', 'readOnly Swarm verifier can never write sibling worktree');

  // Switch ceiling to ask, queue a grantRequest on writer, verify WorkstreamSnapshotView.permissionRequests mirrors it, then kill writer and confirm grantRequests clear & respondGrantRequest refuses.
  swarmService.setMemberCeiling(swarm.id, snapshotRunningPermission({ permission: askState }));
  const waiting = swarmService.onRequest(writer.id, {
    kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: 'npm run custom', command: 'npm run custom', cwd: writer.cwd, signal,
  });
  const reqId = swarmStore.getMember(writer.id).grantRequests[0]?.id;
  assert.ok(reqId);

  rt.service.attachSwarm(swarmService);
  rt.store.linkSwarmSession(rt.ws.id, swarm.id);
  rt.service.bridge.sync(swarm.id);
  const snapBeforeKill = await buildWorkstreamSnapshot(rt.service, { workstreamId: rt.ws.id, swarm: swarmService });
  assert.ok(snapBeforeKill.permissionRequests.some((r) => r.id === reqId), 'top-level permissionRequests mirrors nested Swarm grantRequests');

  await swarmService.killMember(swarm.id, 'writer');
  assert.equal((await waiting).decision, 'decline', 'stopping the member settles its waiting request');
  assert.deepEqual(swarmStore.getMember(writer.id).grantRequests, []);
  assert.throws(() => swarmService.respondGrantRequest(swarm.id, writer.id, reqId, true), /不存在或已结束/);
  const snapAfterKill = await buildWorkstreamSnapshot(rt.service, { workstreamId: rt.ws.id, swarm: swarmService });
  assert.equal(snapAfterKill.permissionRequests.some((r) => r.id === reqId), false, 'killed member grants disappear from snapshot');
});
