import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import test from 'node:test';
import { CollaborationStorage } from '../dist-electron/collaboration/storage.js';
import { CollaborationConfiguration } from '../dist-electron/collaboration/configuration.js';

async function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aha-location-')));
  const [user, program, first, second] = ['control', 'program', '中文 空格', 'second'].map(name => {
    const dir = join(base, name);
    mkdirSync(dir);
    return dir;
  });
  const db = await openProfile(join(user, 'profile'));
  t.after(async () => {
    await db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 6 });
  });
  const start = () => CollaborationStorage.openRegistry(user, db.appState, program);
  const initial = await start();
  initial.select(first);
  await initial.flush();
  return { base, user, program, first, second, start, db };
}

const worker = '1'.repeat(64);
const review = '2'.repeat(20);
const project = 'prj_' + randomUUID();

test('worker fence and pending result survive switches, missing disk and replacement volume', async t => {
  const { base, first, second, start } = await fixture(t);
  const a = await start();
  const dir = a.path('workers', worker, true);
  mkdirSync(dir);
  writeFileSync(join(dir, 'pending'), 'only-result');
  const unclaimed = 'prj_' + randomUUID();
  assert.equal(a.repositories(unclaimed, false), join(first, 'repos'));
  const github = a.repositories(project);
  assert.equal(github, join(first, 'repos'));
  a.select(second);
  assert.equal(a.active, first);
  await a.flush();
  const b = await start();
  assert.equal(b.active, second);
  assert.equal(b.repositories(project), github);
  assert.equal(b.repositories(unclaimed), join(second, 'repos'));
  assert.equal(b.repositories('prj_' + randomUUID()), join(second, 'repos'));
  assert.equal(b.path('workers', worker), dir);
  assert.throws(() => b.path('workers', worker, true));
  const offline = join(base, 'offline');
  renameSync(first, offline);
  assert.throws(() => b.path('workers', worker, true));
  assert.ok(!existsSync(first));
  assert.equal(b.path('reviews', review, true), join(second, 'reviews', review));
  mkdirSync(first);
  assert.throws(() => b.path('workers', worker));
  renameSync(first, join(base, 'empty'));
  renameSync(offline, first);
  b.select(first);
  await b.flush();
  assert.equal(readFileSync(join((await start()).path('workers', worker), 'pending'), 'utf8'), 'only-result');
  assert.equal((await (await start()).usage()).sizes.workers, 11);
  renameSync(dir, dir + '-missing');
  assert.throws(() => b.path('workers', worker, true));
});

test('retired paths are not adopted for new allocations', async t => {
  const { user, first, start } = await fixture(t);
  for (const name of ['remote-worker-intents', 'remote-review']) mkdirSync(join(user, name, worker), { recursive: true });
  const storage = await start();
  assert.equal(storage.path('workers', worker), join(first, 'workers', worker));
  assert.equal(storage.path('reviews', worker), join(first, 'reviews', worker));
  assert.throws(() => storage.checkManaged(project, join(first, 'repos', 'local-' + project)));
  assert.ok(!existsSync(join(first, 'repos')));
  assert.deepEqual(storage.view().previous, []);
});

test('storage rejects repository children, linked worktrees, symlink escapes and damaged registry', async t => {
  const { base, first, second, user, program, start, db } = await fixture(t);
  const storage = await start();
  const repo = join(base, 'git');
  const linked = join(base, 'linked');
  const git = (...args) => execFileSync('git', args, { cwd: base, windowsHide: true, stdio: 'pipe' });
  git('init', repo);
  git('-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'base');
  git('-C', repo, 'worktree', 'add', '--detach', linked);
  for (const dir of [linked, repo, program, user, first]) {
    const child = join(dir, 'empty');
    mkdirSync(child);
    assert.throws(() => storage.select(child));
  }
  for (const path of [parse(base).root, program, user, base, '..']) assert.throws(() => storage.select(path));
  assert.throws(() => storage.path('reviews', '..', true));
  symlinkSync(second, join(first, 'workers'), 'junction');
  assert.throws(() => storage.path('workers', worker, true));
  await assert.rejects(storage.usage());
  assert.ok(!existsSync(join(second, worker)));
  const { revision } = await db.appState.readCollaboration('storage');
  await db.appState.saveCollaboration('storage', revision, { invalid: true });
  const damaged = await start();
  assert.match(damaged.view().error, /损坏/);
  assert.throws(() => damaged.path('workers', worker, true));
  assert.throws(() => damaged.select(second));
  assert.deepEqual((await db.appState.readCollaboration('storage')).document, { invalid: true });
});

test('switching storage and task acceptance preserves authorization choices', async t => {
  const { start, first, second } = await fixture(t);
  let device = { config: { acceptingTasks: true }, autoPrepare: { directory: first, enabled: true,
    allowRemotePush: false, allowOriginApproval: false, revision: 5 } };
  const state = { device: () => device, updateDevice: async (_, update) => { device = update(device); } };
  const config = async () => new CollaborationConfiguration(state, () => ({ key: 'local' }), () => [], () => {},
    undefined, undefined, await start());
  const previous = await config();
  previous.storage.select(second);
  assert.equal(previous.getAutoPrepare().directory, join(first, 'repos'));
  await previous.storage.flush();
  const current = await config();
  await current.configureDevice(false);
  await current.configureDevice(true);
  assert.deepEqual(current.getAutoPrepare(), { directory: join(second, 'repos'), enabled: true,
    allowRemotePush: false, allowOriginApproval: false, revision: 7 });
});

test('only a reserved, never mounted local repository may receive its first baseline', async t => {
  const { first, second, start } = await fixture(t);
  const storage = await start();
  const path = storage.path('repos', 'local-' + project, true);
  storage.select(second);
  await storage.flush();
  const next = await start();
  next.checkManaged(project, path);
  assert.equal(dirname(path), join(first, 'repos'));
  mkdirSync(path);
  next.checkManaged(project, path);
  renameSync(path, path + '-offline');
  assert.throws(() => next.checkManaged(project, path), /缺失/);
  assert.ok(!existsSync(join(second, 'repos')));
});

test('invalid nested permissions prevent registration, connection and authorization without rewriting the record', async t => {
  const { db, first } = await fixture(t);
  const { CollaborationService } = await import('../dist-electron/collaboration/service.js');
  const { CollaborationState } = await import('../dist-electron/collaboration/state.js');
  const device = {
    registrationRequestId: 'reg', deviceId: 'b', config: { acceptingTasks: true },
    projects: { p: { projectId: 'p', mount: { path: first }, authorized: true, allowRemotePush: false, revision: 1 } },
    autoPrepare: { directory: first, revision: 1, enabled: false, allowRemotePush: false, allowOriginApproval: false },
  };
  const save = (revision, row) => db.appState.saveCollaboration('devices', revision, { version: 1, devices: { local: row } });
  let revision = await save(0, device);
  await new CollaborationState(db.appState).load();
  for (const [section, keys] of [['autoPrepare', ['enabled', 'allowRemotePush', 'allowOriginApproval']],
    ['projects', ['authorized', 'allowRemotePush', 'allowOriginApproval', 'managed']]]) {
    for (const key of keys) {
      const broken = structuredClone(device);
      (section === 'projects' ? broken.projects.p : broken.autoPrepare)[key] = 'false';
      revision = await save(revision, broken);
      await assert.rejects(new CollaborationState(db.appState).load(), /记录损坏/);
    }
  }
  const fetch = t.mock.fn();
  const service = new CollaborationService({ db: db.appState, fetch, allowLoopback: true });
  try {
    const hubUrl = 'http://127.0.0.1:1';
    await assert.rejects(service.connect({ hubUrl, ownerId: 'owner' }, 'test'), /记录损坏/);
    await assert.rejects(service.signIn(hubUrl, 'owner', 'example-password'), /记录损坏/);
    await assert.rejects(service.registerAccount(hubUrl, 'owner', 'example-password'), /记录损坏/);
    assert.equal(service.getStatus().connected, false);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal((await db.appState.readCollaboration('devices')).revision, revision);
  } finally { await service.close(); }
});

test('a stale device update cannot enable accepting work, notify the host or overwrite a newer authorization', async t => {
  const { db } = await fixture(t);
  const { CollaborationState } = await import('../dist-electron/collaboration/state.js');
  const active = new CollaborationState(db.appState);
  const stale = new CollaborationState(db.appState);
  await active.updateDevice('local', () => ({ deviceId: 'b', config: { acceptingTasks: false }, registrationRequestId: 'reg' }));
  await stale.load();
  await active.updateDevice('local', row => ({ ...row, config: { ...row.config, maxConcurrency: 1 } }));
  const changed = t.mock.fn();
  const config = new CollaborationConfiguration(stale, () => ({ key: 'local' }), () => [], changed);
  await assert.rejects(config.configureDevice(true), { code: 'CONFLICT' });
  assert.equal(changed.mock.callCount(), 0);
  assert.equal(config.getDeviceConfig().acceptingTasks, false);
  assert.equal(config.getAutoPrepare().enabled, false);
  await stale.load();
  assert.deepEqual(stale.device('local'), active.device('local'));
});

test('accepting tasks never grants push or originating device approval', async t => {
  const { db } = await fixture(t);
  const { CollaborationState } = await import('../dist-electron/collaboration/state.js');
  const state = new CollaborationState(db.appState);
  await state.updateDevice('local', () => ({ deviceId: 'b', config: { acceptingTasks: false }, registrationRequestId: 'reg' }));
  const config = new CollaborationConfiguration(state, () => ({ key: 'local' }), () => [], () => {});
  await config.configureDevice(true);
  const restarted = new CollaborationState(db.appState);
  await restarted.load();
  const { autoPrepare } = restarted.device('local');
  assert.equal(autoPrepare.enabled, true);
  assert.equal(autoPrepare.allowOriginApproval, false);
  assert.equal(autoPrepare.allowRemotePush, false);

  // Disabled auto-prepare values from a previous configuration must not turn into consent.
  await restarted.updateDevice('local', device => ({ ...device,
    config: { ...device.config, acceptingTasks: false },
    autoPrepare: { ...autoPrepare, enabled: false, allowRemotePush: true, allowOriginApproval: true },
  }));
  const restored = new CollaborationConfiguration(restarted, () => ({ key: 'local' }), () => [], () => {});
  await restored.configureDevice(true);
  await state.load();
  const settings = state.device('local').autoPrepare;
  assert.equal(settings.enabled, true);
  assert.equal(settings.allowOriginApproval, false);
  assert.equal(settings.allowRemotePush, false);
});
