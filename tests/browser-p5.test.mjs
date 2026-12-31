import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { AgentPreview, localPage } from '../dist-electron/browser/agent-preview.js';
import { devResource } from '../dist-electron/browser/navigation.js';
import { browserTools, BROWSER_TOOLS } from '../dist-electron/browser/agent-tools.js';
import { createWidgetMcp } from '../dist-electron/widgets/widget-mcp.js';

const site = 'http://127.0.0.1:5510';
test('P5 opens only exact development endpoints, whose pages may use other local servers but no internal port', () => {
  for (const origin of [site, 'http://localhost:5173', 'https://[::1]:6001'])
    assert.equal(localPage(origin + '/demo').origin, origin);
  for (const url of [
    'https://example.org',
    'http://localhost',
    site + '/?key=xyz',
    site + '/#state',
    'http://user:secret@localhost:5173/',
    'file:///test',
    'http://192.168.1.1:5510',
  ])
    assert.equal(localPage(url), null);
  const internal = (url) => url.port === '4100';
  const load = (url, mainFrame = false) => devResource(url, site, mainFrame, internal);
  for (const url of [site + '/a.js', 'ws://127.0.0.1:5510/live', 'http://127.0.0.1:8000/api', 'http://localhost:8000/api', 'wss://[::1]:8443/x'])
    assert.equal(load(url), true, url);
  for (const url of [
    'http://127.0.0.1:4100/internal',
    'ws://localhost:4100/internal',
    'http://192.168.1.4:8000/',
    'https://example.org',
    'file:///test',
  ])
    assert.equal(load(url), false, url);
  assert.equal(load(site + '/other', true), true);
  for (const url of ['http://127.0.0.1:8000/', 'http://localhost:5510/', 'https://127.0.0.1:5510/'])
    assert.equal(load(url, true), false, 'the page itself stays on its site');
});

function tools() {
  const calls = [];
  const { sessionOf } = createWidgetMcp({
    conversation: (id, ws) => (id === 'direct' ? ws === null : id === 'orch' && ws === 'workspace'),
  });
  const mount = browserTools(
    {
      prefix: 'test',
      toolPattern: /^_context$/,
      isReadCall: (t) => t === 'OtherRead',
      dispatch: async () => ({ tools: ['Existing'], toolDefs: [{ name: 'Existing' }] }),
    },
    sessionOf,
    async (id, call) => {
      calls.push({ id, call });
      return { status: 'ok' };
    },
  );
  return {
    calls,
    mount,
    dispatch: (caller, tool = '_context', args = {}) =>
      mount.dispatch(caller, tool, args, new AbortController().signal),
  };
}
const direct = { brainSessionId: 'direct' };
test('P5 restricts discovery and direct calls to the actual coordinator or personal session on each plane', async () => {
  const { calls, dispatch } = tools();
  const ws = {
    workstreamId: 'workspace',
    agentId: 'a',
    orchestratorAgentId: 'a',
    sessionId: 'orch',
    role: 'orchestrator',
  };
  for (const caller of [
    direct,
    { role: 'lobby', sessionId: 'direct' },
    { role: 'coordinator', sessionId: 'direct' },
    ws,
  ]) {
    assert.deepEqual((await dispatch(caller)).tools, ['Existing', ...BROWSER_TOOLS]);
    assert.equal((await dispatch(caller, 'BrowserOpen')).status, 'ok');
  }
  for (const caller of [
    {},
    { brainSessionId: 'removed' },
    { role: 'member', sessionId: 'direct' },
    { ...ws, role: 'task-agent' },
    { ...ws, workstreamId: 'wrong' },
    { ...ws, agentId: 'other' },
  ]) {
    assert.deepEqual((await dispatch(caller)).tools, ['Existing']);
    assert.equal((await dispatch(caller, 'BrowserOpen')).status, 'refused');
  }
  assert.deepEqual(
    calls.map((c) => c.id),
    ['direct', 'direct', 'direct', 'orch'],
  );
});
test('P5 rejects arbitrary URLs, scripts, selectors, stale types and oversized input before dispatch', async () => {
  const { calls, dispatch, mount } = tools();
  const page = randomUUID();
  for (const [tool, args] of [
    ['BrowserOpen', { url: site }],
    ['BrowserRead', { page, code: 'untrusted' }],
    ['BrowserScreenshot', { page: 'bad' }],
    ['BrowserInteract', { page, action: 'click', selector: '#submit' }],
    ['BrowserInteract', { page, action: 'click', ref: 1, scan: 0 }],
    ['BrowserInteract', { page, action: 'fill', ref: 1, scan: 2, text: 'x'.repeat(1001) }],
    ['BrowserInteract', { page, action: 'scroll', dy: 9999 }],
    ['BrowserInteract', { page, action: 'viewport', device: 'unknown' }],
  ])
    assert.equal((await dispatch(direct, tool, args)).status, 'invalid');
  assert.equal(calls.length, 0);
  assert.equal(mount.isReadCall('OtherRead', {}), true);
  for (const tool of ['BrowserRead', 'BrowserScreenshot', 'BrowserConsole'])
    assert.equal(mount.isReadCall(tool, {}), true);
  for (const tool of ['BrowserOpen', 'BrowserInteract']) {
    assert.equal(mount.isReadCall(tool, {}), false);
    assert.equal(mount.durableClaim(tool, {}), true);
  }
});
function previewFixture(t) {
  const state = {
    owner: { cwd: process.cwd(), turn: { key: 'turn-A', submittedAt: Date.now() }, readOnly: false },
    restricted: false,
    valid: true,
    ready: true,
    loading: false,
  };
  const win = Object.assign(new EventEmitter(), {
    isVisible: () => true,
    isMinimized: () => false,
    isDestroyed: () => false,
  });
  const source = {
    win,
    id: 'tab',
    sessionId: 'direct',
    cwd: process.cwd(),
    url: site + '/',
    boundAt: state.owner.turn.submittedAt,
    surface: { attached: true, view: { getBounds: () => ({}) } },
    valid: () => state.valid,
    ready: () => state.ready,
    loading: () => state.loading,
    update: () => {},
  };
  const preview = new AgentPreview({
    source: (id) => (id === source.sessionId ? source : null),
    owner: () => state.owner,
    restricted: () => state.restricted,
  });
  // Only replace the native page creation. The real Electron path runs in 13-browser-agent.
  preview.open = async (g) => {
    g.loaded = true;
  };
  const open = (caller = 'direct', signal = new AbortController().signal) =>
    preview.call(caller, { tool: 'BrowserOpen' }, signal);
  t.after(() => preview.revoke());
  return { source, state, preview, open, win };
}
test('P5 opens only a visible bound local page for the current person turn', async (t) => {
  const { source, state, preview, open } = previewFixture(t);
  for (const invalid of [
    { cwd: 'other-project' },
    { url: 'https://example.org/' },
    { win: Object.assign(new EventEmitter(), source.win, { isVisible: () => false }) },
    { boundAt: source.boundAt + 1 },
    { surface: { attached: false } },
    { sessionId: 'another' },
  ]) {
    const saved = { ...source };
    Object.assign(source, invalid);
    assert.equal((await open()).status, 'refused');
    Object.assign(source, saved);
  }
  assert.equal((await open('direct', AbortSignal.abort())).status, 'refused');
  state.restricted = true;
  assert.equal((await open()).status, 'refused');
  state.restricted = false;
  delete state.owner.turn;
  assert.equal((await open()).status, 'refused');
  state.owner = null;
  assert.equal((await open()).status, 'refused');
  assert.equal(preview.state('tab'), undefined);
});
test('P5 derives operations from session policy and stops on downgrade', async (t) => {
  const { state, preview, open } = previewFixture(t);
  state.owner.readOnly = true;
  const { page, allowed } = await open();
  assert.deepEqual(allowed, ['read', 'screenshot', 'console']);
  const scroll = (page) =>
    preview.call('direct', { tool: 'BrowserInteract', action: 'scroll', page, dy: 10 }, new AbortController().signal);
  assert.equal((await scroll(page)).status, 'refused');
  preview.end('direct');
  state.owner.turn.key = 'turn-B';
  state.owner.readOnly = false;
  const next = await open();
  assert.ok(next.allowed.includes('interact'));
  assert.notEqual(next.page, page);
  assert.equal((await scroll(page)).status, 'refused');
  state.owner.readOnly = true;
  assert.equal((await scroll(next.page)).status, 'refused');
  assert.equal(preview.state('tab'), undefined);
});
test('P5 preview never follows a different tab, session, turn or document', async (t) => {
  const { state, preview, open } = previewFixture(t);
  assert.equal(preview.note('other'), '');
  assert.match(preview.note('direct'), /BrowserOpen/);
  assert.equal((await open('other')).status, 'refused');
  const opened = await open();
  assert.equal(opened.status, 'ok');
  assert.equal((await open()).page, opened.page);
  assert.equal(preview.state('other'), undefined);
  assert.equal((await open('other')).status, 'refused');
  preview.end('other');
  preview.revoke('other');
  assert.ok(preview.state('tab'));
  state.owner.turn.key = 'turn-B';
  assert.match((await open()).error, /expired/);
  assert.equal(preview.state('tab'), undefined);
  assert.equal((await open()).status, 'ok');
  state.valid = false;
  assert.match((await open()).error, /expired/);
  assert.equal(preview.state('tab'), undefined);
});
test('P5 waits for a reloading page, and a page that failed to load cannot be opened', async (t) => {
  const { state, open } = previewFixture(t);
  Object.assign(state, { ready: false, loading: true });
  setTimeout(() => Object.assign(state, { ready: true, loading: false }), 120);
  assert.equal((await open()).status, 'ok');
  const failed = previewFixture(t);
  failed.state.ready = false;
  assert.equal((await failed.open()).status, 'refused');
});
test('P5 a preview its page ended may open again in that turn, without new time or operations', async (t) => {
  const { preview, open } = previewFixture(t);
  assert.equal((await open()).status, 'ok');
  assert.equal((await open()).status, 'ok');
  const { expires } = preview.state('tab');
  preview.stop(preview.current, true);
  const native = preview.open;
  preview.open = async () => {
    throw Error('load');
  };
  assert.match((await open()).error, /BrowserOpen starts again/);
  preview.open = native;
  assert.equal((await open()).status, 'ok');
  assert.deepEqual([preview.state('tab').count, preview.state('tab').expires], [4, expires]);
  preview.revoke('tab');
  assert.equal((await open()).status, 'refused', 'the person stopped it');
});
test('P5 stop prevents same-turn reopening and releases listeners and timers', async (t) => {
  const { state, win, preview, open } = previewFixture(t);
  for (let n = 0; n < 20; n++) {
    state.owner.turn.key = 'turn-' + n;
    assert.equal((await open()).status, 'ok');
    if (n % 3 === 0) win.emit('minimize');
    else if (n % 3 === 1) win.emit('hide');
    else preview.revoke('tab');
    assert.equal(win.listenerCount('minimize') + win.listenerCount('hide'), 0);
    assert.equal(preview.state('tab'), undefined);
    assert.equal((await open()).status, 'refused');
    preview.end('direct');
  }
});

test('P5 cancellation during page load discards late results and cannot reopen in that turn', async (t) => {
  const { win, preview, open } = previewFixture(t);
  const controller = new AbortController();
  let finish;
  preview.open = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const pending = open('direct', controller.signal);
  assert.equal(preview.state('tab').opened, false);
  assert.match((await open()).error, /pending/);
  controller.abort();
  assert.equal((await pending).status, 'refused');
  finish();
  assert.equal((await open()).status, 'refused');
  assert.equal(preview.state('tab'), undefined);
  assert.equal(win.listenerCount('hide'), 0);
});
test('P5 enforces the operation count and the deadline even when the expiry timer is delayed', async (t) => {
  const { preview, open, state } = previewFixture(t);
  for (let i = 0; i < 80; i++) assert.equal((await open()).status, 'ok');
  assert.equal(preview.state('tab').count, 80);
  assert.match((await open()).error, /limit/);
  assert.equal((await open()).status, 'refused');
  preview.end('direct');
  state.owner.turn.key = 'turn-B';
  assert.equal((await open()).status, 'ok');
  const expires = preview.state('tab').expires;
  t.mock.method(Date, 'now', () => expires);
  assert.match((await open()).error, /expired/);
  assert.equal(preview.state('tab'), undefined);
  assert.equal((await open()).status, 'refused');
});
