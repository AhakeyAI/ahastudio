import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

async function loadRoom() {
  const output = await build({
    entryPoints: ['electron/artifact-host/room-host.ts'],
    platform: 'node',
    bundle: true,
    write: false,
    format: 'esm',
    define: { 'process.platform': '"darwin"', 'import.meta.url': JSON.stringify(pathToFileURL('electron/artifact-host/room-host.ts').href) },
    plugins: [
      {
        name: 'synthetic-speech',
        setup(b) {
          b.onResolve({ filter: /^node:child_process$/ }, () => ({ path: 'speaker', namespace: 'speaker' }));
          b.onLoad({ filter: /.*/, namespace: 'speaker' }, () => ({
            contents: "export function spawn(){globalThis.spoken++;return globalThis.fakeSpeaker()} export function execFile(){throw Error('unexpected process')}",
          }));
          b.onResolve({ filter: /room-voice\.js$/ }, () => ({ path: 'room-voice', namespace: 'fake' }));
          b.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({
            contents: 'export const openVoice=(...args)=>globalThis.mockVoice(...args)',
          }));
        },
      },
    ],
  });
  return import(
    'data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].contents).toString('base64')
  );
}

test('synthetic voice turns route to two roles, hide cancels recording, stale evidence and historical writes block', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'voice-')));
  t.after(() => {
    delete globalThis.mockVoice;
    return rm(root, { recursive: true, force: true });
  });
  globalThis.spoken = 0;
  t.after(() => delete globalThis.spoken);
  const { RoomHost, speechText } = await loadRoom();
  assert.equal(speechText('# 标题\n- **第一项**\n2. `代码` [链接](https://example.invalid)'), '标题 第一项 代码 链接');
  assert.equal(speechText('**' + '文'.repeat(400) + '**').length, 300);
  assert.equal(speechText('文件 user_id 和 account_id 请保留，2 * 3 * 4 = 24'), '文件 user_id 和 account_id 请保留，2 * 3 * 4 = 24');
  assert.equal(speechText('请检查 \x60foo_bar_baz\x60，**粗体** 和 \x60my_file_name.ts\x60。'), '请检查 foo_bar_baz，粗体 和 my_file_name.ts。');
  assert.equal(speechText('中文**“按钮文案”**中文 _强调_ __粗体__ ~~删除~~'), '中文“按钮文案”中文 强调 粗体 删除');
  assert.equal(speechText('\x60**代码**\x60\n~~~ts\n# title\nuser_id * 3 * 4\n~~~'), '**代码** # title user_id * 3 * 4');
  const writers = new Set(),
    events = [],
    states = [];
  let visible = true,
    hide,
    permission,
    packet,
    invalid = false,
    utterance = '@设计 检查';
  const dockUrl = pathToFileURL('electron/artifact-host/room/dock.html').href;
  const wc = Object.assign(new EventEmitter(), {
    getURL: () => dockUrl,
    mainFrame: {},
    ipc: new EventEmitter(),
    isDestroyed: () => false,
    send: (_, s) => states.push(s),
    session: {
      setPermissionRequestHandler() {},
      setPermissionCheckHandler(fn) {
        permission = fn;
      },
    },
  });
  const d = {
    workspaceRoot: root,
    artifactId: 'a',
    snapshotId: 'working',
    kind: 'markdown',
    capabilities: { snapshotSwitchable: true },
  };
  const host = {
    ownsRoom: () => true,
    descriptor: () => d,
    versions: async () => ({ snapshots: [] }),
    workspaceBinding: {
      switchVersion: async () => events.push('refresh'),
      snapshots: { matchesWorking: async () => !invalid },
    },
    layers: {
      registerFloatingOverlay: (_, spec) => {
        hide = spec.onHide;
        return {
          view: { webContents: wc, getVisible: () => visible },
          ready: Promise.resolve(),
          resize() {},
          dispose() {
            wc.emit('destroyed');
          },
        };
      },
    },
    evidenceService: { getActivePacket: () => packet, onSelectionChange: () => () => {} },
    validatePacket: async () => false,
  };
  const agents = {
    createReady: async (o) => ({
      id: 'instance',
      policy: o.policy,
      permission: { readOnly: o.policy === 'read-only' },
    }),
    send: async (id, o) => {
      events.push([o.policy, writers.has(id), o.network]);
      // Hiding invalidates the preview generation. Exercise that on the reader
      // and keep the writer visible for the working-version refresh assertion.
      if (o.policy === 'read-only') {
        visible = false;
        hide();
        visible = true;
      }
      return { status: 'accepted' };
    },
    sessionBusy: () => false,
    getTimeline: () => ({
      turns: [{ status: 'completed', items: [{ kind: 'message', role: 'assistant', text: 'ok' }] }],
    }),
    close: async () => {},
    interrupt: async () => {},
  };
  globalThis.mockVoice = (engine, credentials, partial) => {
    assert.equal(engine, 'local');
    return {
      start: async () => {},
      pushFloat32: () => partial(utterance),
      finish: async () => ({ text: utterance }),
      cancel: () => events.push('cancel'),
    };
  };
  const room = new RoomHost(
    agents,
    join(root, 'history'),
    () => assert.fail('cloud not selected'),
    writers,
    () => false,
  );
  await room.toggle(host, 'tab');
  const emit = (op, v) => wc.ipc.emit('room:action', { senderFrame: wc.mainFrame }, op, v);
  const wait = async (condition) => {
    for (let i = 0; i < 200; i++) {
      if (condition()) return;
      await delay(10);
    }
    assert.fail('room state did not settle');
  };
  const allowed = (overrides = {}) => permission(wc, 'media', 'file:///', {
    isMainFrame: true, requestingUrl: dockUrl, mediaType: 'audio', ...overrides,
  });
  assert.equal(allowed(), false);
  emit('engine', 'local');
  await wait(() => states.some((s) => s.dock?.enabled));
  emit('speak', true);
  let previous;
  for (const [i, text] of ['请设计检查版式', '＠主助手 修改'].entries()) {
    if (i === 1) emit('speak', false);
    utterance = text;
    states.length = 0;
    emit('start');
    await wait(() => states.some((s) => s.audio === 'start'));
    assert.equal(allowed(), true);
    assert.equal(allowed({ mediaType: 'video' }), false);
    assert.equal(allowed({ isMainFrame: false }), false);
    assert.equal(allowed({ requestingUrl: 'file:///other.html' }), false);
    const { captureId } = states.find((s) => s.audio === 'start');
    assert.ok(captureId && captureId !== previous);
    if (previous) {
      emit('micError', { captureId: previous, code: 'busy' });
      emit('cancel', { captureId: previous });
      assert.equal(allowed(), true);
    }
    previous = captureId;
    emit('pcm', { captureId, bytes: new Uint8Array(64) });
    await wait(() => states.some((s) => s.dock?.transcript === text));
    emit('release');
    emit('finish', { captureId });
    await wait(() => states.some((s) => s.rows?.length === (i + 1) * 2 && !s.dock.busy));
    assert.equal(allowed(), false);
  }
  assert.deepEqual(events, [
    'cancel',
    ['read-only', false, false],
    'cancel',
    ['workspace-write', true, true],
    'refresh',
  ]);
  assert.equal(globalThis.spoken, 0);
  assert.equal(writers.size, 0);
  states.length = 0;
  emit('start');
  await wait(allowed);
  visible = false;
  hide();
  assert.equal(allowed(), false);
  assert.equal(states.filter((s) => s.dock).at(-1).dock.recording, false);
  visible = true;
  emit('ask', '＠不存在 处理');
  await wait(() => states.some((s) => s.reply?.error?.includes('点名')));
  emit('ask', '停止');
  await delay(50);
  invalid = true;
  d.snapshotId = 'history';
  emit('ask', '@主助手 操作');
  await wait(() => states.some((s) => s.reply?.error?.includes('历史版本只读')));
  packet = { token: 'stale' };
  emit('ask', '@设计 检查');
  await wait(() => states.some((s) => s.reply?.error?.includes('选区已失效')));
  assert.equal(events.filter(Array.isArray).length, 2);
  packet = undefined;
  invalid = false;
  d.snapshotId = 'working';
  emit('ask', '@设计 检查');
  await wait(() => events.filter(Array.isArray).length === 3);
  await wait(() => states.at(-1)?.dock?.busy === false);
  assert.equal(globalThis.spoken, 0);
  if (process.platform === 'darwin') {
    t.after(() => delete globalThis.fakeSpeaker);
    const spoken = [];
    let proc;
    globalThis.fakeSpeaker = () => {
      if (globalThis.spoken === 1) throw Error('synthetic launch failure');
      proc = Object.assign(new EventEmitter(), {
        stdin: Object.assign(new EventEmitter(), { end: (v) => spoken.push(v) }), kill() {},
      });
      return proc;
    };
    agents.send = async () => ({ status: 'accepted' });
    agents.getTimeline = () => ({ turns: [{ status: 'completed', items: [
      { kind: 'message', role: 'assistant', text: '# 标题\n- **重要**' },
    ] }] });
    await room.action('tab', 'speak', true);
    for (let i = 1; i <= 4; i++) {
      await room.action('tab', 'ask', '@设计 开始播报');
      if (i === 2) proc.emit('error', Error('speaker unavailable'));
      if (i >= 3) proc.emit('close', i === 3 ? 1 : 0);
      const last = states.filter((s) => s.dock).at(-1);
      assert.equal(last.speak, true);
      assert.equal(last.reply.speaking, false);
      assert.equal(last.rows.at(-1).text, '# 标题\n- **重要**');
      if (i < 4) assert.match(last.reply.error, /本次系统播报失败/);
      else assert.equal(last.reply.error, '');
    }
    assert.deepEqual(spoken, ['标题 重要', '标题 重要', '标题 重要']);
    const { RoomHistory } = await import('../dist-electron/artifact-host/room-turn.js');
    assert.equal((await new RoomHistory(join(root, 'history'), root).metadata()).speak, true);
  }
  // Resolve the previous recognizer while a new capture is live, then deliver the
  // same completion twice. A local dictation session may only create one draft.
  const old = Promise.withResolvers();
  let next = old.promise;
  room.windowsModel = { check: async () => true, status: () => ({ phase: 'ready' }) };
  globalThis.mockVoice = () => ({
    start: async () => {}, pushFloat32() {}, finish: () => next, cancel() {},
  });
  agents.send = async () => { events.push('unexpected voice send'); return { status: 'accepted' }; };
  const record = async () => {
    await room.action('tab', 'fold');
    const before = states.length;
    await room.action('tab', 'start');
    const { captureId } = states.slice(before).find(s => s.audio === 'start');
    await room.action('tab', 'release');
    return { captureId };
  };
  const packet1 = await record();
  const late = room.action('tab', 'finish', packet1);
  await room.action('tab', 'cancel');
  const packet2 = await record();
  old.resolve({ text: '此段已取消' });
  await late;
  assert.equal(states.filter(s => s.dictation).length, 0);
  next = Promise.resolve({ text: '需要确认的文字' });
  await Promise.all([room.action('tab', 'finish', packet2), room.action('tab', 'finish', packet2)]);
  assert.deepEqual(states.flatMap(s => s.dictation ?? []), [{ turn: packet2.captureId, text: '需要确认的文字' }]);
  assert.equal(events.includes('unexpected voice send'), false);
  await room.closeAll();
});
