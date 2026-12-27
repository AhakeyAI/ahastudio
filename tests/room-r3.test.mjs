import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { resolveRoomModel, roomDrivers } from '../dist-electron/artifact-host/room-models.js';
import { roomTurn } from '../dist-electron/artifact-host/room-turn.js';
import {
  actionError, engineFailure, requireRoomModel, RoomEngineError,
} from '../dist-electron/artifact-host/room-engine-error.js';
import { buildOrchestrationSettingsUpdate } from '../dist-electron/ipc/settings.js';
import { canServeAsOrchestrator } from '../dist-electron/workstream/workstream-agent-runner.js';
import { ToolChecksService } from '../dist-electron/local-tools/cli-checks.js';

const renderer = {};
const source = readFileSync(new URL('../src/lib/room-onboarding-model.ts', import.meta.url), 'utf8');
new Function('exports', ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(renderer);
const { ROOM_ENGINES, roomEngineChoices, roomModelProblem, saveRoomDefaults, roomPathRelation } = renderer;
const installed = (id) => ({ id, path: '/' + id, launch: { file: '/' + id, args: [] } });
const finding = (state) => ({ auth: { phase: 'done', supported: true, finding: { state } } });
const tools = ['grok', 'opencode', 'pi', 'gemini', 'claude', 'codex'].map(installed);

test('R3 only known authenticated room drivers receive a one-line recommendation in room order', () => {
  assert.deepEqual(ROOM_ENGINES, ['codex', 'claude', 'pi', 'opencode']);
  assert.deepEqual(new Set(ROOM_ENGINES), new Set(roomDrivers));
  const checks = Object.fromEntries(tools.map(({ id }) => [id, finding('signed-in')]));
  for (const id of ROOM_ENGINES) {
    const choice = roomEngineChoices(tools, checks);
    assert.deepEqual(choice.engines.map((e) => e.id), ROOM_ENGINES);
    assert.equal(choice.recommended.id, id);
    assert.equal(choice.expanded, false);
    assert.match(choice.summary, /^已就绪：.+（推荐，已登录）$/);
    assert.equal(choice.demoEnabled, id === 'codex');
    checks[id] = finding('signed-out');
  }
  const none = roomEngineChoices(tools, checks);
  assert.equal(none.expanded, true);
  assert.equal(none.summary, '');
  assert.equal(none.engines.some((e) => e.manual), false);
  assert.match(none.demoHint, /先登录 Codex/);
  assert.match(roomEngineChoices([], {}).demoHint, /先安装 Codex/);
  assert.equal(roomEngineChoices(tools, { codex: finding('other-auth') }).demoEnabled, true);
  const race = roomEngineChoices(tools, { codex: { auth: { phase: 'checking' } }, claude: finding('signed-in') });
  assert.equal(race.pending, true);
  assert.equal(race.recommended, undefined);
});

test('R3 unknown login is manual-only. A missing, blocked, checking or signed-out CLI cannot be selected', () => {
  const pending = roomEngineChoices(tools, { pi: { auth: null }, codex: finding('unknown') });
  assert.equal(pending.expanded, true);
  assert.equal(pending.demoEnabled, false);
  assert.ok(pending.engines.every((e) => e.manual && !e.ready && e.status.includes('待终端确认')));
  const known = finding('signed-in');
  for (const [tool, check, disabled] of [
    [null, known],
    [{ launch: null }, known],
    [{ problem: 'chosen-missing' }, known],
    [{ uses: { desktop: { ok: false } } }, known],
    [{}, known, ['codex']],
    [{}, { auth: { ...known.auth, phase: 'checking' } }],
    [{}, { ...known, version: { phase: 'checking' } }],
    [{}, { ...known, version: { issue: 'not-started' } }],
    [{}, finding('expired')],
    [{}, finding('signed-out')],
  ]) {
    const choice = roomEngineChoices(tool ? [{ ...installed('codex'), ...tool }] : [], { codex: check }, disabled);
    assert.equal(choice.demoEnabled, false);
    assert.equal(choice.engines[0].manual, false);
    assert.equal(choice.recommended, undefined);
  }
  assert.ok(roomModelProblem('pi', 'missing-provider'));
  assert.ok(roomModelProblem('claude', '--bad'));
  assert.equal(roomModelProblem('pi', 'local/example'), null);
});

test('R3 matches canonical project paths on Windows only without case, and never confuses siblings', () => {
  assert.equal(roomPathRelation('/root/Foo', '/root/foo', 'darwin'), 'separate');
  assert.equal(roomPathRelation('/root/Foo', '/root/foo', 'linux'), 'separate');
  assert.equal(roomPathRelation('/root/foo/', '/root/foo', 'darwin'), 'same');
  assert.equal(roomPathRelation('/root/foo/bar', '/root/foo', 'darwin'), 'nested');
  assert.equal(roomPathRelation('/root/foo', '/root/foobar', 'darwin'), 'separate');
  assert.equal(roomPathRelation('C:\\Root\\Foo', 'c:/root/foo/', 'win32'), 'same');
  assert.equal(roomPathRelation('C:\\Root\\Foo', 'c:/root/foo/bar', 'win32'), 'nested');
});

test('R3 persists the coordinator and launcher then signals the live room, retaining Workbench eligibility', async () => {
  const prefs = { defaultSessionCli: 'unrelated' };
  const previous = { cliId: 'codex', model: 'fixture', effort: 'medium', mode: 'fixed' };
  let settings = { agentModels: { coordinator: previous, task: previous } };
  let preferred;
  const api = {
    orchestrationSettings: { set: async (patch) => {
      assert.deepEqual(Object.keys(patch.agentModels), ['coordinator']);
      const result = buildOrchestrationSettingsUpdate(patch, settings);
      assert.ok(result.ok, result.error);
      settings = result.settings;
      return result;
    } },
    artifacts: { roomAction: async ({ op, value }) => {
      assert.equal(op, 'preferredCli');
      assert.equal(prefs.defaultOrchestratorCli, value);
      assert.equal(settings.agentModels.coordinator.cliId, value);
      preferred = value;
      return { ok: true };
    } },
  };
  const store = { update: (patch) => Object.assign(prefs, patch) };
  for (const id of ['codex', 'opencode', 'pi', 'claude', 'codex']) {
    const model = id === 'pi' ? 'vendor/model' : 'fixture';
    const wasCodex = settings.agentModels.coordinator.cliId === 'codex';
    await saveRoomDefaults(api, store, id, ' ' + model + ' ', settings.agentModels.coordinator);
    const actual = resolveRoomModel(undefined, false, { installed: ROOM_ENGINES, coordinator: settings.agentModels.coordinator, preferred });
    assert.equal(actual.provider, id);
    assert.equal(actual.model, model);
    assert.equal(actual.effort, wasCodex && id === 'codex' ? 'medium' : null);
    assert.equal(actual.readOnly, id === 'opencode');
    assert.equal(actual.error, null);
    assert.equal(prefs.defaultSessionCli, 'unrelated');
    assert.equal(settings.agentModels.task.model, 'fixture');
  }
  assert.equal(canServeAsOrchestrator('opencode'), false);
  await assert.rejects(saveRoomDefaults({
    ...api, orchestrationSettings: { set: async () => ({ ok: false }) },
  }, store, 'claude', ''), /无法保存/);
  assert.equal(prefs.defaultOrchestratorCli, 'codex');
  assert.equal(preferred, 'codex');
});

test('R3 a broken explicit OpenCode selection cannot fall through to a writable assistant', () => {
  const env = { preferred: 'opencode', installed: ['codex', 'claude', 'pi'] };
  const actual = resolveRoomModel(undefined, false, env);
  assert.equal(actual.provider, 'opencode');
  assert.ok(actual.readOnly);
  assert.throws(() => requireRoomModel(actual), (e) =>
    e.issue?.code === 'engine-missing' && e.issue.provider === 'opencode');
  assert.equal(resolveRoomModel(undefined, false, { ...env, preferred: 'claude', installed: ['codex'] }).provider, 'codex');
  assert.equal(resolveRoomModel({ mode: 'custom', cliId: 'pi' }, false, env).provider, 'pi');
  assert.equal(resolveRoomModel(undefined, true, env).provider, 'codex');
});

test('R3 a demo rechecks local Codex login every time, failing closed on logout or missing program', async (t) => {
  let cli = installed('codex');
  let loggedIn = true;
  let probes = 0;
  const checks = new ToolChecksService({
    tools: { get: () => cli, onChange: () => () => {}, augmentedPath: () => '' },
    run: async ({ args }) => {
      assert.deepEqual(args, ['login', 'status']);
      probes++;
      return {
        exitCode: loggedIn ? 0 : 1, stdout: loggedIn ? 'Logged in using ChatGPT' : 'Not logged in',
        stderr: '', timedOut: false, overflow: false, canceled: false, durationMs: 1,
      };
    },
  });
  t.after(() => checks.dispose());
  assert.equal(await checks.confirmAuth('codex'), true);
  loggedIn = false;
  assert.equal(await checks.confirmAuth('codex'), false);
  cli = { ...cli, launch: null, path: null };
  assert.equal(await checks.confirmAuth('codex'), false);
  assert.equal(probes, 2);
});

const diagnostic = 'Error: HTTP 401 Unauthorized token=sk-only-test-secret\n    at client (internal.js:1:2)';
function checkIssue(error, code, provider = 'codex') {
  assert.ok(error instanceof RoomEngineError);
  assert.deepEqual(error.issue, { code, provider });
  const text = actionError(error);
  assert.match(text, code === 'engine-auth' ? /重新登录/ : /未安装.*路径/);
  assert.doesNotMatch(text + JSON.stringify(error.issue), /操作未完成|Error:|internal\.js|sk-only-test-secret|\n/);
  return true;
}

test('R3 recognizes launch and login failures without conflating access, sandbox, quota and connection errors', () => {
  for (const message of ['spawn /tmp/claude ENOENT', 'codex CLI not installed', '你选择的程序已不存在或不能启动：/tmp/path'])
    checkIssue(engineFailure('claude', Error(message)), 'engine-missing', 'claude');
  for (const input of [diagnostic, 'Not logged in', 'invalid_api_key', 'Your access token has expired', '登录状态已失效',
    'Please run /login', 'No API key found for provider', '认证信息已过期', 'Your refresh token was already used',
    { status: 401 }, { code: 'invalid_grant' }])
    checkIssue(engineFailure('pi', input), 'engine-auth', 'pi');
  for (const message of ['403 Forbidden', '请求权限已过期', '工作区或权限已变化，未派发', 'network timeout',
    'quota exceeded', 'token limit reached', 'permission denied', 'Session not found', 'authorization failed for workspace',
    'ENOENT: no such file or directory, open /project/file'])
    assert.equal(engineFailure('codex', message, true), undefined, message);
  assert.equal(actionError(Error('权限或选区已失效')), '权限或选区已失效');
  assert.doesNotMatch(actionError(Error('请求失败 ' + diagnostic)), /Error:|sk-only-test-secret/);
});

async function turn(overrides, options = {}, writable = false) {
  const agents = {
    createReady: async ({ policy }) => ({ id: 'session', policy, permission: { readOnly: policy === 'read-only' } }),
    send: async () => ({ status: 'accepted' }),
    sessionBusy: () => false,
    close: async () => {},
    ...overrides,
  };
  return roomTurn(agents, '/fixture', 'main', [{ text: 'hello' }], async () => {}, new AbortController().signal,
    new Set(), () => !writable, undefined, undefined, undefined, undefined, options);
}

test('R3 launch, rejected dispatch, uncertain delivery and async failed turns preserve writer protection', async () => {
  let blocked = 0;
  const guard = { unknown: () => blocked++ };
  const auth = (e) => checkIssue(e, 'engine-auth');
  await assert.rejects(turn({ createReady: async () => { throw Error('spawn /tool ENOENT'); } }, guard, true),
    (e) => checkIssue(e, 'engine-missing'));
  await assert.rejects(turn({ send: async () => ({ status: 'not_accepted', reason: diagnostic }) }, guard, true), auth);
  let removed = false;
  await assert.rejects(turn({
    send: async (_, input) => {
      removed = true;
      assert.equal(input.dispatchAllowed(), false);
      return { status: 'not_accepted', reason: '讨论权限已变化，未派发' };
    },
  }, { ...guard, modelCurrent: () => {
    if (removed) throw new RoomEngineError('codex', 'engine-missing');
    return true;
  } }, true), (e) => checkIssue(e, 'engine-missing'));
  assert.equal(blocked, 0);
  await assert.rejects(turn({ send: async () => ({ status: 'unknown_acceptance', reason: diagnostic }) }, guard, true), auth);
  assert.equal(blocked, 1);
  const timeline = (error, items = []) => ({ getTimeline: () => ({ turns: [{ status: 'failed', error, items }] }) });
  await assert.rejects(turn(timeline(diagnostic), guard, true), auth);
  assert.equal(blocked, 2);
  await assert.rejects(turn(timeline(null, [{ kind: 'notice', level: 'error', text: diagnostic }]), guard), auth);
  await assert.rejects(turn(timeline('timeout', [{ kind: 'message', role: 'assistant', text: diagnostic }])), /本轮未完成/);
  await assert.rejects(turn({ send: async () => ({ status: 'not_accepted', reason: '讨论权限已变化，未派发' }) }), /讨论权限已变化/);
  assert.equal(blocked, 2);
});

test('R4 daily room entries share the onboarding product and confirmation rules', () => {
  const products = renderer.roomProducts(['code-diff', 'room-centered', 'terminal-cli', 'web-static',
    'native-window', 'mobile-simulator', 'markdown'].map((kind) => ({ kind })));
  assert.deepEqual(products.map((d) => d.kind), ['web-static', 'markdown']);
  assert.ok(renderer.needsFolderChoice({ products }));
  assert.ok(renderer.needsFolderChoice({ products: [], existing: { id: 'project' } }));
  assert.ok(renderer.needsFolderChoice({ products: [], overlap: 'parent' }));
  assert.equal(renderer.needsFolderChoice({ products: [] }), false);
  assert.equal(renderer.needsFolderChoice({ products: products.slice(0, 1) }), false);
});
