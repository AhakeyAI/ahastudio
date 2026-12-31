import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { cleanText, reactHint, ElementPicker } from '../dist-electron/browser/element-picker.js';
import {
  MarkupDeliveries,
  webImages,
  webReferenceText,
  recoverMarkup,
  verifyQueuedMarkup,
} from '../dist-electron/browser/markup.js';
import { workspaceStateSetSchema } from '../dist-electron/ipc/shell-pty.js';

async function load(module) {
  const src = readFileSync(new URL('../src/lib/' + module + '.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  return import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
}
const { bindBrowserSource, browserSourceStatus, browserFeedbackTargets } = await load('browser-source');
const { toggleSelectedPayload, elementSummary } = await load('browser-selection');

test('P3B source belongs to the original agent and task, never to a reused port or new assignment', () => {
  const task = { id: 'TASK-9', workstreamId: 'w1', assigneeAgentId: 'a' };
  const actor = {
    id: 'a',
    handle: 'designer',
    taskId: 'TASK-9',
    workstreamId: 'w1',
    worktreePath: '/feature-a',
    branch: 'feature-a',
  };
  const space = {
    tasks: [task],
    agents: [actor],
    workstreams: [{ id: 'w1', title: 'One', status: 'active' }],
    orchestratorSessionId: 'leader',
  };
  const ctx = {
    scope: 'ws:w1',
    cwd: '/project',
    space: () => space,
    agent: { kind: 'workstream-agent', agentId: 'a' },
  };
  const tab = { id: randomUUID(), origin: 'http://localhost:3000', ...bindBrowserSource(ctx) };
  assert.equal(tab.cwd, '/feature-a');
  assert.equal(tab.binding.targetKey, 'session:leader');
  assert.match(tab.source, /TASK-9.*@designer/);
  const leader = { kind: 'session', role: 'orchestrator', key: 'session:leader', workstreamId: 'w1' };
  assert.deepEqual(
    browserFeedbackTargets(tab, [
      { ...leader, workstreamId: 'w2' },
      { ...leader, role: 'member' },
      leader,
      { kind: 'pty' },
    ]),
    [leader],
  );
  const browser = { width: 540, expanded: false, engine: 'off', tabs: [tab] };
  const layout = workspaceStateSetSchema.parse({ version: 1, activeWindowId: null, windows: [], browser });
  assert.deepEqual(layout.browser, browser);
  assert.equal(browserSourceStatus(tab, ctx), 'valid');
  assert.equal(browserSourceStatus(tab, { ...ctx, space: () => null }), 'pending');
  task.deletedAt = 'now';
  assert.equal(browserSourceStatus(tab, ctx), 'expired');
  task.deletedAt = null;
  task.assigneeAgentId = null;
  assert.equal(browserSourceStatus(tab, ctx), 'expired');
  task.assigneeAgentId = 'b';
  assert.equal(browserSourceStatus(tab, ctx), 'expired');
  task.assigneeAgentId = 'a';
  actor.worktreePath = '/feature-b';
  assert.equal(browserSourceStatus(tab, ctx), 'expired');
  assert.equal(tab.cwd, '/feature-a');
});
test('P3B retired Swarm members cannot silently fall back to a different target', () => {
  const member = { id: 'm', name: 'helper', worktreePath: '/sandbox' };
  const ctx = {
    scope: 'project:/project',
    cwd: '/project',
    agent: { kind: 'swarm-member', swarmId: 's', memberId: 'm' },
    swarm: () => ({ session: { coordinatorSessionId: 'lead' }, members: [member] }),
  };
  const tab = bindBrowserSource(ctx);
  assert.equal(browserSourceStatus(tab, ctx), 'valid');
  assert.deepEqual(browserFeedbackTargets(tab, [{ kind: 'session', key: 'session:other' }]), []);
  member.killedAt = 'now';
  assert.equal(browserSourceStatus(tab, ctx), 'expired');
});
test('P3B repeated click toggles a selection and limits preserve earlier notes', () => {
  const item = { source: 'https://example.org', selector: 'a#next', dataUrl: 'data' };
  const one = toggleSelectedPayload([], item, '1').items;
  assert.deepEqual(toggleSelectedPayload(one, item, '2').items, []);
  one[0].note = 'note';
  const six = Array.from({ length: 6 }, (_, i) => ({ ...one[0], selector: 'button#b' + i }));
  assert.deepEqual(toggleSelectedPayload(six, item, '7').items, six);
  assert.equal(toggleSelectedPayload(six, six[2], '8').items.length, 5);
  const summary = elementSummary(
    {
      ...item,
      tag: 'a',
      role: 'link',
      rect: { x: 4, y: 1, width: 48, height: 22 },
      viewport: { width: 400, height: 800 },
      styles: { color: 'red' },
      html: 'private',
      value: 'private',
    },
    ['one error'],
  );
  assert.doesNotMatch(summary, /private/);
  assert.match(summary, /a#next.*400 × 800.*48 × 22.*color=red.*one error/s);
});
test('P3C private paths, URL parameters, credentials and foreign debug metadata are filtered', () => {
  for (const value of [
    'Bearer my-value',
    'password=never',
    'user@example.org',
    'api_key=my-key',
    'Cookie: test',
    'set-cookie sid=private',
    'token=test',
    '授权密码:123',
  ]) {
    assert.equal(cleanText(value), '[已过滤]');
  }
  assert.doesNotMatch(cleanText('Failed https://example.org/path?q=private C:/Users/private/x'), /private/);
  assert.deepEqual(
    reactHint({ sourceFile: '/Users/private/app/src/Button.tsx:17:8', reactComponents: '<Toolbar> <Button>' }),
    { components: '<Toolbar> <Button>', source: 'app/src/Button.tsx:17:8' },
  );
  assert.equal(reactHint({ sourceFile: 'file:///etc/passwd', reactComponents: '<script>' }), undefined);
  assert.equal(reactHint({ sourceFile: null, reactComponents: '<Button>', extra: 'raw' }), undefined);
});
function mockPicker(dev = true) {
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: { frameToken: 'doc' },
    id: 1,
    isDestroyed: () => false,
    isCrashed: () => false,
    isLoadingMainFrame: () => false,
    focus() {},
    getURL: () => 'https://example.org/',
    executeJavaScriptInIsolatedWorld: async () => true,
  });
  const events = [];
  const picker = new ElementPicker({ wc, attached: true, cssScale: 1 }, dev, (x) => events.push(structuredClone(x)));
  return { wc, picker, events };
}
test('P3C logging is local opt-in, main-frame errors only, bounded and cleared on navigation', () => {
  const { wc, picker, events } = mockPicker();
  const log = (message, frame = wc.mainFrame, level = 'error') =>
    wc.emit('console-message', { message, frame, level });
  log('before');
  assert.equal(events.length, 0);
  picker.console('listen');
  picker.console('listen');
  assert.equal(wc.listenerCount('console-message'), 1);
  log('ignored', {});
  log('ignored', wc.mainFrame, 'info');
  log('Authorization: Bearer value');
  for (let n = 0; n < 20; n++) log('error ' + n + '\nmore');
  assert.deepEqual(
    events.at(-1).errors,
    Array.from({ length: 12 }, (_, i) => 'error ' + i),
  );
  picker.console('clear-errors');
  assert.deepEqual(events.at(-1).errors, []);
  wc.emit('did-start-navigation', { isMainFrame: true });
  assert.equal(wc.listenerCount('console-message'), 0);
  assert.equal(events.at(-1).kind, 'reset');
  assert.throws(() => mockPicker(false).picker.console('listen'), /仅本地/);
});
test('P3A cancellation is request-bound and navigation discards pending element reads', async () => {
  const { wc, picker, events } = mockPicker(false);
  await picker.start('new');
  await picker.stop(undefined, 'old');
  assert.equal(picker.picking, true);
  let resolve;
  const pending = new Promise((done) => {
    resolve = done;
  });
  wc.executeJavaScriptInIsolatedWorld = async (_, scripts) => (scripts[0].code.includes('.take(') ? pending : true);
  let blocked = false;
  wc.emit(
    'before-mouse-event',
    { preventDefault: () => (blocked = true) },
    { type: 'mouseDown', button: 'left', x: 1, y: 2 },
  );
  assert.ok(blocked);
  assert.equal(events.at(-1).kind, 'busy');
  wc.emit('did-start-navigation', { isMainFrame: true });
  resolve({});
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(
    events.map((e) => e.kind),
    ['busy', 'stop', 'reset'],
  );
  assert.equal(picker.picking, false);
});
test('P3B mixed screenshot and text references retain order on restart and unqueue, without dummy files', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-grab-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const sessionId = 'agent-session-' + randomUUID(),
    dir = join(root, sessionId);
  const png =
    'data:image/png;base64,' + readFileSync(new URL('../public/icon-96.png', import.meta.url)).toString('base64');
  const images = ['/compact $untrusted @private', 'button', 'text'].map((summary, i) => ({
    id: randomUUID(),
    sessionId,
    source: 'https://example.org',
    capturedAt: 10,
    summary,
    dataUrl: i === 1 ? png : '',
  }));
  const store = new MarkupDeliveries();
  let saved;
  await store.submit(sessionId, dir, webImages.parse(images), async (items, refs) => {
    assert.equal(items.length, 1);
    saved = refs;
    return { ok: true, queued: true };
  });
  assert.equal(existsSync(join(dir, 'web-' + images[0].id + '.png')), false);
  assert.doesNotMatch(webReferenceText(saved), /data:image|base64/);
  const [q] = recoverMarkup(sessionId, root, { id: 'q_012345abcdef', text: 'note', queuedAt: 3, markupRefs: saved });
  assert.equal(q.attachments.length, 1);
  verifyQueuedMarkup(sessionId, q.attachments, q.markupRefs);
  const next = new MarkupDeliveries();
  next.remember(q.markupRefs);
  assert.throws(() => next.prepareTake(sessionId, dir, q.attachments, false, 1, q.markupRefs), /空间不足/);
  const payload = next.prepareTake(sessionId, dir, q.attachments, false, undefined, q.markupRefs)();
  assert.deepEqual(
    payload.webImages.map((i) => i.summary),
    images.map((i) => i.summary),
  );
  assert.deepEqual(
    payload.webImages.map((i) => i.dataUrl),
    images.map((i) => i.dataUrl),
  );
  assert.equal(existsSync(q.attachments[0].path), false);
});
