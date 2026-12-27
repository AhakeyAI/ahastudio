import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, parse } from 'node:path';
import { runtimeStore } from './helpers/sqlite-runtime.mjs';
import { RoomWriterGate, roomTarget } from '../dist-electron/artifact-host/room-writer-gate.js';
import { RoomRelocate, overlaps } from '../dist-electron/artifact-host/room-relocate.js';
import { RoomWatch } from '../dist-electron/artifact-host/room-watch.js';
import { WorkstreamTaskStore } from '../dist-electron/workstream/workstream-tasks.js';
import { ArtifactWorkspaceBinding } from '../dist-electron/artifacts/workspace-binding.js';
import { WorkspaceWriteMutex, writeScopeKey } from '../dist-electron/agent-runtime/workspace-write-mutex.js';
import { roomDemo } from '../dist-electron/artifact-host/room-demo.js';
import { WorkspaceSnapshotManager } from '../dist-electron/snapshots/snapshot-manager.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';

function temp(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'room-r3-')));
  t.after(() => rmSync(base, { force: true, recursive: true, maxRetries: 5 }));
  return base;
}
test('activity renews a room timer up to the absolute deadline and never after stop', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  let count = 0;
  const watch = new RoomWatch(() => count++, 30, 60);
  watch.renew();
  t.mock.timers.tick(25);
  watch.renew();
  t.mock.timers.tick(25);
  watch.renew();
  assert.equal(count, 0);
  t.mock.timers.tick(10);
  assert.equal(count, 1);
  watch.renew();
  t.mock.timers.tick(100);
  assert.equal(count, 1);
  const canceled = new RoomWatch(() => count++);
  canceled.renew();
  canceled.stop();
  t.mock.timers.tick(700000);
  assert.equal(count, 1);
});
test('demo installs only the packaged tickets asset under private runtime', async (t) => {
  const base = temp(t),
    demo = await roomDemo(base);
  assert.deepEqual(
    readFileSync(join(demo.root, 'tickets.html')),
    readFileSync(new URL('./fixtures/room-tickets.html', import.meta.url)),
  );
  assert.ok(demo.root.startsWith(join(base, 'room-demos')));
});
for (const changed of [true, false])
  test(
    'legacy workbench tasks, SQLite identity, writer lock and relocation changed=' + changed,
    async (t) => {
      const base = temp(t),
        root = join(base, 'project'),
        dest = join(base, 'new'),
        profile = join(base, 'profile');
      mkdirSync(root);
      mkdirSync(profile);
      writeFileSync(join(root, 'file'), 'before');
      const store = await runtimeStore(t, base);
      const ws = store.createWorkstream({
        title: 'test',
        orchestratorCwd: root,
        repos: [{ rootPath: root, label: 'demo', kind: 'folder', gitState: 'none' }],
      });
      store.setActiveWorkstream(ws.id);
      const tasks = new WorkstreamTaskStore(store);
      const fields = { roomMessageId: 'legacy', requiresSnapshot: true, postSnapshotId: 'old' };
      const ticket = tasks.createTask(ws.id, { title: 'legacy record', fields });
      tasks.updateTask(ws.id, ticket.id, { status: 'done' });
      assert.deepEqual(tasks.readTask(ws.id, ticket.id).fields, fields);
      const gate = new RoomWriterGate();
      const finish = gate.begin(root);
      gate.markUnknown(root);
      let exit;
      finish(
        new Promise((resolve) => {
          exit = resolve;
        }),
      );
      assert.throws(() => gate.confirm(root), /仍在等待/);
      assert.throws(() => gate.begin(root), /尚未结算/);
      exit();
      await Promise.resolve();
      assert.throws(() => gate.begin(root), /尚未结算/);
      gate.confirm(root);
      assert.equal(gate.blocked(root), false);
      const mutex = new WorkspaceWriteMutex();
      const binding = new ArtifactWorkspaceBinding(
        { measureWorkingDigest: async (root) => ({ dirtyHash: readFileSync(join(root, 'file'), 'utf8') }) },
        profile,
      );
      let choice = dest,
        approved = false,
        count = 0;
      const service = new RoomRelocate(
        store,
        binding,
        mutex,
        profile,
        async () => choice,
        async () => {
          count++;
          return approved;
        },
        () => false,
      );
      assert.equal((await service.check(ws.id, true)).valid, true);
      assert.throws(() => service.unavailableRoot(ws.id), /目录已恢复/);
      const lease = mutex.tryAcquire(writeScopeKey(root), 'hold', 'worker', () => {});
      renameSync(root, dest);
      if (changed) writeFileSync(join(dest, 'file'), 'after');
      assert.equal(service.valid(root), false);
      assert.equal(service.unavailableRoot(ws.id), root);
      mkdirSync(root);
      assert.equal(
        service.unavailableRoot(ws.id),
        root,
        'a replacement must not revive the old authorization',
      );
      rmSync(root, { recursive: true });
      await assert.rejects(service.move(ws.id), /运行/);
      lease.release();
      assert.equal(overlaps(root, [join(root, 'sub')]), true);
      assert.throws(() => overlaps(root, [root]));
      const link = join(base, 'link');
      symlinkSync(dest, link, 'junction');
      for (choice of [profile, homedir(), parse(base).root, link]) await assert.rejects(service.move(ws.id));
      choice = dest;
      if (changed) {
        assert.deepEqual(await service.move(ws.id), {});
        assert.equal(store.getWorkstream(ws.id).repos[0].rootPath, root);
      }
      approved = true;
      const promise = service.move(ws.id);
      await assert.rejects(service.move(ws.id), /正在重定位/);
      assert.equal((await promise).workstream.id, ws.id);
      assert.equal(count, changed ? 2 : 0);
      assert.equal(service.history(dest), root);
      store.close();
      const loaded = await runtimeStore(t, base);
      assert.equal(loaded.getWorkstream(ws.id).repos[0].rootPath, dest);
      assert.equal(loaded.getWorkstream(ws.id).orchestratorCwd, dest);
      assert.equal(new WorkstreamTaskStore(loaded).readTask(ws.id, ticket.id).status, 'done');
      loaded.close();
    },
  );

for (const promotion of [
  'existing',
  'clean',
  'early',
  'drift',
  'activation',
  'wrong',
  'late',
  'fail',
  'masked',
  'stale',
  'switched',
])
  test('direct writer refresh and first artifact promotion ' + promotion, async (t) => {
    const early = promotion === 'early';
    const { RoomHost } = await import('../dist-electron/artifact-host/room-host.js');
    const { EventEmitter } = await import('node:events');
    const base = temp(t),
      root = join(base, 'project'),
      profile = join(base, 'profile');
    mkdirSync(root);
    mkdirSync(profile);
    const { openProfile } = await import('../dist-electron/persistence/sqlite/client.js');
    const { WebSurfaceAdapter, webDescriptor } = await import(
      '../dist-electron/artifacts/adapters/web-surface-adapter.js'
    );
    const a = webDescriptor(root, 'web-static', 'index.html');
    const b = webDescriptor(root, 'web-static', 'second.html');
    const { centeredRoom } = await import('../dist-electron/artifact-host/room-state-service.js');
    const { WorkspaceSnapshotManager } = await import('../dist-electron/snapshots/snapshot-manager.js');
    const { ArtifactViewHost } = await import('../dist-electron/artifact-host/artifact-view-host.js');
    const db = await openProfile(join(base, 'snapdb'));
    t.after(() => db.close());
    const snapshots = new WorkspaceSnapshotManager(db.appState, join(base, 'blobs'));
    const promoting = ['clean', 'early', 'drift', 'activation'].includes(promotion);
    let activation = 0,
      version;
    let current = promoting ? centeredRoom(root) : a,
      state,
      wc,
      turns = 0,
      snapshot,
      attempts = 0,
      mode = promotion,
      hide,
      show,
      resumed;
    const adapter = new WebSurfaceAdapter({ snapshots });
    const mount = async () => {
      const prepared = await adapter.prepare(a, { snapshotId: 'working' });
      t.after(() => adapter.dispose(prepared.instanceId));
      current = prepared.descriptor;
    };
    const stages = {
      detached: new Map(),
      centered: new Map([['a', current]]),
      ownsRoom: () => true,
      detect: async () => ({ artifacts: [a] }),
      open: async (_, instanceId) => {
        hide();
        if (early) writeFileSync(join(root, 'drift.txt'), 'changed');
        await mount();
        assert.equal(current.snapshotId === version, !early);
        if (promotion === 'activation') activation++;
        if (!early && promotion !== 'clean') writeFileSync(join(root, 'drift.txt'), 'changed');
        return { instanceId, descriptor: current, state: {} };
      },
      win: { webContents: { send() {} } },
    };
    const host = {
      promote: (id, visible) => ArtifactViewHost.prototype.promote.call(stages, id, visible),
      descriptor: () => current,
      ownsRoom: () => true,
      versions: async () => ({ snapshots: [] }),
      evidenceService: { getActivePacket() {}, onSelectionChange: () => () => {} },
      layers: {
        registerFloatingOverlay: (_, spec) => {
          show = () => spec.visibility(true);
          hide = promoting ? spec.onHide : () => spec.visibility(false);
          wc = Object.assign(new EventEmitter(), {
            ipc: new EventEmitter(),
            mainFrame: {},
            isDestroyed: () => false,
            send: (_, s) => {
              if (s.rows) {
                state = s;
                resumed?.();
              }
            },
            session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} },
          });
          return {
            ready: new Promise(() => {}), // A suppressed dock must never delay a sidebar.
            dispose() {
              wc.emit('destroyed');
            },
            resize() {},
            view: { webContents: wc, getVisible: () => true },
          };
        },
      },
      workspaceBinding: {
        snapshots: promoting ? snapshots : { matchesWorking: async () => true },
        switchVersion: async (id) => {
          attempts++;
          if (mode === 'fail') throw Error('offline');
          if (promoting) await mount();
          if (mode === 'late') hide();
          return { instanceId: id, descriptor: mode === 'wrong' ? b : current };
        },
      },
    };
    const agents = {
      createReady: async (o) => {
        snapshot = o.roomSnapshot;
        return { id: 'writer', policy: o.policy, permission: { readOnly: false } };
      },
      send: async () => {
        turns++;
        return { status: 'accepted' };
      },
      sessionBusy: () => false,
      getTimeline: () => ({
        turns: [{ status: 'completed', items: [{ kind: 'message', role: 'assistant', text: 'ok' }] }],
      }),
      close: async () => {
        if (promoting) writeFileSync(join(root, 'index.html'), 'hello');
        version = promoting
          ? (await snapshots.capture(root, { trigger: 'post-turn' })).snapshot.snapshotId
          : 'a'.repeat(64);
        snapshot('turn', version);
      },
    };
    const room = new RoomHost(
      agents,
      profile,
      () => null,
      new Set(),
      () => false,
      undefined,
      undefined,
      () => activation,
    );
    t.after(() => room.closeAll());
    await room.toggle(host, 'a', true);
    const masked = ['masked', 'stale', 'switched'].includes(promotion);
    if (masked) hide();
    await room.action('a', 'ask', '@主助手 TASK-1 和 TASK-2 请修复');
    assert.equal(turns, 1);
    if (masked) {
      assert.equal(attempts, 0);
      assert.equal(state.reply.error, '');
      assert.equal(state.dock.busy, false);
      if (promotion === 'stale') activation++;
      if (promotion === 'switched') current = b;
      const settled = new Promise((resolve) => {
        resumed = resolve;
      });
      show();
      show();
      await settled;
      if (promotion === 'stale') await assert.rejects(room.action('a', 'ask', '不可发送'), /重新打开/);
      await room.closeAll();
    }
    assert.equal(attempts, promoting || ['stale', 'switched'].includes(promotion) ? 0 : 1);
    assert.equal(state.rows.at(-1).text, 'ok');
    assert.equal(state.dock.busy, false);
    if (promoting) {
      assert.equal(stages.centered.size, 0);
      assert.equal(roomTarget(current), roomTarget(a));
    }
    if (['early', 'drift', 'activation', 'wrong', 'fail', 'switched'].includes(promotion))
      assert.match(state.reply.error, /回复已保存.*重新打开预览/);
    else assert.equal(state.reply.error, '');
    assert.doesNotMatch(state.reply.error, /Error:|offline|讨论室已隐藏/);
    const { RoomHistory } = await import('../dist-electron/artifact-host/room-turn.js');
    const rows = await new RoomHistory(profile, root).load();
    assert.equal(rows[0].execution.version, version);
    assert.equal(!!rows[0].execution.refreshed, ['existing', 'clean', 'late', 'masked'].includes(promotion));
    assert.equal(rows[1].text, 'ok');
  });

for (const kind of ['folder', 'git'])
  test('R4 changing content during the final Git probe invalidates a ' + kind + ' relocation', async (t) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'room-r4-')));
    const old = join(base, 'old'), dest = join(base, 'moved'), dir = join(base, 'private');
    mkdirSync(old);
    writeFileSync(join(old, 'index.html'), 'same');
    execFileSync('git', ['init', '-q', '-b', 'r4', old]);
    const profile = await openProfile(dir);
    t.after(async () => {
      await profile.close();
      rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    });
    const store = await runtimeStore(t, base);
    const ws = store.createWorkstream({ title: 'race', orchestratorCwd: old, repos: [{
      rootPath: old, label: 'local', kind, gitState: kind === 'git' ? 'unborn' : 'none',
    }] });
    store.setActiveWorkstream(ws.id);
    const binding = new ArtifactWorkspaceBinding(new WorkspaceSnapshotManager(profile.appState, join(base, 'store')), dir);
    const inspect = binding.inspect.bind(binding);
    let probes = 0, confirmations = 0;
    binding.inspect = (root) => {
      const result = inspect(root);
      if (root === dest && ++probes === 2) writeFileSync(join(dest, 'index.html'), 'altered');
      return result;
    };
    const service = new RoomRelocate(store, binding, new WorkspaceWriteMutex(), dir, async () => dest,
      async () => { confirmations++; return false; }, () => false);
    await service.check(ws.id, true);
    renameSync(old, dest);
    await assert.rejects(service.move(ws.id), /目录内容已变化/);
    assert.equal(confirmations, 0);
    assert.deepEqual(await service.move(ws.id), {});
    assert.equal(confirmations, 1);
    await store.flushDurable();
    store.close();
    const loaded = await runtimeStore(t, base);
    assert.deepEqual(loaded.getWorkstream(ws.id).repos, ws.repos);
    loaded.close();
  });

test('R4 invalid folder binding upgrades only at a verified Git root and persists with the original identity', async (t) => {
  const base = temp(t), old = join(base, 'old'), dest = join(base, 'git'), profile = join(base, 'private');
  mkdirSync(old);
  const store = await runtimeStore(t, base);
  const ws = store.createWorkstream({ title: 'upgrade', orchestratorCwd: old,
    repos: [{ rootPath: old, label: 'local', kind: 'folder', gitState: 'none' }] });
  store.setActiveWorkstream(ws.id);
  const mutex = new WorkspaceWriteMutex();
  let picked = dest, confirm = () => true;
  const binding = new ArtifactWorkspaceBinding({ measureWorkingDigest: async (root) => ({ dirtyHash: root }) }, profile);
  const service = new RoomRelocate(store, binding, mutex, profile, async () => picked, async () => confirm(), () => false);
  await service.check(ws.id, true);
  await assert.rejects(service.move(ws.id), /原目录仍然有效/);
  renameSync(old, dest);
  execFileSync('git', ['init', '-q', '-b', 'r4-branch', dest]);
  picked = join(dest, 'nested');
  mkdirSync(picked);
  await assert.rejects(service.move(ws.id), /真实项目目录/);
  picked = dest;
  confirm = () => false;
  assert.deepEqual(await service.move(ws.id), {});
  confirm = () => {
    renameSync(dest, join(base, 'moved-again'));
    mkdirSync(dest);
    return true;
  };
  await assert.rejects(service.move(ws.id), /已变化/);
  assert.equal(store.getWorkstream(ws.id).repos[0].rootPath, old);
  assert.equal(store.getWorkstream(ws.id).repos[0].kind, 'folder');
  picked = join(base, 'moved-again');
  confirm = () => true;
  const lease = mutex.tryAcquire(writeScopeKey(picked), 'held', 'agent', () => {});
  await assert.rejects(service.move(ws.id), /占用/);
  lease.release();
  await service.move(ws.id);
  assert.equal(service.history(picked), old);
  store.close();
  const loaded = await runtimeStore(t, base);
  const [repo] = loaded.getWorkstream(ws.id).repos;
  assert.equal(repo.repoId, ws.repos[0].repoId);
  assert.equal(repo.rootPath, picked);
  assert.equal(repo.kind, 'git');
  assert.equal(repo.gitState, 'unborn');
  assert.equal(repo.defaultBranch, 'r4-branch');
  const moveBack = new RoomRelocate(loaded, binding, mutex, profile, async () => dest, async () => true, () => false);
  renameSync(picked, join(base, 'git-away'));
  await assert.rejects(moveBack.move(ws.id), /真实项目目录/);
  assert.equal(loaded.getWorkstream(ws.id).repos[0].rootPath, picked);
  loaded.close();
});
