import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, stat, readFile, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readMaterials } from '../dist-electron/artifact-host/room-materials.js';
import { RoomHistory, roomTurn } from '../dist-electron/artifact-host/room-turn.js';
const png = { name: 'data.png', bytes: Buffer.from('89504e470d0a1a0a', 'hex') };
const noteText = '讨论 验证码 密码 token=FAKE_TEXT';
const note = { name: 'token.md', bytes: Buffer.from(noteText) };
test('room materials reject path, oversized, disguised and malformed inputs', () => {
  assert.equal(readMaterials([png, note])[1].text, noteText);
  for (const items of [
    Array(5).fill(note),
    [{ ...png, bytes: Buffer.alloc(5242881) }],
    [{ ...note, bytes: Buffer.alloc(32768, 65) }, note],
    [{ ...note, name: 'a.png' }],
    [{ ...note, name: '../abc.md' }],
    [{ ...note, bytes: Buffer.of(255) }],
    [{ ...note, bytes: Buffer.of(0) }],
    [{ ...note, name: '' }],
  ])
    assert.throws(() => readMaterials(items));
});
for (const result of ['ok', 'error', 'stop'])
  test('temporary room files removed ' + result, async () => {
    let path;
    const c = new AbortController();
    const agents = {
      createReady: async (o) => ({ id: 'test', permission: { readOnly: true }, policy: o.policy }),
      send: async (id, o) => {
        path = o.attachments[0].path;
        assert.ok(o.text.includes(noteText));
        if (result === 'error') throw Error('failed');
        if (result === 'stop') c.abort();
        return { status: 'accepted' };
      },
      interrupt: async () => {},
      sessionBusy: () => false,
      close: async () => {
        assert.equal((await stat(path)).mode & 511, 384);
      },
      getTimeline: () => ({
        turns: [{ status: 'completed', items: [{ kind: 'message', role: 'assistant', text: 'ok' }] }],
      }),
    };
    const task = roomTurn(
      agents,
      '/',
      'design',
      [{ name: '我', text: 'test' }],
      async () => {},
      c.signal,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { materials: readMaterials([png, note]) },
    );
    if (result === 'ok') assert.equal(await task, 'ok');
    else await assert.rejects(task);
    assert.ok(path);
    await assert.rejects(stat(path), { code: 'ENOENT' });
  });
test('room metadata atomically persists separately from legacy history', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'room-meta-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const h = new RoomHistory(root, 'room');
  const m = await h.metadata();
  Object.assign(m, {
    guests: [{ name: '小满', role: '验证' }],
    engine: 'cloud',
    speak: true,
    approval: 'confirm',
  });
  await h.persist(m);
  await h.save([{ name: '我', text: 'hi', files: [{ name: png.name, ext: 'png' }] }]);
  const fresh = new RoomHistory(root, 'room');
  assert.deepEqual(await fresh.metadata(), m);
  assert.equal((await fresh.load()).length, 1);
  for (const file of await readdir(root)) {
    assert.equal((await stat(join(root, file))).mode & 511, 384);
    assert.ok(!(await readFile(join(root, file), 'utf8')).includes('bytes'));
  }
});

import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { RoomHost } from '../dist-electron/artifact-host/room-host.js';
import { RoomThreadPool } from '../dist-electron/artifact-host/room-thread-pool.js';

async function fixture(t, environment) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'room-team-')));
  const history = join(root, 'private');
  const d = {
    kind: 'markdown',
    artifactId: 'a',
    entry: 'a.md',
    workspaceRoot: root,
    snapshotId: 'working',
    capabilities: { snapshotSwitchable: true },
  };
  const f = {
    state: null,
    opened: [],
    sent: [],
    closed: [],
    interrupts: [],
    steers: [],
    busy: new Set(),
    writer: new Set(),
    confirmed: true,
    creds: 0,
  };
  const agents = {
    createReady: async (o) => {
      const id = 's' + f.opened.length;
      f.opened.push({ ...o, id });
      return {
        id,
        policy: o.policy,
        providerSessionId: o.roomThread || 'thread-' + id,
        permission: { readOnly: o.policy === 'read-only' },
      };
    },
    close: async (id, o) => {
      assert.equal(o.requireExit, true);
      f.closed.push(id);
      f.busy.delete(id);
    },
    interrupt: async (id) => f.interrupts.push(id),
    roomReady: (id) => !f.busy.has(id) && !f.closed.includes(id),
    sessionBusy: (id) => f.busy.has(id),
    send: async (id, o) => {
      f.sent.push({ ...o, id });
      if (f.hold) f.busy.add(id);
      return { status: 'accepted' };
    },
    steer: async (...a) => f.steers.push(a),
    getTimeline: (id) => ({
      turns: [
        {
          turnId: 'turn-' + id,
          status: 'completed',
          usage: { inputTokens: 200, cachedInputTokens: 80, outputTokens: 32 },
          items: [{ kind: 'message', role: 'assistant', text: f.answer || 'ok' }],
        },
      ],
    }),
  };
  const host = {
    ownsRoom: () => true,
    detachedCwd: () => f.detached,
    isHistorical: () => !!f.historical,
    descriptor: () => d,
    versions: async () => ({ snapshots: [] }),
    roomProbe: async () => {},
    workspaceBinding: { switchVersion: async () => {}, snapshots: { matchesWorking: async () => true } },
    evidenceService: { getActivePacket: () => f.packet, onSelectionChange: () => () => {} },
    validatePacket: async () => true,
    layers: {
      registerFloatingOverlay: (_, spec) => {
        const wc = Object.assign(new EventEmitter(), {
          mainFrame: {},
          session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} },
          ipc: new EventEmitter(),
          isDestroyed: () => false,
          send: (_, s) => {
            if (s.rows) f.state = structuredClone(s);
          },
        });
        return {
          view: { webContents: wc, getVisible: () => true },
          dispose() {
            wc.emit('destroyed');
          },
          resize() {},
          ready: Promise.resolve(),
        };
      },
    },
  };
  const room = new RoomHost(
    agents,
    history,
    () => {
      f.creds++;
      return null;
    },
    f.writer,
    () => false,
    async () => true,
    undefined,
    undefined,
    async (...details) => {
      f.confirmation = details;
      f.drift?.();
      return f.confirmed;
    },
    environment,
  );
  f.open = () => room.toggle(host, 'a', true);
  f.close = () => room.closeAll();
  f.act = (op, value) => room.action('a', op, value);
  f.ask = (text) => f.act('ask', { text });
  f.until = async (fn) => {
    for (let i = 0; i < 160; i++) {
      if (fn()) return;
      await delay(15);
    }
    assert.fail('timeout ' + JSON.stringify(f.state));
  };
  await f.open();
  t.after(async () => {
    await f.close();
    await rm(root, { recursive: true, force: true });
  });
  return Object.assign(f, { agents, room, host, d });
}
test('one prompt starts three independent jobs, only main writes, stop and queue are addressed', async (t) => {
  const f = await fixture(t);
  f.hold = true;
  const group = f.ask('@阿澈 看配色，@小屿 查边界，@林夏 检查项目').catch((e) => e);
  await f.until(() => f.sent.length === 3);
  assert.equal(f.state.rows.filter((x) => x.name === '我').length, 1);
  assert.equal(f.writer.size, 1);
  for (const s of f.sent) {
    assert.equal(s.network, f.writer.has(s.id));
    assert.equal(s.policy, s.network ? 'workspace-write' : 'read-only');
  }
  await assert.rejects(f.ask('@林夏 再次写入'), /成员正在/);
  const dest = (id) => ({ member: id, job: f.state.rows.find((x) => x.member === id).job.id });
  await f.act('steer', { ...dest('dev'), text: '补充边界' });
  assert.equal(f.steers.length, 1);
  await f.act('queue', { ...dest('dev'), text: '再检查' });
  await f.act('stop', dest('design'));
  assert.equal(f.interrupts.length, 1);
  f.hold = false;
  f.busy.clear();
  await group;
  await f.until(() => f.sent.length === 4 && !f.state.dock.busy);
  assert.match(f.sent.at(-1).text, /再检查$/);
  await f.act('resume', { ...dest('design'), member: 'dev' });
  assert.match(f.state.rows.at(-1).job.source, /阿澈/);
  const before = f.sent.length;
  await f.ask('@阿澈 TASK-1 检查，@小屿 检查 TASK-2 和 TASK-3');
  assert.equal(f.sent.length, before + 2);
  assert.equal('canTicket' in f.state, false);
  assert.ok(f.state.rows.every((row) => !('ticket' in row)));
  assert.equal(f.writer.size, 0);
  await f.close();
  assert.equal(f.opened.length, f.closed.length);
});
test('read-only reuse, restart, version, association, guests and discussion deletion', async (t) => {
  const f = await fixture(t);
  await f.ask('@小屿 边界');
  await f.ask('@小屿 继续');
  assert.equal(f.opened.length, 1);
  assert.match(f.state.usage, /400/);
  for (const name of ['小满', '小立', '小周']) await f.act('invite', { name, role: '只读' });
  await assert.rejects(f.act('invite', { name: '小五', role: '只读' }));
  await f.close();
  await f.open();
  assert.equal(f.state.reply.members.length, 6);
  await f.ask('@小屿 再看');
  assert.equal(f.opened.at(-1).roomThread, 'thread-s0');
  await f.act('associate', false);
  await f.ask('@小屿 核对');
  assert.equal(f.opened.at(-1).roomThread, undefined);
  await f.act('version', 'latest');
  assert.equal(f.closed.length, 3);
  f.hold = true;
  const task = f.ask('@阿澈 检查').catch((e) => e);
  await f.until(() => f.busy.size === 1);
  await f.act('delete');
  await task;
  assert.equal(f.opened.length, f.closed.length);
  assert.equal(f.state.rows.length, 0);
  await f.close();
  await f.open();
  assert.equal(f.state.rows.length, 0);
  assert.equal(f.state.associate, false);
});
test('confirmation cancellation and drift prevent model delivery, no implicit cloud lookup', async (t) => {
  const f = await fixture(t);
  await f.act('approval', 'confirm');
  f.confirmed = false;
  await assert.rejects(f.act('ask', { text: '@小屿 看边界', files: [note] }), /取消/);
  assert.match(f.confirmation.join(' '), /小屿.*token\.md/s);
  f.confirmed = true;
  f.drift = () => {
    f.packet = { token: 'new' };
  };
  await assert.rejects(f.ask('检查布局'), /现场已变化/);
  assert.equal(f.sent.length, 0);
  assert.equal(f.creds, 0);
});
test('delegate validates the roster and review runs once offline then closes', async (t) => {
  const f = await fixture(t);
  f.answer = JSON.stringify({
    answer: '建议',
    assignments: [
      { member: 'dev', question: '边界' },
      { member: 'design', question: '颜色' },
    ],
  });
  await f.ask('安排分工');
  assert.equal(f.sent.length, 1);
  const job = f.state.rows.at(-1).job.id;
  f.answer = 'ok';
  await f.act('delegate', { job });
  assert.equal(f.sent.length, 3);
  f.packet = {
    token: 'p',
    artifact: { kind: 'markdown' },
    label: 'line',
    selection: { type: 'line' },
    snapshotId: 'working',
    excerpts: [],
  };
  await f.act('review', { job });
  assert.equal(f.sent.at(-1).network, false);
  assert.ok(f.closed.includes(f.sent.at(-1).id));
  assert.equal(f.state.rows.find((x) => x.id === job).job.review, 'ok');
});
test('compaction, summary rollover and idle expiry', async () => {
  const closed = [],
    threads = {};
  let ratio = 0.8,
    compacts = 0;
  const pool = new RoomThreadPool(
    {
      roomReady: () => true,
      sessionBusy: () => false,
      maintenanceState: () => ({ supportsCompact: true, contextUsage: { ratio } }),
      compactSession: async () => {
        compacts++;
        ratio = 0.87;
        return { status: 'accepted' };
      },
      close: async (id) => closed.push(id),
    },
    threads,
    30,
  );
  const session = { id: 'a', providerSessionId: 'p', permission: { readOnly: true } };
  assert.equal(
    await pool.lease('dev', 'v').finish(session, {}, 'summary', new AbortController().signal),
    false,
  );
  assert.equal(compacts, 1);
  assert.equal(threads.dev.summary, 'summary');
  assert.equal(threads.dev.id, '');
  ratio = 0.1;
  for (const id of ['a', 'b', 'c'])
    await pool.lease(id, 'v').finish({ ...session, id }, {}, 'ok', new AbortController().signal);
  assert.deepEqual(closed, ['a']);
  await delay(70);
  await pool.drain();
  assert.deepEqual(closed, ['a', 'b', 'c']);
});
test('Windows refuses local recognition and playback without querying the cloud', async (t) => {
  const f = await fixture(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    await assert.rejects(f.act('engine', 'local'), /Windows/);
    await f.act('speak', true);
    assert.match(f.state.reply.error, /Windows/);
    assert.equal(f.state.engine, 'text');
    assert.equal(f.state.speak, false);
    assert.equal(f.creds, 0);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});
test('voice engine and speech persist on macOS and closing a room does not fetch cloud secrets', async (t) => {
  if (process.platform !== 'darwin') return t.skip('macOS');
  const f = await fixture(t);
  await f.act('engine', 'local');
  await f.act('speak', true);
  await f.close();
  await f.open();
  assert.equal(f.state.engine, 'local');
  assert.equal(f.state.speak, true);
  assert.equal(f.creds, 0);
});

test('close, switching projects and reopen invalidate late startup and dispatch', async (t) => {
  const f = await fixture(t);
  await f.close();
  const original = f.host.versions;
  for (const cause of ['close', 'activation', 'instance', 'reopen']) {
    const gate = Promise.withResolvers(),
      started = Promise.withResolvers();
    f.host.versions = async () => {
      started.resolve();
      await gate.promise;
      return original();
    };
    const opening = f.open();
    await started.promise;
    f.host.versions = original;
    if (cause === 'activation') f.room.activation = () => 17;
    else if (cause === 'instance') f.host.descriptor = () => ({ ...f.d });
    else await f.close();
    if (cause === 'reopen') await f.open();
    gate.resolve();
    await opening;
    if (cause === 'reopen') {
      await f.ask('@小屿 正常');
      assert.equal(f.sent.length, 1);
    } else {
      assert.equal(f.room.projectOpen, false);
      await assert.rejects(f.ask('@小屿 迟到'));
      assert.equal(f.sent.length, 0);
    }
    f.host.descriptor = () => f.d;
    await f.close();
  }
});
test('late old connection cannot dispatch into a reopened room', async (t) => {
  const f = await fixture(t),
    gate = Promise.withResolvers(),
    create = f.agents.createReady;
  f.agents.createReady = async (o) => {
    const session = await create(o);
    await gate.promise;
    return session;
  };
  const old = f.ask('@小屿 检查');
  await f.until(() => f.opened.length === 1);
  const close = f.close(),
    reopen = f.open();
  gate.resolve();
  await Promise.allSettled([old]);
  await close;
  await reopen;
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.closed, ['s0']);
  await f.ask('@小屿 重新检查');
  assert.equal(f.sent.length, 1);
});
for (const what of ['delete', 'close', 'active'])
  test('unconfirmed ' + what + ' retains handle and retries once', async (t) => {
    const f = await fixture(t),
      close = f.agents.close;
    f.hold = what === 'active';
    const request = f.ask('@小屿 检查').catch(() => {});
    if (f.hold) await f.until(() => f.busy.size);
    else await request;
    let exited = false,
      calls = 0;
    f.agents.close = async (...args) => {
      calls++;
      if (!exited) throw Error('OS exit unconfirmed');
      return close(...args);
    };
    const stop = () => (what === 'delete' ? f.act('delete') : f.close());
    await assert.rejects(stop(), /退出未确认/);
    assert.equal(calls, 1);
    assert.ok(f.state.rows.length);
    if (what !== 'delete') await assert.rejects(f.open(), /退出未确认/);
    exited = true;
    if (what === 'delete') await stop();
    else await Promise.all([stop(), stop()]);
    await request;
    assert.deepEqual(f.closed, ['s0']);
    if (what === 'delete') assert.equal(f.state.rows.length, 0);
  });
test('writer below threshold resumes and at 78 percent hands off ordinary text and context without maintenance', async (t) => {
  const f = await fixture(t);
  let ratio = 0.77;
  f.agents.maintenanceState = () => ({ contextUsage: { ratio }, supportsCompact: true });
  f.agents.compactSession = () => assert.fail('writer maintenance reconnect');
  await f.ask('@林夏 核查首页');
  ratio = 0.78;
  await f.ask('@林夏 保留布局');
  assert.equal(f.opened[1].roomThread, 'thread-s0');
  await f.ask('@林夏 继续');
  assert.equal(f.opened[2].roomThread, undefined);
  assert.match(f.sent[2].text, /previousSummary[^}]*保留布局/);
  assert.equal(f.closed.length, 3);
  const threads = {},
    pool = new RoomThreadPool(f.agents, threads);
  await pool
    .lease('main', 'v')
    .finish(
      { id: 'x', providerSessionId: 'p', permission: { readOnly: false } },
      null,
      '进度',
      new AbortController().signal,
      ['TASK-42', '首页'],
    );
  assert.match(threads.main.summary, /TASK-42.*首页.*进度/s);
});
test('stop, queue and steer reject old job IDs even when a new job runs for the same member', async (t) => {
  const f = await fixture(t);
  await f.ask('@阿澈 首轮');
  const old = { member: 'design', job: f.state.rows.at(-1).job.id, text: '核对' };
  f.hold = true;
  const next = f.ask('@阿澈 第二轮');
  await f.until(() => f.sent.length === 2);
  for (const op of ['stop', 'queue', 'steer']) await assert.rejects(f.act(op, old));
  assert.equal(f.interrupts.length + f.steers.length, 0);
  f.busy.clear();
  await next;
  assert.equal(f.sent.length, 2);
});
test('only native source crops can keep the picture pane during selection', async () => {
  const { build } = await import('esbuild');
  const bundle = await build({
    entryPoints: ['src/components/artifacts/room-model.ts'],
    bundle: true,
    format: 'esm',
    write: false,
  });
  const { hideRoomAside } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
  );
  for (const kind of [
    'web-static',
    'web-local-server',
    'code-diff',
    'markdown',
    'image',
    'office-pdf',
    'office-word',
    'office-ppt',
    'office-excel',
    'terminal-cli',
    'native-window',
    'mobile-simulator',
  ]) {
    for (const side of ['chat', '文件', '快照', '历史', '画面', '']) {
      assert.equal(
        hideRoomAside(kind, side, true),
        !(side === '画面' && ['native-window', 'mobile-simulator'].includes(kind)),
        kind + side,
      );
      assert.equal(hideRoomAside(kind, side, false), !side);
    }
  }
});

for (const cliId of ['claude', 'pi'])
  test(
    'R2 ' + cliId + ' room config persists, only main writes and active turns lock the picker',
    async (t) => {
      const f = await fixture(t, () => ({ installed: ['codex', 'claude', 'pi', 'opencode'] }));
      const config = { mode: 'custom', cliId, model: 'fixture/test', effort: 'high' };
      await f.act('model', config);
      await f.close();
      await f.open();
      assert.equal(f.state.model.provider, cliId);
      assert.equal(f.state.model.supportsSteer, true);
      f.hold = true;
      const jobs = f.ask('@林夏 主项目，@阿澈 看配色');
      await f.until(() => f.sent.length === 2);
      assert.equal(f.writer.size, 1);
      for (const o of f.opened) {
        assert.equal(o.provider, cliId);
        assert.equal(o.model, config.model);
        assert.equal(o.roomPolicy, f.writer.has(o.id) ? 'workspace-write' : 'read-only');
        assert.equal(o.network, false);
        assert.equal(f.sent.find((s) => s.id === o.id).effort, 'high');
      }
      await assert.rejects(f.act('model', { mode: 'global' }), /请等待/);
      const job = f.state.rows.find((r) => r.member === 'design').job;
      await f.act('steer', { member: job.member, job: job.id, text: '补充' });
      assert.equal(f.steers.length, 1);
      f.busy.clear();
      f.hold = false;
      await jobs;
      assert.equal(f.writer.size, 0);
      await f.act('model', { mode: 'global' });
      assert.equal(f.closed.length, 2);
      assert.equal(f.state.model.provider, 'codex');
    },
  );
for (const cliId of ['codex', 'claude', 'pi', 'opencode']) {
  test(
    'R2 ' + cliId + ' follows the selected engine for collaborator, review, history and detached turns',
    async (t) => {
      const f = await fixture(t, () => ({ installed: ['codex', cliId] }));
      await f.act('model', { mode: 'custom', cliId });
      await f.ask('@阿澈 查看');
      f.packet = {
        token: 'p',
        artifact: { kind: 'markdown' },
        label: 'line',
        selection: { type: 'line' },
        snapshotId: 'working',
        excerpts: [],
      };
      await f.act('review', { job: f.state.rows.at(-1).job.id });
      assert.equal(f.state.rows.at(-1).job.review, 'ok');
      assert.ok(f.closed.includes(f.sent.at(-1).id));
      f.packet = undefined;
      f.historical = true;
      f.d.snapshotId = 'history';
      f.host.workspaceBinding.snapshots.matchesWorking = async () => false;
      await f.ask('@林夏 查看历史');
      assert.ok(f.state.readOnly);
      await f.close();
      f.historical = false;
      f.d.snapshotId = 'working';
      f.d.kind = 'room-centered';
      f.d.capabilities.snapshotSwitchable = false;
      f.detached = await realpath(await mkdtemp(join(tmpdir(), 'detached-')));
      t.after(() => rm(f.detached, { recursive: true, force: true }));
      await f.open();
      assert.equal(f.state.detached, true);
      assert.equal(f.state.project, f.d.workspaceRoot);
      assert.equal(f.state.associate, false);
      await f.act('associate', true);
      await f.ask('@林夏 只查看讨论记录');
      assert.equal(f.state.associate, false);
      assert.equal(f.opened.at(-1).cwd, f.detached);
      assert.equal(f.opened.at(-1).roomThread, undefined);
      assert.equal(f.state.rows.length, 6);
      assert.equal(f.sent.length, 4);
      for (const o of f.opened) {
        assert.equal(o.provider, cliId);
        assert.equal(o.roomPolicy, 'read-only');
        assert.equal(o.network, false);
      }
      for (const o of f.sent) {
        assert.equal(o.policy, 'read-only');
        assert.equal(o.network, false);
        assert.equal(o.expectedSnapshotId, undefined);
      }
      assert.equal(f.writer.size, 0);
    },
  );
}

test('R2 demo requires Codex before opening and never falls back to the selected project engine', async (t) => {
  const installed = ['claude'];
  const f = await fixture(t, () => ({ installed }));
  await f.act('model', { mode: 'custom', cliId: 'claude' });
  await f.close();
  f.d.kind = 'web-static';
  f.d.capabilities.snapshotSwitchable = false;
  assert.throws(() => f.room.requireDemo(), /演示房.*Codex.*离线/);
  await assert.rejects(f.open(), /演示房.*Codex.*离线/);
  assert.equal(f.opened.length, 0);
  installed.push('codex');
  await f.open();
  await f.ask('@林夏 分析');
  assert.equal(f.opened[0].provider, 'codex');
  assert.equal(f.opened[0].roomDemo, true);
  assert.equal(f.opened[0].policy, 'read-only');
  assert.equal(f.sent[0].network, false);
  installed.pop();
  await assert.rejects(f.ask('检查'), /演示房.*Codex.*离线/);
  assert.equal(f.sent.length, 1);
});

test('R2 changes to global CLI, model or effort never resume the previous room thread', async (t) => {
  const coordinator = { cliId: 'codex', model: 'fixture-a', effort: 'medium' };
  const f = await fixture(t, () => ({ installed: ['claude', 'codex'], coordinator }));
  for (const patch of [{}, { model: 'fixture-b' }, { effort: 'high' }, { cliId: 'claude' }]) {
    Object.assign(coordinator, patch);
    await f.ask('@阿澈 点评');
    assert.equal(f.opened.at(-1).roomThread, undefined);
    assert.equal(f.opened.at(-1).provider, coordinator.cliId);
    assert.equal(f.sent.at(-1).model, coordinator.model);
    assert.equal(f.sent.at(-1).effort, coordinator.effort);
  }
  assert.equal(f.opened.length, 4);
  assert.equal(f.closed.length, 3);
  await f.ask('@阿澈 继续');
  assert.equal(f.opened.length, 4);
  // Change only the launcher preference. The old Claude setting is still saved.
  await f.act('preferredCli', 'codex');
  await f.ask('@阿澈 新的默认');
  assert.equal(f.opened.length, 5);
  assert.equal(f.opened.at(-1).roomThread, undefined);
  assert.equal(f.opened.at(-1).provider, 'codex');
  assert.equal(f.sent.at(-1).model, null);
  assert.equal(f.sent.at(-1).effort, null);
  await f.act('preferredCli', 'claude');
  await f.ask('@阿澈 切回');
  assert.equal(f.opened.length, 6);
  assert.equal(f.opened.at(-1).roomThread, undefined);
  assert.equal(f.opened.at(-1).provider, 'claude');
  assert.equal(f.sent.at(-1).model, 'fixture-b');
  assert.equal(f.sent.at(-1).effort, 'high');
});
test('R2 workbench inherits the current launcher on open, handles clearing it, and preserves an explicit room model', async (t) => {
  const coordinator = { cliId: 'claude', model: 'sonnet', effort: 'high' };
  const f = await fixture(t, () => ({ installed: ['claude', 'codex', 'pi'], coordinator }));
  await f.act('preferredCli', 'codex');
  await f.close();
  await f.room.toggle(f.host, 'a', false);
  await f.act('chat');
  const dispatch = async (expected) => {
    await f.ask('@阿澈 核对');
    const { id, model, effort, policy, network } = f.sent.at(-1);
    const opened = f.opened.find((o) => o.id === id);
    assert.deepEqual([opened.provider, opened.model, opened.effort], expected);
    assert.deepEqual([model, effort, policy, network], [...expected.slice(1), 'read-only', false]);
  };
  await dispatch(['codex', null, null]);
  f.room.setPreferredCli(null);
  await dispatch(['claude', 'sonnet', 'high']);
  await f.act('model', { mode: 'custom', cliId: 'pi', model: 'local/model', effort: 'low' });
  f.room.setPreferredCli('codex');
  await dispatch(['pi', 'local/model', 'low']);
  await f.act('model', { mode: 'global' });
  await dispatch(['codex', null, null]);
});

test('R2 a preference change while opening a session prevents delivery to the stale engine', async (t) => {
  const coordinator = { cliId: 'claude', model: 'sonnet', effort: 'high' };
  const f = await fixture(t, () => ({ installed: ['claude', 'codex'], coordinator }));
  const create = f.agents.createReady;
  f.agents.createReady = async (opts) => {
    const session = await create(opts);
    f.room.setPreferredCli('codex');
    return session;
  };
  await assert.rejects(f.ask('@阿澈 核对'), /全局默认已变化/);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.closed, [f.opened[0].id]);
  await f.ask('@阿澈 核对');
  assert.equal(f.opened.at(-1).provider, 'codex');
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].effort, null);
});

test('R2 switching defaults during a running reply does not leak a new prompt to the old driver', async (t) => {
  const coordinator = { cliId: 'claude', model: 'sonnet', effort: 'high' };
  const f = await fixture(t, () => ({ installed: ['claude', 'codex'], coordinator }));
  f.hold = true;
  const running = f.ask('@阿澈 检查');
  await f.until(() => f.sent.length === 1);
  try {
    await f.room.action(undefined, 'preferredCli', 'codex');
    const { id, member } = f.state.rows.at(-1).job;
    await assert.rejects(f.act('steer', { member, job: id, text: '补充' }), /全局默认已变化/);
    assert.equal(f.steers.length, 0);
    await assert.rejects(f.ask('@小屿 检查'), /全局默认已变化/);
    assert.equal(f.sent.length, 1);
    assert.equal(f.interrupts.length, 0);
  } finally {
    f.hold = false;
    f.busy.clear();
    await running;
  }
  assert.equal(f.state.model.provider, 'codex');
  await f.ask('@小屿 检查');
  assert.equal(f.opened.at(-1).provider, 'codex');
  assert.equal(f.sent.at(-1).model, null);
  assert.equal(f.sent.at(-1).effort, null);
});

test('R2 OpenCode keeps main read-only and replaces image blocks with temporary paths', async (t) => {
  const f = await fixture(t, () => ({ installed: ['opencode'] }));
  await f.act('model', { mode: 'custom', cliId: 'opencode', model: 'fixture/test' });
  f.hold = true;
  const job = f.act('ask', { text: '看看', files: [png] });
  await f.until(() => f.sent.length === 1);
  const o = f.sent[0];
  assert.equal(o.policy, 'read-only');
  assert.equal(o.network, false);
  assert.equal(o.effort, null);
  assert.equal(f.writer.size, 0);
  assert.deepEqual(o.attachments, []);
  assert.match(o.text, /Attached image saved at: .*\.png/);
  const input = { member: 'main', text: '继续', job: f.state.rows.find((r) => r.member === 'main').job.id };
  await assert.rejects(f.act('steer', input), /不支持补充/);
  await f.act('queue', input);
  assert.equal(f.state.rows.find((r) => r.member === 'main').job.queued, true);
  await f.act('interrupt');
  await job;
  assert.equal(f.state.rows.find((r) => r.member === 'main').job.status, 'canceled');
  assert.equal(f.interrupts.length, 1);
});
