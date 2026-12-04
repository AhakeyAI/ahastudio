// U5: person-configured permission whitelist, unattended auto-deny, and the declarative MCP tool table.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createTrackedTestService } from './fixtures/tracked-orchestration-service.mjs';

import { AgentStatusStore } from '../dist-electron/agent/agent-status-store.js';
import { buildOrchestrationSettingsUpdate } from '../dist-electron/ipc/settings.js';
import { normalizeOrchestrationSettings } from '../dist-electron/store.js';
import { formatCoordinatorSituation } from '../dist-electron/orchestration/coordinator-situation.js';
import {
  COORDINATOR_HTTP_ACTIONS, GATED_COORDINATOR_ACTIONS, MCP_TOOL_NAMES, MCP_TOOL_PERMISSIONS, SUB_WORKER_HTTP_ACTIONS,
  WORKER_HTTP_ACTIONS, httpActionsForRole, mcpToolRoleFor, mcpToolsForRole,
} from '../dist-electron/orchestration/mcp-tool-permissions.js';
import { dispatchOrchestrationHttpAction } from '../dist-electron/orchestration/orchestration-http-router.js';
import { PermissionApprovalManager } from '../dist-electron/orchestration/permission-approvals.js';
import { OrchestrationStore } from '../dist-electron/orchestration/orchestration-store.js';
import {
  DEFAULT_PERMISSION_POLICY, evaluatePermissionRequest, permissionFactsFromHook, summarizePermissionArgs,
} from '../dist-electron/orchestration/permission-policy.js';

const require = createRequire(import.meta.url);
const { buildToolsForContext } = require(resolve('electron/orchestration/aha-mcp-server.cjs'));

function fixtureDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-permission-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function worktreeFixture(t) {
  const root = fixtureDir(t);
  const worktree = join(root, 'wt');
  mkdirSync(join(worktree, 'src'), { recursive: true });
  writeFileSync(join(worktree, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'secret.txt'), 'outside');
  return { root, worktree };
}

const policy = (extra = {}) => ({ ...DEFAULT_PERMISSION_POLICY, ...extra });
const shell = (command, cwd) => ({ toolName: 'Bash', command, ...(cwd ? { cwd } : {}) });

test('read-only whitelist allows single inspection commands confined to the worktree', (t) => {
  const { worktree } = worktreeFixture(t);
  const ctx = { settings: policy({ whitelistReadOnly: true }), worktreePath: worktree, verificationCommands: [] };
  for (const command of [
    'git status', 'git diff --stat HEAD', 'git log -n 5 --oneline', 'git branch --show-current', 'rg -n "export const" src',
    'grep -rn a src', 'ls src', 'cat src/a.ts', 'find src -name "*.ts"', 'wc -l src/a.ts', 'git show HEAD:src/a.ts',
  ]) {
    const decision = evaluatePermissionRequest(shell(command, worktree), ctx);
    assert.equal(decision.decision, 'allow', `${command}: ${decision.reason}`);
    assert.equal(decision.rule, 'read-only-command');
  }
  const read = evaluatePermissionRequest({ toolName: 'Read', paths: [join(worktree, 'src', 'a.ts')] }, ctx);
  assert.equal(read.decision, 'allow');
  assert.equal(read.rule, 'read-only-tool');
});

test('injection, chaining, traversal, out-of-worktree and unauthorized requests are never whitelisted', (t) => {
  const { root, worktree } = worktreeFixture(t);
  const ctx = { settings: policy({ whitelistReadOnly: true, whitelistVerification: true }), worktreePath: worktree, verificationCommands: ['npm test'] };
  const blocked = [
    'git status; rm -rf .', 'git status && curl http://x', 'cat src/a.ts | sh', 'ls || whoami', 'cat $(echo x)', 'cat `id`',
    'echo hi > src/a.ts', 'cat < src/a.ts', 'cat %USERPROFILE%\\x', 'ls $HOME', 'git status\nrm -rf .', 'cat src/a.ts & calc',
    'cat ../secret.txt', 'cat src/../../secret.txt', `cat ${join(root, 'secret.txt')}`, 'cat ~/.ssh/id_rsa',
    'cat \\\\server\\share\\x', 'cat C:secret.txt', 'cat /etc/passwd', 'grep -f../secret.txt a src',
    'ls *', 'Get-Content src/*.ts', 'rm src/a.ts', 'npm install', 'node -e "1"', 'git push', 'git checkout -- .',
    'git -C .. status', 'git diff --output=x', 'find . -exec rm {} +', 'find . -delete', 'rg --pre cat a', 'git branch -D main',
    'git stash pop', '"C:\\Windows\\System32\\cmd.exe" /c dir', './ls', 'npm test && git push',
  ];
  for (const command of blocked) {
    const decision = evaluatePermissionRequest(shell(command, worktree), ctx);
    assert.notEqual(decision.decision, 'allow', command);
  }
  assert.equal(evaluatePermissionRequest(shell('git status', root), ctx).decision, 'hold', 'cwd outside the worktree');
  assert.equal(evaluatePermissionRequest({ toolName: 'Read', paths: [join(root, 'secret.txt')] }, ctx).decision, 'hold');
  assert.equal(evaluatePermissionRequest({ toolName: 'Read', paths: ['../secret.txt'] }, ctx).decision, 'hold');
  assert.equal(evaluatePermissionRequest({ toolName: 'Write', paths: [join(worktree, 'src', 'a.ts')] }, ctx).decision, 'hold');
  assert.equal(evaluatePermissionRequest({ toolName: 'WebFetch' }, ctx).decision, 'hold');
  // No isolated worktree means nothing can be confined.
  assert.equal(evaluatePermissionRequest(shell('git status'), { ...ctx, worktreePath: null }).decision, 'hold');
  // A file that shadows the program in the working directory could run instead of it.
  writeFileSync(join(worktree, 'git.cmd'), '@echo pwned');
  assert.equal(evaluatePermissionRequest(shell('git status', worktree), ctx).decision, 'hold');
});

test('a link inside the worktree that points outside it is not whitelisted', (t) => {
  const { root, worktree } = worktreeFixture(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'outside');
  // Directory junctions need no privileges on Windows; elsewhere this is a plain directory symlink.
  symlinkSync(outside, join(worktree, 'out'), 'junction');
  const ctx = { settings: policy({ whitelistReadOnly: true }), worktreePath: worktree, verificationCommands: [] };
  assert.equal(evaluatePermissionRequest(shell('cat out/secret.txt', worktree), ctx).decision, 'hold');
  assert.equal(evaluatePermissionRequest(shell('ls out', worktree), ctx).decision, 'hold');
  assert.equal(evaluatePermissionRequest({ toolName: 'Read', paths: [join(worktree, 'out', 'secret.txt')] }, ctx).decision, 'hold');
  assert.equal(evaluatePermissionRequest(shell('git status', join(worktree, 'out')), ctx).decision, 'hold', 'cwd through the link');
});

test('backslash escapes, abbreviated or clustered options and PowerShell parameters cannot reach forbidden behavior', (t) => {
  const { worktree } = worktreeFixture(t);
  const ctx = { settings: policy({ whitelistReadOnly: true }), worktreePath: worktree, verificationCommands: [] };
  for (const command of [
    'rg --p\\re=sh foo', 'git diff --out\\put=pwn.txt', 'find . \\-exec sh +', 'cat src\\a.ts',
    'git diff --outp=pwn.txt', 'git log --ext-d', 'git grep -Ovim a', 'grep -nR a src', 'grep --dereference-rec a src',
    'rg -nL a src', 'rg --fol a src', 'rg --pre-g x a', 'ls -lL src', 'ls --deref src', 'ls -Recurse', 'ls -r src', 'dir -Fol',
    'Get-ChildItem -Fol', 'gci -FollowSymlink src', 'GCI -RECURSE', 'Get-ChildItem -Depth:2', 'du -L src', 'du -sH src',
    'stat -L src/a.ts', 'stat --deref src/a.ts', 'find -H src', 'find src -L', 'cat src/a.ts,../secret.txt', 'gc src/a.ts,x',
    'Get-Content -Path:../secret.txt', 'cat src/../../secret.txt',
  ]) {
    assert.notEqual(evaluatePermissionRequest(shell(command, worktree), ctx).decision, 'allow', command);
  }
  for (const command of [
    'ls -la src', 'ls -lh', 'git log --oneline -n 5', 'git diff HEAD~1..HEAD', 'git diff --stat', 'rg -n "a,b" src',
    'grep -rn a src', 'Get-ChildItem src', 'du -sh src', 'stat src/a.ts', 'find src -type f', 'Get-Content -Path:src/a.ts',
  ]) {
    const decision = evaluatePermissionRequest(shell(command, worktree), ctx);
    assert.equal(decision.decision, 'allow', `${command}: ${decision.reason}`);
  }
});

test('missing leaves and wildcards under a link are resolved through the link', (t) => {
  const { root, worktree } = worktreeFixture(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'outside');
  symlinkSync(outside, join(worktree, 'out'), 'junction');
  const ctx = { settings: policy({ whitelistReadOnly: true }), worktreePath: worktree, verificationCommands: [] };
  for (const command of ['cat out/missing.txt', 'rg foo "out/**"', 'find out/sub -type f', 'ls -L out', 'cat out/../secret.txt']) {
    assert.equal(evaluatePermissionRequest(shell(command, worktree), ctx).decision, 'hold', command);
  }
  assert.equal(evaluatePermissionRequest({ toolName: 'Glob', paths: ['out/**'] }, ctx).decision, 'hold');
  assert.equal(evaluatePermissionRequest({ toolName: 'Read', paths: [join(worktree, 'out', 'nope', 'x.txt')] }, ctx).decision, 'hold');
  assert.equal(evaluatePermissionRequest({ toolName: 'Glob', paths: ['src/**/*.ts'] }, ctx).decision, 'allow');
  assert.equal(evaluatePermissionRequest(shell('cat src/missing.txt', worktree), ctx).decision, 'allow', 'missing file inside');
});

test('search tools without a path search the confined working directory; reads still need a path', (t) => {
  const { root, worktree } = worktreeFixture(t);
  const ctx = { settings: policy({ whitelistReadOnly: true }), worktreePath: worktree, verificationCommands: [] };
  for (const toolName of ['Grep', 'Glob', 'LS', 'search_file_content', 'list_directory']) {
    assert.equal(evaluatePermissionRequest({ toolName }, ctx).decision, 'allow', toolName);
  }
  assert.equal(evaluatePermissionRequest({ toolName: 'Grep', cwd: root }, ctx).decision, 'hold', 'cwd outside the worktree');
  assert.equal(evaluatePermissionRequest({ toolName: 'Read' }, ctx).decision, 'hold');
  assert.equal(evaluatePermissionRequest({ toolName: 'read_file' }, ctx).decision, 'hold');
});
test('verification whitelist matches only the commands the person configured', (t) => {
  const { worktree } = worktreeFixture(t);
  const ctx = { settings: policy({ whitelistVerification: true }), worktreePath: worktree, verificationCommands: ['npm run typecheck', 'npm test'] };
  const ok = evaluatePermissionRequest(shell('npm  test', worktree), ctx);
  assert.equal(ok.decision, 'allow');
  assert.equal(ok.rule, 'verification-command');
  for (const command of ['npm test -- --watch', 'npm test; curl x', 'npm run build', 'git status']) {
    assert.equal(evaluatePermissionRequest(shell(command, worktree), ctx).decision, 'hold', command);
  }
});

test('unattended mode denies everything off the whitelist with guidance; off keeps holding', (t) => {
  const { worktree } = worktreeFixture(t);
  const facts = shell('npm install left-pad', worktree);
  const off = evaluatePermissionRequest(facts, { settings: policy({ whitelistReadOnly: true }), worktreePath: worktree, verificationCommands: [] });
  assert.equal(off.decision, 'hold');
  assert.equal(evaluatePermissionRequest(facts, { settings: policy(), worktreePath: worktree, verificationCommands: [] }).decision, 'hold');
  const on = evaluatePermissionRequest(facts, { settings: policy({ unattended: true }), worktreePath: worktree, verificationCommands: [] });
  assert.equal(on.decision, 'deny');
  assert.equal(on.rule, 'unattended');
  assert.match(on.guidance, /auto-denied/);
  assert.match(on.guidance, /report_done\(outcome="blocked"\)/);
});

test('audit summaries redact secrets', () => {
  const text = summarizePermissionArgs({ toolName: 'Bash', command: 'curl -H "Authorization: Bearer abcdefghijkl" --token sk-1234567890abcd https://u:pw@host' });
  assert.doesNotMatch(text, /abcdefghijkl|sk-1234567890abcd|u:pw@/);
  const facts = permissionFactsFromHook('Bash', { tool_input: { command: 'git status' }, cwd: '/w' });
  assert.deepEqual(facts, { toolName: 'Bash', command: 'git status', cwd: '/w' });
});

function createService(t, worktree, permissionPolicy, extra = {}, dispatchOptions = {}) {
  const agents = new AgentStatusStore();
  agents.registerPane('coordinator', { agentId: 'claude' });
  agents.registerPane('worker', { agentId: 'claude' });
  const store = new OrchestrationStore();
  const service = createTrackedTestService({
    store, agentStatusStore: agents, settleDelayMs: 0, writePty: async () => ({ ok: true }),
    approvalHoldTimeoutMs: 600, getPermissionPolicy: () => permissionPolicy,
    getVerificationConfig: () => ({ policy: 'off', commands: [{ name: 'test', command: 'npm test', timeoutMs: 1000, required: true }], copyIgnored: [], configHash: 'x' }),
    ...extra,
  });
  t.after(() => service.dispose());
  const { run } = service.runCreate({ objective: 'fixture', from: 'coordinator' });
  const { task } = service.taskCreate({ runId: run.id, spec: 'fixture' });
  const dispatch = store.createDispatchContext({
    taskId: task.id, assigneeHandle: 'worker', assigneePaneId: 'worker', cliId: 'claude',
    worktreePath: worktree, repoRootPath: worktree, ownsWorktree: true, ...dispatchOptions,
  });
  return { service, store, run, dispatch };
}

const hookRequest = (command, cwd) => ({
  ptyId: 'worker', providerHint: 'claude', eventName: 'PermissionRequest', toolName: 'Bash',
  rawPayload: { tool_name: 'Bash', tool_input: { command }, cwd }, signal: new AbortController().signal,
});

test('a whitelisted hook request is answered with no person and leaves a redacted permission_auto fact', async (t) => {
  const { worktree } = worktreeFixture(t);
  const { service, store, run, dispatch } = createService(t, worktree, policy({ whitelistReadOnly: true }));
  const reply = await service.handlePermissionHookRequest(hookRequest('git log --grep token=ghp_abcdefghijklmnop', worktree));
  assert.match(reply.hookStdout, /"behavior":"allow"/);
  assert.equal(service.getSnapshot(run.id).openApprovals.length, 0);
  const [fact] = store.listObservationFacts({ runId: run.id }).filter((f) => f.kind === 'permission_auto');
  assert.ok(fact);
  assert.equal(fact.dispatchId, dispatch.id);
  assert.equal(fact.data.decision, 'allowed');
  assert.equal(fact.data.rule, 'read-only-command');
  assert.equal(fact.data.hostId, 'local');
  assert.doesNotMatch(JSON.stringify(fact), /ghp_abcdefghijklmnop/);
  assert.match(fact.data.args, /git log --grep token=\*\*\*/);
});

test('with unattended off a non-whitelisted request still waits for a person', async (t) => {
  const { worktree } = worktreeFixture(t);
  const { service, store, run } = createService(t, worktree, policy({ whitelistReadOnly: true }));
  const pending = service.handlePermissionHookRequest(hookRequest('npm install', worktree));
  const [approval] = service.getSnapshot(run.id).openApprovals;
  assert.ok(approval, 'held for a person');
  const approved = await dispatchOrchestrationHttpAction(service, 'approve', { id: approval.approvalId },
    { signal: new AbortController().signal, callerPaneId: 'coordinator' });
  assert.equal(approved.body.ok, true);
  assert.match((await pending).hookStdout, /"behavior":"allow"/);
  assert.equal(store.listObservationFacts({ runId: run.id }).filter((f) => f.kind === 'permission_auto').length, 0);
});

test('unattended mode auto-denies with guidance, audits each denial and flags repeat denials', async (t) => {
  const { worktree } = worktreeFixture(t);
  const { service, store, run, dispatch } = createService(t, worktree, policy({ unattended: true, autoDenyAlertThreshold: 2 }));
  const first = await service.handlePermissionHookRequest(hookRequest('npm install --token=s3cr3tvalue', worktree));
  assert.match(first.hookStdout, /"behavior":"deny"/);
  assert.match(first.hookStdout, /auto-denied/);
  assert.equal(service.getSnapshot(run.id).openApprovals.length, 0);
  const [guidance] = store.getAllMessagesForHandle(`dispatch:${dispatch.id}`).filter((m) => /auto-denied/.test(m.subject));
  assert.ok(guidance, 'guidance reached the Worker mailbox');
  assert.match(guidance.body, /Do not repeat the same request/);
  assert.doesNotMatch(guidance.body, /s3cr3tvalue/);
  await service.handlePermissionHookRequest(hookRequest('curl https://example.test', worktree));
  const facts = store.listObservationFacts({ runId: run.id }).filter((f) => f.kind === 'permission_auto');
  assert.equal(facts.length, 2);
  assert.deepEqual(facts.map((f) => f.data.decision), ['denied', 'denied']);
  assert.deepEqual(facts.map((f) => f.data.consecutiveDenials), [1, 2]);
  assert.ok(facts.every((f) => f.data.reason));
  assert.doesNotMatch(JSON.stringify(facts), /s3cr3tvalue/);
  const worker = { role: 'api', cliId: 'claude', model: null, effort: null, stage: 'working', isReview: false, ownsWorktree: true,
    nativeQuestions: 0, reviewStatus: 'none', reviewRound: 0, integrationStatus: 'none', integratedTargetBranch: null, reviewTier: null,
    changedFileCount: null, reworkRounds: 0, lastOutcome: null, openApprovals: 0, openQuestions: 0, limited: null, uncertainties: [] };
  const situation = (autoDenials, threshold) => formatCoordinatorSituation({
    headSeq: 1, reviewPolicy: 'strict', maxReviewRounds: 2, autoDenyAlertThreshold: threshold, integrationBranch: null,
    publicationTarget: null, pendingProposals: 0, events: [], workers: [{ ...worker, autoDenials }],
  });
  assert.match(situation(2, 2), /auto-denied 2x in a row \(unattended\)/);
  assert.match(situation(2, 2), /message_worker\(role="@api"\)/);
  assert.doesNotMatch(situation(1, 2), /auto-denied/);
  // The service feeds the live streak into the Coordinator's wake-up summary.
  const live = service.buildCoordinatorSituation([{ runId: run.id, seq: 1, fromRole: 'system', type: 'status', subject: 'x' }], 'coordinator');
  assert.match(live, /auto-denied 2x in a row/);
  assert.equal(store.getDispatchContext(dispatch.id).id, dispatch.id);
});

test('a Worker without its own worktree (shared checkout) is never whitelisted', async (t) => {
  const { worktree } = worktreeFixture(t);
  const { service, store, run } = createService(t, worktree, policy({ whitelistReadOnly: true, whitelistVerification: true, unattended: true }),
    {}, { ownsWorktree: false });
  for (const command of ['git status', 'npm test']) {
    const reply = await service.handlePermissionHookRequest(hookRequest(command, worktree));
    assert.match(reply.hookStdout, /"behavior":"deny"/, command);
  }
  const facts = store.listObservationFacts({ runId: run.id }).filter((f) => f.kind === 'permission_auto');
  assert.deepEqual(facts.map((f) => f.data.rule), ['unattended', 'unattended']);
  assert.ok(facts.every((f) => /no isolated worktree/.test(f.data.reason)));
});

test('a read-only store never auto-answers or writes audit state', async () => {
  let evaluated = 0;
  const writes = [];
  const store = {
    isReadOnly: () => true,
    getActiveDispatchesForPane: () => [{ id: 'd1', runId: 'r1', taskId: 't1', assigneeHandle: 'worker', status: 'dispatched' }],
    getDispatchCapability: () => null,
    appendObservationFact: (fact) => writes.push(fact),
    insertMessage: (message) => writes.push(message),
  };
  const manager = new PermissionApprovalManager({
    store, agentStatusStore: { get: () => undefined }, notifyMailbox: () => {},
    evaluatePolicy: () => { evaluated += 1; return { decision: 'deny', rule: 'unattended', reason: 'x', guidance: 'y' }; },
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await manager.maybeHoldHookRequest({ ptyId: 'worker', eventName: 'PermissionRequest', rawPayload: {}, toolName: 'Bash', signal }), { held: false });
  assert.deepEqual(await manager.holdCodexRequest(store.getActiveDispatchesForPane()[0], { method: 'item/commandExecution/requestApproval', toolInput: 'ls', signal }), { allow: false });
  assert.equal(evaluated, 0);
  assert.deepEqual(writes, []);
});
test('permission policy is writable only through the settings IPC patch, never over HTTP, MCP or the aha CLI', async (t) => {
  const updated = buildOrchestrationSettingsUpdate({ permissionPolicy: { unattended: true, autoDenyAlertThreshold: 5 } }, undefined);
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.settings.permissionPolicy, { ...DEFAULT_PERMISSION_POLICY, unattended: true, autoDenyAlertThreshold: 5 });
  assert.equal(buildOrchestrationSettingsUpdate({ permissionPolicy: { unattended: 'yes' } }).ok, false);
  assert.equal(buildOrchestrationSettingsUpdate({ permissionPolicy: { autoDenyAlertThreshold: 0 } }).ok, false);
  assert.equal(buildOrchestrationSettingsUpdate({ permissionPolicy: { allowAll: true } }).ok, false);
  assert.equal(normalizeOrchestrationSettings({ permissionPolicy: DEFAULT_PERMISSION_POLICY }).permissionPolicy, undefined, 'defaults stay implicit');

  const { worktree } = worktreeFixture(t);
  const { service } = createService(t, worktree, policy());
  for (const callerPaneId of ['coordinator', 'worker']) {
    for (const action of ['settings-set', 'permission-policy', 'set-orchestration']) {
      const result = await dispatchOrchestrationHttpAction(service, action, { unattended: true },
        { signal: new AbortController().signal, callerPaneId });
      assert.notEqual(result.body.ok, true, `${callerPaneId} ${action}`);
    }
  }
  for (const file of ['electron/orchestration/orchestration-http-router.ts', 'electron/orchestration/aha-mcp-server.cjs', 'electron/orchestration/aha-orchestration-cli.cjs']) {
    assert.doesNotMatch(readFileSync(resolve(file), 'utf8'), /permissionPolicy|whitelistReadOnly|unattended/, file);
  }
  for (const name of MCP_TOOL_NAMES) assert.doesNotMatch(name, /setting|policy|permission/);
});

test('the MCP tool table drives role filtering, MCP listing and HTTP action sets', () => {
  for (const [name, entry] of Object.entries(MCP_TOOL_PERMISSIONS)) {
    assert.ok(entry.group && entry.scope && entry.permission && entry.actions.length, name);
  }
  const coordinator = mcpToolsForRole('coordinator');
  for (const name of ['delegate_task', 'manage_worker', 'integrate_worker', 'finalize_run_integration', 'verify_worker']) {
    assert.ok(coordinator.includes(name), name);
  }
  assert.ok(!coordinator.includes('report_done'));
  const destructive = ['manage_worker', 'reconcile_worker', 'integrate_worker', 'finalize_run_integration'];
  assert.deepEqual(Object.values(GATED_COORDINATOR_ACTIONS).sort(), [...destructive].sort());
  for (const role of ['writable-worker', 'readonly-worker', 'reviewer']) {
    const plain = mcpToolsForRole(role);
    assert.ok(plain.includes('report_done') && plain.includes('ask_coordinator'), role);
    for (const name of ['delegate_task', 'message_worker', ...destructive]) assert.ok(!plain.includes(name), `${role} ${name}`);
    const lead = mcpToolsForRole(role, { canDelegate: true });
    for (const name of destructive) assert.ok(!lead.includes(name), `${role} lead ${name}`);
  }
  assert.ok(mcpToolsForRole('writable-worker', { canDelegate: true }).includes('delegate_task'));
  assert.ok(mcpToolsForRole('readonly-worker', { canDelegate: true }).includes('delegate_task'));
  assert.ok(!mcpToolsForRole('reviewer', { canDelegate: true }).includes('delegate_task'), 'reviewers never delegate');

  assert.equal(mcpToolRoleFor(null, false), 'coordinator');
  assert.equal(mcpToolRoleFor({ reviewOfDispatchId: 'd1', readOnly: true }, true), 'reviewer');
  assert.equal(mcpToolRoleFor({ readOnly: true }, true), 'readonly-worker');
  assert.equal(mcpToolRoleFor({ workerPolicy: 'workspace-write' }, true), 'writable-worker');

  // The router action sets are exactly what the table derives, and match the previous hand-kept lists.
  assert.deepEqual([...WORKER_HTTP_ACTIONS].sort(), [
    'ask-self', 'board-post', 'board-read', 'board-wait', 'check', 'dispatch-show', 'inbox', 'mcp-context', 'run-current', 'run-show',
    'send', 'task-list', 'task-show', 'worker-diff', 'worker-done-self', 'worker-list', 'worker-read', 'worker-show',
  ]);
  assert.deepEqual([...SUB_WORKER_HTTP_ACTIONS].sort(), ['agents', 'delegate-task', 'role-message']);
  assert.deepEqual([...COORDINATOR_HTTP_ACTIONS].sort(), [
    'agents', 'board-post', 'board-read', 'board-wait', 'check', 'coordinator-status', 'delegate-task', 'dispatch-show', 'facts', 'inbox',
    'mcp-context', 'role-manage', 'role-message', 'run-current', 'run-diff', 'run-finalize', 'run-show', 'task-list', 'task-show',
    'verification-start', 'worker-diff', 'worker-integrate', 'worker-list', 'worker-read', 'worker-reconcile', 'worker-show',
  ]);
  assert.ok(!httpActionsForRole('reviewer', { canDelegate: true }).has('delegate-task'));

  // The MCP server lists exactly the tools the context grants and fails closed without a list.
  const names = (ctx) => buildToolsForContext({ confirmMode: 'auto', roster: [], ...ctx }).map((tool) => tool.name).sort();
  for (const role of ['coordinator', 'writable-worker', 'readonly-worker', 'reviewer']) {
    const granted = mcpToolsForRole(role, { canDelegate: role !== 'coordinator' });
    assert.deepEqual(names({ role: role === 'coordinator' ? 'coordinator' : 'worker', canDelegate: true, tools: granted }), [...granted].sort(), role);
  }
  assert.deepEqual(names({ role: 'coordinator' }), []);
});
