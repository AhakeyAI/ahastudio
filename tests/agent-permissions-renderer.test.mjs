// Renderer permission helpers (transpiled from src/lib directly): the mirror of the main-process
// kernel stays behaviorally equal to electron/orchestration/agent-permissions.ts, and the Chinese UI
// derivations (runtime notes, launch defaults, approval cards, Swarm tier badges) hold their rules.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import * as kernel from '../dist-electron/orchestration/agent-permissions.js';

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText).toString('base64')}`;
const loadTs = async (relPath, rewrites = {}) => {
  let src = await readFile(new URL(relPath, import.meta.url), 'utf8');
  for (const [from, toUrl] of Object.entries(rewrites)) src = src.replaceAll(`'${from}'`, JSON.stringify(toUrl));
  return moduleUrl(src);
};

const permissionsUrl = await loadTs('../src/lib/agent-permissions.ts');
const mirror = await import(permissionsUrl);
const capabilitiesUrl = await loadTs('../src/lib/session-capabilities.ts');
const launcher = await import(await loadTs('../src/lib/launcher-catalog.ts', {
  './agent-permissions': permissionsUrl,
  './session-capabilities': capabilitiesUrl,
}));
const swarmView = await import(await loadTs('../src/lib/swarm-view-model.ts'));

const CHOICES = kernel.AGENT_PERMISSION_CHOICES;
const AGENTS = kernel.PERMISSION_AGENT_IDS;
const SETTINGS = [
  undefined,
  { defaultChoice: 'auto', withoutAutoChoice: 'full-access', overrides: { claude: 'accept-edits', grok: 'own' }, customArgs: {} },
  { defaultChoice: 'full-access', withoutAutoChoice: 'ask', overrides: { codex: 'full-access', pi: 'ask' }, customArgs: { codex: '-m gpt-5' } },
  { defaultChoice: 'own', withoutAutoChoice: 'own', overrides: { bogus: 'ask', claude: 'nope' }, customArgs: { claude: 'x\ny' } },
];
const ARGS = [
  '', '--model x', '-a never', '-aon-request -s workspace-write', '-c approval_policy="never"', '-c model="x"',
  '--permission-mode acceptEdits', '--permission-mode default --model x', '--dangerously-skip-permissions',
  '--mode accept-edits', '-mode default', '--approval-mode yolo', '--auto', '--tools read,grep,find,ls --no-mcp',
  "--append-system-prompt '--dangerously-skip-permissions'", '-- --yolo', '"unclosed', '`--yolo`', '^--yolo',
  '-a on-request -s workspace-write -c approvals_reviewer="user"', '--dangerously-bypass-approvals-and-sandbox -m o3',
];

test('mirror: the renderer copy decides exactly like the main-process kernel', () => {
  assert.deepEqual(mirror.AGENT_PERMISSION_CHOICES, kernel.AGENT_PERMISSION_CHOICES);
  assert.deepEqual(mirror.PERMISSION_AGENT_IDS, kernel.PERMISSION_AGENT_IDS);
  assert.deepEqual(mirror.DRIVER_PERMISSION_SUPPORT, kernel.DRIVER_PERMISSION_SUPPORT);
  assert.deepEqual(mirror.TERMINAL_PERMISSION_ARGS, kernel.TERMINAL_PERMISSION_ARGS);
  for (const support of [...Object.values(kernel.DRIVER_PERMISSION_SUPPORT), ...AGENTS.map((a) => kernel.terminalPermissionSupport(a))]) {
    for (const permissionMode of CHOICES) {
      for (const readOnly of [false, true]) {
        for (const scope of ['direct', 'sandboxed-worker']) {
          const state = { permissionMode, readOnly };
          assert.deepEqual(mirror.clampPermissionChoice(support, state, scope), kernel.clampPermissionChoice(support, state, scope));
        }
      }
    }
  }
  for (const settings of SETTINGS) {
    assert.deepEqual(mirror.normalizeAgentPermissionsSettings(settings), kernel.normalizeAgentPermissionsSettings(settings));
    assert.deepEqual(mirror.overriddenAgents(settings), kernel.overriddenAgents(settings));
    for (const choice of CHOICES) {
      assert.deepEqual(mirror.applyAllAgentsPermission(settings, choice), kernel.applyAllAgentsPermission(settings, choice));
      assert.deepEqual(mirror.applyAgentPermissionOverrides(settings, ['codex', 'pi'], choice), kernel.applyAgentPermissionOverrides(settings, ['codex', 'pi'], choice));
    }
    for (const agent of AGENTS) {
      for (const supportsAuto of [true, false]) {
        assert.deepEqual(mirror.resolveAgentPermission(agent, settings, supportsAuto), kernel.resolveAgentPermission(agent, settings, supportsAuto));
      }
    }
    for (const driver of Object.keys(kernel.DRIVER_PERMISSION_SUPPORT)) {
      assert.deepEqual(mirror.resolveDriverPermission(driver, settings, true, 'sandboxed-worker'), kernel.resolveDriverPermission(driver, settings, true, 'sandboxed-worker'));
    }
  }
  for (const agent of AGENTS) {
    assert.deepEqual(mirror.terminalPermissionSupport(agent), kernel.terminalPermissionSupport(agent));
    for (const text of ARGS) {
      assert.equal(mirror.agentArgsSetPermission(agent, text), kernel.agentArgsSetPermission(agent, text), `${agent}: ${text}`);
      assert.deepEqual(mirror.liftPermissionArgsFromCustomArgs(agent, text), kernel.liftPermissionArgsFromCustomArgs(agent, text), `${agent}: ${text}`);
      assert.deepEqual(mirror.liftPermissionArgsFromCustomArgs(agent, text, 'win32'), kernel.liftPermissionArgsFromCustomArgs(agent, text, 'win32'), `${agent} win32: ${text}`);
      for (const grammar of kernel.PERMISSION_ARGS_GRAMMARS) {
        assert.deepEqual(mirror.tokenizePermissionArgs(text, grammar), kernel.tokenizePermissionArgs(text, grammar));
      }
    }
  }
  assert.deepEqual(
    mirror.liftPermissionArgsFromCustomArgs('claude', `--permission-mode acceptEdits --settings "C:\\Users\\Alice Smith\\cfg.json"`, 'win32'),
    { choice: 'accept-edits', readOnly: false, args: `--settings 'C:\\Users\\Alice Smith\\cfg.json'` },
  );
  assert.deepEqual(
    mirror.liftPermissionArgsFromCustomArgs('codex', `--dangerously-bypass-approvals-and-sandbox -C 'D:\\work dir\\repo'`, 'win32'),
    { choice: 'full-access', readOnly: false, args: `-C 'D:\\work dir\\repo'` },
  );
  for (const value of ['\x1b[31mrm -rf /\x1b[0m', '\x1b]8;;http://x\x07link\x1b]8;;\x07', 'a\u202Eb', '   ', 42, 'x'.repeat(5000)]) {
    assert.equal(mirror.stripAnsiControl(value), kernel.stripAnsiControl(value));
  }
  assert.deepEqual(mirror.presentationPaths(['/a', '\x1b[1m/b\x1b[0m', '/a'], '/b'), kernel.presentationPaths(['/a', '\x1b[1m/b\x1b[0m', '/a'], '/b'));
});

test('launch: a new conversation starts on the stored default, clamped to the driver, never hardcoded', () => {
  const settings = { defaultChoice: 'auto', withoutAutoChoice: 'full-access', overrides: { claude: 'accept-edits' }, customArgs: {} };
  const launch = (driver, wanted) => launcher.resolveLaunchPermission(driver, null, settings, wanted);
  assert.deepEqual(launch('codex').permission, { permissionMode: 'auto', readOnly: false });
  assert.equal(launch('codex').policy, 'workspace-write');
  assert.deepEqual(launch('claude').permission, { permissionMode: 'accept-edits', readOnly: false }, 'its own override wins');
  assert.deepEqual(launch('grok').permission, { permissionMode: 'full-access', readOnly: false }, 'no auto: the without-auto choice');
  assert.equal(launch('grok').policy, 'full-auto');
  assert.deepEqual(launch('pi').permission, { permissionMode: 'full-access', readOnly: false }, 'no auto: the without-auto choice');
  assert.deepEqual(launch('antigravity', { permissionMode: 'ask', readOnly: true }).permission, { permissionMode: 'ask', readOnly: false }, 'read-only is dropped where unsupported');
  assert.deepEqual(launch('codex', { permissionMode: 'accept-edits', readOnly: true }).permission, { permissionMode: 'ask', readOnly: true });
  assert.deepEqual(launcher.resolveLaunchPermission('codex', null, null).permission, { permissionMode: 'ask', readOnly: false }, 'no settings: ask');
  // Host-reported capabilities win over the static matrix: this Codex has no auto, so it follows the without-auto choice.
  const caps = { permissionModes: ['ask', 'full-access'], supportsReadOnly: false };
  assert.deepEqual(launcher.resolveLaunchPermission('codex', caps, settings).permission, { permissionMode: 'full-access', readOnly: false });
  assert.deepEqual(launcher.resolveLaunchPermission('codex', caps, settings, { permissionMode: 'ask', readOnly: true }).permission, { permissionMode: 'ask', readOnly: false });
});

test('runtime notes: own + reported, pending next turn vs relaunch, and fallback reasons', () => {
  const ask = { permissionMode: 'ask', readOnly: false };
  const eff = (over) => ({ requested: ask, effective: ask, reported: null, pendingNextTurn: false, fallbackReason: null, activeMode: null, ...over });
  const notes = (input) => mirror.permissionRuntimeNotes({ provider: 'claude', providerLabel: 'Claude Code', support: mirror.DRIVER_PERMISSION_SUPPORT.claude, ...input });
  assert.deepEqual(notes({ requested: ask, effective: null }), []);
  assert.deepEqual(notes({ requested: ask, effective: eff({}) }), [], 'nothing to say when it runs as asked');

  const own = { permissionMode: 'own', readOnly: false };
  assert.deepEqual(notes({ requested: own, effective: eff({ requested: own, effective: own, reported: 'acceptEdits' }) }),
    [{ kind: 'reported', tone: 'info', text: '实际模式（来自 Claude Code 配置）：自动接受编辑' }]);

  const full = { permissionMode: 'full-access', readOnly: false };
  const pending = notes({ requested: full, effective: eff({ requested: full, pendingNextTurn: true, activeMode: 'ask' }), provider: 'codex', providerLabel: 'Codex', support: mirror.DRIVER_PERMISSION_SUPPORT.codex });
  assert.deepEqual(pending, [{ kind: 'pending', tone: 'info', text: '下一条消息起生效为完全访问；当前仍运行在逐项确认' }]);
  assert.deepEqual(notes({ requested: full, effective: eff({}), policyNeedsRelaunch: true }),
    [{ kind: 'pending', tone: 'info', text: '完全访问：将重启会话进程生效' }], 'a stale requested state counts as pending');
  const piRo = { permissionMode: 'full-access', readOnly: true };
  assert.equal(mirror.permissionRuntimeNotes({
    provider: 'pi', providerLabel: 'Pi', support: mirror.DRIVER_PERMISSION_SUPPORT.pi, requested: piRo,
    effective: eff({ requested: piRo, effective: full, pendingNextTurn: true }),
  })[0].text, '完全访问 · 只读保护：将重启会话进程生效', 'Pi read-only relaunches');

  const auto = { permissionMode: 'auto', readOnly: false };
  const fallback = notes({ requested: auto, effective: eff({ requested: auto, effective: auto, fallbackReason: 'auto_mode_model' }) });
  assert.deepEqual(fallback, [{ kind: 'fallback', tone: 'warning', text: '当前模型暂不支持 Claude 智能代审' }]);
  assert.equal(mirror.fallbackReasonText('unsupported_mode:auto,read_only_unsupported,unsupported_mode:auto'), '不支持「智能代审」；这个 Agent 不支持只读保护');
  assert.equal(mirror.fallbackReasonText('something_new'), 'something_new', 'unknown codes stay visible');
  assert.equal(mirror.fallbackReasonText(null), null);
});

test('approval card: the action is pinned and cleaned; reasons and paths are deduplicated', () => {
  const card = mirror.approvalCardModel({
    input: '\n\n  \x1b[31mrm -rf build\x1b[0m   \n\n\n\necho done\n\n',
    reason: 'Needs write access',
    presentation: {
      isCommand: true, decisionReason: 'Needs write access', matchedAskRule: 'Bash(rm:*)\x1b[0m',
      paths: ['/repo/build', '/repo/build', '\x1b[1m/repo/out\x1b[0m'], dangerouslyDisableSandbox: true, personOnly: true,
    },
  });
  assert.deepEqual(card, {
    action: 'rm -rf build\n\necho done', isCommand: true, notes: ['Needs write access'], matchedAskRule: 'Bash(rm:*)',
    paths: ['/repo/build', '/repo/out'], sandboxBypass: true, personOnly: true,
  });
  const plain = mirror.approvalCardModel({ input: '/repo/a.ts', reason: null, presentation: { paths: ['/repo/a.ts'] } });
  assert.deepEqual([plain.action, plain.paths, plain.notes, plain.personOnly], ['/repo/a.ts', [], [], false], 'a path that is the action is not repeated');
  assert.equal(mirror.approvalCardModel({ input: '\u202Eexe.txt' }).action, 'exe.txt', 'bidi overrides cannot reorder the action');
  assert.equal(mirror.approvalCardText('   \n \n'), null);
});

test('settings copy: Codex full access warns, choice lists follow each CLI', () => {
  assert.match(mirror.permissionChoiceDescription('full-access', 'codex'), /任意文件.*网络/u);
  assert.equal(mirror.isUnsandboxedChoice('full-access', 'codex'), true);
  assert.equal(mirror.isUnsandboxedChoice('full-access', 'claude'), false);
  assert.deepEqual(mirror.agentPermissionSupport('grok').permissionModes, ['own', 'ask', 'full-access']);
  assert.deepEqual(mirror.agentPermissionSupport('kimi').permissionModes, ['own', 'full-access'], 'terminal-only CLIs use their recipes');
  assert.deepEqual(mirror.agentPermissionSupport('pi').permissionModes, ['own', 'ask', 'accept-edits', 'full-access']);
  assert.equal(mirror.agentPermissionSupport('pi').asksNoApprovals, false);
  assert.deepEqual(mirror.sessionPermissionState({ policy: 'read-only' }), { permissionMode: 'ask', readOnly: true }, 'legacy sessions migrate');
  assert.deepEqual(mirror.sessionPermissionSupport({ provider: 'opencode', capabilities: {} }), mirror.DRIVER_PERMISSION_SUPPORT.opencode);
});

test('swarm badges: the host tier wins; older hosts fall back to the legacy policy', () => {
  assert.deepEqual(
    ['read-only', 'ask', 'accept-edits', 'autonomous'].map((tier) => swarmView.memberTierBadge({ tier, readOnly: false })?.label),
    ['只读', '只读命令免审', '自动编辑', '自主执行'],
  );
  assert.equal(swarmView.memberTierBadge({ tier: 'ask', policy: 'full-auto', readOnly: false }).autonomous, false, 'tier beats policy');
  assert.equal(swarmView.memberTierBadge({ policy: 'full-auto', readOnly: false }).tier, 'autonomous');
  assert.equal(swarmView.memberTierBadge({ policy: 'workspace-write', readOnly: false }).tier, 'accept-edits');
  assert.equal(swarmView.memberTierBadge({ readOnly: false }), null);
});
