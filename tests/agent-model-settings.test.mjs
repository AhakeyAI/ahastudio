// Model settings of the coordinator, task agents and Swarm members: the resolver rules, per-Workstream
// overrides (never shared, durable), every path that creates an agent, the coordinator's own model on
// its next turn, and moving it to another CLI without losing the conversation.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import electron from 'electron';
import ts from 'typescript';

import {
  applyModelFallback, effectiveAgentModel, effortLevels, effortProblem, normalizeAgentModelSettings, parseAgentModelSetting, parseCustomTaskKind, resolveAgentModel,
} from '../dist-electron/agent-runtime/model-settings.js';
import { AgentAdmission } from '../dist-electron/agent-runtime/admission.js';
import { WorkstreamAgentModels } from '../dist-electron/workstream/workstream-agent-models.js';
import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { buildOrchestrationSettingsUpdate } from '../dist-electron/ipc/settings.js';
import { normalizeOrchestrationSettings } from '../dist-electron/orchestration/orchestration-settings.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { dispatchSwarmTool } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { sessionHistory } from './helpers/session-history.mjs';
import { makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const set = (cliId, model = null, effort = null, mode = 'fixed') => ({ cliId, model, effort, mode });
const backup = (cliId, model = null, effort = null) => ({ cliId, model, effort });
const withBackup = (setting, ...fallback) => ({ ...setting, fallback: backup(...fallback) });
const FOLLOW = { cliId: null, model: null, effort: null, mode: 'default', follow: 'task' };
const AUTO = { cliId: null, model: null, effort: null, mode: 'default' };
const option = (model, efforts, extra = {}) => ({
  id: model, model, displayName: model, description: '', isDefault: false, efforts: efforts.map((value) => ({ value, description: '' })), defaultEffort: null, images: false, ...extra,
});
const CODEX = [option('gpt-5.5', ['low', 'medium', 'high'], { isDefault: true }), option('gpt-5.5-mini', ['low'])];

/** In-memory storage with the `app-state.db` port's shape. */
function memoryStorage() {
  const rows = new Map();
  return {
    rows,
    readAgentModels: async () => [...rows].map(([workstreamId, settings]) => ({ workstreamId, settings })),
    saveAgentModels: async ({ workstreamId, settings }) => { if (settings) rows.set(workstreamId, structuredClone(settings)); else rows.delete(workstreamId); },
  };
}
const DOCS = { id: 'custom-docs1234', name: '写文档', description: '主要产出是 README 或使用说明，不改代码' };
const makeModels = (global = {}, storage = memoryStorage(), admission = null, kinds = []) => {
  const state = { global, kinds };
  const models = new WorkstreamAgentModels({
    storage, global: () => state.global, customKinds: () => state.kinds, models: (cli) => (cli === 'codex' ? CODEX : []), cooldown: (cli) => admission?.cooldown(cli) ?? null,
  });
  return { models, storage, state };
};

// Resolver ---------------------------------------------------------------------------------------

test('resolver: fixed beats the coordinator, the coordinator beats a default, unset keeps today\'s behaviour', () => {
  const resolve = (setting, request = {}) => resolveAgentModel({ setting, request, fallbackCli: 'codex' });
  assert.deepEqual(resolve(null, { cliId: 'claude', model: 'opus', effort: 'high' }), { cliId: 'claude', model: 'opus', effort: 'high', notes: [] });
  assert.deepEqual(resolve(null), { cliId: 'codex', model: null, effort: null, notes: [] });

  const fixed = resolve(set('codex', 'gpt-5.5', 'high'), { cliId: 'claude', model: 'opus', effort: 'low' });
  assert.deepEqual([fixed.cliId, fixed.model, fixed.effort], ['codex', 'gpt-5.5', 'high']);
  assert.match(fixed.notes[0], /cli=claude、model=opus、effort=low/);
  // Fields the person left open stay the coordinator's, but only for the fixed CLI.
  assert.deepEqual(resolve(set('codex', 'gpt-5.5'), { cliId: 'codex', effort: 'low' }), { cliId: 'codex', model: 'gpt-5.5', effort: 'low', notes: [] });
  assert.equal(resolve(set('codex'), { cliId: 'claude', model: 'opus' }).model, null, 'a Claude model never reaches Codex');

  const byDefault = set('codex', 'gpt-5.5', 'high', 'default');
  assert.deepEqual(resolve(byDefault), { cliId: 'codex', model: 'gpt-5.5', effort: 'high', notes: [] });
  assert.deepEqual(resolve(byDefault, { effort: 'low' }).effort, 'low');
  assert.deepEqual(resolve(byDefault, { cliId: 'claude' }), { cliId: 'claude', model: null, effort: null, notes: [] });
});

test('resolver: an effort the model lacks fails when fixed and is dropped with a note when only a default', () => {
  const check = (cli, model, effort) => effortProblem(cli, model, effort, CODEX);
  assert.throws(() => resolveAgentModel({ setting: set('codex', 'gpt-5.5-mini', 'high'), request: {}, fallbackCli: 'codex', check }), /不支持思考等级 high/);
  const soft = resolveAgentModel({ setting: set('codex', 'gpt-5.5', 'high', 'default'), request: { model: 'gpt-5.5-mini' }, fallbackCli: 'codex', check });
  assert.equal(soft.effort, null);
  assert.match(soft.notes[0], /默认思考等级没有使用/);
  assert.deepEqual(effortLevels('codex', 'gpt-5.5-mini', CODEX), ['low']);
  assert.deepEqual(effortLevels('opencode', null, []), [], 'OpenCode has no effort');
});

test('effective: Workstream override, then global; Swarm members follow task agents until they have their own', () => {
  const global = { task: set('codex', 'gpt-5.5') };
  assert.deepEqual(effectiveAgentModel('task', null, global), { setting: global.task, source: 'global', followsTask: false });
  assert.deepEqual(effectiveAgentModel('task', { task: AUTO }, global), { setting: null, source: 'workstream', followsTask: false });
  assert.equal(effectiveAgentModel('swarm', { task: set('claude') }, global).setting.cliId, 'claude');
  assert.equal(effectiveAgentModel('swarm', { swarm: FOLLOW }, { ...global, swarm: set('grok') }).setting.cliId, 'codex');
  assert.equal(effectiveAgentModel('swarm', { swarm: AUTO }, global).setting, null);
});

test('effective: a kind of task agent uses its own setting, and the closer scope wins as a whole', () => {
  const global = { task: set('codex'), 'task:review': set('claude', 'opus') };
  const pick = (override, role = 'task:review') => {
    const { setting, source, followsTask } = effectiveAgentModel(role, override, global);
    return [setting?.cliId ?? null, source, followsTask];
  };
  assert.deepEqual(pick({}), ['claude', 'global', false]);
  assert.deepEqual(pick({}, 'task:test'), ['codex', 'global', true]);
  assert.deepEqual(pick({ task: set('grok') }), ['grok', 'workstream', true], 'the Workstream\'s task setting beats a global kind');
  assert.deepEqual(pick({ task: set('grok'), 'task:review': AUTO }), [null, 'workstream', false]);
  assert.deepEqual(effectiveAgentModel('task:test', {}, {}), { setting: null, source: 'none', followsTask: true });
  assert.equal(effectiveAgentModel('task', { 'task:review': set('grok') }, global).setting.cliId, 'codex', 'a kind never changes the others');
  assert.equal(effectiveAgentModel('swarm', { 'task:review': set('grok') }, global).setting.cliId, 'codex');
});

test('parser: strict on roles, CLIs, model ids and unknown fields; stored junk is dropped role by role', () => {
  const bad = (role, value) => assert.equal(parseAgentModelSetting(role, value).ok, false, JSON.stringify(value));
  bad('coordinator', AUTO);
  bad('task', FOLLOW);
  bad('task', set('gemini'));
  bad('task', set('codex', '--dangerous'));
  bad('task', set('codex', 'a b'));
  bad('task', { ...AUTO, model: 'gpt-5.5' });
  bad('task', { ...set('codex'), extra: 1 });
  assert.equal(parseAgentModelSetting('coordinator', set('codex', null, null, 'default')).setting.mode, 'fixed');
  assert.deepEqual(normalizeAgentModelSettings({ task: set('codex'), swarm: set('nope'), other: 1 }), { task: set('codex') });
  assert.equal(normalizeAgentModelSettings({}), undefined);
});

test('global settings patch: per role, null removes, invalid roles and values are refused, other settings stay', () => {
  const first = buildOrchestrationSettingsUpdate({ agentModels: { task: set('codex', 'gpt-5.5', 'high') } }, { maxRunningAgents: 3 });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.settings.maxRunningAgents, 3);
  const second = buildOrchestrationSettingsUpdate({ agentModels: { swarm: FOLLOW } }, first.settings);
  assert.deepEqual(second.settings.agentModels, { task: set('codex', 'gpt-5.5', 'high'), swarm: FOLLOW });
  assert.deepEqual(buildOrchestrationSettingsUpdate({ agentModels: { task: null } }, second.settings).settings.agentModels, { swarm: FOLLOW });
  assert.equal(buildOrchestrationSettingsUpdate({ agentModels: { task: null } }, first.settings).settings.agentModels, undefined);
  assert.equal(buildOrchestrationSettingsUpdate({ agentModels: { boss: set('codex') } }, {}).ok, false);
  assert.equal(buildOrchestrationSettingsUpdate({ agentModels: { 'task:boss': set('codex') } }, {}).ok, false);
  assert.deepEqual(buildOrchestrationSettingsUpdate({ agentModels: { 'task:review': set('claude') } }, second.settings).settings.agentModels['task:review'], set('claude'));
  assert.equal(buildOrchestrationSettingsUpdate({ agentModels: { coordinator: AUTO } }, {}).ok, false);
});

test('custom kinds: strict names and descriptions, a limit, and stored junk is dropped', () => {
  const parse = (value, others = [], id = DOCS.id) => parseCustomTaskKind(id, value, others);
  const good = { name: DOCS.name, description: DOCS.description };
  assert.deepEqual(parse({ name: '  写  文档 ', description: ' 一\n二 ' }).kind, { id: DOCS.id, name: '写 文档', description: '一 二' });
  for (const [value, pattern] of [
    [{ ...good, name: ' ' }, /填写类型名称/], [{ ...good, name: '字'.repeat(21) }, /20 个字/], [{ ...good, name: 'a"b' }, /引号/],
    [{ ...good, name: 'Review' }, /内置名称/], [{ ...good, name: '审查' }, /内置名称/], [{ ...good, description: '' }, /什么时候用/],
    [{ ...good, description: '字'.repeat(201) }, /200 个字/], [{ ...good, extra: 1 }, /未知/], [{ name: 'x' }, /需要/],
  ]) assert.match(parse(value).error ?? '', pattern, JSON.stringify(value));
  assert.equal(parse(good, [], 'custom-../x').ok, false);
  assert.match(parse(good, [{ ...DOCS, id: 'custom-other123' }]).error, /已经有/);
  assert.equal(parse(good, [DOCS]).ok, true, 'a kind may keep its own name');
  const eight = Array.from({ length: 8 }, (_, i) => ({ id: `custom-kind${i}`, name: `类型${i}`, description: 'x' }));
  assert.match(parse(good, eight).error, /最多/);
  assert.deepEqual(normalizeOrchestrationSettings({ taskKinds: [DOCS, DOCS, { id: 'x' }, null] }).taskKinds, [DOCS]);
});

test('custom kinds: one patch adds a kind with its model, a rename keeps it, deleting takes the global setting along', () => {
  const role = `task:${DOCS.id}`;
  const value = { name: DOCS.name, description: DOCS.description };
  const update = (patch, current) => buildOrchestrationSettingsUpdate(patch, current);
  const added = update({ taskKinds: { [DOCS.id]: value }, agentModels: { [role]: set('claude', 'opus'), task: set('codex') } }, {});
  assert.equal(added.ok, true, added.error);
  assert.deepEqual(added.settings.taskKinds, [DOCS]);
  const renamed = update({ taskKinds: { [DOCS.id]: { ...value, name: '文档' } } }, added.settings).settings;
  assert.equal(renamed.taskKinds[0].name, '文档');
  assert.deepEqual(renamed.agentModels, added.settings.agentModels);
  const deleted = update({ taskKinds: { [DOCS.id]: null } }, renamed).settings;
  assert.deepEqual(deleted, { agentModels: { task: set('codex') } });
  assert.match(update({ agentModels: { [role]: set('claude') } }, deleted).error, /已被删除/);
  assert.equal(update({ taskKinds: { [DOCS.id]: { ...value, name: '测试' } } }, {}).ok, false);
});

// Fallback on a usage limit ----------------------------------------------------------------------

test('fallback parser: another CLI only, never for the coordinator or without a CLI; settings without one are unchanged', () => {
  const good = withBackup(set('codex', 'gpt-5.5', 'high'), 'claude', 'opus', 'high');
  assert.deepEqual(parseAgentModelSetting('task', good).setting, good);
  assert.deepEqual(parseAgentModelSetting('swarm', withBackup(set('codex', null, null, 'default'), 'claude')).setting.fallback, backup('claude'));
  assert.equal('fallback' in parseAgentModelSetting('task', set('codex')).setting, false);
  assert.deepEqual(normalizeAgentModelSettings({ task: good }), { task: good });
  const bad = (role, value) => assert.equal(parseAgentModelSetting(role, value).ok, false, JSON.stringify(value));
  bad('task', withBackup(set('codex'), 'codex', 'gpt-5.5-mini'));
  bad('coordinator', withBackup(set('codex'), 'claude'));
  bad('task', withBackup(AUTO, 'claude'));
  bad('task', withBackup(set('codex'), null));
  bad('task', withBackup(set('codex'), 'nope'));
  bad('task', withBackup(set('codex'), 'claude', '--x'));
  bad('task', { ...set('codex'), fallback: { ...backup('claude'), mode: 'fixed' } });
  bad('task', { ...set('codex'), fallback: null });
});

test('fallback: used only while the resolved CLI is limited, and only when it can run the agent', () => {
  const now = 1_000_000;
  const run = (setting, request = {}, { limits = { codex: now + 600_000 }, ...rest } = {}) => applyModelFallback({
    setting, request, now, limitedUntil: (cli) => limits[cli] ?? null,
    chosen: resolveAgentModel({ setting, request, fallbackCli: 'codex' }), ...rest,
  });
  const pick = (value) => [value.cliId, value.model, value.effort];
  const fixed = withBackup(set('codex', 'gpt-5.5', 'high'), 'claude', 'opus', 'high');
  const switched = run(fixed);
  assert.deepEqual(pick(switched), ['claude', 'opus', 'high']);
  assert.equal(switched.limitedCli, 'codex');
  assert.match(switched.notes[0], /codex .*约 10 分钟后恢复，因额度切换到备用：claude · opus · 思考等级 high/);
  assert.deepEqual(run(fixed, {}, { limits: {} }), { cliId: 'codex', model: 'gpt-5.5', effort: 'high', notes: [] });
  assert.equal(run(fixed, {}, { limits: { claude: now + 1 } }).cliId, 'codex', 'a limit of the fallback alone changes nothing');
  assert.deepEqual(run(set('codex')), { cliId: 'codex', model: null, effort: null, notes: [] }, 'no fallback: as before');

  // Codex values never reach Claude; the coordinator's own Claude values fill what the person left open.
  const open = withBackup(set('codex', null, null, 'fixed'), 'claude');
  assert.deepEqual(pick(run(open, { model: 'gpt-5.5', effort: 'low' })), ['claude', null, null]);
  assert.deepEqual(pick(run(open, { cliId: 'codex', model: 'gpt-5.5' })), ['claude', null, null]);
  const asked = run(open, { cliId: 'claude', model: 'sonnet' });
  assert.deepEqual(pick(asked), ['claude', 'sonnet', null]);
  assert.doesNotMatch(asked.notes.join(), /已忽略/);

  // In default mode the coordinator's other CLI is its own choice.
  const byDefault = withBackup(set('codex', null, null, 'default'), 'claude', 'opus');
  assert.equal(run(byDefault).cliId, 'claude');
  assert.equal(run(byDefault, { cliId: 'codex' }).cliId, 'claude');
  assert.deepEqual(run(byDefault, { cliId: 'grok' }), { cliId: 'grok', model: null, effort: null, notes: [] });

  for (const [extra, reason] of [
    [{ limits: { codex: now + 1, claude: now + 60_000 } }, /备用 claude 现在用不了（额度用完或被限流，约 1 分钟后恢复）/],
    [{ refuse: () => '不能强制只读。' }, /现在用不了（不能强制只读），仍使用 codex/],
    [{ check: (cli) => (cli === 'claude' ? '不支持思考等级 high。' : null) }, /不支持思考等级 high/],
  ]) {
    const stay = run(fixed, {}, extra);
    assert.deepEqual(pick(stay), ['codex', 'gpt-5.5', 'high']);
    assert.equal(stay.limitedCli, undefined);
    assert.match(stay.notes[0], reason);
  }
});

// Storage ----------------------------------------------------------------------------------------

test('overrides are per Workstream and survive a restart in app-state.db', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-agent-models-'));
  let profile = await openProfile(join(dir, 'profile'));
  t.after(async () => { await profile.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const open = async () => {
    const models = new WorkstreamAgentModels({ storage: profile.appState, global: () => ({ task: set('grok') }), models: () => [] });
    await models.load();
    return models;
  };
  const before = await open();
  await before.set('ws_a', 'task', set('codex', 'gpt-5.5', 'high'));
  await before.set('ws_a', 'coordinator', set('claude', 'opus'));
  await before.set('ws_gone', 'task', set('codex'));
  await before.forget('ws_gone');
  assert.equal(before.effective('ws_b', 'task').setting.cliId, 'grok', 'another Workstream keeps the global default');
  await profile.close();
  profile = await openProfile(join(dir, 'profile'));
  const after = await open();
  assert.deepEqual(after.override('ws_a'), { task: set('codex', 'gpt-5.5', 'high'), coordinator: set('claude', 'opus') });
  assert.deepEqual(after.override('ws_b'), {});
  assert.deepEqual(after.override('ws_gone'), {});
  await after.set('ws_a', 'task', null);
  await after.set('ws_a', 'coordinator', null);
  assert.deepEqual(await profile.appState.readAgentModels(), []);
});

test('the kind of an agent survives a restart next to the settings and goes with the Workstream', async () => {
  const storage = memoryStorage();
  const { models } = makeModels({}, storage);
  await models.noteKind('ws', 'wsa_1', 'review');
  await models.set('ws', 'task:review', set('claude'));
  await models.set('ws', 'task:review', null);
  assert.deepEqual(storage.rows.get('ws'), { agentKinds: { wsa_1: 'review' } }, 'removing the last setting keeps the kinds');
  await models.set('ws', 'task:review', set('claude'));
  const { models: again } = makeModels({}, storage);
  await again.load();
  assert.equal(again.kindOf('ws', 'wsa_1'), 'review');
  assert.equal(again.kindOf('ws', 'wsa_2'), null);
  assert.deepEqual(again.override('ws'), { 'task:review': set('claude') });
  await again.forget('ws');
  assert.equal(storage.rows.has('ws'), false);
});

test('deleting a custom kind: its settings and agents fall back to task agents at once, and the stored rest is cleaned up', async () => {
  const role = `task:${DOCS.id}`;
  const storage = memoryStorage();
  const { models, state } = makeModels({ task: set('codex') }, storage, null, [DOCS]);
  await models.set('ws_a', role, set('claude'));
  await models.set('ws_b', 'task', set('grok'));
  await models.noteKind('ws_a', 'wsa_1', DOCS.id);
  await models.noteKind('ws_a', 'wsa_2', 'review');
  assert.deepEqual(models.usage(DOCS.id), ['ws_a']);
  assert.equal(models.effective('ws_a', role).setting.cliId, 'claude');
  const { models: again } = makeModels({}, storage, null, [DOCS]);
  await again.load();
  assert.equal(again.kindOf('ws_a', 'wsa_1'), DOCS.id);
  assert.deepEqual(again.override('ws_a'), { [role]: set('claude') });

  state.kinds = [];
  assert.deepEqual(models.override('ws_a'), {});
  assert.equal(models.kindOf('ws_a', 'wsa_1'), null);
  assert.deepEqual(models.effective('ws_a', role), { setting: set('codex'), source: 'global', followsTask: true });
  assert.throws(() => models.parse(role, set('claude')), /已被删除/);
  assert.deepEqual(await models.pruneKinds(), ['ws_a']);
  assert.deepEqual(storage.rows.get('ws_a'), { agentKinds: { wsa_2: 'review' } });
  assert.deepEqual(storage.rows.get('ws_b'), { task: set('grok') });
  assert.deepEqual(await models.pruneKinds(), []);
});

test('a failed write leaves the setting as it was', async () => {
  const storage = memoryStorage();
  const { models } = makeModels({}, storage);
  await models.set('ws', 'task', set('codex'));
  storage.saveAgentModels = async () => { throw new Error('disk full'); };
  await assert.rejects(models.set('ws', 'task', set('claude')), /disk full/);
  assert.equal(models.effective('ws', 'task').setting.cliId, 'codex');
});

// Workstream service -----------------------------------------------------------------------------

async function runtime(t, { global = {}, kinds = [], extra = {}, ...rest } = {}) {
  const root = tmpDir(t);
  const { models, state, storage } = makeModels(global, memoryStorage(), extra.admission, kinds);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), ...rest, extra: { agentModels: models, ...extra } });
  const orch = rt.service.authenticate(rt.service.orchestratorCredentials(rt.ws.id).token);
  const byHandle = (handle) => rt.store.listAgents(rt.ws.id, { includeArchived: true }).find((agent) => agent.handle === handle);
  return { ...rt, models, state, storage, orch, byHandle, root };
}

/** Every agent finished its first turn, so teardown does not close a CLI that is still starting. */
const settled = (rt, handles) => waitFor(() => handles.every((handle) => rt.byHandle(handle).status === 'idle' && rt.byHandle(handle).turnCount === 1), { label: 'agents idle' });

test('SpawnAgent: a fixed setting wins and says so; the driver really launches with it; another Workstream is untouched', async (t) => {
  const rt = await runtime(t);
  const other = rt.store.createWorkstream({ title: 'Other', goal: 'x', repos: [], orchestratorCwd: rt.root });
  await rt.service.setAgentModel(rt.ws.id, 'task', set('claude', 'opus', 'high'));
  const spawned = await rt.service.spawnAgent(rt.orch, { handle: 'dev', cli: 'codex', model: 'gpt-5.5', brief: 'go', readOnly: true });
  await waitFor(() => rt.drivers[0]?.openInput, { label: 'opened' });
  assert.equal(rt.drivers[0].spec.cliId, 'claude');
  assert.equal(rt.drivers[0].openInput.model, 'opus');
  assert.equal(rt.drivers[0].openInput.effort, 'high');
  assert.match(JSON.stringify(spawned), /已忽略 cli=codex、model=gpt-5\.5/);
  assert.deepEqual([rt.byHandle('dev').cliId, rt.byHandle('dev').model, rt.byHandle('dev').effort], ['claude', 'opus', 'high']);
  assert.deepEqual(rt.models.override(other.id), {});
  assert.equal(rt.models.effective(other.id, 'task').setting, null);
  // Only later agents change.
  await rt.service.setAgentModel(rt.ws.id, 'task', set('grok'));
  assert.equal(rt.byHandle('dev').cliId, 'claude');
});

test('SpawnAgent: nothing configured keeps the old behaviour; a fixed effort the model lacks is an explicit error', async (t) => {
  const rt = await runtime(t);
  await rt.service.spawnAgent(rt.orch, { handle: 'plain', cli: 'codex', model: 'gpt-5.5', effort: 'low', brief: 'go', readOnly: true });
  assert.deepEqual([rt.byHandle('plain').cliId, rt.byHandle('plain').model, rt.byHandle('plain').effort], ['codex', 'gpt-5.5', 'low']);
  rt.state.global = { task: set('codex', 'gpt-5.5-mini', 'high') };
  await assert.rejects(rt.service.spawnAgent(rt.orch, { handle: 'bad', brief: 'go', readOnly: true }), /不支持思考等级 high/);
  assert.equal(rt.byHandle('bad'), undefined, 'nothing was recorded');
});

test('SpawnAgent during a usage limit: new agents start on the fallback and say so, then return to the primary', async (t) => {
  const admission = new AgentAdmission();
  t.after(() => admission.close());
  const rt = await runtime(t, { extra: { admission } });
  await rt.service.setAgentModel(rt.ws.id, 'task', withBackup(set('codex', 'gpt-5.5', 'high'), 'claude', 'opus', 'high'));
  const spawn = (handle, args = {}) => rt.service.spawnAgent(rt.orch, { handle, brief: 'go', readOnly: true, ...args });
  assert.equal((await spawn('before')).cliId, 'codex');
  await waitFor(() => rt.drivers.length === 1 && rt.byHandle('before').status === 'idle', { label: 'primary ran' });

  admission.noteLimit('codex', Date.now() + 600_000, 'usage limit');
  const during = await spawn('during');
  assert.deepEqual([during.cliId, during.model, during.effort], ['claude', 'opus', 'high']);
  assert.match(during.modelNotes[0], /因额度切换到备用/);
  await waitFor(() => rt.drivers[1]?.openInput, { label: 'fallback runs at once' });
  assert.equal(rt.drivers[1].spec.cliId, 'claude');
  assert.equal(rt.drivers[1].openInput.model, 'opus');
  assert.match(JSON.stringify(rt.store.listBoardEvents(rt.ws.id)), /@during（claude，codex 因额度切换到备用/);
  assert.equal(rt.byHandle('before').cliId, 'codex', 'an existing agent is not moved');

  // A handoff goes to the CLI it names or not at all, never to the fallback.
  assert.equal(rt.models.resolveHandoff(rt.ws.id, { cliId: 'codex' }).cliId, 'codex');

  admission.noteLimit('claude', Date.now() + 600_000, 'usage limit');
  const both = await spawn('both');
  assert.equal(both.cliId, 'codex');
  assert.match(both.modelNotes[0], /备用 claude 现在用不了/);
  assert.equal(rt.drivers.length, 2, 'it waits for the limit as before');

  admission.clearCooldown('claude');
  admission.clearCooldown('codex');
  const after = await spawn('after');
  assert.equal(after.cliId, 'codex');
  assert.equal(after.modelNotes, undefined);
  await settled(rt, ['before', 'during', 'both', 'after']);
});

test('SpawnAgent during a usage limit: a fallback that cannot enforce read-only is not used for a read-only agent', async (t) => {
  const admission = new AgentAdmission();
  t.after(() => admission.close());
  const rt = await runtime(t, { global: { task: withBackup(set('codex'), 'antigravity') }, extra: { admission, availableClis: () => ['codex', 'claude', 'antigravity'] } });
  admission.noteLimit('codex', Date.now() + 600_000, 'usage limit');
  const reader = await rt.service.spawnAgent(rt.orch, { handle: 'reader', brief: 'go', readOnly: true });
  assert.equal(reader.cliId, 'codex');
  assert.match(reader.modelNotes[0], /antigravity 现在用不了（antigravity 不能强制只读/);
  const writer = await rt.service.spawnAgent(rt.orch, { handle: 'writer', brief: 'go' });
  assert.equal(writer.cliId, 'antigravity');
  admission.clearCooldown('codex');
  await settled(rt, ['reader', 'writer']);
});

test('SpawnAgent kind: picks that kind\'s setting, shows it on the board and keeps to it on a handoff', async (t) => {
  const rt = await runtime(t);
  await rt.service.setAgentModel(rt.ws.id, 'task', set('codex', 'gpt-5.5'));
  await rt.service.setAgentModel(rt.ws.id, 'task:review', set('claude', 'opus', 'high'));
  await rt.service.setAgentModel(rt.ws.id, 'task:research', AUTO);
  const spawn = (handle, args = {}) => rt.service.spawnAgent(rt.orch, { handle, brief: 'go', readOnly: true, ...args });
  const review = await spawn('rev', { kind: 'review', cli: 'codex' });
  assert.deepEqual([review.kind, review.cliId, review.model, review.effort], ['review', 'claude', 'opus', 'high']);
  assert.match(review.modelNotes[0], /已忽略 cli=codex/);
  for (const [handle, args] of [['plain', {}], ['other', { kind: 'other' }], ['tester', { kind: 'test' }]]) {
    assert.equal((await spawn(handle, args)).cliId, 'codex', `${handle} uses the task agents' setting`);
  }
  assert.equal((await spawn('look', { kind: 'research', cli: 'claude' })).cliId, 'claude', 'left to the coordinator');
  await assert.rejects(spawn('bad', { kind: 'paint' }), /未知的任务类型/);
  assert.equal(rt.byHandle('bad'), undefined);
  const board = JSON.stringify(rt.store.listBoardEvents(rt.ws.id));
  assert.match(board, /派发 @rev（审查，claude，/);
  assert.match(board, /派发 @plain（codex，/);

  await settled(rt, ['rev', 'plain', 'other', 'tester', 'look']);
  const handoff = (sessionId, targetCli) => rt.service.handoffAgent(rt.orch, { sessionId, targetCli, autoStart: false });
  await assert.rejects(handoff('rev', 'codex'), (error) => error.data?.reason === 'agent_model_fixed');
  await assert.rejects(handoff('plain', 'claude'), (error) => error.data?.reason === 'agent_model_fixed');
  assert.equal((await handoff('look', 'codex')).toCli, 'codex', 'research is not fixed');
});

test('SpawnAgent with a custom kind: named by the person\'s name, shown on the board, refused with the current names once deleted', async (t) => {
  const rt = await runtime(t, { kinds: [DOCS], global: { task: set('codex'), [`task:${DOCS.id}`]: set('claude', 'opus') } });
  const spawn = (handle, kind) => rt.service.spawnAgent(rt.orch, { handle, brief: 'go', readOnly: true, kind });
  const docs = await spawn('docs', ' 写文档 ');
  assert.deepEqual([docs.kind, docs.cliId, docs.model], ['写文档', 'claude', 'opus']);
  assert.equal(rt.models.kindOf(rt.ws.id, docs.agentId), DOCS.id);
  assert.match(JSON.stringify(rt.store.listBoardEvents(rt.ws.id)), /派发 @docs（写文档，claude，/);
  await assert.rejects(spawn('bad', 'docs'), /未知的任务类型：docs（可用：research、review、test、other、写文档（主要产出/);
  await settled(rt, ['docs']);
  const handoff = () => rt.service.handoffAgent(rt.orch, { sessionId: 'docs', targetCli: 'codex', autoStart: false });
  await assert.rejects(handoff(), (error) => error.data?.reason === 'agent_model_fixed');
  rt.state.kinds = [];
  await assert.rejects(spawn('late', '写文档'), /未知的任务类型：写文档（可用：research、review、test、other）/);
  assert.equal((await handoff()).toCli, 'codex', 'an agent of a deleted kind is a plain task agent');
});

test('HandoffAgent: the coordinator cannot leave a fixed CLI, the person still can', async (t) => {
  const rt = await runtime(t);
  await rt.service.setAgentModel(rt.ws.id, 'task', set('codex', 'gpt-5.5'));
  await rt.service.spawnAgent(rt.orch, { handle: 'dev', brief: 'go', readOnly: true });
  await waitFor(() => rt.byHandle('dev').status === 'idle' && rt.byHandle('dev').turnCount === 1, { label: 'first turn' });
  await assert.rejects(rt.service.handoffAgent(rt.orch, { sessionId: 'dev', targetCli: 'claude' }), (error) => error.data?.reason === 'agent_model_fixed');
  const person = rt.service.authenticate(rt.service.userCredentials(rt.ws.id).token);
  assert.equal((await rt.service.handoffAgent(person, { sessionId: 'dev', targetCli: 'claude' })).toCli, 'claude');
});

test('setAgentModel: refuses missing CLIs, unsupported efforts, archived Workstreams; deletion drops the override', async (t) => {
  const rt = await runtime(t);
  await assert.rejects(rt.service.setAgentModel(rt.ws.id, 'task', set('opencode')), /未安装或未启用/);
  await assert.rejects(rt.service.setAgentModel(rt.ws.id, 'coordinator', set('opencode')), /不能作为协调者/);
  await assert.rejects(rt.service.setAgentModel(rt.ws.id, 'task', set('codex', 'gpt-5.5-mini', 'high')), /不支持思考等级/);
  await assert.rejects(rt.service.setAgentModel(rt.ws.id, 'task', withBackup(set('claude'), 'codex', 'gpt-5.5-mini', 'high')), /不支持思考等级/);
  await assert.rejects(rt.service.setAgentModel(rt.ws.id, 'task', withBackup(set('codex'), 'opencode')), /未安装或未启用 opencode/);
  await rt.service.setAgentModel(rt.ws.id, 'task', set('codex'));
  assert.equal(rt.storage.rows.has(rt.ws.id), true);
  await rt.service.archiveWorkstream(rt.ws.id);
  await assert.rejects(rt.service.setAgentModel(rt.ws.id, 'task', null), (error) => Boolean(error.code));
  await rt.service.deleteWorkstream(rt.ws.id);
  assert.equal(rt.storage.rows.has(rt.ws.id), false);
});

test('coordinator CLI: moves the conversation first; a refused move keeps the old setting', async (t) => {
  const calls = [];
  const session = { cli: 'codex', refuse: true };
  const rt = await runtime(t, {
    extra: {
      orchestratorMaintenance: () => ({
        sessionFor: () => 'agent-session-orch',
        state: () => ({ contextUsage: null, regularTurns: 2, supportsCompact: true, idle: true }),
        compact: async () => ({ status: 'accepted' }), rollover: async () => ({ status: 'accepted' }), armNextTurnPrefix: () => true,
        cli: () => session.cli,
        timeline: async () => null,
        switchCli: async (id, target, prompt, options) => {
          calls.push({ id, target, prompt, options });
          if (session.refuse) return { switched: false, delivery: { status: 'not_accepted', reason: '有进行中的回合' } };
          session.cli = target.cliId;
          return { switched: true, delivery: { status: 'accepted' } };
        },
      }),
    },
  });
  await assert.rejects(rt.service.setAgentModel(rt.ws.id, 'coordinator', set('claude', 'opus', 'high')), /有进行中的回合/);
  assert.deepEqual(rt.models.override(rt.ws.id), {});
  assert.equal(rt.service.orchestratorCli(rt.ws.id), 'codex');

  session.refuse = false;
  rt.service.tasks.createTask(rt.ws.id, { title: 'Ship the parser' });
  await rt.service.setAgentModel(rt.ws.id, 'coordinator', set('claude', 'opus', 'high'));
  assert.deepEqual(calls.at(-1).target, { cliId: 'claude', model: 'opus', effort: 'high' });
  assert.match(calls.at(-1).prompt, /codex to claude[\s\S]*Ship the parser/);
  assert.match(calls.at(-1).options.displayPrompt, /更换 CLI/);
  assert.equal(rt.store.getAgent(rt.ws.id, rt.ws.orchestratorAgentId).cliId, 'claude');
  assert.deepEqual(rt.models.coordinator(rt.ws.id, 'claude'), { model: 'opus', effort: 'high' });
  assert.equal(rt.models.coordinator(rt.ws.id, 'codex'), null, 'a Claude model never reaches a Codex conversation');
  // The same CLI again only changes the model.
  await rt.service.setAgentModel(rt.ws.id, 'coordinator', set('claude', 'sonnet'));
  assert.equal(calls.length, 2);
});

test('guidance: silent when unset, names fixed and default roles otherwise', async () => {
  const { models } = makeModels();
  assert.equal(models.guidance('ws'), '');
  await models.set('ws', 'task', set('codex', 'gpt-5.5', 'high'));
  await models.set('ws', 'swarm', set('claude', null, null, 'default'));
  assert.match(models.guidance('ws'), /Task agents: fixed to codex · gpt-5\.5 · effort high/);
  assert.match(models.guidance('ws'), /Swarm members: default claude/);
  assert.doesNotMatch(models.guidance('ws'), /usage limit/);
  await models.set('ws', 'task', withBackup(set('codex', 'gpt-5.5'), 'claude', 'opus'));
  assert.match(models.guidance('ws'), /while codex is out of quota .* claude · opus/);
  assert.doesNotMatch(models.guidance('ws'), /kind=/);
  await models.set('ws', 'task:review', set('claude', 'opus'));
  await models.set('ws', 'task:research', AUTO);
  assert.match(models.guidance('ws'), /Other task agents: fixed to codex[\s\S]*kind="research": .*yours to choose[\s\S]*kind="review": fixed to claude · opus/);
  const { models: custom } = makeModels({}, memoryStorage(), null, [DOCS]);
  assert.match(custom.guidance('ws'), /- kind="写文档": 主要产出是 README 或使用说明，不改代码$/, 'described even without a model of its own');
  await custom.set('ws', `task:${DOCS.id}`, set('claude'));
  assert.match(custom.guidance('ws'), /Task agents with kind="写文档": fixed to claude/);
});

test('IPC: strict payloads, main window only, reads and writes one Workstream', async (t) => {
  const rt = await runtime(t);
  const handlers = new Map();
  const { handle, removeHandler } = electron.ipcMain;
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  electron.ipcMain.removeHandler = (channel) => handlers.delete(channel);
  t.after(() => Object.assign(electron.ipcMain, { handle, removeHandler }));
  const win = { isDestroyed: () => false, webContents: { id: 7, isDestroyed: () => false, send: () => {} } };
  const registration = registerWorkstreamIpc({ liveWindow: () => win, getCurrentCwd: () => undefined }, {
    service: rt.service, orchestratorSessionId: () => 'agent-session-orch', ensureOrchestratorSession: async () => 'agent-session-orch',
    sendToOrchestrator: async () => ({ accepted: true, queued: false }), onAgentTimeline: () => () => {}, resolveRepo: async () => null,
  });
  t.after(() => registration.dispose());
  const invoke = (channel, payload, id = 7) => handlers.get(`workstream:${channel}`)({ sender: { id } }, payload);
  const setting = set('codex', 'gpt-5.5', 'high');
  assert.equal((await invoke('set-agent-model', { workstreamId: rt.ws.id, role: 'task', setting }, 9)).ok, false);
  assert.equal((await invoke('set-agent-model', { workstreamId: rt.ws.id, role: 'boss', setting })).ok, false);
  assert.equal((await invoke('set-agent-model', { workstreamId: rt.ws.id, role: `task:${DOCS.id}`, setting })).ok, false, 'no such kind');
  rt.state.kinds = [DOCS];
  const custom = await invoke('set-agent-model', { workstreamId: rt.ws.id, role: `task:${DOCS.id}`, setting });
  assert.deepEqual([custom.agentModels.kinds, custom.agentModels.effective[`task:${DOCS.id}`].source], [[DOCS], 'workstream']);
  rt.state.kinds = [];
  await rt.models.pruneKinds();
  assert.equal((await invoke('set-agent-model', { workstreamId: rt.ws.id, role: 'task', setting: { ...setting, x: 1 } })).ok, false);
  const saved = await invoke('set-agent-model', { workstreamId: rt.ws.id, role: 'task', setting });
  assert.equal(saved.ok, true, saved.error);
  assert.deepEqual(saved.agentModels.override, { task: setting });
  assert.equal(saved.agentModels.effective.swarm.followsTask, true);
  assert.equal(saved.agentModels.effective['task:review'].followsTask, true);
  assert.deepEqual(saved.agentModels.orchestrator, { cliId: 'codex', sessionId: 'agent-session-orch' });
  const spare = withBackup(setting, 'claude', 'opus');
  assert.deepEqual((await invoke('set-agent-model', { workstreamId: rt.ws.id, role: 'task', setting: spare })).agentModels.override, { task: spare });
  assert.equal((await invoke('set-agent-model', { workstreamId: rt.ws.id, role: 'task', setting: { ...spare, fallback: { ...spare.fallback, x: 1 } } })).ok, false);
  const reset = await invoke('set-agent-model', { workstreamId: rt.ws.id, role: 'task', setting: null });
  assert.deepEqual(reset.agentModels.override, {});
  assert.deepEqual((await invoke('agent-models', { workstreamId: rt.ws.id })).agentModels, reset.agentModels);
});

// Swarm members ----------------------------------------------------------------------------------

test('swarm add: fixed and default member settings reach the member record and its launch', async (t) => {
  const admission = new AgentAdmission();
  t.after(() => admission.close());
  const { models, state } = makeModels({}, memoryStorage(), admission);
  const root = tmpDir(t);
  const store = new SwarmStore();
  store.load();
  const launched = [];
  const service = new SwarmService({
    store, endpointUrl: () => 'http://127.0.0.1:1/swarm', availableClis: () => ['codex', 'claude'],
    launchDriver: (spec) => { launched.push(spec.cliId); throw new Error('no CLI in this test'); },
    memberModel: (_swarmId, request, refuse) => models.resolve('ws', 'swarm', request, '', refuse),
  });
  t.after(async () => { await service.dispose(); store.close(); });
  const swarm = await service.createSwarm({ title: 's', objective: 'x', repoPath: makeRepo(root) });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const add = (name, args) => dispatchSwarmTool(service, coordinator, 'swarm', { action: 'add', name, brief: 'look', readOnly: true, ...args });
  const pick = (member) => [member.cli, member.model, member.effort];

  await assert.rejects(add('none', {}), /需要 cli/, 'nothing configured: the coordinator still has to name a CLI');
  state.global = { task: set('claude', 'opus', 'high') };
  const fixed = await add('fixed', { cli: 'codex', model: 'gpt-5.5' });
  assert.deepEqual(pick(fixed), ['claude', 'opus', 'high'], 'members follow the task agents');
  assert.match(fixed.modelNotes[0], /已忽略 cli=codex、model=gpt-5\.5/);
  await waitFor(() => launched.includes('claude'), { label: 'launch' });
  state.global = { task: set('claude'), swarm: set('codex', 'gpt-5.5', 'high', 'default') };
  assert.deepEqual(pick(await add('bydefault', {})), ['codex', 'gpt-5.5', 'high']);
  const own = await add('own', { cli: 'claude', model: 'sonnet' });
  assert.deepEqual(pick(own), ['claude', 'sonnet', null]);
  assert.equal(own.modelNotes, undefined);

  admission.noteLimit('codex', Date.now() + 600_000, 'usage limit');
  state.global = { swarm: withBackup(set('codex', 'gpt-5.5', 'high'), 'claude', 'opus') };
  const spare = await add('spare', {});
  assert.deepEqual(pick(spare), ['claude', 'opus', null]);
  assert.match(spare.modelNotes[0], /因额度切换到备用/);
  assert.match(JSON.stringify(service.readBoard(coordinator, {})), /\[备用配置\] @spare：codex/);
  state.global = { swarm: withBackup(set('codex'), 'grok') };
  const stays = await add('stays', {});
  assert.equal(stays.cli, 'codex');
  assert.match(stays.modelNotes[0], /备用 grok 现在用不了/);
});

// Coordinator conversation -----------------------------------------------------------------------

function conversation(t, { deps = {}, chosen = { value: null }, openFails = () => false } = {}) {
  const launches = [];
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events, options) => {
      const driver = {
        provider: options.provider, capabilities: { resume: true, steer: false, policies: [] }, turns: [],
        alive: true, busy: false, closing: false, events, sessionId: null, latestTurnKey: null, effectiveModel: undefined,
        async open(input) {
          driver.opened = input;
          if (openFails(options.provider)) throw new Error(`${options.provider} 未登录`);
          driver.effectiveModel = input.model ?? undefined;
          driver.sessionId = input.resumeSessionId ?? `${options.provider}-${launches.length}`;
          return driver.sessionId;
        },
        async startTurn(input) {
          driver.turns.push(input);
          if (input.model) driver.effectiveModel = input.model;
          if (input.prompt !== 'HANG') {
            setImmediate(() => events.onTurnCompleted(input.turnKey, { turnId: 't', stopReason: 'completed', finalText: 'done', diff: null, usage: null, error: null }));
          }
          return { status: 'accepted' };
        },
        async interrupt() { return false; }, async waitForIdle() { return true; }, read() { return null; }, redactText: (text) => text,
        async close() { driver.alive = false; driver.closing = true; driver.processExited = true; },
      };
      launches.push(driver);
      return driver;
    },
    workstreamInstructions: () => 'rules',
    coordinatorModel: (workstreamId, provider) => (workstreamId === 'ws_1' && chosen.value?.cliId === provider ? { model: chosen.value.model, effort: chosen.value.effort } : null),
    ...deps,
  });
  t.after(() => manager.dispose());
  const info = (id) => manager.list().find((entry) => entry.id === id);
  const idle = (id) => waitFor(() => info(id).status === 'idle', { label: 'idle' });
  return { manager, launches, chosen, info, idle, create: (extra = {}) => manager.create({ cwd: tmpdir(), policy: 'workspace-write', provider: 'codex', workstreamId: 'ws_1', sessionRole: 'orchestrator', ...extra }) };
}

test('coordinator: a new model and effort apply from the next turn, also after a resume, never to other conversations', async (t) => {
  const h = conversation(t);
  const orch = await h.create();
  const plain = await h.create({ sessionRole: undefined, workstreamId: undefined });
  await h.manager.send(orch.id, { text: 'one' });
  await h.idle(orch.id);
  h.chosen.value = { cliId: 'codex', model: 'gpt-5.5', effort: 'high' };
  await h.manager.send(orch.id, { text: 'two' });
  await h.idle(orch.id);
  await h.manager.send(plain.id, { text: 'hi' });
  await h.idle(plain.id);
  const [main, side] = h.launches;
  assert.equal(main.turns[0].model, undefined);
  assert.deepEqual([main.turns[1].model, main.turns[1].effort], ['gpt-5.5', 'high']);
  assert.equal(side.turns[0].model, undefined);
  assert.equal(h.info(orch.id).model, 'gpt-5.5');
  await h.manager.send(orch.id, { text: 'three' });
  await h.idle(orch.id);
  assert.equal(main.turns[2].model, undefined, 'the same model is not sent again');

  h.chosen.value = { cliId: 'codex', model: 'gpt-5.5-mini', effort: 'low' };
  Object.assign(main, { alive: false, processExited: true });
  main.events.onExit('process ended');
  await h.manager.send(orch.id, { text: 'after a break' });
  await waitFor(() => h.launches.length === 3 && h.launches[2].turns.length === 1, { label: 'resumed' });
  assert.equal(h.launches[2].opened.model, 'gpt-5.5-mini');
  assert.equal(h.launches[2].opened.effort, 'low');
});

test('coordinator: a change of the sub-agent model settings is told once, on the next turn, never in a command or to others', async (t) => {
  let guidance = '';
  const h = conversation(t, { deps: { subAgentModelGuidance: () => guidance } });
  const orch = await h.create();
  const plain = await h.create({ sessionRole: undefined, workstreamId: undefined });
  const say = async (id, text) => { await h.manager.send(id, { text }); await h.idle(id); };
  const prompts = () => h.launches[0].turns.map((turn) => turn.prompt);
  await say(orch.id, 'one');
  guidance = '- kind="写文档": 文档';
  await say(orch.id, 'two');
  await say(orch.id, 'three');
  guidance = '';
  await say(orch.id, 'four');
  await say(plain.id, 'hi');
  assert.equal(prompts()[0], 'one');
  assert.match(prompts()[1], /^\[Host notice, not from the person\][\s\S]*kind="写文档": 文档\n\ntwo$/);
  assert.equal(prompts()[2], 'three');
  assert.match(prompts()[3], /removed their sub-agent model settings[\s\S]*four$/);
  assert.equal(h.launches[1].turns[0].prompt, 'hi');
  assert.doesNotMatch(JSON.stringify(await h.manager.timeline(orch.id)), /Host notice/, 'the conversation shows only what the person wrote');

  guidance = '- kind="写文档": 文档';
  Object.assign(h.launches[0], { alive: false, processExited: true });
  h.launches[0].events.onExit('process ended');
  await h.manager.send(orch.id, { text: 'after a break' });
  await waitFor(() => h.launches.length === 3 && h.launches[2].turns.length === 1, { label: 'resumed' });
  assert.equal(h.launches[2].turns[0].prompt, 'after a break', 'a new process has it in its rules');
});

test('coordinator: the Workstream note goes only with the person\'s own message and stays out of the conversation', async (t) => {
  let note = '[Host notice, not from the person] paused\n\n';
  const h = conversation(t, { deps: { workstreamTurnNote: () => note } });
  const orch = await h.create();
  const plain = await h.create({ sessionRole: undefined, workstreamId: undefined });
  await h.manager.send(orch.id, { text: '继续' });
  await h.idle(orch.id);
  await h.manager.send(plain.id, { text: 'hi' });
  await h.idle(plain.id);
  await h.manager.wakeSession(orch.id, '[wake]');
  await h.idle(orch.id);
  note = '';
  await h.manager.send(orch.id, { text: '好' });
  await h.idle(orch.id);
  assert.deepEqual(h.launches[0].turns.map((turn) => turn.prompt), ['[Host notice, not from the person] paused\n\n继续', '[wake]', '好']);
  assert.equal(h.launches[1].turns[0].prompt, 'hi');
  assert.doesNotMatch(JSON.stringify(await h.manager.timeline(orch.id)), /Host notice/);
});

test('switchProvider: same id and timeline, new CLI after the old exit, briefing as a system turn, stored for the next start', async (t) => {
  const store = await sessionHistory();
  const h = conversation(t, { deps: await store.start() });
  const orch = await h.create({ model: 'gpt-5.5' });
  await h.manager.send(orch.id, { text: 'plan it' });
  await h.idle(orch.id);
  h.chosen.value = { cliId: 'codex', model: 'gpt-5.5', effort: 'high' };
  const result = await h.manager.switchProvider(orch.id, { provider: 'claude', model: 'opus', effort: 'high' }, '[BRIEFING]', { displayPrompt: '更换 CLI' });
  assert.equal(result.switched, true, JSON.stringify(result));
  await h.idle(orch.id);
  const [old, next] = h.launches;
  assert.equal(old.processExited, true);
  assert.equal(next.provider, 'claude');
  assert.equal(next.opened.model, 'opus');
  assert.equal(next.opened.resumeSessionId, undefined);
  assert.equal(next.turns.length, 1);
  assert.match(next.turns[0].prompt, /\[BRIEFING\]/);
  assert.equal(h.info(orch.id).provider, 'claude');
  const prompts = h.manager.getTimeline(orch.id).turns.map((turn) => turn.prompt);
  assert.deepEqual(prompts, ['plan it', '更换 CLI']);
  await h.manager.dispose();
  const saved = (await store.start()).history.sessions;
  assert.match(JSON.stringify(saved), /"provider":"claude"/);
});

test('switchProvider: a CLI that cannot start leaves the old conversation resumable; busy and unsupported targets are refused', async (t) => {
  const h = conversation(t, { openFails: (provider) => provider === 'claude' });
  const orch = await h.create({ model: 'gpt-5.5' });
  await h.manager.send(orch.id, { text: 'plan it' });
  await h.idle(orch.id);
  const thread = h.info(orch.id).providerSessionId;
  const failed = await h.manager.switchProvider(orch.id, { provider: 'claude', model: 'opus', effort: null }, 'brief');
  assert.equal(failed.switched, false);
  assert.match(failed.delivery.reason, /未登录/);
  assert.deepEqual([h.info(orch.id).provider, h.info(orch.id).model, h.info(orch.id).providerSessionId], ['codex', 'gpt-5.5', thread]);
  await h.manager.send(orch.id, { text: 'go on' });
  await waitFor(() => h.launches.at(-1).turns.length === 1, { label: 'resumed' });
  assert.equal(h.launches.at(-1).provider, 'codex');
  assert.equal(h.launches.at(-1).opened.resumeSessionId, thread);
  await h.idle(orch.id);

  assert.equal((await h.manager.switchProvider(orch.id, { provider: 'opencode', model: null, effort: null }, 'brief')).switched, false);
  const count = h.launches.length;
  await h.manager.send(orch.id, { text: 'HANG' });
  assert.equal((await h.manager.switchProvider(orch.id, { provider: 'grok', model: null, effort: null }, 'brief')).switched, false);
  assert.equal(h.launches.length, count, 'a running coordinator is never interrupted');
});

test('switchProvider: a conversation without a turn moves without spending one', async (t) => {
  const h = conversation(t);
  const orch = await h.create();
  const result = await h.manager.switchProvider(orch.id, { provider: 'claude', model: null, effort: null }, 'brief');
  assert.equal(result.switched, true);
  assert.equal(h.launches.at(-1).turns.length, 0);
  await h.manager.send(orch.id, { text: 'hello' });
  await waitFor(() => h.launches.at(-1).turns.length === 1, { label: 'first turn' });
});

// Renderer model ---------------------------------------------------------------------------------

test('renderer: drafts, summaries and rows', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-agent-model-ui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const emit = (name, stub) => {
    const source = stub ?? readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
    const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
      .replace(/from '\.\/([\w-]+)'/g, "from './$1.mjs'");
    writeFileSync(join(dir, `${name}.mjs`), output);
    return pathToFileURL(join(dir, `${name}.mjs`)).href;
  };
  emit('composer-tokens', "export const effortLabel = (v) => ({ high: '高' })[v] ?? v;");
  emit('session-capabilities', "export const DRIVER_LABELS = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };");
  const m = await import(emit('agent-model-settings'));

  for (const [role, scope, setting] of [
    ['task', 'workstream', null], ['task', 'workstream', AUTO], ['swarm', 'workstream', FOLLOW], ['swarm', 'global', AUTO],
    ['task', 'global', set('codex', 'gpt-5.5', 'high', 'default')], ['coordinator', 'workstream', set('claude')],
  ]) {
    assert.deepEqual(m.settingFromDraft(role, m.draftFromSetting(role, scope, setting)), setting, `${scope} ${role} round-trips`);
    assert.equal(m.draftChanged(role, m.draftFromSetting(role, scope, setting), setting), false);
  }
  const spare = withBackup(set('codex', 'gpt-5.5'), 'claude', 'opus', 'high');
  const spareDraft = m.draftFromSetting('task', 'workstream', spare);
  assert.deepEqual(m.settingFromDraft('task', spareDraft), spare);
  assert.equal(m.draftChanged('task', spareDraft, spare), false);
  assert.equal(m.draftChanged('task', spareDraft, set('codex', 'gpt-5.5')), true);
  assert.equal(m.draftChanged('task', { ...spareDraft, fallback: { ...spareDraft.fallback, effort: null } }, spare), true);
  assert.equal('fallback' in m.settingFromDraft('task', { ...spareDraft, fallback: m.withCli(spareDraft.fallback, null) }), false);
  const both = ['codex', 'claude', 'pi'].map((id) => ({ id, coordinatorProblem: null, agentProblem: null, efforts: true }));
  assert.equal(m.draftProblem('task', spareDraft, both), null);
  assert.match(m.draftProblem('task', { ...m.draftFromSetting('task', 'workstream', set('pi', 'gpt-5.4')), source: 'custom' }, both), /provider\/model/);
  assert.equal(m.draftProblem('task', { ...m.draftFromSetting('task', 'workstream', set('pi', 'openai/gpt-5.4')), source: 'custom' }, both), null);
  assert.match(m.draftProblem('task', m.withCli(spareDraft, 'claude'), both), /备用 CLI 不能也是 Claude Code/);
  assert.match(m.draftProblem('task', { ...spareDraft, fallback: { ...spareDraft.fallback, model: 'a b' } }, both), /^备用配置：模型 ID/);
  assert.equal(m.globalModelRows({ task: spare }, null)[1].note, '额度用完时备用：Claude Code · opus · 思考 高');
  const draft = m.draftFromSetting('task', 'workstream', set('codex', 'gpt-5.5', 'high'));
  assert.deepEqual(m.withCli(draft, 'claude'), { ...draft, cliId: 'claude', model: '', effort: null });
  const harness = { id: 'opencode', coordinatorProblem: '不支持', agentProblem: '不支持', efforts: false };
  assert.match(m.draftProblem('task', m.withCli(draft, 'opencode'), [harness]), /OpenCode/);
  assert.deepEqual(m.draftEfforts(harness, { models: [], suggestions: [], efforts: ['high'] }, ''), []);
  assert.deepEqual(m.draftEfforts({ ...harness, efforts: true }, { models: CODEX, suggestions: [], efforts: ['max'] }, 'gpt-5.5-mini'), ['low']);
  assert.deepEqual(m.draftEfforts({ ...harness, efforts: true }, { models: CODEX, suggestions: [], efforts: ['max'] }, 'mine'), ['max']);

  for (const scope of ['workstream', 'global']) {
    for (const setting of [null, AUTO, spare]) assert.deepEqual(m.settingFromDraft('task:review', m.draftFromSetting('task:review', scope, setting)), setting);
  }
  assert.equal(m.roleName('task:review'), 'Task agent（审查）');
  const grok = { id: 'grok', coordinatorProblem: null, agentProblem: null, efforts: true, readOnly: false };
  assert.match(m.readOnlyWarning('task:review', grok, false), /不能强制只读/);
  assert.equal(m.readOnlyWarning('task:test', grok, false), null);
  assert.equal(m.readOnlyWarning('task:review', { ...grok, readOnly: true }, false), null);
  const kindView = (override, global, kinds = []) => ({
    override, global, kinds, orchestrator: { cliId: 'codex', sessionId: null },
    effective: Object.fromEntries(m.modelRoles(kinds).map((role) => [role, effectiveAgentModel(role, override, global)])),
  });
  const review = (override, global) => m.workstreamKindRows(kindView(override, global))[1];
  assert.deepEqual([review({}, {}).value, review({}, {}).origin], ['跟随 Task agent（由协调者决定）', '跟随']);
  assert.deepEqual([review({}, { 'task:review': set('claude') }).value, review({}, { 'task:review': set('claude') }).origin], ['Claude Code · 默认模型', '继承全局']);
  assert.match(review({ task: set('codex') }, { 'task:review': set('claude') }).note, /全局默认里这一类是「Claude Code · 默认模型」.*不生效/);
  assert.equal(review({ task: set('codex'), 'task:review': spare }, {}).origin, '本 Workstream');
  assert.equal(m.workstreamModelRows(kindView({ 'task:review': spare }, {})).length, 3);
  assert.deepEqual(m.globalKindRows({ task: set('codex'), 'task:test': AUTO }).map((row) => row.value), ['跟随 Task agent（Codex · 默认模型）', '跟随 Task agent（Codex · 默认模型）', '由协调者决定', '跟随 Task agent（Codex · 默认模型）']);

  const docsRole = m.customKindRole(DOCS.id);
  assert.equal(m.roleName(docsRole, [DOCS]), 'Task agent（写文档）');
  assert.equal(m.roleMeta(docsRole, []).label, '已删除的类型');
  assert.deepEqual(m.workstreamKindRows(kindView({ [docsRole]: set('claude') }, {}, [DOCS])).at(-1).label, '写文档');
  assert.equal(m.globalKindRows({ [docsRole]: set('claude') }, [DOCS]).at(-1).value, 'Claude Code · 默认模型');
  assert.deepEqual(Object.keys(m.storedSettings({}, [DOCS])).at(-1), docsRole);
  assert.equal(m.sameKind({ ...DOCS, name: ' 写文档 ' }, DOCS), true);
  assert.equal(m.sameKind({ ...DOCS, name: '文档' }, DOCS), false);
  // The dialog refuses exactly what the host refuses.
  const taken = { ...DOCS, id: 'custom-other123' };
  for (const kind of [DOCS, { ...DOCS, name: '' }, { ...DOCS, name: 'TEST' }, { ...DOCS, name: '整合冲突' }, { ...DOCS, name: 'a<b' }, { ...DOCS, name: '字'.repeat(21) }, { ...DOCS, description: ' ' }, { ...DOCS, description: '字'.repeat(201) }]) {
    for (const others of [[], [taken]]) {
      const host = parseCustomTaskKind(kind.id, { name: kind.name, description: kind.description }, others);
      assert.equal(m.kindProblem(kind, [...others, kind]) === null, host.ok, `${kind.name} ${host.error}`);
    }
  }

  const none = { setting: null, source: 'none', followsTask: false };
  const rows = m.workstreamModelRows({
    override: { task: set('codex', 'gpt-5.5', 'high') }, global: { coordinator: set('claude', 'opus') },
    effective: {
      coordinator: { setting: set('claude', 'opus'), source: 'global', followsTask: false },
      task: { setting: set('codex', 'gpt-5.5', 'high'), source: 'workstream', followsTask: false },
      swarm: { setting: set('codex', 'gpt-5.5', 'high'), source: 'workstream', followsTask: true },
    },
    orchestrator: { cliId: 'codex', sessionId: null },
  });
  assert.equal(rows[0].cliId, 'codex', 'the row shows the CLI that really runs');
  assert.match(rows[0].note, /全局默认指定的是 Claude Code · opus/);
  assert.deepEqual([rows[1].value, rows[1].origin, rows[1].mode], ['Codex · gpt-5.5 · 思考 高', '本 Workstream', '固定']);
  assert.match(rows[2].value, /^跟随 Task agent（Codex/);
  assert.equal(rows[2].overridden, false);
  assert.equal(m.workstreamModelRows({ override: {}, global: {}, effective: { coordinator: none, task: none, swarm: { ...none, followsTask: true } }, orchestrator: { cliId: 'codex', sessionId: null } })[1].origin, '未设置');
  const own = { setting: set('codex'), source: 'workstream', followsTask: false };
  assert.equal(m.workstreamModelRows({ override: { task: own.setting }, global: {}, effective: { coordinator: none, task: own, swarm: { ...own, followsTask: true } }, orchestrator: { cliId: 'codex', sessionId: null } })[2].origin, '跟随');

  // The launcher's default orchestrator CLI stays the one shown and edited as the global choice.
  assert.equal(m.globalSetting({ coordinator: set('codex', 'gpt-5.5') }, 'coordinator', 'claude').cliId, 'claude');
  assert.equal(m.globalSetting({ coordinator: set('codex', 'gpt-5.5') }, 'coordinator', 'codex').model, 'gpt-5.5');
  assert.match(m.globalModelRows({ coordinator: set('codex', 'gpt-5.5') }, 'claude')[0].note, /仍用于正在运行 Codex/);
});
