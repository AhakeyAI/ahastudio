import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { memoryProfile } from './helpers/memory-profile.mjs';
import { applyWidgetOps, diffWidgetState } from '../dist-electron/widgets/widget-ops.js';
import { framedPage, widgetFrameHeaders } from '../dist-electron/widgets/widget-frame.js';
import { editedHtml, WidgetStore } from '../dist-electron/widgets/widget-store.js';
import { WidgetFrames } from '../dist-electron/widgets/widget-frames.js';
import { createWidgetMcp, WIDGET_TOOL_NAMES } from '../dist-electron/widgets/widget-mcp.js';
import { normalizeOrchestrationSettings } from '../dist-electron/orchestration/orchestration-settings.js';
import { WorkerTimeline } from '../dist-electron/orchestration/worker-timeline.js';

const source = async (path) => {
  const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node' });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
};
const theme = { dark: false, vars: { '--aha-text': '#111' } };
const signal = new AbortController().signal;

test('state ops apply all or none, and diff produces ops that rebuild the state', () => {
  const state = { a: 1, list: [1, 2, 3], deep: { x: true } };
  assert.deepEqual(applyWidgetOps(state, [['s', ['a'], 2], ['d', ['deep', 'x']], ['p', ['list'], 1, 1, [8, 9]]]), { a: 2, list: [1, 8, 9, 3], deep: {} });
  assert.throws(() => applyWidgetOps(state, [['s', ['a'], 5], ['d', ['missing', 'x']]]), /nothing at/);
  assert.equal(state.a, 1);
  for (const op of [['s', ['__proto__', 'x'], 1], ['s', [], {}], ['z', ['a']], ['p', ['list'], 2, 9, []], ['s', ['a']]]) assert.throws(() => applyWidgetOps(state, [op]));
  assert.equal({}.x, undefined);
  for (const after of [{ a: 1, list: [1, 3], deep: { y: [] } }, { list: [{ n: 1 }] }, {}, { a: null, list: [0, 1, 2, 3], deep: 4 }]) {
    assert.deepEqual(applyWidgetOps(state, diffWidgetState(state, after)), after);
  }
});

test('edits need one exact match each and write nothing otherwise', () => {
  assert.equal(editedHtml('<b>one</b>', [{ old: 'one', new: 'two' }, { old: 'two', new: '$&' }]), '<b>$&</b>');
  assert.throws(() => editedHtml('aa', [{ old: 'a', new: 'b' }]), /more than once/);
  assert.throws(() => editedHtml('aa', [{ old: 'x', new: 'b' }]), /not in the HTML/);
});

test('versions, state, errors and network survive a reload and go with the conversation', async (t) => {
  const { database } = await memoryProfile(t, 'aha-widgets-');
  const open = new Set(['s1', 's2']);
  const store = await WidgetStore.open(database, (id) => open.has(id));
  const changes = [];
  store.onChange((change) => changes.push(change.kind));
  const one = await store.create('s1', '  图表 \n 甲 ', '<p>v1</p>');
  assert.equal(one.name, '图表 甲');
  const other = await store.create('s2', 'other', '<p>x</p>');
  await store.reportError(one.id, 1, 'uncaught', 'boom');
  await store.reportError(one.id, 1, 'uncaught', 'boom');
  assert.equal(store.get(one.id).errors.length, 1);
  assert.equal((await store.changeState(one.id, [['s', ['pick'], 'b']])).revision, 1);
  await store.write(one.id, { edits: [{ old: 'v1', new: 'v2' }] });
  await store.reportError(one.id, 1, 'uncaught', 'late error of v1');
  assert.deepEqual(store.get(one.id).errors, []);
  await assert.rejects(store.write(one.id, { edits: [{ old: 'nope', new: '' }] }), /not in the HTML/);
  await assert.rejects(store.write(one.id, { html: 'x'.repeat(1024 * 1024 + 1) }), /larger than 1 MiB/);
  await assert.rejects(store.changeState(one.id, [['s', ['big'], 'x'.repeat(1024 * 1024)]]), /larger than 1 MiB/);
  await store.setNetwork(one.id, true);
  assert.deepEqual([...new Set(changes)], ['record', 'state']);

  const again = await WidgetStore.open(database, (id) => open.has(id));
  assert.equal(again.get(one.id).latest, 2);
  assert.equal(again.get(one.id).network, true);
  assert.equal(await again.html(one.id, 1), '<p>v1</p>');
  assert.equal(await again.html(one.id), '<p>v2</p>');
  assert.deepEqual(await again.state(one.id), { revision: 1, value: { pick: 'b' } });

  open.delete('s1');
  await assert.rejects(again.create('s1', 'late', '<p>'), /closed/);
  await again.sweep();
  assert.equal(again.get(one.id), null);
  assert.ok(again.get(other.id));
  assert.equal(await database.readWidgetHtml({ id: one.id, version: 1 }), null);
  assert.equal((await database.readWidgetState(one.id)).document, null);
  await again.remove(other.id);
  assert.deepEqual(await database.readWidgets(), []);
});

test('changes in one conversation are applied one after another', async (t) => {
  const { database } = await memoryProfile(t, 'aha-widgets-');
  const store = await WidgetStore.open(database, () => true);
  const { id } = await store.create('s', 'n', '<p>');
  await Promise.all(Array.from({ length: 10 }, (_, index) => store.changeState(id, [['s', [`k${index}`], index]])));
  assert.equal((await store.state(id)).revision, 10);
  assert.equal(Object.keys((await store.state(id)).value).length, 10);
});

test('a window serves its own version at an unguessable address and answers runs', async (t) => {
  const { database } = await memoryProfile(t, 'aha-widgets-');
  const store = await WidgetStore.open(database, () => true);
  const events = [];
  const frames = new WidgetFrames(store, (event) => events.push(event));
  const { id } = await store.create('s', 'n', '<!doctype html><p>v1</p>');
  const original = frames.open({ id, place: 'inline', theme });
  assert.match(original.url, /^aha-widget:\/\/[0-9a-f]{40}\/$/);
  await store.write(id, { html: '<p>v2</p>' });
  assert.equal((await frames.page(original.url)).status, 404);
  const opened = frames.open({ id, place: 'inline', theme });
  assert.match(opened.url, /^aha-widget:\/\/[0-9a-f]{40}\/$/);
  const page = await frames.page(frames.open({ id, place: 'dialog', theme, version: 1 }).url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /^<!doctype html><script>[\s\S]*<p>v1<\/p>$/);
  assert.equal((await frames.page('aha-widget://' + '0'.repeat(40) + '/')).status, 404);
  assert.throws(() => frames.open({ id, version: 3, place: 'inline', theme }), /versions 1 to 2/);

  assert.equal((await frames.run(id, { code: 'return 1', waitMs: 50 })).ok, false);
  frames.update(opened.frame, { ready: true });
  const running = frames.run(id, { code: 'return 1', waitMs: 5_000 });
  const { call } = events.at(-1);
  assert.equal(frames.answer('f999', call, { ok: true, json: '"forged"' }), false);
  assert.equal(frames.answer(opened.frame, call, { ok: true, json: '1' }), true);
  assert.deepEqual(await running, { ok: true, json: '1' });
  assert.match((await frames.run(id, { code: 'x', waitMs: 100 })).error, /no answer/);
  const cut = frames.run(id, { code: 'x', waitMs: 5_000 });
  frames.close(opened.frame);
  assert.match((await cut).error, /closed/);
  assert.equal((await frames.page(opened.url)).status, 404);
  assert.deepEqual(frames.windows(id), []);
});

test('the frame policy has no network unless allowed, and never frames, forms or same-origin', () => {
  const closed = widgetFrameHeaders(false)['content-security-policy'];
  assert.doesNotMatch(closed, /https:/);
  assert.match(closed, /connect-src 'none'/);
  const open = widgetFrameHeaders(true)['content-security-policy'];
  assert.match(open, /connect-src https:/);
  assert.doesNotMatch(open, /http:/);
  for (const csp of [closed, open]) {
    assert.match(csp, /sandbox allow-scripts allow-forms allow-modals$/);
    assert.match(csp, /frame-src 'none'.*base-uri 'none'.*form-action 'none'/);
  }
  const page = framedPage('<p>x</p>', { dark: true, vars: { '--aha-x': '</script><b>' } });
  assert.equal(page.split('</script>').length, 2, 'only the bridge closes its script');
});

test('the base look never outranks the widget\'s own styles', () => {
  const css = /<style>([\s\S]*?)<\/style>/.exec(framedPage('<p>x</p>', theme))[1].replace(/@media[^{]*\{.*\}\s*$/, '');
  const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].map(([, selector]) => selector.trim());
  assert.ok(selectors.length > 40);
  for (const selector of selectors) {
    let rest = selector;
    for (let last = ''; rest !== last;) { last = rest; rest = rest.replace(/\([^()]*\)/g, ''); }
    assert.match(rest, /^(?:(?::where)+(?:>?(?::where)+)*(?:::before)?|\*,\*::before,\*::after|(?:::[\w-]+,?)+)$/, selector);
  }
  assert.doesNotMatch(css, /svg[^{]*\{[^}]*fill/, 'a fill rule would beat fill attributes');
});

function mcp(store, extra = {}) {
  const shown = [];
  const frames = new WidgetFrames(store, () => {});
  const kinds = { direct: null, orch: 'ws1' };
  let on = true;
  const widgets = createWidgetMcp({
    store, frames, enabled: () => on, shown: (sessionId, widget) => shown.push([sessionId, widget]),
    conversation: (sessionId, workstreamId) => sessionId in kinds && kinds[sessionId] === workstreamId, ...extra,
  });
  const mount = widgets.extend({
    prefix: 'x', toolPattern: /^_context$/, authenticate: () => null, isReadCall: () => false,
    dispatch: async (_caller, tool) => (tool === '_context' ? { tools: ['Base'], toolDefs: [] } : { base: tool }), failure: () => ({}),
  });
  return { widgets, mount, frames, shown, off: () => { on = false; }, call: (caller, tool, args = {}) => mount.dispatch(caller, tool, args, signal, {}) };
}

test('agent tools work on the caller\'s own conversation only', async (t) => {
  const { database } = await memoryProfile(t, 'aha-widgets-');
  const store = await WidgetStore.open(database, () => true);
  const m = mcp(store);
  const direct = { brainSessionId: 'direct' };
  const orch = { workstreamId: 'ws1', role: 'orchestrator', sessionId: 'orch', agentId: 'a', orchestratorAgentId: 'a' };
  assert.deepEqual((await m.call(direct, '_context')).tools, ['Base', ...WIDGET_TOOL_NAMES]);
  for (const tool of WIDGET_TOOL_NAMES) assert.ok(m.mount.toolPattern.test(tool));
  assert.equal(m.mount.toolPattern.test('WidgetMakeX'), false);
  assert.ok(m.mount.isReadCall('WidgetRead', {}));
  assert.ok(m.mount.durableClaim('WidgetMake', {}));

  for (const caller of [
    { ...orch, role: 'agent', agentId: 'b' }, { role: 'member', sessionId: 'direct' }, { workstreamId: 'ws2', role: 'orchestrator', sessionId: 'orch', agentId: 'a', orchestratorAgentId: 'a' }, { brainSessionId: 'gone' }, {},
  ]) {
    assert.deepEqual((await m.call(caller, '_context')).tools, ['Base']);
    assert.equal((await m.call(caller, 'WidgetMake', { name: 'n', html: '<p>' })).status, 'unavailable');
  }

  assert.match((await m.call(direct, 'WidgetRead', { what: 'guide' })).guide, /aha\.state/);
  const made = await m.call(direct, 'WidgetMake', { name: '图', html: '<p>one</p>' });
  assert.equal(made.status, 'ok');
  assert.equal(made.shown, false);
  assert.deepEqual(m.shown, [['direct', { id: made.widget, name: '图', version: 1 }]]);
  for (const [tool, args] of [['WidgetRead', {}], ['WidgetEdit', { html: 'x' }], ['WidgetState', { ops: '[]' }], ['WidgetRun', { code: 'x' }]]) {
    assert.match((await m.call(orch, tool, { widget: made.widget, ...args })).error, /no such widget/);
  }
  assert.deepEqual((await m.call(orch, 'WidgetRead')).widgets, []);
  assert.equal((await m.call(direct, 'WidgetEdit', { widget: made.widget })).status, 'invalid');
  assert.equal((await m.call(direct, 'WidgetEdit', { widget: made.widget, edits: [{ old: 'zzz', new: '' }] })).status, 'refused');
  assert.equal((await m.call(direct, 'WidgetState', { widget: made.widget, ops: '[["s",["k"],1]]' })).revision, 1);
  assert.deepEqual((await m.call(direct, 'WidgetRead', { widget: made.widget, what: 'state' })).value, { k: 1 });

  const { frame } = m.frames.open({ id: made.widget, place: 'inline', theme });
  m.frames.update(frame, { ready: true });
  await store.reportError(made.widget, 1, 'uncaught', 'click failed');
  assert.match(m.widgets.errorNote('direct'), new RegExp(`${made.widget} 第 1 版 1 条`));
  assert.equal(m.widgets.errorNote('direct'), null, 'told once');

  m.off();
  assert.deepEqual((await m.call(direct, '_context')).tools, ['Base']);
  assert.equal((await m.call(direct, 'WidgetRead')).status, 'unavailable');
});

test('an edit shown on screen returns the errors the new version hit', async (t) => {
  const { database } = await memoryProfile(t, 'aha-widgets-');
  const store = await WidgetStore.open(database, () => true);
  const m = mcp(store);
  store.onChange((change) => {
    if (change.kind !== 'record' || change.record.errors.length) return;
    const { frame, version } = m.frames.open({ id: change.record.id, place: 'inline', theme });
    m.frames.update(frame, { ready: true });
    void store.reportError(change.record.id, version, 'uncaught', `bad v${version}`);
  });
  const made = await m.call({ brainSessionId: 'direct' }, 'WidgetMake', { name: 'n', html: '<p>' });
  assert.equal(made.shown, true);
  assert.deepEqual(made.errors, [{ source: 'uncaught', text: 'bad v1' }]);
  assert.equal(m.widgets.errorNote('direct'), null);
});

test('the renderer takes only well-formed frame messages', async () => {
  const { widgetMessage, widgetSendText, widgetMention } = await source('../src/lib/widget-bridge.ts');
  const say = (message) => widgetMessage({ channel: 'aha-widget', ...message });
  assert.deepEqual(say({ kind: 'ready', extra: 1 }), { kind: 'ready' });
  for (const kind of ['send', 'fill', 'change']) {
    const payload = { kind, id: 'a', ...(kind === 'change' ? { ops: [1] } : { json: '{}' }) };
    assert.equal(say(payload), null);
    assert.equal(say({ ...payload, revision: -1 }), null);
    assert.deepEqual(say({ ...payload, revision: 2 }), { ...payload, revision: 2 });
  }
  assert.equal(widgetMessage({ kind: 'ready' }), null);
  for (const bad of [null, 'x', { kind: 'size', height: NaN }, { kind: 'size', height: -1 }, { kind: 'send', id: 'a', json: '{' }, { kind: 'send', id: 'a', json: JSON.stringify('x'.repeat(70_000)) }, { kind: 'change', id: 'a', ops: [] }, { kind: 'change', id: '', ops: [1] }, { kind: 'network', on: true }]) {
    assert.equal(bad && typeof bad === 'object' ? say(bad) : widgetMessage(bad), null);
  }
  assert.equal(say({ kind: 'error', source: 'evil', text: 'x'.repeat(9_000) }).text.length, 2_000);
  const text = widgetSendText({ name: '方案', version: 2 }, '"/clear"');
  assert.ok(text.startsWith('[组件「方案」第 2 版发来]'), 'a sent value never reads as a command');
  assert.match(widgetSendText({ name: 'n', version: 1 }, '{"a":1}'), /```json\n\{\n {2}"a": 1\n\}\n```$/);
  assert.equal(widgetMention({ id: 'w1', name: 'n' }), '组件「n」(widget:w1)');
});

test('a sent value reads as fields, before and after it was sent', async () => {
  const { parseWidgetSend, widgetSendText, widgetValueFields, withoutWidgetIds } = await source('../src/lib/widget-bridge.ts');
  for (const [name, json] of [['方案', '{"方案":"Redis","n":[1,2]}'], ['a」第 9 版发来]', '"第一行\\n第二行"'], ['n', '[1]']]) {
    const sent = parseWidgetSend(widgetSendText({ name, version: 3 }, json));
    assert.deepEqual({ ...sent, json: JSON.parse(sent.json) }, { name, version: 3, json: JSON.parse(json) });
  }
  for (const text of ['你好', '[组件「x」第 1 版发来]', '说明 [组件「x」第 1 版发来]\n\n1']) assert.equal(parseWidgetSend(text), null);
  assert.deepEqual(widgetValueFields('{"方案":"Redis","预算":300,"保留":true,"备注":"","标签":["a","b"]}'), [
    { name: '方案', text: 'Redis' }, { name: '预算', text: '300' }, { name: '保留', text: '是' }, { name: '备注', text: '空' }, { name: '标签', text: 'a、b' },
  ]);
  for (const json of ['"x"', '[1]', '{}', '{"a":{"b":1}}', '{"a":[[1]]}', '{" ":1}', JSON.stringify({ ['k'.repeat(41)]: 1 })]) assert.equal(widgetValueFields(json), null, json);
  assert.equal(withoutWidgetIds('组件「图」(widget:w0123456789ab) 怎么样 (widget:w0123456789ab)'), '组件「图」 怎么样 (widget:w0123456789ab)');
});

test('widget tools read as steps in the work log, without their HTML', async () => {
  const { classifyWorkItem, describeWorkItemLine } = await source('../src/lib/session-work-log-model.ts');
  const line = (tool, args, status = 'completed') => {
    const item = { kind: 'tool_call', id: '1', tool, server: 'aha', toolType: 'mcp', args: JSON.stringify(args), status };
    assert.equal(classifyWorkItem(item), 'widget');
    const { verb, target } = describeWorkItemLine(item);
    return [verb, target];
  };
  assert.deepEqual(line('WidgetMake', { name: '对比', html: '<p>' }), ['Made a widget', '对比']);
  assert.deepEqual(line('mcp__aha__WidgetEdit', { widget: 'w1', edits: [] }, 'running'), ['Editing the widget', '']);
  assert.deepEqual(line('WidgetRead', { what: 'guide' }), ['Read the widget guide', '']);
  assert.deepEqual(line('WidgetRun', { widget: 'w1', code: 'x' }, 'failed'), ['Tried to check the widget', '']);
});

test('a state that holds a frame\'s own change waits for that change\'s answer', async () => {
  const { StateFlight } = await source('../src/lib/widget-bridge.ts');
  const seen = [];
  const flight = new StateFlight((value) => seen.push(value.revision));
  flight.push({ revision: 1 });
  const first = flight.begin();
  const second = flight.begin();
  flight.push({ revision: 2 });
  assert.deepEqual(seen, [1]);
  flight.end(second);
  assert.deepEqual(seen, [1]);
  flight.end(first);
  assert.deepEqual(seen, [1, 2]);
});

test('/widget is a local command only where widgets are available', async () => {
  const { buildSlashCommandItems, isWidgetCommand, runsSlashCommandLocally } = await source('../src/lib/composer-slash-commands.ts');
  const labels = (canWidget) => buildSlashCommandItems({ canWidget, isAtPromptStart: true, skills: [] }).map((item) => item.label);
  assert.ok(labels(true).includes('/widget'));
  assert.ok(!labels(false).includes('/widget'));
  assert.ok(isWidgetCommand(' /widgets '));
  assert.ok(!isWidgetCommand('/widget 画个图'));
  assert.ok(runsSlashCommandLocally({ text: '/widget', holdsOnlyText: true, canWidget: true }));
});

test('widgets are on by default and only an explicit false is kept', () => {
  assert.equal(normalizeOrchestrationSettings({}).htmlWidgetsEnabled, undefined);
  assert.equal(normalizeOrchestrationSettings({ htmlWidgetsEnabled: false }).htmlWidgetsEnabled, false);
});

test('a timeline holds one card per widget and turn, by reference', () => {
  const timeline = new WorkerTimeline({ workerHandle: 'w' });
  const { key } = timeline.beginTurn({ dispatchId: 'turn-1', prompt: 'x' });
  const note = (version) => timeline.noticeOnTurn(key, { id: `widget:${key}:w1`, level: 'info', text: 't', widget: { id: 'w1', name: 'n', version } });
  assert.ok(note(1) && note(2));
  const items = timeline.snapshot().turns[0].items.filter((item) => item.kind === 'notice');
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].widget, { id: 'w1', name: 'n', version: 2 });
});
