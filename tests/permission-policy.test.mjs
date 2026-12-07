// Person-configured permission policy, worktree confinement, secret-redacted summaries,
// and the declarative MCP tool permission table (kept shared security kernels).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  COORDINATOR_HTTP_ACTIONS,
  GATED_COORDINATOR_ACTIONS,
  MCP_TOOL_NAMES,
  MCP_TOOL_PERMISSIONS,
  SUB_WORKER_HTTP_ACTIONS,
  WORKER_HTTP_ACTIONS,
  httpActionsForRole,
  mcpSubWorkerTools,
  mcpToolRoleFor,
  mcpToolsForRole,
} from '../dist-electron/orchestration/mcp-tool-permissions.js';
import {
  AUTO_DENY_ALERT_THRESHOLD_MAX,
  AUTO_DENY_ALERT_THRESHOLD_MIN,
  DEFAULT_PERMISSION_POLICY,
  applyPermissionPolicyPatch,
  confinedWriteProblem,
  evaluatePermissionRequest,
  isDefaultPermissionPolicy,
  normalizePermissionPolicy,
  permissionFactsFromHook,
  permissionFactsFromRuntime,
  summarizePermissionArgs,
} from '../dist-electron/orchestration/permission-policy.js';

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

test('unattended mode denies everything off the whitelist with default or custom guidance; off keeps holding', (t) => {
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

  const custom = evaluatePermissionRequest(facts, {
    settings: policy({ whitelistReadOnly: true, unattended: true }),
    worktreePath: worktree,
    verificationCommands: [],
    blockedInstruction: 'If blocked, post @coordinator on the board naming the exact permission needed.',
  });
  assert.equal(custom.decision, 'deny');
  assert.ok(custom.guidance.includes('post @coordinator on the board'));
  assert.equal(custom.guidance.includes('report_done'), false);
});

test('confinedWriteProblem permits allowlisted file-edit tools inside the worktree and blocks escapes or non-edit tools', (t) => {
  const { root, worktree } = worktreeFixture(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'outside');
  symlinkSync(outside, join(worktree, 'out'), 'junction');

  for (const toolName of ['Edit', 'Write', 'fileChange', 'apply_patch', 'str_replace']) {
    assert.equal(confinedWriteProblem({ toolName, paths: [join(worktree, 'src', 'a.ts')] }, worktree), null, toolName);
    assert.equal(confinedWriteProblem({ toolName, paths: ['src/new-file.ts'] }, worktree), null, `${toolName} new relative file`);
  }
  assert.match(confinedWriteProblem({ toolName: 'Bash', command: 'echo x > a.ts', paths: ['a.ts'] }, worktree) ?? '', /shell/);
  assert.match(confinedWriteProblem({ toolName: 'Read', paths: ['src/a.ts'] }, worktree) ?? '', /read-only/);
  assert.match(confinedWriteProblem({ toolName: 'WebFetch', paths: ['src/a.ts'] }, worktree) ?? '', /not an allowlisted file-edit tool/);
  assert.match(confinedWriteProblem({ toolName: 'Edit', paths: [] }, worktree) ?? '', /does not name the path/);
  assert.match(confinedWriteProblem({ toolName: 'Edit', paths: ['src/a.ts'], cwd: root }, worktree) ?? '', /outside the worktree/);
  assert.match(confinedWriteProblem({ toolName: 'Edit', paths: ['../secret.txt'] }, worktree) ?? '', /parent-directory/);
  assert.match(confinedWriteProblem({ toolName: 'Edit', paths: [join(root, 'secret.txt')] }, worktree) ?? '', /outside/);
  assert.match(confinedWriteProblem({ toolName: 'Edit', paths: [join(worktree, 'out', 'secret.txt')] }, worktree) ?? '', /outside/);
  assert.match(confinedWriteProblem({ toolName: 'Write', paths: ['out/new.txt'] }, worktree) ?? '', /outside/);
});

test('policy normalization and patch validation reject unknown keys, wrong types, and out-of-range thresholds', () => {
  assert.equal(isDefaultPermissionPolicy(normalizePermissionPolicy(undefined)), true);
  assert.equal(isDefaultPermissionPolicy(normalizePermissionPolicy({ autoDenyAlertThreshold: 999 })), true);

  const patched = applyPermissionPolicyPatch(undefined, {
    whitelistReadOnly: true,
    unattended: true,
    autoDenyAlertThreshold: AUTO_DENY_ALERT_THRESHOLD_MAX,
  });
  assert.equal(patched.ok, true);
  assert.deepEqual(patched.policy, {
    whitelistReadOnly: true,
    whitelistVerification: false,
    unattended: true,
    autoDenyAlertThreshold: AUTO_DENY_ALERT_THRESHOLD_MAX,
  });
  assert.equal(isDefaultPermissionPolicy(patched.policy), false);

  assert.equal(applyPermissionPolicyPatch(undefined, null).ok, false);
  assert.equal(applyPermissionPolicyPatch(undefined, []).ok, false);
  assert.equal(applyPermissionPolicyPatch(undefined, { allowAll: true }).ok, false);
  assert.equal(applyPermissionPolicyPatch(undefined, { unattended: 'yes' }).ok, false);
  assert.equal(applyPermissionPolicyPatch(undefined, { autoDenyAlertThreshold: AUTO_DENY_ALERT_THRESHOLD_MIN - 1 }).ok, false);
  assert.equal(applyPermissionPolicyPatch(undefined, { autoDenyAlertThreshold: AUTO_DENY_ALERT_THRESHOLD_MAX + 1 }).ok, false);
  assert.equal(applyPermissionPolicyPatch(undefined, { autoDenyAlertThreshold: 2.5 }).ok, false);
});

test('audit summaries redact secrets and facts extractors normalize hook and runtime payloads', () => {
  const text = summarizePermissionArgs({
    toolName: 'Bash',
    command: 'curl -H "Authorization: Bearer abcdefghijkl" --token sk-1234567890abcd https://u:pw@host',
  });
  assert.doesNotMatch(text, /abcdefghijkl|sk-1234567890abcd|u:pw@/);
  assert.deepEqual(
    permissionFactsFromHook('Bash', { tool_input: { command: 'git status' }, cwd: '/w' }),
    { toolName: 'Bash', command: 'git status', cwd: '/w' },
  );
  assert.deepEqual(
    permissionFactsFromHook('Glob', { tool_input: { pattern: 'src/**/*.ts' } }),
    { toolName: 'Glob', paths: ['src/**/*.ts'] },
  );
  assert.deepEqual(
    permissionFactsFromRuntime('Bash', { toolInput: 'ls src', cwd: '/w', paths: ['src'] }),
    { toolName: 'Bash', command: 'ls src', paths: ['src'], cwd: '/w' },
  );
});

test('the MCP tool table drives role filtering, sub-Worker expansion, and HTTP action sets', () => {
  for (const name of MCP_TOOL_NAMES) {
    assert.doesNotMatch(name, /setting|policy|permission/);
    const entry = MCP_TOOL_PERMISSIONS[name];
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
  assert.deepEqual(mcpSubWorkerTools('reviewer'), []);

  assert.equal(mcpToolRoleFor(null, false), 'coordinator');
  assert.equal(mcpToolRoleFor(null, true), 'readonly-worker');
  assert.equal(mcpToolRoleFor({ reviewOfDispatchId: 'd1', readOnly: true }, true), 'reviewer');
  assert.equal(mcpToolRoleFor({ readOnly: true }, true), 'readonly-worker');
  assert.equal(mcpToolRoleFor({ workerPolicy: 'workspace-write' }, true), 'writable-worker');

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
});
