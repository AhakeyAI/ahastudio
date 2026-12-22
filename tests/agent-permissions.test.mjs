// Pure permission kernel: legacy migration, honest clamping, settings parsing, terminal flags,
// custom-argument lexing, Codex / Claude policy projection, and auto-review denial parsing.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_PERMISSION_CHOICES, DRIVER_PERMISSION_SUPPORT, CLAUDE_ROOT_BYPASS_NOTICE,
  agentArgsSetPermission, applyAgentPermissionOverrides, applyAllAgentsPermission, clampPermissionChoice,
  claudePermissionPlan, classifyClaudeModeRefusal, codexPermissionPolicy, isMethodNotFoundError,
  liftPermissionArgsFromCustomArgs, normalizeAgentPermissionsSettings, normalizeLegacyPolicy, overriddenAgents,
  parseAgentPermissionsSettings, permissionChoiceForClaudeMode, permissionStateFrom, planClaudeRootLaunch,
  planTerminalPermissionLaunch, presentationPaths, projectCodexAutoSandbox, readCodexAutoReviewDenial,
  resolveAgentPermission, resolveDriverPermission, samePermissionState, stripAnsiControl, terminalPermissionArgs,
  toLegacySessionPolicy, tokenizeCustomArgs, tokenizePermissionArgs,
} from '../dist-electron/orchestration/agent-permissions.js';
import { AGENT_DRIVER_CAPABILITIES, supportedPermission } from '../dist-electron/agent-drivers/driver-capabilities.js';

const S = (permissionMode, readOnly = false) => ({ permissionMode, readOnly });

test('legacy tiers migrate losslessly and the legacy mirror is never wider', () => {
  assert.deepEqual(normalizeLegacyPolicy('read-only'), S('ask', true));
  assert.deepEqual(normalizeLegacyPolicy('workspace-write'), S('ask'));
  assert.deepEqual(normalizeLegacyPolicy('full-auto'), S('full-access'));
  for (const policy of ['read-only', 'workspace-write', 'full-auto']) {
    const state = normalizeLegacyPolicy(policy);
    assert.equal(toLegacySessionPolicy(state.permissionMode, state.readOnly), policy);
  }
  assert.equal(toLegacySessionPolicy('auto', false), 'workspace-write');
  assert.equal(toLegacySessionPolicy('full-access', true), 'read-only', 'read-only wins over any mode');
  assert.deepEqual(permissionStateFrom({ permission: S('auto'), policy: 'full-auto' }), S('auto'), 'explicit state wins');
  assert.deepEqual(permissionStateFrom({ permission: { permissionMode: 'bogus' }, policy: 'read-only' }), S('ask', true));
  assert.deepEqual(permissionStateFrom({}), S('ask'));
  assert.equal(samePermissionState(S('ask', true), S('ask', true)), true);
  assert.equal(samePermissionState(S('ask', true), S('ask')), false);
});

test('the driver matrix matches the plan and clamping never widens', () => {
  assert.deepEqual(DRIVER_PERMISSION_SUPPORT.codex.permissionModes, ['own', 'ask', 'auto', 'full-access']);
  assert.deepEqual(DRIVER_PERMISSION_SUPPORT.claude.permissionModes, ['own', 'ask', 'accept-edits', 'auto', 'full-access']);
  assert.deepEqual(DRIVER_PERMISSION_SUPPORT.antigravity.permissionModes, ['own', 'ask', 'accept-edits', 'auto', 'full-access']);
  assert.equal(DRIVER_PERMISSION_SUPPORT.antigravity.supportsReadOnly, false);
  assert.deepEqual(DRIVER_PERMISSION_SUPPORT.grok.permissionModes, ['own', 'ask', 'full-access']);
  assert.equal(DRIVER_PERMISSION_SUPPORT.opencode.supportsReadOnly, true);
  assert.deepEqual(DRIVER_PERMISSION_SUPPORT.pi.permissionModes, ['own', 'ask', 'accept-edits', 'full-access']);
  assert.equal(DRIVER_PERMISSION_SUPPORT.pi.asksNoApprovals, false);
  assert.equal(DRIVER_PERMISSION_SUPPORT.pi.readOnlyNeedsRelaunch, true);
  for (const id of Object.keys(DRIVER_PERMISSION_SUPPORT)) {
    assert.deepEqual(AGENT_DRIVER_CAPABILITIES[id].permissionModes, DRIVER_PERMISSION_SUPPORT[id].permissionModes, `${id} capabilities carry the matrix`);
  }

  assert.deepEqual(clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.grok, S('auto')), { state: S('ask'), fallbackReason: 'unsupported_mode:auto' });
  assert.deepEqual(clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.antigravity, S('full-access', true)).state, S('ask'),
    'read-only that cannot be enforced falls back to asking, never to full access');
  for (const legacy of ['workspace-write', 'full-auto']) {
    const worker = clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.antigravity, permissionStateFrom({ policy: legacy }), 'sandboxed-worker').state;
    assert.notEqual(worker.permissionMode, 'auto', `a worker legacy tier never lands on native auto (${legacy})`);
  }
  assert.deepEqual(clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.codex, S('own'), 'sandboxed-worker'),
    { state: S('ask'), fallbackReason: 'own_not_allowed_for_worker' });
  // A driver with asksNoApprovals: true clamps asking to read-only tools, the nearest state that is not wider.
  const noApprovalDriver = { permissionModes: ['full-access'], asksNoApprovals: true, supportsReadOnly: true };
  assert.deepEqual(clampPermissionChoice(noApprovalDriver, S('ask')).state, S('full-access', true));
  assert.deepEqual(clampPermissionChoice(noApprovalDriver, S('full-access')).state, S('full-access'));
  // Pi supports ask / accept-edits / full-access / own via its RPC bridge, clamping only auto and worker `own`.
  assert.deepEqual(clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.pi, S('ask')).state, S('ask'));
  assert.deepEqual(clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.pi, S('accept-edits')).state, S('accept-edits'));
  assert.deepEqual(clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.pi, S('auto')).state, S('ask'));
  assert.deepEqual(clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.pi, S('own'), 'sandboxed-worker').state, S('ask'));
  assert.deepEqual(supportedPermission('opencode', S('accept-edits')).state, S('ask'));
  // Exhaustive: no clamp result is ever a mode outside the driver's list.
  for (const [id, support] of Object.entries(DRIVER_PERMISSION_SUPPORT)) {
    for (const mode of AGENT_PERMISSION_CHOICES) {
      for (const readOnly of [false, true]) {
        for (const scope of ['direct', 'sandboxed-worker']) {
          const { state } = clampPermissionChoice(support, S(mode, readOnly), scope);
          assert.ok(support.permissionModes.includes(state.permissionMode), `${id} ${mode} ${scope}`);
          if (state.readOnly) assert.ok(support.supportsReadOnly);
          if (scope === 'sandboxed-worker') assert.notEqual(state.permissionMode, 'own');
        }
      }
    }
  }
});

test('settings normalize leniently on load and parse strictly from IPC', () => {
  assert.deepEqual(normalizeAgentPermissionsSettings(undefined), { defaultChoice: 'ask', withoutAutoChoice: 'ask', overrides: {}, customArgs: {} });
  assert.deepEqual(normalizeAgentPermissionsSettings({
    defaultChoice: 'auto', withoutAutoChoice: 'auto', overrides: { claude: 'full-access', nope: 'ask', codex: 'x' },
    customArgs: { grok: '  --verbose  ', claude: '', bad: '--x' },
  }), { defaultChoice: 'auto', withoutAutoChoice: 'ask', overrides: { claude: 'full-access' }, customArgs: { grok: '--verbose' } });
  assert.equal(parseAgentPermissionsSettings({ defaultChoice: 'ask', extra: 1 }).ok, false);
  assert.equal(parseAgentPermissionsSettings({ defaultChoice: 'bogus' }).ok, false);
  assert.equal(parseAgentPermissionsSettings([]).ok, false);
  const ok = parseAgentPermissionsSettings({ defaultChoice: 'full-access', withoutAutoChoice: 'ask', overrides: { pi: 'own' }, customArgs: {} });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.overrides, { pi: 'own' });
});

test('all-agents and per-agent choices resolve with the no-auto fallback', () => {
  const settings = normalizeAgentPermissionsSettings({ defaultChoice: 'auto', withoutAutoChoice: 'full-access', overrides: { grok: 'ask' } });
  assert.deepEqual(resolveAgentPermission('codex', settings, true), { choice: 'auto', source: 'all' });
  assert.deepEqual(resolveAgentPermission('antigravity', settings, false), { choice: 'full-access', source: 'without-auto' });
  assert.deepEqual(resolveAgentPermission('grok', settings, false), { choice: 'ask', source: 'agent' });
  assert.deepEqual(overriddenAgents(settings), ['grok']);
  const all = applyAllAgentsPermission(settings, 'ask');
  assert.equal(all.defaultChoice, 'ask');
  assert.equal(all.withoutAutoChoice, 'full-access');
  const followed = applyAgentPermissionOverrides(all, ['grok'], 'default');
  assert.deepEqual(followed.overrides, {});
  assert.deepEqual(applyAgentPermissionOverrides(followed, ['claude', 'codex'], 'accept-edits').overrides, { claude: 'accept-edits', codex: 'accept-edits' });
  assert.equal(applyAllAgentsPermission(normalizeAgentPermissionsSettings({ defaultChoice: 'ask' }), 'auto').withoutAutoChoice, 'ask',
    'switching everyone to auto keeps agents without it on the previous choice');
  // New conversations: stored intent clamped per driver (Pi enforces ask via its RPC approval bridge).
  assert.deepEqual(resolveDriverPermission('grok', settings), { state: S('ask'), fallbackReason: null, source: 'agent' });
  assert.deepEqual(resolveDriverPermission('pi', normalizeAgentPermissionsSettings({ defaultChoice: 'ask' })).state, S('ask'));
  assert.deepEqual(resolveDriverPermission('codex', normalizeAgentPermissionsSettings({ defaultChoice: 'own' }), false, 'sandboxed-worker').state, S('ask'));
});

test('terminal presets are explicit, custom permission flags win, and Claude root bypass is dropped', () => {
  assert.deepEqual(terminalPermissionArgs('codex', S('ask')), ['-a', 'on-request', '-s', 'workspace-write', '-c', 'approvals_reviewer="user"']);
  assert.deepEqual(terminalPermissionArgs('codex', S('full-access')), ['--dangerously-bypass-approvals-and-sandbox']);
  assert.deepEqual(terminalPermissionArgs('claude', S('full-access', true)), ['--permission-mode', 'plan'], 'read-only wins');
  assert.deepEqual(terminalPermissionArgs('claude', S('own')), []);
  assert.deepEqual(terminalPermissionArgs('grok', S('auto')), ['--permission-mode', 'default'], 'unsupported falls back to ask');
  assert.deepEqual(terminalPermissionArgs('opencode', S('full-access')), []);

  const settings = normalizeAgentPermissionsSettings({ defaultChoice: 'full-access', customArgs: { claude: '--model opus' } });
  assert.deepEqual(planTerminalPermissionLaunch({ agent: 'claude', settings, platform: 'win32' }).args,
    ['--dangerously-skip-permissions', '--model', 'opus']);
  const own = normalizeAgentPermissionsSettings({ defaultChoice: 'full-access', customArgs: { claude: '--permission-mode=plan' } });
  const lifted = planTerminalPermissionLaunch({ agent: 'claude', settings: own, platform: 'linux' });
  assert.deepEqual(lifted.args, ['--permission-mode=plan']);
  assert.equal(lifted.customArgsSetPermission, true);

  const root = planTerminalPermissionLaunch({ agent: 'claude', settings, platform: 'linux', isRoot: true, env: [{}] });
  assert.deepEqual(root.args, ['--model', 'opus']);
  assert.equal(root.notice, CLAUDE_ROOT_BYPASS_NOTICE);
  assert.equal(planClaudeRootLaunch({ agent: 'claude', presetArgs: ['--dangerously-skip-permissions'], isRoot: true, platform: 'linux', env: [{ IS_SANDBOX: '1' }] }), null);
  assert.equal(planClaudeRootLaunch({ agent: 'claude', presetArgs: ['--dangerously-skip-permissions'], isRoot: true, platform: 'win32', env: [] }), null);

  const customRoot = planTerminalPermissionLaunch({
    agent: 'claude', platform: 'linux', isRoot: true, env: [{}],
    settings: normalizeAgentPermissionsSettings({ defaultChoice: 'own', customArgs: { claude: '--model opus --dangerously-skip-permissions --verbose' } }),
  });
  assert.deepEqual(customRoot.args, ['--model', 'opus', '--verbose'], 'the final argv is filtered, custom flags included');
  assert.equal(customRoot.notice, CLAUDE_ROOT_BYPASS_NOTICE);

  const pi = planTerminalPermissionLaunch({ agent: 'pi', settings: normalizeAgentPermissionsSettings({ defaultChoice: 'ask' }), platform: 'linux' });
  assert.deepEqual(pi.args, ['--tools', 'read,grep,find,ls', '--no-mcp']);
  assert.match(pi.notice ?? '', /无法.*逐项确认.*只读工具/u);
  const piFree = planTerminalPermissionLaunch({ agent: 'pi', settings: normalizeAgentPermissionsSettings({ defaultChoice: 'full-access' }), platform: 'linux' });
  assert.deepEqual(piFree.args, []);
  assert.equal(piFree.notice, null, 'an explicit full-access choice stays unrestricted');
});

test('custom arguments tokenize per shell grammar and reveal hand-written permission flags', () => {
  assert.deepEqual(tokenizePermissionArgs(`--a "b c" 'd e' f\\ g`, 'posix'), { ok: true, tokens: ['--a', 'b c', 'd e', 'f g'] });
  assert.deepEqual(tokenizePermissionArgs(`--a 'it''s' "x"`, 'powershell'), { ok: true, tokens: ['--a', "it's", 'x'] });
  assert.equal(tokenizePermissionArgs(`--a "open`, 'posix').ok, false);
  assert.deepEqual(tokenizeCustomArgs('--x "y z"', 'win32'), ['--x', 'y z']);
  assert.equal(agentArgsSetPermission('codex', '--sandbox read-only'), true);
  assert.equal(agentArgsSetPermission('codex', '-c approvals_reviewer="user"'), true);
  assert.equal(agentArgsSetPermission('codex', '--model gpt-5'), false);
  assert.equal(agentArgsSetPermission('claude', '--dangerously-skip-permissions'), true);
  assert.equal(agentArgsSetPermission('pi', '--tools read'), true);
  const lifted = liftPermissionArgsFromCustomArgs('claude', '--permission-mode plan --model opus', 'linux');
  assert.ok(lifted);
});

test('Codex policy projection keeps sandboxed workers inside the workspace sandbox', () => {
  assert.equal(codexPermissionPolicy(S('own'), 'direct'), null);
  assert.deepEqual(codexPermissionPolicy(S('own'), 'sandboxed-worker'), { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' });
  assert.deepEqual(codexPermissionPolicy(S('auto'), 'direct'), { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
  assert.deepEqual(codexPermissionPolicy(S('full-access'), 'direct'), { approvalPolicy: 'never', sandbox: 'danger-full-access' });
  assert.deepEqual(codexPermissionPolicy(S('full-access'), 'sandboxed-worker'), { approvalPolicy: 'never', sandbox: 'workspace-write' });
  assert.equal(codexPermissionPolicy(S('full-access', true), 'direct').sandbox, 'read-only');

  assert.equal(projectCodexAutoSandbox({ config: {}, requirements: {}, platform: 'win32' }), undefined);
  assert.equal(isMethodNotFoundError({ code: -32601 }), true);
  assert.equal(isMethodNotFoundError(new Error('unknown variant `foo`')), true);
  assert.equal(isMethodNotFoundError(new Error('boom')), false);

  const denial = readCodexAutoReviewDenial({
    threadId: 't1', turnId: 'turn-1', reviewId: 'r1', targetItemId: 'i1', startedAtMs: 1, completedAtMs: 2,
    review: { status: 'denied', riskLevel: 'high', rationale: '\u001b[31mrisky\u001b[0m' },
    action: { type: 'command', command: 'rm -rf build', source: 'shellTool' },
  });
  assert.equal(denial.summary, 'rm -rf build');
  assert.equal(denial.rationale, 'risky', 'ANSI stripped');
  assert.deepEqual(denial.event.action, { type: 'command', command: 'rm -rf build', source: 'shell_tool' });
  assert.equal(denial.event.risk_level, 'high');
  assert.equal(readCodexAutoReviewDenial({ threadId: 't', review: { status: 'approved' }, action: { type: 'command' } }), null);
  assert.equal(readCodexAutoReviewDenial({ threadId: 't', review: { status: 'denied' }, action: { type: 'weird' } }).event, null);
});

test('Claude plans: bypass only for direct conversations, read-only guard, mode reports and refusals', () => {
  assert.deepEqual(claudePermissionPlan(S('full-access'), 'direct'), { mode: 'bypassPermissions', allowBypass: true, hostAutoAllow: true, readOnlyGuard: false });
  assert.deepEqual(claudePermissionPlan(S('full-access'), 'sandboxed-worker'), { mode: 'auto', allowBypass: false, hostAutoAllow: false, readOnlyGuard: false });
  assert.equal(claudePermissionPlan(S('own'), 'direct').mode, null);
  assert.equal(claudePermissionPlan(S('own'), 'sandboxed-worker').mode, 'default');
  assert.deepEqual(claudePermissionPlan(S('auto', true), 'direct'), { mode: 'plan', allowBypass: true, hostAutoAllow: false, readOnlyGuard: true });
  for (const mode of AGENT_PERMISSION_CHOICES) {
    assert.equal(claudePermissionPlan(S(mode), 'sandboxed-worker').allowBypass, false, `${mode} worker never gets the bypass switch`);
  }
  assert.deepEqual(permissionChoiceForClaudeMode('acceptEdits'), S('accept-edits'));
  assert.deepEqual(permissionChoiceForClaudeMode('plan'), S('ask', true));
  assert.equal(permissionChoiceForClaudeMode('weird'), null);
  assert.equal(classifyClaudeModeRefusal(new Error('Cannot set bypassPermissions because it is disabled by settings'))?.kind, 'permanent');
  assert.equal(classifyClaudeModeRefusal('not an error'), null);
});

test('presentation helpers strip control sequences and put the blocked path first', () => {
  assert.equal(stripAnsiControl('\u001b[2Jhi\u0007 there'), 'hi there');
  assert.equal(stripAnsiControl(42), undefined);
  assert.equal(stripAnsiControl('x'.repeat(50), 10).length <= 11, true);
  assert.deepEqual(presentationPaths(['/a', '/b', '/a', 3], '/b'), ['/b', '/a']);
});
