import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, mkdirSync, renameSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { resolveRoomModel, roomModelConfig } from '../dist-electron/artifact-host/room-models.js';
import { directoryGuard, roomTurn } from '../dist-electron/artifact-host/room-turn.js';
import { roomToolAllowed } from '../dist-electron/agent-drivers/room-tools.js';
import { piRpcArgs } from '../dist-electron/agent-drivers/pi/pi-session-driver.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';

const source = (name) => readFileSync(new URL('../src/' + name, import.meta.url), 'utf8');
const transpile = (text) =>
  ts.transpileModule(text, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
const require = createRequire(import.meta.url);
function renderModule(path, fixtures = {}) {
  const exports = {};
  new Function('require', 'exports', transpile(source(path)))((id) => fixtures[id] ?? require(id), exports);
  return exports;
}
test('R2 sidebar sends blur only during audio and never reports stale background actions', async (t) => {
  const previous = globalThis.window;
  const win = new EventTarget();
  globalThis.window = win;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  const ops = [],
    updates = [],
    cleanups = [];
  let state, send;
  win.vibeMeet = {
    artifacts: {
      roomAction: async ({ op }) => {
        ops.push(op);
        return { ok: false, error: 'Error: 讨论室已切换或尚未就绪' };
      },
      onRoom: (listener) => {
        state = (dock, reply) => listener({ instanceId: 'r', state: { dock, reply } });
        return () => {};
      },
    },
  };
  const { RoomSidebar } = renderModule('components/artifacts/RoomSidebar.tsx', {
    react: {
      useState: (initial) => [initial, (value) => updates.push(value)],
      useEffect: (install) => cleanups.push(install()),
      useLayoutEffect() {},
      useRef: (current) => ({ current }),
    },
    './room-model': renderModule('components/artifacts/room-model.ts'),
    './room-sidebar.css': {},
    './RoomAgents': { RoomCards: () => null },
    './room-media': {
      recorder: (invoke) => {
        send = invoke;
        return { stop() {} };
      },
    },
    './RoomModelSettings': {},
    './RoomComposerConfigPopover': {},
    './RoomApprovals': {},
    '../WindowsSpeech': {},
    './RoomMarkdown': {},
    './RoomIcon': {},
    '../../lib/artifacts/stage-overlay-coordinator': {},
  });
  RoomSidebar({ id: 'r', visible: true });
  const blur = () => win.dispatchEvent(new Event('blur'));
  blur();
  state({ recording: false }, { speaking: false });
  blur();
  assert.deepEqual(ops, ['state']);
  state({ recording: true }, { speaking: false });
  blur();
  state({ recording: false }, { speaking: true });
  blur();
  await send('pcm', new Uint8Array(4));
  assert.deepEqual(ops, ['state', 'blur', 'blur', 'pcm']);
  assert.deepEqual(
    updates.filter((v) => typeof v === 'string'),
    [],
  );
  await send('ask');
  assert.match(updates.at(-1), /请重试或重新打开讨论室/);
  for (const cleanup of cleanups) cleanup?.();
});

const model = renderModule('lib/room-info-tabs-model.ts');
const ready = { gitReady: true, offline: false };
const folder = { gitReady: false, offline: false };
const nav = (state, ctx = ready) => model.roomTabs(state, ctx);

test('R10 tool identity, names and one-step file and snapshot views', () => {
  assert.deepEqual(Object.keys(model.roomTools).sort(),
    ['agents','archive','board','changes','docs','files','graph','memory','screen','settings','snapshots','tasks','worktrees']);
  assert.deepEqual(model.defaultSlots.map(id => model.entries[id]), ['文件','任务','版本','协作']);
  assert.deepEqual(['agents','board','docs','archive','tasks'].map(id => model.roomTools[id]),
    ['助理','公告','共享文档','目录归档','清单']);
  assert.deepEqual(['settings','archive','collab','version','tasks'].map(model.slotLabel),
    ['设置','归档','协作','版本','任务']);
  const state = model.initialTabs();
  for (const ctx of [ready,folder]) {
    assert.equal(nav(state,ctx).visibleTool,'files');
    assert.deepEqual(nav(state,ctx).secondary,[]);
    assert.deepEqual(model.childrenOf('files',ctx),[]);
    assert.deepEqual(model.projectTools,['settings','archive','screen']);
    assert.deepEqual(nav(model.switchTo(state,'tasks'),ctx).secondary,['list','agents','graph']);
    assert.deepEqual(nav(model.switchTo(state,'collab'),ctx).secondary,['board','docs','memory']);
    const version = nav(model.switchTo(state,'version'),ctx);
    assert.equal(version.visibleTool,'snapshots');
    assert.deepEqual(version.secondary,ctx.gitReady ? ['snapshots','changes','worktrees'] : []);
    assert.deepEqual(model.childrenOf('version',ctx),ctx.gitReady ? version.secondary : ['snapshots']);
    assert.deepEqual(nav(model.switchTo(state,'snapshots'),ctx).secondary,version.secondary);
  }
  for (const [group,leaf,tool] of [['tasks','list','tasks'],['version','snapshots','snapshots'],['collab','board','board']]) {
    assert.equal(nav(model.switchTo(state,group)).visibleTool,tool);
    const last = model.childrenOf(group,ready).at(-1);
    const switched = nav(nav(state).pick(last));
    assert.equal(switched.active,group);
    assert.equal(switched.visibleTool,last);
    assert.equal(nav(model.switchTo(switched.pick('files'),group)).visibleTool,last);
    assert.equal(nav(switched.pick(leaf)).visibleTool,tool);
  }
});

test('R10 only primary entries can swap or replace, keeping content through undo and reset', () => {
  const start = model.initialTabs();
  const swapped = nav(start).placeSlot('tasks',0);
  assert.deepEqual(swapped.saved,['tasks','files','version','collab']);
  assert.equal(nav(swapped).visibleTool,'files');
  const open = nav(swapped).toggleMore();
  assert.equal(nav(open).visibleTool,'files');
  for (const leaf of ['list','agents','graph','board','docs','memory','snapshots','changes','worktrees'])
    assert.equal(nav(open).placeSlot(leaf,0),open);
  const tool = nav(open).placeSlot('settings',1);
  assert.equal(nav(tool).visibleTool,'files');
  assert.equal(nav(tool).temporary,true);
  assert.equal(nav(tool).more,false);
  assert.deepEqual(nav(tool).catalog,['tasks','settings','version','collab','files','archive','screen']);
  const collab = nav(tool).pick('board');
  assert.equal(nav(collab).active,'collab');
  assert.equal(nav(collab).temporary,false);
  const placed = nav(collab).placeSlot('screen',3);
  assert.equal(nav(placed).temporary,true);
  assert.equal(nav(placed).visibleTool,'board');
  assert.deepEqual(placed.saved,['tasks','settings','version','screen']);
  const reset = nav(placed).restoreDefault();
  assert.deepEqual(reset.saved,model.defaultSlots);
  let state = reset;
  for (const previous of [placed,tool,swapped,start]) {
    state = nav(state).undoLayout();
    assert.deepEqual(state.saved,previous.saved);
    assert.equal(nav(state).visibleTool,'board');
  }
  assert.deepEqual(nav(state).undoLayout(),state);
  assert.equal(nav(nav(state).close()).more,false);
});

test('R10 contextual Git children keep their parent and last view, with direct tools and offline archive', () => {
  const saved = Object.freeze(['version','settings','files','tasks']);
  const state = model.initialTabs(saved);
  const back = model.switchTo(model.switchTo(state,'worktrees'),'version');
  assert.equal(nav(back,folder).visibleTool,'snapshots');
  assert.deepEqual(nav(back,folder).secondary,[]);
  assert.deepEqual(nav(back,folder).slots,saved);
  assert.equal(nav(back).visibleTool,'worktrees');
  for (const id of model.projectTools) {
    const tool = model.switchTo(state,id);
    assert.equal(nav(tool).visibleTool,id);
    assert.equal(nav(tool).temporary,!saved.includes(id));
    assert.deepEqual(nav(tool).secondary,[]);
    assert.equal(nav(tool).slots,saved);
    const locked = nav(nav(tool).toggleMore(),{...ready,offline:true});
    assert.deepEqual(locked.slots,['archive']);
    assert.deepEqual(locked.catalog,[]);
    assert.equal(locked.more,false);
    assert.equal(locked.visibleTool,'archive');
    assert.equal(locked.placeSlot('archive',0).saved,saved);
  }
});

test('R10 global storage validates content, ignores old room keys and tolerates denied reads and writes', t => {
  const old = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  t.after(() => {
    if (old) Object.defineProperty(globalThis,'localStorage',old);
    else delete globalThis.localStorage;
  });
  const saved = ['tasks','version','files','collab'];
  let raw;
  const calls = [];
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
    getItem(key) { calls.push(key); return raw; },
    setItem(key,value) { calls.push(key); raw=value; },
  }});
  for (raw of ['{','null','{}','["tasks"]','["files","files","version","collab"]',
    '["tasks","agents","unknown","board"]','["tasks","agents","__proto__","board"]']) {
    assert.deepEqual(model.readSlots(),model.defaultSlots);
  }
  for (const [rawPins, mapped] of [
    [['agents','list','worktrees','changes'],saved],
    [['board','docs','memory','settings'],['collab','settings','files','tasks']],
    [['snapshots','graph','screen','archive'],['version','tasks','screen','archive']],
  ]) {
    raw = JSON.stringify(rawPins);
    assert.deepEqual(model.readSlots(true),mapped);
    assert.deepEqual(JSON.parse(raw),mapped);
    assert.deepEqual(nav(model.initialTabs(),folder).slots,mapped);
  }
  model.saveSlots(saved);
  const first = model.initialTabs();
  assert.deepEqual(first.saved,saved);
  nav(first,folder);
  assert.deepEqual(model.initialTabs().saved,saved);
  assert.ok(calls.every(key => key === 'aha.discussion.infoSlots.v2'));
  Object.defineProperty(globalThis,'localStorage',{configurable:true,get(){ throw Error('denied'); }});
  const session = nav(model.initialTabs()).placeSlot('archive',0);
  model.saveSlots(session.saved);
  assert.equal(nav(model.initialTabs(session.saved)).visibleTool,'archive');
});

test('R10 list, agent, version, change and more badges retain separate counts and warnings', () => {
  const counts = {tasks:3, asks:1, waiting:2, running:4};
  for (const [id,count,warn] of [['list',3,1],['agents',4,2],['tasks',3,3],['changes',5,0],['version',5,0],['docs',0,0]])
    assert.deepEqual(model.roomBadge(id,counts,5),{count,warn});
  const zeros = {tasks:0,asks:0,waiting:0,running:0};
  assert.equal(model.roomBadge('version',counts,0).count,0);
  assert.equal(model.moreAlert(model.defaultSlots,counts),false);
  const other = ['settings','files','version','collab'];
  assert.equal(model.moreAlert(other,zeros),false);
  for (const field of Object.keys(zeros)) assert.equal(model.moreAlert(other,{...zeros,[field]:1}),true);
});

test('R2 model validation, fallback order, capability matrix and demo lock', async () => {
  const env = {
    installed: ['codex', 'pi', 'claude', 'opencode'],
    preferred: 'pi',
    coordinator: { cliId: 'claude', model: 'sonnet', effort: 'high' },
  };
  for (const cliId of ['antigravity', 'grok', 'gemini', 'other'])
    assert.throws(() => roomModelConfig.parse({ mode: 'custom', cliId }));
  for (const fields of [
    { model: '-bad' },
    { model: 'bad id' },
    { model: 'no-provider' },
    { model: 'p/' },
    { extra: true },
  ])
    assert.throws(() => roomModelConfig.parse({ mode: 'custom', cliId: 'pi', ...fields }));
  assert.throws(() => roomModelConfig.parse({ mode: 'custom', cliId: 'opencode', effort: 'high' }));
  assert.throws(() => roomModelConfig.parse({ mode: 'global', cliId: 'codex' }));
  const { globalSetting } = renderModule('lib/agent-model-settings.ts', {
    './composer-tokens': {},
    './session-capabilities': {},
  });
  for (const preferred of ['codex', 'pi', 'claude', null]) {
    const shown = globalSetting({ coordinator: env.coordinator }, 'coordinator', preferred);
    const resolved = resolveRoomModel({ mode: 'global' }, false, { ...env, preferred });
    assert.deepEqual(
      [resolved.provider, resolved.model, resolved.effort],
      [shown.cliId, shown.model, shown.effort],
    );
  }
  const explicit = resolveRoomModel(
    { mode: 'custom', cliId: 'claude', model: 'opus', effort: 'low' },
    false,
    env,
  );
  assert.deepEqual([explicit.provider, explicit.model, explicit.effort], ['claude', 'opus', 'low']);
  const fallback = resolveRoomModel(undefined, false, { ...env, installed: ['claude'] });
  assert.deepEqual([fallback.provider, fallback.model, fallback.effort], ['claude', null, null]);
  assert.equal(resolveRoomModel(undefined, false, { ...env, coordinator: null }).provider, 'pi');
  assert.equal(resolveRoomModel(undefined, false, { installed: ['pi', 'claude'] }).provider, 'claude');
  const custom = { mode: 'custom', cliId: 'opencode', model: 'a/b' };
  const limited = resolveRoomModel(custom, false, env);
  for (const k of ['images', 'efforts', 'supportsSteer', 'network']) assert.equal(limited[k], false);
  assert.equal(limited.readOnly, true);
  const demo = resolveRoomModel(custom, true, env);
  assert.equal(demo.provider, 'codex');
  assert.equal(demo.readOnly, true);
  assert.equal(demo.model, null);
  assert.match(resolveRoomModel(undefined, true, { installed: ['pi'] }).error, /Codex/);
  const manager = new AgentSessionManager({ launch: () => assert.fail('unsafe engine started') });
  for (const input of [
    { provider: 'codex', roomDemo: true },
    { provider: 'claude', roomDemo: true, roomPolicy: 'read-only' },
    { provider: 'codex', roomPolicy: 'read-only', network: true },
  ])
    await assert.rejects(manager.create({ cwd: tmpdir(), policy: 'read-only', ...input }), /不匹配/);
  for (const provider of ['grok', 'antigravity', 'gemini', 'opencode'])
    await assert.rejects(
      manager.create({ cwd: tmpdir(), provider, policy: 'workspace-write', roomPolicy: 'workspace-write' }),
      /不匹配/,
    );
});
for (const driver of ['pi', 'claude'])
  test(
    'R2 ' +
      driver +
      ' native edit approval is scoped to one root and rejects shell, links and read-only writes',
    async (t) => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), 'room-r2-')));
      t.after(() => rmSync(base, { recursive: true, force: true }));
      const root = join(base, 'workspace');
      mkdirSync(root);
      const guard = await directoryGuard(root);
      const write = driver === 'pi' ? 'write' : 'Write';
      const ask = (path, tool = write, policy = 'workspace-write') =>
        roomToolAllowed(
          driver,
          policy,
          root,
          root,
          tool,
          driver === 'pi' ? { path } : { file_path: path },
          guard.roomRoot,
        );
      assert.equal(ask(join(root, 'sub', 'valid.txt')), true);
      assert.equal(ask('valid.txt'), true);
      assert.equal(ask('valid.txt', write, 'read-only'), false);
      assert.equal(ask('valid.txt', driver === 'pi' ? 'read' : 'Read', 'read-only'), true);
      assert.equal(ask('valid.txt', driver === 'pi' ? 'bash' : 'Bash'), false);
      for (const path of [undefined, '', '../outside', '.git/config', join(base, 'elsewhere')])
        assert.equal(ask(path), false);
      if (process.platform !== 'win32') {
        symlinkSync(base, join(root, 'link'));
        symlinkSync(join(base, 'missing'), join(root, 'dangling'));
        assert.equal(ask('link/escaped'), false);
        assert.equal(ask('link/../escaped'), false);
        assert.equal(ask('dangling'), false);
      }
      const original = join(base, 'original');
      renameSync(root, original);
      mkdirSync(root);
      assert.equal(ask('valid.txt'), false);
      await assert.rejects(guard(), /项目目录已失效/);
      rmSync(root, { recursive: true });
      renameSync(original, root);
      assert.equal(ask('valid.txt'), false, 'an expired binding cannot be revived');
      const lost = await directoryGuard(root);
      renameSync(root, original);
      assert.equal(
        roomToolAllowed(
          driver,
          'workspace-write',
          root,
          root,
          write,
          driver === 'pi' ? { path: 'file' } : { file_path: 'file' },
          lost.roomRoot,
        ),
        false,
      );
      renameSync(original, root);
      await assert.rejects(lost(), /项目目录已失效/);
      const fresh = await directoryGuard(root);
      const input = driver === 'pi' ? { path: 'file' } : { file_path: 'file' };
      assert.equal(roomToolAllowed(driver, 'workspace-write', root, root, write, input), false);
      assert.equal(
        roomToolAllowed(driver, 'workspace-write', root, root, write, input, fresh.roomRoot),
        true,
      );
      if (process.platform !== 'win32') {
        renameSync(root, original);
        symlinkSync(original, root);
        assert.equal(
          roomToolAllowed(driver, 'workspace-write', root, root, write, input, fresh.roomRoot),
          false,
        );
        await assert.rejects(directoryGuard(root), /项目目录已失效/);
      }
      if (driver === 'pi') {
        const args = piRpcArgs({
          executionScope: 'direct',
          roomPolicy: 'workspace-write',
          policy: 'workspace-write',
        });
        assert.ok(args.includes('--no-extensions') && args.includes('--no-mcp'));
        assert.equal(args[args.indexOf('--tools') + 1], 'read,grep,find,ls,edit,write');
      }
    },
  );
test('R2 room replacement interrupts the writer immediately and still requires process exit', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'r2-stop-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  mkdirSync(root);
  const guard = await directoryGuard(root);
  const model = resolveRoomModel(undefined, false, { installed: ['claude'] });
  const events = [];
  let binding;
  const agents = {
    async createReady(input) {
      binding = input.roomRoot;
      assert.equal(binding, guard.roomRoot);
      return { id: 'writer', provider: 'claude', policy: input.policy, permission: { readOnly: false } };
    },
    async send() {
      renameSync(root, join(base, 'old'));
      mkdirSync(root);
      assert.equal(
        roomToolAllowed('claude', 'workspace-write', root, root, 'Write', { file_path: 'a' }, binding),
        false,
      );
      assert.deepEqual(events, ['unknown', 'interrupt']);
      return { status: 'accepted' };
    },
    async interrupt() {
      events.push('interrupt');
    },
    async close(id, options) {
      assert.equal(id, 'writer');
      assert.equal(options.requireExit, true);
      events.push('closed');
    },
    sessionBusy() {
      return true;
    },
  };
  const result = roomTurn(
    agents,
    root,
    'main',
    [{ name: '我', text: 'edit' }],
    guard,
    new AbortController().signal,
    new Set(),
    () => false,
    undefined,
    undefined,
    undefined,
    undefined,
    { model, unknown: () => events.push('unknown') },
  );
  await assert.rejects(result, /项目目录已失效/);
  assert.equal(events.at(-1), 'closed');
});

test('R2 task detail omits status, delete and delivery controls while workbench keeps its controls', () => {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const space = {
    workstreams: [{ id: 'w', repos: [] }],
    tasks: [{ id: 't', title: 'Fixture task', status: 'todo', links: [], notes: '' }],
  };
  const fixtures = {
    react: { ...React, useSyncExternalStore: () => space },
    '../ui': { SelectBox: 'select' },
    '../../lib/workstream-client': {
      workstreamClient: { spaceSnapshot: () => space },
      WorkstreamScopeContext: React.createContext(null),
    },
    '../../lib/workstream-transport': {},
    '../../lib/workstream-panel-model': {
      isAgentWaitingOnYou: () => false,
      taskAssociatedAgents: () => [],
      taskWorktreeRefs: () => [],
    },
    '../../lib/workstream-ui-model': { TASK_STATUS_LABELS: { todo: '待办' }, TASK_STATUS_TONES: {} },
    '../agent-session/SessionMarkdown': {},
    '../swarm/SwarmAvatar': {},
    './WorkstreamWorktreeLinks': {},
    '../swarm/swarm-panel.css': {},
    './workstream.css': {},
  };
  const { WorkstreamTaskDetailTab } = renderModule(
    'components/workstream/WorkstreamTaskDetailTab.tsx',
    fixtures,
  );
  const render = (readOnlyTasks) =>
    renderToStaticMarkup(
      React.createElement(WorkstreamTaskDetailTab, { taskId: 't', workstreamId: 'w', readOnlyTasks }),
    );
  assert.match(render(false), /切换任务状态/);
  assert.match(render(true), /Fixture task/);
  assert.doesNotMatch(render(true), /切换任务状态|删除|新建任务|转为工单/);
  const host = source('components/artifacts/RoomInfo.tsx');
  for (const tag of ['SwarmPanel', 'WorkstreamTaskDetailTab'])
    assert.match(host, new RegExp('<' + tag + '\\s+readOnlyTasks=\\{!enabled\\}'));
  assert.match(
    source('components/swarm/SwarmPanel.tsx'),
    /!readOnlyTasks && tab === 'overview'.*deliveryOpen/,
  );
});

test('R4 selected provider uses live read-only restrictions at open, fallback, switch, queue and dispatch', async (t) => {
  const { RoomHost } = await import('../dist-electron/artifact-host/room-host.js');
  const { EventEmitter } = await import('node:events');
  const { setTimeout: delay } = await import('node:timers/promises');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'r4-policy-')));
  const descriptor = { kind: 'markdown', entry: 'a.md', workspaceRoot: root, artifactId: 'a',
    snapshotId: 'working', capabilities: { snapshotSwitchable: true } };
  let state, holding = false, projectLocked = false;
  const restricted = new Set(['codex']);
  const env = { installed: ['codex', 'claude', 'pi', 'opencode'], preferred: 'codex' };
  const writes = new Set(), sent = [];
  const wc = Object.assign(new EventEmitter(), {
    ipc: new EventEmitter(), session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} },
    isDestroyed: () => false, send(_, value) { if (value.dock) state = structuredClone(value); },
  });
  const host = {
    ownsRoom: () => true, descriptor: () => descriptor, versions: async () => ({ snapshots: [] }),
    evidenceService: { getActivePacket() {}, onSelectionChange: () => () => {} },
    workspaceBinding: { switchVersion: async () => {} },
    layers: { registerFloatingOverlay: () => ({
      view: { webContents: wc, getVisible: () => true }, ready: Promise.resolve(), resize() {}, dispose() { wc.emit('destroyed'); },
    }) },
  };
  const agents = {
    createReady: async ({ provider, policy }) => ({ id: provider, provider, policy, permission: { readOnly: policy === 'read-only' } }),
    send: async (provider, input) => {
      sent.push([provider, input.policy, writes.has(provider), input.dispatchAllowed]);
      return { status: 'accepted' };
    },
    getTimeline: () => ({ turns: [{ turnId: 't', status: 'completed', items: [{ kind: 'message', role: 'assistant', text: 'ok' }] }] }),
    sessionBusy: () => holding, close: async () => {}, interrupt: async () => {},
    steer: async () => assert.fail('must not steer a revoked writer'),
  };
  const room = new RoomHost(agents, join(root, 'history'), () => null, writes, () => projectLocked,
    undefined, undefined, undefined, undefined, () => env, undefined, (provider) => restricted.has(provider));
  t.after(async () => { await room.closeAll(); rmSync(root, { recursive: true, force: true }); });
  await room.toggle(host, 'r', true);
  const act = (op, v) => room.action('r', op, v);
  const until = async (ok) => {
    for (let i = 0; i < 160 && !ok(); i++) await delay(15);
    assert.ok(ok());
  };
  const check = async (provider, readOnly) => {
    assert.equal(state.model.provider, provider);
    assert.equal(state.readOnly, readOnly);
    await act('ask', '@林夏 核对项目');
    assert.deepEqual(sent.at(-1).slice(0, 3), [provider, readOnly ? 'read-only' : 'workspace-write', !readOnly]);
  };
  await check('codex', true);
  env.installed = ['claude', 'pi', 'opencode'];
  room.refreshPermissions();
  await check('claude', false);
  env.installed.push('codex');
  for (const provider of ['claude', 'pi', 'opencode']) {
    await act('model', { member: 'main', modelConfig: { mode: 'custom', cliId: provider } });
    await check(provider, provider === 'opencode');
    restricted.add(provider);
    room.refreshPermissions();
    await check(provider, true);
  }
  restricted.delete('codex');
  await act('model', { member: 'main', modelConfig: { mode: 'global' } });
  await check('codex', false);
  projectLocked = true;
  room.refreshPermissions();
  await check('codex', true);
  projectLocked = false;
  room.refreshPermissions();
  holding = true;
  const first = act('ask', '第一次');
  const count = sent.length;
  await until(() => sent.length > count);
  const target = { job: state.rows.at(-1).job.id, member: 'main', text: '下一次' };
  await act('queue', target);
  restricted.add('codex');
  room.refreshPermissions();
  assert.equal(state.readOnly, true);
  assert.equal(sent.at(-1)[3](), false);
  await assert.rejects(act('steer', target), /权限已变化/);
  holding = false;
  await first;
  await until(() => sent.length === count + 2 && !state.dock.busy);
  assert.deepEqual(sent.at(-1).slice(0, 3), ['codex', 'read-only', false]);
  assert.equal(writes.size, 0);
});
