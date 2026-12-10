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

test('remote session keeps local permission and network change callbacks disabled', async () => {
  const source = await readFile(new URL('../src/components/AgentSessionView.tsx', import.meta.url), 'utf8');
  assert.match(source, /const direct = !remote && isStandaloneSession/);
  assert.match(source, /const permissionControl[\s\S]*?if \(!direct \|\| !info/);
  assert.match(source, /\.\.\.\(direct \? \{\s*\.\.\.\(caps\.network/);
});

test('remote tab end and release sync belongs to the workspace and stops after release', async () => {
  const workspace = await readFile(new URL('../src/components/LocalTerminalWorkspace.tsx', import.meta.url), 'utf8');
  const sidebar = await readFile(new URL('../src/components/RemoteTaskList.tsx', import.meta.url), 'utf8');
  assert.match(workspace, /watchesRemoteTabs = windows.some\(win => win.type === 'remote-worker' && win.remote && !win.remote.released\)/);
  assert.match(workspace, /listRemoteTasks\(\)[\s\S]*?setRemoteStatus\(row.dispatchId, row.ended, row.released\)/);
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
