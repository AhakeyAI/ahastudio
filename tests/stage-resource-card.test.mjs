import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const source = await readFile(new URL('../src/components/DeviceResourceCard.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
} });
const exports = {};
new Function('require', 'exports', outputText)(createRequire(import.meta.url), exports);
const { DeviceResourceCard } = exports;

const snapshot = {
  cpuPct: 73, cpuThreads: 12, memPct: 87, memUsedBytes: 9 * 1024 ** 3, memTotalBytes: 10 * 1024 ** 3,
  gpu: { name: 'GPU fixture', utilPct: 12 }, tempC: 34, batteryPct: 85,
  task: { taskId: 'task-1', cpuPct: 3, memoryBytes: 10 * 1024 ** 2 },
};
const render = (props = {}) => renderToStaticMarkup(createElement(DeviceResourceCard, {
  name: 'Device B', badge: 'P2P 直连', ended: false, unsupported: false, targetId: 'task-1',
  history: { snapshot, points: [snapshot] }, expanded: false, onExpanded() {},
  ...props,
}));

test('folded device card only shows device identity, path and two threshold-colored load bars', () => {
  const html = render();
  assert.match(html, /运行设备.*P2P 直连.*详情.*Device B/);
  assert.match(html, /data-load-tone="warning".*CPU/);
  assert.match(html, /data-load-tone="critical".*内存/);
  assert.equal([...html.matchAll(/role="progressbar"/g)].length, 2);
  assert.doesNotMatch(html, /GPU fixture|温度|电量|智能体进程树|sparkline/);
});

test('details are opt-in and a finished device stays read-only', () => {
  const details = render({ expanded: true });
  assert.match(details, /sparkline/);
  assert.match(details, /GPU fixture/);
  assert.match(details, /智能体进程树/);
  assert.doesNotMatch(render({ expanded: true, targetId: 'task-2' }), /智能体进程树/);
  const ended = render({ expanded: true, ended: true, unsupported: true });
  assert.match(ended, /已结束.*Device B/);
  assert.doesNotMatch(ended, /<button|sparkline|对端未上报资源/);
});

const model = await readFile(new URL('../src/lib/worker-timeline-model.ts', import.meta.url), 'utf8');
const { deriveSessionStageBadge } = await import('data:text/javascript;base64,' +
  Buffer.from(ts.transpileModule(model, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText).toString('base64'));

test('a live remote worker without local info works, idles, reconnects and works again', () => {
  const label = (status, availability) => deriveSessionStageBadge({ remote: { status, availability } }).stageLabel;
  assert.equal(label('running'), '工作中');
  assert.equal(label('running', 'waiting'), '等待重连');
  assert.equal(label('running'), '工作中');
  assert.equal(label('snapshot-ready'), '待命');
  assert.equal(label('running'), '工作中');
  assert.equal(label('snapshot-ready'), '待命');
});

test('remote lifecycle takes precedence over cached requests, and local labels stay local', () => {
  for (const [status, expected] of Object.entries({
    received: '启动中', 'snapshot-ready': '待命', 'stop-unconfirmed': '退出待确认',
    stopped: '已停止', released: '已释放', failed: '失败', rejected: '已拒绝', reconcile: '待核对',
  })) {
    assert.equal(deriveSessionStageBadge({ remote: { status }, hasOpenApproval: true }).stageLabel, expected);
  }
  const remote = { status: 'running' };
  assert.equal(deriveSessionStageBadge({ remote: {} }).stageLabel, '连接中');
  assert.equal(deriveSessionStageBadge({ remote, hasOpenApproval: true }).stageLabel, '等待确认');
  assert.equal(deriveSessionStageBadge({ remote, hasOpenQuestion: true }).stageLabel, '等待答复');
  assert.equal(deriveSessionStageBadge({ remote: { ...remote, availability: 'revoked' }, hasOpenQuestion: true }).stageLabel, '授权已撤销');
  for (const [infoStatus, label] of Object.entries({
    starting: '启动中', idle: '就绪', running: '工作中', suspended: '待恢复', closed: '已结束', failed: '失败',
  })) assert.equal(deriveSessionStageBadge({ infoStatus }).stageLabel, label);
  assert.equal(deriveSessionStageBadge({}).stageLabel, '已结束');
  assert.equal(deriveSessionStageBadge({ infoStatus: 'running' }).stageTone, 'working');
  assert.equal(deriveSessionStageBadge({ infoStatus: 'failed' }).stageTone, 'failed');
});

test('remote session keeps local permission and network change callbacks disabled', async () => {
  const source = await readFile(new URL('../src/components/AgentSessionView.tsx', import.meta.url), 'utf8');
  assert.match(source, /const direct = !remote && isStandaloneSession/);
  assert.match(source, /const permissionControl[\s\S]*?if \(!direct \|\| !info/);
  assert.match(source, /\.\.\.\(direct \? \{\s*\.\.\.\(caps\.network/);
});

test('workspace keeps released tabs on idle access checks until revocation', async () => {
  const workspace = await readFile(new URL('../src/components/LocalTerminalWorkspace.tsx', import.meta.url), 'utf8');
  const sync = await readFile(new URL('../src/hooks/useStageWindows.ts', import.meta.url), 'utf8');
  const sidebar = await readFile(new URL('../src/components/RemoteTaskList.tsx', import.meta.url), 'utf8');
  assert.match(workspace, /useRemoteTabSync\(windows\)/);
  assert.match(sync, /win.remote && win.remote.availability !== 'revoked'/);
  assert.match(sync, /setRemoteAvailability\(id, row\?\.revoked \? 'revoked' : 'waiting'\)/);
  assert.match(sync, /tasks.some\(row => !row.revoked && !row.released\)/);
  assert.match(sync, /needsFastRefresh \? 800 : 3_000/);
  assert.match(sync, /listRemoteTasks\?\.\(\)[\s\S]*?setRemoteStatus\(row\)/);
  assert.match(sidebar, /status: task.status, released: task.released/);
  assert.doesNotMatch(sidebar, /setRemoteStatus/);
});

test('closed remote PTY releases the viewer even before the open reply, and keeps the tab mounted', async t => {
  const source = await readFile(new URL('../src/components/RemoteTerminalStage.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } });
  const effects = [];
  const pty = {};
  let dispose;
  const locals = {
    acquire(_id, options) { dispose = options.dispose; return { mount() {}, unmount() {} }; },
    close() { return dispose(); },
  };
  const fakeReact = {
    useEffect: effect => effects.push(effect),
    useRef: () => ({ current: pty }),
    useState: initial => [initial, () => {}],
  };
  const opened = Promise.withResolvers();
  let notify;
  let viewerId;
  const closeTerminalView = t.mock.fn(async () => {});
  const unsubscribe = t.mock.fn();
  const originalWindow = globalThis.window;
  globalThis.window = { vibeMeet: { collaboration: {
    openTerminalView(_id, viewer) { viewerId = viewer; return opened.promise; },
    onTerminalView(callback) { notify = callback; return unsubscribe; },
    closeTerminalView,
  } } };
  t.after(() => { globalThis.window = originalWindow; });
  const localRequire = createRequire(import.meta.url);
  const moduleExports = {};
  new Function('require', 'exports', outputText)(name => {
    if (name === 'react') return fakeReact;
    if (name.endsWith('terminal-session-store')) return { terminalSessionStore: locals };
    if (name.endsWith('stage-window-store')) return { stageWindowStore: { setRemotePath() {} } };
    return localRequire(name);
  }, moduleExports);
  moduleExports.RemoteTerminalStage({ win: { id: 'tab', title: 'Worker', remote: { dispatchId: 'dispatch' } } });
  const unmount = effects[1]();
  notify({ viewerId, page: { state: 'closed', code: 'STREAM_CLOSED' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(unsubscribe.mock.callCount(), 1);
  opened.resolve({ ok: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closeTerminalView.mock.callCount(), 1);
  assert.deepEqual(closeTerminalView.mock.calls[0].arguments, [viewerId]);
  unmount();
  assert.equal(closeTerminalView.mock.callCount(), 1);
});

test('an explicit standalone Swarm renders its members from the Workstream Agents view', async () => {
  const source = await readFile(new URL('../src/components/swarm/SwarmPanel.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } });
  const swarms = [{ id: 'selected', title: 'Standalone', repoRootPath: 'C:/selected' }];
  const swarm = { loaded: true, swarms, details: {
    selected: { session: { ...swarms[0], phase: 'executing' }, members: [], posts: [] },
  } };
  const workstream = { loaded: true, available: true, snapshot: { workstreams: [] } };
  const modules = {
    '../../lib/swarm-client': { swarmClient: {
      subscribeList: () => () => {},
      subscribeSwarm: () => () => {},
      getSnapshot: () => swarm,
      getSwarms: () => swarm.swarms,
      getDetail: id => swarm.details[id],
      getError: () => undefined,
    } },
    '../../lib/workstream-client': { workstreamClient: {
      subscribeIndex: () => () => {},
      subscribeSpace: () => () => {},
      getSnapshot: () => workstream,
    } },
    '../../lib/swarm-view-model': { teamMembers: members => members },
    '../ui': { Tooltip: ({ children }) => children, TooltipTrigger: ({ children }) => children,
      TooltipContent: ({ children }) => children },
    '../GitDeliverySettings': { GitDeliveryChip: () => createElement('span', null, 'Git') },
    './SwarmOverview': { SwarmOverview: ({ detail }) => createElement('p', null, detail.session.title + ' overview') },
    './SwarmMembers': { SwarmMembers: ({ detail }) => createElement('p', null, detail.session.title + ' members') },
  };
  const react = await import('react');
  modules.react = { ...react, useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot() };
  const exports = {};
  const require = createRequire(import.meta.url);
  new Function('require', 'exports', outputText)(name =>
    modules[name] ?? (name.startsWith('.') ? {} : require(name)), exports);
  const html = renderToStaticMarkup(createElement(exports.SwarmPanel, {
    activeTab: 'members', requestedSwarmId: 'selected', cwd: 'C:/selected', mode: 'workstream', onOpenMember() {},
  }));
  assert.match(html, /Standalone members/);
  assert.doesNotMatch(html, /Swarm 视图|看板/);
  workstream.available = false;
  const project = renderToStaticMarkup(createElement(exports.SwarmPanel, {
    mode: 'project',
    requestedSwarmId: 'selected', cwd: 'C:/selected', onOpenMember() {},
  }));
  assert.match(project, /看板/);
  assert.match(project, /Standalone overview/);
  assert.match(project, /Git/);
});

test('remote worker view pauses polling while disconnected, resumes, and stops on revocation', async t => {
  const source = await readFile(new URL('../src/components/RemoteWorkerStage.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } });
  const effects = [];
  const api = { getRemoteWorkerView: t.mock.fn(async () => ({ active: true, generation: 2, approvals: [], questions: [] })) };
  const modules = {
    react: { useEffect: fn => effects.push(fn), useState: () => [undefined, () => {}] },
    './AgentSessionView': { AgentSessionView: () => null },
    '../lib/stage-window-store': { stageWindowStore: { setRemotePath() {} } },
  };
  const exports = {};
  const require = createRequire(import.meta.url);
  new Function('window', 'require', 'exports', outputText)({ vibeMeet: { collaboration: api } },
    name => modules[name] ?? require(name), exports);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const render = availability => exports.RemoteWorkerStage({
    win: { id: 'remote', remote: { dispatchId: 'task', availability } }, ended: false, onNotify() {},
  });
  render(undefined);
  const close = effects.pop()();
  await Promise.resolve();
  assert.equal(api.getRemoteWorkerView.mock.callCount(), 1);
  close();

  const waiting = render('waiting');
  assert.match(waiting.props.remote.error, /重新连接/);
  effects.pop()();
  t.mock.timers.tick(3000);
  assert.equal(api.getRemoteWorkerView.mock.callCount(), 1);

  render(undefined);
  const closeResumed = effects.pop()();
  await Promise.resolve();
  assert.deepEqual(api.getRemoteWorkerView.mock.calls[1].arguments, ['task', true]);
  closeResumed();

  const revoked = render('revoked');
  assert.match(revoked.props.remote.error, /授权已撤销/);
  assert.equal(revoked.props.remote.view, undefined);
  effects.pop()();
  t.mock.timers.tick(3000);
  assert.equal(api.getRemoteWorkerView.mock.callCount(), 2);
});


test('the mounted remote device card stops both polling and its lease on waiting and revocation', async t => {
  const source = await readFile(new URL('../src/components/RunningDeviceResources.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } });
  const effects = [];
  const refs = [];
  let effectIndex = 0;
  let refIndex = 0;
  let pending = [];
  const modules = {
    react: {
      useEffect(run, deps) {
        const index = effectIndex++;
        if (deps.every((value, pos) => Object.is(value, effects[index]?.deps[pos])) && effects[index]) return;
        pending.push(() => {
          effects[index]?.cleanup?.();
          effects[index] = { deps, cleanup: run() };
        });
      },
      useRef(value) {
        const index = refIndex++;
        return refs[index] ?? (refs[index] = { current: value });
      },
      useState: value => [value, () => {}],
    },
    './DeviceResourceCard': { DeviceResourceCard: () => null },
    './RemoteTerminalStage': { remotePathLabels: { 'hub-ws-relay': 'Hub' } },
    '../lib/stage-window-store': { stageWindowStore: { setRemoteName() {} } },
  };
  const api = {
    getRemoteDeviceName: async () => 'B',
    watchDeviceMetrics: t.mock.fn(async () => {}),
    latestDeviceMetrics: t.mock.fn(async () => undefined),
  };
  const require = createRequire(import.meta.url);
  const exports = {};
  const document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  new Function('window', 'document', 'require', 'exports', outputText)(
    { vibeMeet: { collaboration: api } }, document, name => modules[name] ?? require(name), exports);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const render = availability => {
    effectIndex = 0;
    refIndex = 0;
    pending = [];
    const element = exports.RunningDeviceResources({
      win: { id: 'tab', remote: { dispatchId: 'task', attemptId: 'attempt', deviceId: 'B', availability } },
      ended: false, remoteTaskId: 'task',
    });
    pending.forEach(run => run());
    return element;
  };
  render(undefined);
  assert.deepEqual(api.watchDeviceMetrics.mock.calls.at(-1).arguments, [{ dispatchId: 'task', attemptId: 'attempt', detailActive: false }]);
  t.mock.timers.tick(700);
  assert.equal(api.latestDeviceMetrics.mock.callCount(), 1);
  render('waiting');
  t.mock.timers.tick(2100);
  assert.equal(api.latestDeviceMetrics.mock.callCount(), 1);
  assert.deepEqual(api.watchDeviceMetrics.mock.calls.at(-1).arguments, [null]);
  render(undefined);
  t.mock.timers.tick(700);
  assert.equal(api.latestDeviceMetrics.mock.callCount(), 2);
  assert.equal(api.watchDeviceMetrics.mock.calls.at(-1).arguments[0].attemptId, 'attempt');
  assert.equal(render('revoked').props.history, undefined);
  t.mock.timers.tick(2100);
  assert.equal(api.latestDeviceMetrics.mock.callCount(), 2);
  assert.deepEqual(api.watchDeviceMetrics.mock.calls.at(-1).arguments, [null]);
});
