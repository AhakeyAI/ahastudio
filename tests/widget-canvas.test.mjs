import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { join, dirname } from 'node:path';
import { memoryProfile } from './helpers/memory-profile.mjs';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import {
  createProfileBackup,
  prepareRestore,
  requestRestore,
  applyPendingRestore,
} from '../dist-electron/persistence/profile-backup.js';
import { WidgetStore } from '../dist-electron/widgets/widget-store.js';
import { WidgetFrames } from '../dist-electron/widgets/widget-frames.js';

const set = (value) => [['s', ['n'], value]];
async function setup(t) {
  const p = await memoryProfile(t, 'aha-canvas-');
  const store = await WidgetStore.open(p.database, () => true);
  const { id } = await store.create('chat', '稿件', '<b>one</b>');
  await store.setCanvasPinned(id, true);
  await store.changeState(id, set(10));
  await store.write(id, { edits: [{ old: 'one', new: 'two' }] });
  await store.changeState(id, set(20));
  return { ...p, store, id, dir: dirname(p.root) };
}

test('canvas keeps old versions immutable, and commits a restore as a new version with the chosen data', async (t) => {
  const { store, id, database } = await setup(t);
  const old = await store.inspect(id, 1);
  assert.deepEqual(old.state.value, { n: 10 });
  assert.ok(old.snapshotAt);
  assert.equal((await store.inspect(id, 2)).snapshotAt, null);
  assert.equal((await store.inspect(id, 1)).snapshotAt, old.snapshotAt);
  await store.setNetwork(id, false);
  await store.changeState(id, set(21));
  await assert.rejects(store.restore(id, 1, old.latest, old.revision, 'snapshot'), /stale/);
  await store.write(id, { html: 'three' });
  await assert.rejects(store.restore(id, 1, 2, 3, 'keep'), /stale/);
  const result = await store.restore(id, 1, 3, 3, 'snapshot');
  assert.equal(result.latest, 4);
  assert.equal(result.network, false);
  assert.equal(result.pinned, true);
  assert.equal((await store.inspect(id, 4)).restoredFrom, 1);
  assert.equal(await store.html(id), '<b>one</b>');
  assert.deepEqual(await store.state(id), { revision: 4, value: { n: 10 } });
  assert.deepEqual((await store.inspect(id, 3)).state.value, { n: 21 });
  assert.equal((await store.inspect(id, 2)).html, '<b>two</b>');
  await store.removeSession('chat');
  assert.deepEqual(await database.readWidgets(), []);
  for (const version of [1, 2, 3, 4]) {
    assert.deepEqual(await database.readWidgetVersion({ id, version }), {
      html: null,
      restoredFrom: null,
      snapshot: null,
    });
  }
});

test('a failed insert after state and snapshot writes rolls back without broadcasting, legacy history is never invented', async (t) => {
  const { store, id, dir, database } = await setup(t);
  const db = new DatabaseSync(join(dir, 'app-state.db'));
  try {
    const events = [];
    store.onChange((e) => events.push(e));
    db.exec(
      "CREATE TRIGGER fail_canvas BEFORE INSERT ON state_documents WHEN new.domain LIKE 'widget-html:%:3' BEGIN SELECT RAISE(ABORT,'test rollback'); END",
    );
    await assert.rejects(store.restore(id, 1, 2, 2, 'snapshot'));
    assert.equal(store.get(id).latest, 2);
    assert.deepEqual(await store.state(id), { revision: 2, value: { n: 20 } });
    assert.equal((await database.readWidgetVersion({ id, version: 2 })).snapshot, null);
    assert.equal(await database.readWidgetHtml({ id, version: 3 }), null);
    assert.deepEqual(events, []);
    db.exec('DROP TRIGGER fail_canvas');
    db.prepare('DELETE FROM state_documents WHERE domain=?').run('widget-snapshot:' + id + ':1');
  } finally {
    db.close();
  }
  const legacy = await store.inspect(id, 1);
  assert.equal(legacy.snapshotAt, null);
  assert.deepEqual(legacy.state.value, {});
  await assert.rejects(store.restore(id, 1, 2, 2, 'snapshot'));
  await store.restore(id, 1, 2, 2, 'keep');
  assert.deepEqual((await store.state(id)).value, { n: 20 });
  await store.restore(id, 1, 3, 3, 'empty');
  assert.deepEqual((await store.state(id)).value, {});
  assert.equal((await store.inspect(id, 1)).snapshotAt, null);
});

test('canvas history is offline and cannot become live through ready, presence or a named run; queued stale writes fail', async (t) => {
  const { store, id } = await setup(t);
  const events = [];
  const frames = new WidgetFrames(store, (e) => events.push(e));
  await store.setNetwork(id, true);
  const input = { id, theme: { dark: false, vars: {} }, place: 'canvas' };
  const history = frames.open({ ...input, version: 1 });
  assert.equal(history.network, false);
  assert.match((await frames.page(history.url)).headers.get('content-security-policy'), /connect-src 'none'/);
  frames.update(history.frame, { ready: true });
  assert.equal(frames.owner(history.frame), null);
  assert.equal(frames.update(history.frame, { value: 'secret' }), false);
  assert.deepEqual(frames.windows(id), []);
  assert.equal(await frames.shown(id, 1, 1), false);
  const run = (frame) => frames.run(id, { frame, code: 'x', waitMs: 100 });
  assert.equal((await run(history.frame)).ok, false);
  const card = frames.open({ ...input, place: 'inline' });
  const live = frames.open(input);
  assert.equal((await frames.page(card.url)).status, 404);
  frames.update(live.frame, { ready: true, visible: false });
  assert.equal((await run()).ok, false);
  assert.equal((await run(live.frame)).ok, false);
  assert.equal(events.filter((e) => e.kind === 'run').length, 0);
  frames.update(live.frame, { visible: true });
  const running = run(live.frame);
  assert.equal(events.at(-1).kind, 'run');
  let ownerAtCommit;
  store.onChange(() => {
    ownerAtCommit = frames.owner(live.frame);
  });
  const writing = store.write(id, { html: 'v3' });
  const late = store.changeState(id, set(99), (rev) => rev === 2 && !!frames.owner(live.frame));
  await writing;
  assert.equal(ownerAtCommit, null);
  await assert.rejects(late, /stale/);
  assert.equal((await running).ok, false);
  assert.equal((await frames.page(live.url)).status, 404);
  assert.deepEqual((await store.state(id)).value, { n: 20 });
  await store.remove(id);
  assert.equal((await frames.page(history.url)).status, 404);
});

test('hiding a canvas fences a pending run and showing it wakes a waiting caller', async (t) => {
  const { store, id } = await setup(t);
  const events = [];
  const frames = new WidgetFrames(store, (e) => events.push(e));
  const { frame } = frames.open({ id, place: 'canvas', theme: { dark: false, vars: {} } });
  frames.update(frame, { ready: true });
  const pending = frames.run(id, { frame, code: 'return 42', waitMs: 500 });
  const owner = frames.owner(frame);
  const { call } = events.at(-1);
  frames.update(frame, { visible: false });
  const accepted = frames.answer(frame, call, { ok: true, json: '42' });
  const shown = frames.shown(id, 2, 80);
  frames.update(frame, { visible: true });
  assert.deepEqual([accepted, (await pending).ok, await shown], [false, false, true]);
  assert.notEqual(frames.owner(frame), owner);
  const committed = store.changeState(id, set(25));
  const validation = store.validate(id, 2, 2, () => true);
  await committed;
  assert.equal(await validation, false);
});

test('a frame closed while its error is queued cannot change the widget error record', async (t) => {
  const { store, id } = await setup(t);
  const frames = new WidgetFrames(store, () => {});
  const { frame } = frames.open({ id, place: 'canvas', theme: { dark: false, vars: {} } });
  frames.update(frame, { ready: true });
  const delayed = store.reportError(id, 2, 'console', 'closed view', () => !!frames.owner(frame));
  frames.close(frame);
  await delayed;
  assert.deepEqual(store.get(id).errors, []);
});

test('a queued restore aborts if the historical preview is closed before commit', async (t) => {
  const { store, id } = await setup(t);
  const frames = new WidgetFrames(store, () => {});
  const { frame } = frames.open({ id, version: 1, place: 'canvas', theme: { dark: false, vars: {} } });
  frames.update(frame, { ready: true });
  assert.ok(frames.canvas(frame, id, 1));
  const delayed = store.restore(id, 1, 2, 2, 'snapshot', () => frames.canvas(frame, id, 1));
  frames.close(frame);
  await assert.rejects(delayed, /stale/);
  assert.equal(store.get(id).latest, 2);
  assert.equal((await store.inspect(id, 2)).snapshotAt, null);
  assert.deepEqual((await store.state(id)).value, { n: 20 });
});

test('Profile backup and restore preserve canvas pins, JSON snapshots and restore provenance', async (t) => {
  const { store, id, profile, dir } = await setup(t);
  await store.restore(id, 1, 2, 2, 'snapshot');
  const profilesRoot = join(dirname(dir), 'profiles');
  const gen = await createProfileBackup(profile, { profileRoot: dir, backupsRoot: join(dir, 'backups') });
  await store.remove(id);
  const prepared = await prepareRestore({ generationDir: gen.dir, profilesRoot, openProfile });
  requestRestore(profilesRoot, prepared);
  assert.equal((await applyPendingRestore(profilesRoot)).applied, true);
  const recovered = await openProfile(join(profilesRoot, 'default'));
  try {
    const again = await WidgetStore.open(recovered.appState, () => true);
    assert.equal(again.get(id).pinned, true);
    assert.deepEqual((await again.inspect(id, 2)).state.value, { n: 20 });
    assert.equal((await again.inspect(id, 3)).restoredFrom, 1);
    assert.deepEqual((await again.state(id)).value, { n: 10 });
  } finally {
    await recovered.close();
  }
});
