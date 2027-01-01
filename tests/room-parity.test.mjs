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
  const { approval, ...withoutRetiredApproval } = m;
  assert.deepEqual(await fresh.metadata(), withoutRetiredApproval);
  assert.equal((await fresh.metadata()).approval, undefined);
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
import { WebProbeController } from '../dist-electron/artifact-host/web-probe-controller.js';

async function fixture(t, environment, coordination, address) {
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
        permission: o.permission,
        network: o.network,
        effectivePermission: { requested: o.permission, effective: o.permission },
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
    workspaceBinding: {
      switchVersion: async (_id, _key, _guard, beforeMount) => beforeMount?.(),
      snapshots: { matchesWorking: async () => true },
    },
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
    undefined,
    undefined,
    coordination,
    address && {
      alive: () => true, runMode: () => 'confirm',
      history: () => (f.history = new RoomHistory(history, address.roomId)),
      select: async () => ({ address }),
    },
  );
  f.open = () => room.toggle(host, 'a', true, address);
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
test('room reserves the first of ten versions for live and preserves the active historical row', async (t) => {
  const f = await fixture(t);
  const snapshots = Array.from({ length: 13 }, (_, i) => ({
    snapshotId: String(20 - i).padStart(64, '0'), label: '历史 ' + i, pinned: Number(i === 8 || i === 12),
    createdAt: 1798543200000 - i * 60000,
  }));
  f.host.versions = async () => ({ snapshots });
  f.d.snapshotId = snapshots[0].snapshotId;
  await f.act('version', 'list');
  const { versions, versionPageSize } = f.state.dock;
  assert.equal(versionPageSize, 4);
  assert.equal(versions.length, 9);
  assert.deepEqual(versions.map(v => v.label), [8, 1, 2, 3, 4, 5, 6, 7, 9].map(i => '历史 ' + i));
  assert.deepEqual(versions.map(v => v.createdAt), [8, 1, 2, 3, 4, 5, 6, 7, 9].map(i => snapshots[i].createdAt));
  assert.equal(snapshots.length, 13);
  f.historical = true;
  f.host.workspaceBinding.snapshots.workingVersion = async () => snapshots[0].snapshotId;
  f.d.snapshotId = snapshots[11].snapshotId;
  await f.act('version', 'list');
  assert.equal(f.state.dock.versions.length, 9);
  assert.equal(f.state.dock.versions.at(-1).key, f.d.snapshotId);
  assert.equal(f.state.dock.versions.at(-1).label, snapshots[11].label);
  assert.equal(f.state.dock.versions.at(-1).createdAt, snapshots[11].createdAt);
  assert.equal(f.state.dock.working, snapshots[0].snapshotId);
  f.host.workspaceBinding.snapshots.workingVersion = async () => f.d.snapshotId;
  await f.act('version', 'list');
  assert.equal(f.state.dock.historical, true);
  assert.equal(f.state.dock.versions.some(v => v.key === f.d.snapshotId), false);
  assert.equal(f.state.dock.versions.length, 9);
});
test('message replay is scoped to the original request and validates the target before draining', async (t) => {
  const f = await fixture(t);
  const version = 'a'.repeat(64);
  f.d.snapshotId = version;
  await f.ask('@小屿 核对初稿');
  const messageId = f.state.rows.find(r => r.name === '我').id;
  const replay = (snapshotId = version, id = messageId) =>
    f.act('messageVersion', { messageId: id, snapshotId });
  f.d.snapshotId = 'b'.repeat(64);
  // A new live version has its own session scope. Warm that scope before failed replays.
  await f.ask('@小屿 核对当前版本');
  const warm = f.sent.at(-1).id;
  assert.notEqual(warm, f.sent[0].id);
  assert.equal(f.opened.length, 2);
  await assert.rejects(f.act('version', version), /失效/);
  await assert.rejects(replay(f.d.snapshotId), /失效/);
  await assert.rejects(replay(version, 'other-room'), /失效/);
  f.d.entry = 'other.md';
  await assert.rejects(replay(), /其他产物/);
  f.d.entry = 'a.md';
  f.host.workspaceBinding.snapshots.hasRoomVersion = async () => false;
  await assert.rejects(replay(), /失效/);
  f.host.workspaceBinding.snapshots.hasRoomVersion = async (root, entry, id, linked) =>
    root === f.d.workspaceRoot && entry === 'a.md' && id === version && linked;
  f.host.workspaceBinding.switchVersion = async () => { throw Error('snapshot_file_missing'); };
  await assert.rejects(replay(), /失效/);
  assert.equal(f.closed.includes(warm), false);
  await f.ask('@小屿 再次核对');
  assert.equal(f.opened.length, 2);
  assert.equal(f.sent.at(-1).id, warm);
  f.host.workspaceBinding.switchVersion = async (id, key, _, beforeMount) => {
    assert.equal(key, version);
    await beforeMount();
    assert.equal(f.closed.includes(warm), true);
    f.historical = true;
    f.d.snapshotId = version;
  };
  f.host.workspaceBinding.snapshots.workingVersion = async () => 'b'.repeat(64);
  await replay();
  assert.equal(f.state.dock.historical, true);
  assert.deepEqual(f.state.dock.versions, []);
});
for (const [historical, key] of [[true, 'working'], [true, 'latest'], [false, 'latest']]) {
  test(`room keeps warm readers until ${historical ? 'historical' : 'live'} → ${key} can mount`, async t => {
    const f = await fixture(t);
    f.historical = historical;
    f.d.snapshotId = 'a'.repeat(64);
    f.host.workspaceBinding.snapshots.matchesWorking = async () => false;
    await f.ask('@小屿 核验版本');
    const warm = f.sent.at(-1).id, usage = f.state.usage;
    assert.ok(usage);
    let ready = false;
    f.host.workspaceBinding.switchVersion = async (_id, version, _guard, beforeMount) => {
      assert.equal(version, 'working');
      assert.equal(f.closed.includes(warm), false);
      if (!ready) throw Error('snapshot_file_missing');
      await beforeMount();
      assert.equal(f.closed.includes(warm), true);
      f.historical = false;
      f.d.snapshotId = 'b'.repeat(64);
    };
    await assert.rejects(f.act('version', key), /snapshot_file_missing/);
    assert.equal(f.state.dock.historical, historical);
    assert.equal(f.state.usage, usage);
    await f.ask('@小屿 再核验');
    assert.equal(f.sent.at(-1).id, warm);
    ready = true;
    await f.act('version', key);
    assert.equal(f.state.dock.historical, false);
    assert.equal(f.state.usage, '');
    await f.ask('@小屿 确认新版');
    assert.notEqual(f.sent.at(-1).id, warm);
  });
}
for (const key of ['working', 'latest']) {
  test('failed room metadata write keeps the reader and releases any parking waiter · ' + key, async t => {
    const address = { workstreamId: 'project', roomId: 'room' };
    const f = await fixture(t, undefined, undefined, address);
    f.historical = true;
    f.d.snapshotId = 'a'.repeat(64);
    await f.ask('@小屿 核验旧稿');
    const warm = f.sent.at(-1).id, usage = f.state.usage;
    const saved = await f.history.metadata();
    assert.ok(usage && Object.keys(saved.threads).length);
    let park, mounts = 0;
    f.host.workspaceBinding.switchVersion = async (_id, version, _guard, beforeMount) => {
      assert.equal(version, 'working');
      await beforeMount();
      assert.deepEqual(f.closed, [warm]);
      mounts++;
      f.historical = false;
      f.d.snapshotId = 'b'.repeat(64);
    };
    const persist = f.history.persist.bind(f.history);
    f.history.persist = async next => {
      if (key === 'latest') park = f.room.park('a');
      assert.ok(f.room.showing(address));
      assert.deepEqual(next, { ...saved, threads: {} });
      throw Error('EACCES');
    };
    await assert.rejects(f.act('version', key), /EACCES/);
    f.history.persist = persist;
    if (park) {
      assert.deepEqual(await park, { keep: true });
      await f.room.enter(f.host, 'a', address);
    }
    assert.equal(mounts, 0);
    assert.deepEqual(f.closed, []);
    assert.deepEqual(await f.history.metadata(), saved);
    assert.equal(f.state.usage, usage);
    assert.ok(f.state.dock.historical && !f.state.dock.versionBusy);
    await f.ask('@小屿 继续旧稿');
    assert.equal(f.sent.at(-1).id, warm);
    await f.act('version', key);
    assert.equal(mounts, 1);
    assert.deepEqual(await f.history.metadata(), { ...saved, threads: {} });
    assert.equal(f.state.usage, '');
    await f.ask('@小屿 确认新版');
    assert.notEqual(f.sent.at(-1).id, warm);
  });
}
for (const duringCommit of [false, true]) {
  test('parking a room ' + (duringCommit ? 'waits for retirement and mount' : 'cancels preparation without retiring a reader'), async t => {
    const address = { workstreamId: 'project', roomId: 'room' };
    const f = await fixture(t, undefined, undefined, address);
    f.historical = true;
    f.d.snapshotId = 'a'.repeat(64);
    await f.ask('@小屿 核验旧稿');
    const warm = f.sent.at(-1).id, usage = f.state.usage;
    let park, mounts = 0;
    const leave = () => {
      park = f.room.park('a');
      assert.equal(f.room.showing(address), duringCommit);
    };
    const close = f.agents.close;
    f.agents.close = async (...args) => {
      if (duringCommit && args[0] === warm) leave();
      await close(...args);
    };
    f.host.workspaceBinding.switchVersion = async (_id, key, _guard, beforeMount) => {
      assert.equal(key, 'working');
      if (!duringCommit) leave();
      await beforeMount();
      assert.ok(f.room.showing(address));
      assert.ok(f.closed.includes(warm));
      mounts++;
      f.historical = false;
      f.d.snapshotId = 'b'.repeat(64);
    };
    await f.act('version', 'working');
    assert.deepEqual(await park, { keep: true });
    assert.equal(f.room.showing(address), false);
    assert.equal(mounts, Number(duringCommit));
    assert.equal(f.closed.includes(warm), duringCommit);
    await f.room.enter(f.host, 'a', address);
    assert.equal(f.state.dock.historical, !duringCommit);
    assert.equal(f.state.usage, duringCommit ? '' : usage);
    await f.ask('@小屿 再核验');
    assert.equal(f.sent.at(-1).id === warm, !duringCommit);
  });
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
test('R9 no pre-send dialog, stale selection still prevents model delivery and no implicit cloud lookup', async t => {
  const f = await fixture(t);
  f.confirmed = false;
  await f.act('ask', { text: '@小屿 看边界', files: [note] });
  assert.equal(f.confirmation, undefined);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /token\.md/);
  f.packet = { token:'old', artifact:{kind:'markdown'}, selection:{ type:'line' }, excerpts:[] };
  f.host.validatePacket = async () => { f.packet = { token:'new' }; return true; };
  await assert.rejects(f.ask('检查布局'), /现场已变化/);
  assert.equal(f.sent.length, 1);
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
test('Windows without a runtime refuses local recognition and playback without querying the cloud', async (t) => {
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
test('Windows local dictation handles permission, device, silence and stale capture failures without cloud or TCC', async (t) => {
  const f = await fixture(t);
  const packets = [];
  f.host.roomState = (_, s) => packets.push(s);
  let usable = false, native = 0;
  f.room.windowsModel = {
    check: async () => usable,
    status: () => ({ phase: usable ? 'ready' : 'missing' }),
    cancel() {},
  };
  f.room.microphone = async () => { native++; throw Error('unexpected macOS permission call'); };
  await assert.rejects(f.act('engine', 'local'), /本机模型/);
  usable = true;
  await f.room.windowsSpeech('local', 'a');
  await f.close();
  await f.open();
  assert.equal(f.state.engine, 'local');
  let previous;
  for (const [code, hint] of [['denied', /Windows.*隐私/], ['missing', /连接输入设备/], ['busy', /占用/]]) {
    await f.act('start');
    const { captureId } = packets.findLast(s => s.audio === 'start');
    if (previous) await f.act('micError', { captureId: previous, code: 'busy' });
    assert.equal(f.room.recording, true);
    await f.act('micError', { captureId, code });
    assert.match(f.state.reply.error, hint);
    assert.equal(f.room.recording, false);
    assert.equal(f.state.engine, 'local');
    previous = captureId;
  }
  await f.act('start');
  const { captureId } = packets.findLast(s => s.audio === 'start');
  await f.act('release');
  await assert.rejects(f.act('finish', { captureId }), /有效语音/);
  await f.act('start');
  await f.act('cancel');
  assert.equal(f.room.recording, false);
  assert.equal(f.sent.length, 0);
  assert.equal(f.creds, 0);
  assert.equal(native, 0);
  await assert.rejects(f.act('engine', 'cloud'), /配置讯飞/);
  assert.equal(f.creds, 1);
  assert.equal(f.state.engine, 'local');
  f.room.credentials = () => ({ appId: 'fixture', apiKey: 'fixture', apiSecret: 'fixture' });
  await f.act('engine', 'cloud');
  await f.close();
  await f.open();
  assert.equal(f.state.engine, 'cloud');
  await f.act('engine', 'text');
  await f.close();
  await f.open();
  assert.equal(f.state.engine, 'text');
  await f.close();
  f.d.kind = 'web-static';
  f.d.capabilities.snapshotSwitchable = false;
  await f.open();
  assert.equal(f.state.demo, true);
  await assert.rejects(f.room.windowsSpeech('download', 'a'), /演示房/);
  await assert.rejects(f.act('engine', 'cloud'), /演示房/);
  await f.act('engine', 'local');
  assert.equal(f.state.engine, 'local');
  assert.equal(f.sent.length, 0);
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
      for (const member of ['main', 'design']) await f.act('model', { member, modelConfig: config });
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
      for (const member of ['main', 'design'])
        await assert.rejects(f.act('model', { member, modelConfig: { mode:'global' } }), /请等待/);
      const job = f.state.rows.find((r) => r.member === 'design').job;
      await f.act('steer', { member: job.member, job: job.id, text: '补充' });
      assert.equal(f.steers.length, 1);
      f.busy.clear();
      f.hold = false;
      await jobs;
      assert.equal(f.writer.size, 0);
      await f.act('model', { member:'main', modelConfig:{mode:'global'} });
      assert.equal(f.closed.length, 1);
      assert.equal(f.state.memberConfigs.design.model.provider, cliId);
      await f.act('model', { member:'design', modelConfig:{mode:'global'} });
      assert.equal(f.closed.length, 2);
      assert.equal(f.state.model.provider, 'codex');
    },
  );
for (const cliId of ['codex', 'claude', 'pi', 'opencode']) {
  test(
    'R2 ' + cliId + ' follows the selected engine for collaborator, review, history and detached turns',
    async (t) => {
      const f = await fixture(t, () => ({ installed: ['codex', cliId] }));
      for (const member of ['main', 'design', 'dev'])
        await f.act('model', { member, modelConfig: { mode:'custom', cliId } });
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
  await f.act('model', { member:'main', modelConfig:{ mode: 'custom', cliId: 'claude' } });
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

test('R9 defaults track startup discovery, active preferences and disabled engines without mutating active rooms', async t => {
  const env = {installed:['pi'], checking:['codex'], unavailableChoices:['codex']};
  const f = await fixture(t,()=>env);
  assert.ok(f.room.defaults(null,[]).checking);
  assert.equal(f.room.defaults(null,[]).model.provider, 'codex');
  assert.equal(f.room.defaults(null,['codex']).model.provider, 'pi');
  assert.equal(f.room.defaults('pi',[]).checking, false);
  assert.equal(f.state.model.checking, true);
  assert.equal(f.state.memberConfigs.main.effectiveNetwork, false);
  await assert.rejects(f.ask('普通稿'), /正在检测/);
  assert.equal(f.opened.length, 0);
  env.checking = env.unavailableChoices = [];
  assert.equal(f.room.defaults(null,[]).model.provider,'pi');
  env.installed = ['pi','codex','claude','opencode'];
  f.room.refreshPermissions();
  for (const id of ['main', 'design', 'dev']) {
    const { model } = f.state.memberConfigs[id];
    assert.equal(model.provider, 'codex');
    assert.equal(model.error, null);
  }
  await f.ask('普通稿');
  assert.equal(f.opened[0].provider, 'codex');
  assert.equal(f.room.defaults(null,[]).model.provider,'codex');
  assert.equal(f.room.defaults(null,['codex']).model.provider,'claude');
  env.coordinator = {cliId:'pi',model:'local/sample',effort:'low'};
  assert.equal(f.room.defaults(null,[]).model.model,'local/sample');
  assert.equal(f.room.defaults('claude',[]).model.provider,'claude');
  assert.equal(f.room.defaults('opencode',[]).model.readOnly,true);
});
test('R9 a failed probe releases the fallback once and an explicit choice survives detection', async t => {
  const env = { installed: ['opencode'], checking: ['codex', 'claude'] };
  const f = await fixture(t, () => env);
  const providers = () => ['main', 'design', 'dev'].map(id => f.state.memberConfigs[id].model.provider);
  assert.deepEqual(providers(), ['codex', 'codex', 'codex']);
  await f.act('model', { member: 'dev', modelConfig: { mode: 'custom', cliId: 'opencode' } });
  env.checking = ['claude'];
  f.room.refreshPermissions();
  assert.deepEqual(providers(), ['claude', 'claude', 'opencode']);
  assert.equal(f.state.model.checking, true);
  env.installed.push('claude');
  env.checking = [];
  f.room.refreshPermissions();
  assert.equal(f.state.model.error, null);
  env.installed.push('codex');
  f.room.refreshPermissions();
  assert.deepEqual(providers(), ['claude', 'claude', 'opencode']);
  assert.equal(f.room.defaults(null, []).model.provider, 'codex');
});

test('R9 clearing a previous avatar is idempotent even after a different candidate was selected', async t => {
  const f = await fixture(t);
  for (const id of ['design', '', 'dev', '', '']) {
    await f.act('target', id);
    assert.equal(f.state.reply.target, id);
  }
  await f.ask('普通稿');
  assert.equal(f.state.rows.find(row => row.job).job.member, 'main');
  assert.equal(f.opened[0].permission.readOnly, false);
});

test('R9 scopes pin effective permission and network, member eviction keeps other threads and chat', async t => {
  const f = await fixture(t, undefined, undefined, {workstreamId:'project',roomId:'room'});
  await f.ask('@阿澈 看设计');
  await f.ask('@小屿 看性能');
  const [design,dev] = f.opened;
  const metadata = () => f.history.metadata();
  const before = await metadata();
  assert.deepEqual(JSON.parse(before.threads.design.scope).slice(-3),['ask',false,true]);
  await f.act('model',{member:'dev',modelConfig:{mode:'custom',cliId:'codex',model:'fixture-a',effort:'low'}});
  assert.deepEqual(f.closed,[dev.id]);
  assert.equal((await metadata()).threads.dev,undefined);
  assert.deepEqual((await metadata()).threads.design,before.threads.design);
  await f.ask('@阿澈 继续');
  assert.equal(f.sent.at(-1).id,design.id);
  assert.ok(f.state.rows.some(r=>r.text.includes('看性能')));
  for (const permission of ['ask','auto','full-access']) {
    await f.act('model',{member:'main',permission});
    await f.ask('@林夏 看设计');
    assert.deepEqual(JSON.parse((await metadata()).threads.main.scope).slice(-3),[permission,true,false]);
    assert.equal(f.opened.at(-1).roomThread,undefined);
  }
});

test('R9 different landed networks and unconfirmed sessions cannot resume, even with the same preference', async t => {
  const f = await fixture(t, undefined, undefined, {workstreamId:'project',roomId:'room'});
  let network = false, confirmed = true;
  f.agents.roomExecution = () => ({
    permission: {permissionMode: confirmed ? 'auto' : 'ask', readOnly:false}, network: confirmed && network, confirmed,
  });
  const ask = async label => {
    await f.ask(label);
    const {threads:{main}} = await f.history.metadata();
    const scope = JSON.parse(main.scope).slice(-3);
    assert.deepEqual(scope,[confirmed ? 'auto' : 'ask', confirmed && network, false]);
    assert.equal(f.state.memberConfigs.main.effectiveNetwork,confirmed && network);
    assert.equal(f.state.memberConfigs.main.permissionConfirmed,confirmed);
    console.log('R9 network',label,JSON.stringify({scope,prior:f.opened.at(-1).roomThread ?? null,id:main.id,confirmed}));
    return main.id;
  };
  const offline = await ask('offline');
  network = true;
  const online = await ask('online');
  assert.notEqual(offline,online);
  assert.equal(f.opened.at(-1).roomThread,undefined);
  assert.equal(await ask('same'),online);
  assert.equal(f.opened.at(-1).roomThread,online);
  confirmed = false;
  assert.equal(await ask('unconfirmed'),'');
  assert.equal(f.opened.at(-1).roomThread,undefined);
  confirmed = true;
  assert.notEqual(await ask('confirmed'),online);
  assert.equal(f.opened.at(-1).roomThread,undefined);
  assert.equal(f.sent.length,5);
});

test('R9 disabling a CLI blocks new entry points without retargeting global or custom members', async t => {
  const f = await fixture(t, () => ({installed:['codex','claude']}));
  await f.act('model',{member:'dev',modelConfig:{mode:'custom',cliId:'codex',model:'reader-test'}});
  const before = f.state.memberConfigs;
  f.answer = JSON.stringify({answer:'建议',assignments:[{member:'dev',question:'检查'},{member:'design',question:'配色'}]});
  await f.ask('安排分工');
  const job = f.state.rows.at(-1).job.id;
  f.answer = 'ok';
  f.hold = true;
  const pending = f.ask('@阿澈 看看').catch(e=>e);
  await f.until(()=>f.sent.length===2);
  const interrupted = f.state.rows.at(-1).job.id;
  await f.act('stop',{member:'design',job:interrupted});
  f.hold = false;
  f.busy.clear();
  await pending;
  f.packet = {token:'p',artifact:{kind:'markdown'},label:'line',selection:{type:'line'},snapshotId:'working',excerpts:[]};
  await f.room.action(undefined,'preferredCli',null,['codex']);
  for (const id of ['main','design','dev']) {
    const {model} = f.state.memberConfigs[id];
    assert.equal(model.provider,'codex');
    assert.equal(model.model,before[id].model.model);
    assert.match(model.error,/已停用/);
  }
  for (const [op,value] of [['ask',{text:'新消息'}],['review',{job}],['delegate',{job}],['resume',{job:interrupted,member:'design'}],
    ['resume',{job:interrupted,member:'dev'}]])
    await assert.rejects(f.act(op,value),/Codex 已停用/,op);
  assert.equal(f.sent.length,2);
  await f.act('model',{member:'design',modelConfig:{mode:'custom',cliId:'claude'}});
  await f.ask('@阿澈 看布局');
  assert.equal(f.opened.at(-1).provider,'claude');
  await f.room.action(undefined,'preferredCli',null,[]);
  await f.act('resume',{job:interrupted,member:'dev'});
  assert.equal(f.opened.at(-1).model,'reader-test');
  assert.equal(f.sent.length,4);
});

test('R9 launcher changes reach both open rooms, each retains its own models and resumes immediately', async t => {
  const f=await fixture(t,()=>({installed:['codex','claude']}));
  const root=await realpath(await mkdtemp(join(tmpdir(),'room-second-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const descriptor={...f.d,workspaceRoot:root,entry:'b.md',artifactId:'b'};
  let second;
  const host={...f.host,descriptor:()=>descriptor,layers:{registerFloatingOverlay:(...args)=>{
    const overlay=f.host.layers.registerFloatingOverlay(...args);
    overlay.view.webContents.send=(_,s)=>{if(s.rows)second=structuredClone(s);};
    return overlay;
  }}};
  await f.room.toggle(host,'b',true);
  await f.room.action('b','model',{member:'main',modelConfig:{mode:'custom',cliId:'codex',model:'second'}});
  await f.act('model',{member:'main',modelConfig:{mode:'custom',cliId:'codex',model:'first'}});
  f.room.setPreferredCli(null,['codex']);
  for (const [room,state,model] of [['a',f.state,'first'],['b',second,'second']]) {
    assert.equal(state.model.model,model);
    assert.equal(state.model.disabled,true);
    await assert.rejects(f.room.action(room,'ask',{text:'检查'}),/Codex 已停用/);
  }
  assert.equal(f.opened.length,0);
  f.room.setPreferredCli(null,[]);
  await f.ask('检查');
  await f.room.action('b','ask',{text:'检查'});
  assert.deepEqual(f.opened.map(o=>o.model),['first','second']);
});

test('R9 re-enabling the preferred CLI keeps each global fallback until an explicit selection', async (t) => {
  const env = { installed: ['opencode'] };
  const f = await fixture(t, () => env);
  f.room.setPreferredCli(null, ['codex', 'claude']);
  env.installed.push('codex', 'claude');
  f.room.setPreferredCli(null, ['codex']);
  await f.act('model', { member: 'dev', modelConfig: { mode: 'global' } });
  f.room.setPreferredCli(null, []);
  const providers = () => ['main', 'design', 'dev'].map(id => f.state.memberConfigs[id].model.provider);
  assert.deepEqual(providers(), ['opencode', 'opencode', 'claude']);
  assert.equal(f.state.memberConfigs.main.readOnly, true);
  assert.equal(f.state.memberConfigs.main.effectiveNetwork, false);
  await assert.rejects(f.act('model', { member: 'main', permission: 'full-access' }), /只读/);
  assert.equal(f.room.defaults(null, []).model.provider, 'codex');
  f.room.setPreferredCli(null, ['opencode']);
  await assert.rejects(f.ask('核对'), /已停用/);
  f.room.setPreferredCli(null, []);
  await f.ask('再次核对');
  assert.equal(f.opened.length, 1);
  assert.equal(f.opened[0].provider, 'opencode');
  assert.equal(f.opened[0].permission.readOnly, true);
  await f.act('model', { member: 'main', modelConfig: { mode: 'global' } });
  assert.deepEqual(providers(), ['codex', 'opencode', 'claude']);
  f.room.setPreferredCli('claude');
  assert.deepEqual(providers(), ['claude', 'claude', 'claude']);
  env.coordinator = { cliId: 'claude', model: 'new-model', effort: 'high' };
  f.room.refreshPermissions();
  assert.equal(f.state.model.model, 'new-model');
  assert.equal(f.state.model.effort, 'high');
});

test('R9 pending decisions check the running session and executable, independently of the next preference', async t => {
  let program = 'original';
  const f = await fixture(t, () => ({ installed: ['codex', 'claude'], programId: () => program }));
  const replies = [];
  const state = {
    permission: { permissionMode: 'auto', readOnly: false },
    pending: ['allow', 'deny'].map(approvalId => ({ kind: 'approval', approvalId, id: approvalId })),
    denial: { id: 'once', approvable: true },
  };
  f.agents.roomApprovals = id => id === f.sent[0]?.id ? state : undefined;
  f.agents.respond = (...args) => {
    replies.push(args);
    state.pending = state.pending.filter(x => x.approvalId !== args[1]);
    return true;
  };
  f.agents.approveAutoReviewDenial = async (...args) => {
    replies.push(args);
    state.denial = null;
    return { ok: true };
  };
  const reply = (requestId, member = 'main') => f.act('respondApproval', {
    member, requestId, allow: requestId === 'allow', reason: '暂缓',
  });
  const release = () => f.act('approveAutoReviewDenial', { member: 'main', denialId: 'once' });
  f.hold = true;
  const running = f.ask('核对');
  try {
    await f.until(() => f.sent.length === 1);
    f.room.setPreferredCli('claude');
    assert.equal(f.state.model.provider, 'codex');
    assert.equal(f.state.memberConfigs.dev.model.provider, 'claude');
    await assert.rejects(reply('allow', 'dev'), /失效/);
    await assert.rejects(reply('stale'), /过期/);
    program = 'replaced';
    for (const decide of [() => reply('allow'), () => reply('deny'), release])
      await assert.rejects(decide(), /失效/);
    program = 'original';
    f.historical = true;
    await assert.rejects(reply('allow'), /失效/);
    f.historical = false;
    state.permission.readOnly = true;
    await assert.rejects(reply('allow'), /失效/);
    state.permission = { permissionMode: 'ask', readOnly: false };
    await assert.rejects(release(), /失效/);
    assert.equal(replies.length, 0);
    await reply('allow');
    await reply('deny');
    state.permission.permissionMode = 'auto';
    await release();
    await assert.rejects(reply('allow'), /过期/);
    await assert.rejects(release(), /失效/);
    const id = f.sent[0].id;
    assert.deepEqual(replies, [[id, 'allow', true, undefined], [id, 'deny', false, '暂缓'], [id, 'once']]);
  } finally {
    f.hold = false;
    f.busy.clear();
    await running;
  }
  assert.equal(f.state.model.provider, 'claude');
  await assert.rejects(reply('deny'), /失效/);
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
  await f.act('model', { member:'design', modelConfig:{ mode:'custom', cliId:'pi', model:'local/model', effort:'low' } });
  f.room.setPreferredCli('codex');
  await dispatch(['pi', 'local/model', 'low']);
  await f.act('model', { member:'design', modelConfig:{ mode:'global' } });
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
    assert.equal(f.sent.length, 1);
    f.hold = false;
    await f.ask('@小屿 检查');
    assert.equal(f.sent.length, 2);
    assert.notEqual(f.sent[1].id, f.sent[0].id);
    assert.equal(f.opened.at(-1).provider, 'codex');
    assert.equal(f.busy.has(f.sent[0].id), true);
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
  await f.act('model', { member:'main', modelConfig:{ mode: 'custom', cliId: 'opencode', model: 'fixture/test' } });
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

async function webRoom(t, environment, coordination) {
  const f = await fixture(t, environment, coordination);
  const entry = 'http://127.0.0.1:4321/index.html';
  Object.assign(f.d, {
    kind: 'web-static', entry: 'index.html', sourceMode: 'snapshot', frozen: true, snapshotId: 'snapshot-a',
  });
  f.url = entry;
  const wc = {
    getURL: () => f.url, isDestroyed: () => false, focus() {},
    executeJavaScriptInIsolatedWorld: async (_, [{ code }]) => code.includes('["poll"') ? null : true,
  };
  const workspace = { rootPath: f.d.workspaceRoot };
  f.mount = () => new WebProbeController(wc, f.d, workspace, () => {}, entry);
  f.probe = f.mount();
  f.host.probeBridge = () => f.probe;
  f.clears = 0;
  f.host.roomProbe = async (_id, op) => {
    assert.equal(op, 'clear');
    f.clears++;
    f.packet = null;
  };
  f.select = (label) => f.packet = {
    token: label, label, workspace, sourceMode: 'snapshot', frozen: true, snapshotId: 'snapshot-a',
    artifact: { artifactId: 'a', entry: 'index.html', kind: 'web-static' },
    selection: { type: 'dom-area', items: [] }, excerpts: [],
  };
  return f;
}
const sentEvidence = (f) => JSON.parse(f.sent.at(-1).text.split('\n')[1]).evidence;

test('web send consumes only the accepted packet and keeps it on failed preflight', async t => {
  const installed = [];
  const f = await webRoom(t, () => ({ installed }));
  const old = f.select('原区域');
  await assert.rejects(f.ask('@小屿 看这里'));
  installed.push('codex');
  await assert.rejects(f.ask('@不存在的成员 分析'));
  const release = f.room.writerGate.begin(f.d.workspaceRoot);
  await assert.rejects(f.ask('@林夏 改这里'), /结果未知/);
  release();
  f.host.workspaceBinding.snapshots.matchesWorking = async () => false;
  await assert.rejects(f.ask('@林夏 改这里'), /历史版本只读/);
  f.host.workspaceBinding.snapshots.matchesWorking = async () => true;
  f.host.validatePacket = async () => false;
  await assert.rejects(f.ask('@小屿 分析'), /选区已失效/);
  f.host.validatePacket = async () => true;
  await assert.rejects(f.act('ask', { text:'@阿澈 不能发', files:[{ ...note, name:'../token.md' }] }));
  assert.equal(f.packet, old);
  assert.equal(f.sent.length, 0);
  assert.equal(f.clears, 0);
  f.confirmed = true;
  f.hold = true;
  const send = f.ask('@小屿 原始请求');
  await f.until(() => f.clears === 1);
  const next = f.select('后续区域');
  await f.until(() => f.sent.length === 1);
  await assert.rejects(f.ask('@小屿 忙碌'), /成员正在处理/);
  f.busy.clear();
  await send;
  assert.equal(sentEvidence(f).label, old.label);
  assert.equal(f.packet, next);
  assert.equal(f.clears, 1);
  assert.equal(f.state.rows.at(-1).job.status, 'completed');
});

test('interrupted web crop survives restart for resume, queue retains its own token and rejects drift', async t => {
  const f = await webRoom(t);
  f.hold = true;
  f.select('原选区');
  const pending = f.ask('@阿澈 分析原区').catch(e => e);
  await f.until(() => f.sent.length === 1);
  const job = f.state.rows.at(-1).job.id;
  await f.act('stop', { job, member: 'design' });
  await pending;
  await f.close();
  await f.open();
  assert.ok(f.state.rows.at(-1).savedSelection);
  const resumed = f.act('resume', { job, member: 'dev' });
  await f.until(() => f.sent.length === 2);
  assert.equal(f.confirmation, undefined);
  assert.equal(f.opened.at(-1).roomMember, 'dev');
  assert.equal(sentEvidence(f).label, '原选区');
  const queue = () => f.act('queue', { job: f.state.rows.at(-1).job.id, member: 'dev', text: '排队请求' });
  f.select('新选区');
  await queue();
  f.busy.clear();
  await resumed;
  await f.until(() => f.sent.length === 3);
  assert.equal(sentEvidence(f).label, '新选区');
  assert.equal(f.clears, 2);
  assert.equal(f.packet, null);
  await queue();
  const newer = f.select('最后选区');
  f.busy.clear();
  await f.until(() => !f.state.dock.busy && f.state.reply.error.includes('排队条件已变化'));
  assert.equal(f.sent.length, 3);
  assert.equal(f.packet, newer);
});

test('web history rejects a changed root, artifact, snapshot or origin even with no active UI selection', async t => {
  const f = await webRoom(t);
  const original = f.select('原选区');
  f.answer = JSON.stringify({ answer: '完成', assignments: [{ member: 'dev', question: '核对' }] });
  await f.ask('@林夏 计划');
  const job = f.state.rows.at(-1).job.id;
  for (const [obj, prop, value] of [
    [f.d, 'workspaceRoot', 'elsewhere'], [f.d, 'artifactId', 'other'], [f.d, 'entry', 'other.html'],
    [f.d, 'snapshotId', 'snapshot-b'], [f, 'url', 'http://127.0.0.1:9876/index.html'],
    [f, 'url', 'http://user@127.0.0.1:4321/index.html'],
  ]) {
    const before = obj[prop];
    obj[prop] = value;
    for (const action of ['review', 'delegate']) await assert.rejects(f.act(action, { job }), /选区已失效/);
    obj[prop] = before;
  }
  assert.equal(f.sent.length, 1);
  await f.act('review', { job });
  assert.equal(sentEvidence(f).label, original.label);
  f.select('明确的新选区');
  await f.act('delegate', { job });
  assert.equal(sentEvidence(f).label, '明确的新选区');
  assert.equal(f.sent.at(-1).policy, 'read-only');
});

test('C1 only the matching project and delivery can dismiss a dirty warning, retaining unrelated errors', async t => {
  const f = await fixture(t, undefined, {
    attach: () => ({ id: 'ws', unknown: () => false, update() {}, state: () => ({}), release() {} }),
    idle() {},
  });
  const root = f.d.workspaceRoot;
  f.room.delivery(root, 'A', 'target_dirty');
  assert.match(f.state.reply.error, /主目录有未提交/);
  f.room.delivery(root + '-other', 'A', 'finalized');
  f.room.delivery(root, 'B', 'finalized');
  assert.match(f.state.reply.error, /主目录有未提交/);
  f.room.delivery(root, 'A', 'finalized');
  assert.equal(f.state.reply.error, '');
  f.room.delivery(root, 'B', 'target_dirty');
  f.host.evidenceService.getError = () => '无法读取网页选区';
  f.room.delivery(root, 'B', 'finalized');
  assert.equal(f.state.reply.error, '无法读取网页选区');
});

// Hold the acknowledgement, not the generated answer. Merely entering send()
// says nothing about whether the real directory lease or driver accepted it.
function delayDeliveries(f) {
  const pending = [];
  f.agents.send = (id, input) => {
    const { promise, resolve } = Promise.withResolvers();
    pending.push({ id, input, finish: status => resolve({ status, reason: '派发受阻' }) });
    return promise;
  };
  return pending;
}

test('one web request retains the crop on all refusals and consumes once on the first actual acceptance', async t => {
  const f = await webRoom(t);
  const pending = delayDeliveries(f);
  const old = f.select('原图');
  const first = assert.rejects(f.ask('@阿澈 配色，@小屿 边界'), /未被接受/);
  await f.until(() => pending.length === 2);
  assert.equal(f.packet, old);
  pending[1].finish('not_accepted');
  pending[0].finish('not_accepted');
  await first;
  assert.equal(f.packet, old);
  assert.equal(f.clears, 0);

  const second = f.ask('@林夏 修改，@阿澈 配色，@小屿 边界');
  await f.until(() => pending.length === 5);
  for (const { input } of pending.slice(2)) assert.equal(JSON.parse(input.text.split('\n')[1]).evidence.label, '原图');
  const main = pending.find(p => p.input.policy === 'workspace-write');
  main.finish('not_accepted');
  await f.until(() => f.closed.includes(main.id));
  assert.equal(f.packet, old);
  const [a, b] = pending.slice(2).filter(p => p !== main);
  b.finish('accepted');
  await f.until(() => f.clears === 1);
  assert.equal(f.packet, null);
  const newer = f.select('新图');
  a.finish('accepted');
  await second;
  assert.equal(f.packet, newer);
  assert.equal(f.clears, 1);
  assert.deepEqual(f.state.rows.slice(-3).map(r => r.job.status).sort(), ['completed', 'completed', 'failed']);
});

test('unknown delivery keeps the web crop and the unresolved writer fence', async t => {
  const f = await webRoom(t);
  const original = f.select('原图');
  f.agents.send = async () => ({ status: 'unknown_acceptance', reason: '没有回执' });
  await assert.rejects(f.ask('@林夏 修改'), /没有回执/);
  await assert.rejects(f.ask('@林夏 重试'), /结果未知/);
  assert.equal(f.packet, original);
  assert.equal(f.clears, 0);
});

test('an old receipt cannot interrupt a drag, a replacement crop, explicit clear or a different mount/version', async t => {
  const f = await webRoom(t);
  const pending = delayDeliveries(f);
  await f.probe.attach();
  t.after(() => f.probe.reset());
  const send = async change => {
    const count = pending.length;
    const original = f.select('旧图' + count);
    const done = f.ask('@小屿 核对');
    await f.until(() => pending.length > count);
    assert.equal(f.packet, original);
    await change();
    const expected = f.packet;
    pending.at(-1).finish('accepted');
    await done;
    assert.equal(f.packet, expected);
    assert.equal(f.clears, 0);
  };
  await send(async () => assert.ok(await f.probe.setMode('area')));
  assert.equal(f.probe.selectionGesture, undefined);
  await f.probe.setMode('operate');
  await send(async () => {
    await f.probe.setMode('area');
    await f.probe.setMode('operate');
  });
  await send(() => f.select('重选完成'));
  await send(() => { f.packet = null; });
  await send(() => { f.probe = f.mount(); });
  await send(() => { f.d.snapshotId = 'snapshot-b'; });
  f.d.snapshotId = 'snapshot-a';
  await send(() => { f.d.artifactId = 'new-artifact'; });
  f.d.artifactId = 'a';
  await send(() => { f.host.ownsRoom = () => false; });
});

test('post-acceptance failure or an immediate input request never restores a sent crop', async t => {
  const f = await webRoom(t);
  const pending = delayDeliveries(f);
  f.agents.getTimeline = () => ({ turns: [{ status: 'failed', items: [] }] });
  for (const needsInput of [false, true]) {
    f.agents.roomNeedsInput = () => needsInput;
    const count = pending.length;
    const original = f.select('原图' + count);
    const done = assert.rejects(f.ask('@小屿 核对'));
    await f.until(() => pending.length > count);
    assert.equal(f.packet, original);
    pending.at(-1).finish('accepted');
    await f.until(() => f.clears === count + 1);
    await done;
    assert.equal(f.packet, null);
    assert.equal(f.state.rows.at(-1).job.status, 'failed');
  }
});

test('a pending dispatch losing model or coordinator eligibility does not consume the selected page', async t => {
  let claims = 0;
  const f = await webRoom(t, () => ({ installed: ['codex', 'claude'] }), {
    attach: () => ({ id: 'ws', unknown: () => false, update() {}, state: () => ({}), release() {} }),
    idle() {}, finish() {},
    claim: async () => { claims++; throw Error('编排权限已失效'); },
  });
  const original = f.select('保持原图');
  await assert.rejects(f.ask('@林夏 修改'), /编排权限已失效/);
  assert.equal(claims, 1);
  assert.equal(f.packet, original);
  const create = f.agents.createReady;
  f.agents.createReady = async opts => {
    const session = await create(opts);
    f.room.setPreferredCli('claude');
    return session;
  };
  await assert.rejects(f.ask('@小屿 检查'), /全局默认已变化/);
  assert.equal(f.packet, original);
  assert.equal(f.clears, 0);
  assert.equal(f.sent.length, 0);
});

async function officeRoom(t) {
  const { DocumentHost } = await import('../dist-electron/artifact-host/document-host.js');
  const { ArtifactEvidenceService } = await import('../dist-electron/artifacts/evidence-service.js');
  const { book } = await import('./fixtures/office.mjs');
  const f = await fixture(t);
  Object.assign(f.d, { kind: 'office-excel', entry: '表.xlsx', snapshotId: 'a'.repeat(64) });
  const bytes = await book();
  const events = [];
  const evidence = new ArtifactEvidenceService();
  const snapshots = f.host.workspaceBinding.snapshots;
  snapshots.readSnapshotBuffer = async () => bytes;
  const docs = new DocumentHost(
    { webContents: { send: (_, state) => events.push(state) } },
    { snapshots, scene: () => undefined },
    evidence,
  );
  const mount = () => docs.mount('a', f.d, { rootPath: f.d.workspaceRoot });
  mount();
  f.host.evidenceService = evidence;
  f.host.documents = docs;
  f.host.validatePacket = (id, token) => docs.command(id, 'validate', token);
  f.host.roomProbe = (id, op) => docs.command(id, op === 'locate' ? 'highlight' : op, active()?.token);
  const pick = (rangeA1, drag) => docs.select('a', f.d.snapshotId, { type: 'sheet-cells', sheet: '一月', rangeA1 }, drag);
  const drag = (token, action = 'start') => docs.officeDrag('a', f.d.snapshotId, action, token);
  const mode = (value) => docs.command('a', 'mode', undefined, value);
  const active = () => evidence.getActivePacket('a');
  return { f, snapshots, bytes, events, mount, pick, mode, active, drag };
}

test('office selection replaces atomically, cancellation and remount discard pending reads', async t => {
  const { snapshots, bytes, events, mount, pick, mode, active } = await officeRoom(t);
  const { packet } = await pick('C3:C3');
  await mode('area');
  assert.equal(active().token, packet.token);
  const read = Promise.withResolvers();
  snapshots.readSnapshotBuffer = () => read.promise;
  const pending = pick('A1:C3');
  await mode('operate');
  read.resolve(bytes);
  await assert.rejects(pending, /选区已变更/);
  assert.equal(active().token, packet.token);

  await mode('area');
  await assert.rejects(pick('A1:G9'), /选区无效/);
  assert.equal(active().token, packet.token);
  assert.equal(events.at(-1).mode, 'area');
  const offset = events.length;
  const stale = pick('A1:A1');
  const latest = pick('A1:C3');
  await assert.rejects(stale, /选区已变更/);
  const next = await latest;
  assert.deepEqual(events.slice(offset).map(s => [s.mode, s.packet?.token]), [['operate', next.packet.token]]);
  const old = pick('C3:C3');
  mount();
  await assert.rejects(old);
  assert.equal(active(), null);
});

test('office receipt keeps refusals retryable and protects newer gestures and slower recipients', async t => {
  const { f, pick, mode, active } = await officeRoom(t);
  const pending = delayDeliveries(f);
  const { packet } = await pick('A1:C3');
  const refused = assert.rejects(f.ask('@小屿 看表格'), /未被接受/);
  await f.until(() => pending.length === 1);
  pending[0].finish('not_accepted');
  await refused;
  assert.equal(active().token, packet.token);
  const retry = f.ask('@小屿 看表格，@阿澈 看布局');
  await f.until(() => pending.length === 3);
  pending[1].finish('accepted');
  await f.until(() => active() === null);
  assert.equal(await pending[2].input.validateBeforeDispatch(), true);
  const next = await pick('C3:C3');
  pending[2].finish('accepted');
  await retry;
  assert.equal(active().token, next.packet.token);

  const late = f.ask('@小屿 再检查');
  await f.until(() => pending.length === 4);
  await mode('area');
  await mode('operate');
  pending[3].finish('accepted');
  await late;
  assert.equal(active().token, next.packet.token);
});

test('office pointerdown supersedes a read before pointerup, including Escape and abandoned drags', async t => {
  const { snapshots, bytes, events, pick, mode, active, drag } = await officeRoom(t);
  const { packet } = await pick('B2:B2');
  for (const cancel of [true, false]) {
    await mode('area');
    const offset = events.length;
    const read = Promise.withResolvers();
    snapshots.readSnapshotBuffer = () => read.promise;
    drag('first');
    const stale = pick('C3:C3', 'first');
    drag('second');
    read.resolve(bytes);
    await assert.rejects(stale, /选区已变更/);
    assert.equal(events.length, offset);
    assert.equal(active().token, packet.token);
    assert.equal(drag('first', 'cancel'), false);
    if (cancel) {
      await mode('operate');
      await assert.rejects(pick('A1:B2', 'second'), /选区已变更/);
      assert.equal(active().token, packet.token);
      drag('left-grid');
      assert.equal(drag('left-grid', 'cancel'), true);
      await assert.rejects(pick('A1:B2', 'left-grid'), /选区已变更/);
    } else {
      const latest = await pick('A1:B2', 'second');
      assert.deepEqual(events.slice(offset).map(s => [s.mode, s.packet?.token]), [['operate', latest.packet.token]]);
    }
  }
});

test('office sends cannot fall back to text or to a retained packet while the next pick is pending', async t => {
  const { f, pick, drag, active, snapshots, bytes } = await officeRoom(t);
  for (const prior of [false, true]) {
    const old = prior && (await pick('C3:C3')).packet;
    const read = Promise.withResolvers();
    snapshots.readSnapshotBuffer = () => read.promise;
    drag('new');
    const before = f.sent.length;
    await assert.rejects(f.ask('@小屿 看这里'), /选区尚未就绪/);
    const latest = pick('A1:B2', 'new');
    await assert.rejects(f.ask('@小屿 看这里'), /选区尚未就绪/);
    assert.equal(f.sent.length, before);
    if (old) {
      assert.equal(active().token, old.token);
      assert.equal(await f.host.validatePacket('a', old.token), false);
    }
    read.resolve(bytes);
    await latest;
    assert.equal(f.sent.length, before);
    await f.ask('@小屿 看这里');
    assert.equal(f.sent.length, before + 1);
    assert.equal(JSON.parse(f.sent.at(-1).text.split('\n')[1]).evidence.selection.rangeA1, 'A1:B2');
    assert.equal(active(), null);
  }
});

test('office pre-dispatch guards and late receipts respect a subsequent direct pick in either order', async t => {
  const { f, pick, drag, active, snapshots, bytes } = await officeRoom(t);
  const pending = delayDeliveries(f);
  for (const receiptFirst of [true, false]) {
    const { packet } = await pick('C3:C3');
    const ask = f.ask('@小屿 看单格');
    await f.until(() => pending.length);
    const { input, finish } = pending.shift();
    assert.equal(await input.validateBeforeDispatch(), true);
    const read = Promise.withResolvers();
    snapshots.readSnapshotBuffer = () => read.promise;
    drag('direct');
    const latest = pick('A1:B2', 'direct');
    assert.equal(input.dispatchAllowed(), false);
    assert.equal(await input.validateBeforeDispatch(), false);
    if (receiptFirst) {
      finish('accepted');
      await ask;
      assert.equal(active().token, packet.token);
    }
    read.resolve(bytes);
    const next = await latest;
    if (!receiptFirst) {
      finish('accepted');
      await ask;
    }
    assert.equal(active().token, next.packet.token);
  }
});
