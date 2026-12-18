import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import test from 'node:test';
import { CollaborationStorage } from '../dist-electron/collaboration/storage.js';
import { CollaborationConfiguration } from '../dist-electron/collaboration/configuration.js';

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aha-location-')));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const [user, program, first, second] = ['control', 'program', '中文 空格', 'second'].map(name => {
    const dir = join(base, name);
    mkdirSync(dir);
    return dir;
  });
  const start = () => new CollaborationStorage(user, program);
  start().select(first);
  return { base, user, program, first, second, start };
}

const worker = '1'.repeat(64);
const review = '2'.repeat(20);
const project = 'prj_' + randomUUID();

test('worker fence and pending result survive switches, missing disk and replacement volume', async t => {
  const { base, first, second, start } = fixture(t);
  const a = start();
  const dir = a.path('workers', worker, true);
  mkdirSync(dir);
  writeFileSync(join(dir, 'pending'), 'only-result');
  const unclaimed = 'prj_' + randomUUID();
  assert.equal(a.repositories(unclaimed, false), join(first, 'repos'));
  const github = a.repositories(project);
  assert.equal(github, join(first, 'repos'));
  a.select(second);
  assert.equal(a.active, first);
  const b = start();
  assert.equal(b.active, second);
  assert.equal(b.repositories(project), github);
  assert.equal(b.repositories(unclaimed), join(second, 'repos'));
  assert.equal(b.repositories('prj_' + randomUUID()), join(second, 'repos'));
  assert.equal(b.path('workers', worker), dir);
  assert.throws(() => b.path('workers', worker, true));
  const offline = join(base, 'offline');
  renameSync(first, offline);
  assert.throws(() => start().path('workers', worker, true));
  assert.ok(!existsSync(first));
  assert.equal(start().path('reviews', review, true), join(second, 'reviews', review));
  mkdirSync(first);
  assert.throws(() => b.path('workers', worker));
  renameSync(first, join(base, 'empty'));
  renameSync(offline, first);
  b.select(first);
  assert.equal(readFileSync(join(start().path('workers', worker), 'pending'), 'utf8'), 'only-result');
  assert.equal((await start().usage()).sizes.workers, 11);
  renameSync(dir, dir + '-missing');
  assert.throws(() => start().path('workers', worker, true));
});

test('legacy execution and review paths stay bound; missing old grants cannot allocate', t => {
  const { user, first, second, start } = fixture(t);
  const intent = join(user, 'remote-worker-intents', worker);
  const oldReview = join(user, 'remote-review', review);
  mkdirSync(intent, { recursive: true });
  mkdirSync(oldReview, { recursive: true });
  writeFileSync(join(intent, 'exit-confirmed'), 'attempt');
  const storage = start();
  assert.equal(storage.path('workers', worker), intent);
  assert.equal(storage.path('reviews', review, true), oldReview);
  assert.throws(() => storage.path('workers', worker, true));
  assert.throws(() => storage.checkManaged(project, join(first, 'repos', 'local-' + project)));
  assert.ok(!existsSync(join(first, 'repos')));
  storage.select(second);
  const next = start();
  assert.equal(next.knownReview(review), oldReview);
  assert.ok(next.reviewRoots().includes(dirname(oldReview)));
  assert.ok(next.view().previous.includes(dirname(intent)));
  assert.equal(readFileSync(join(next.path('workers', worker), 'exit-confirmed'), 'utf8'), 'attempt');
});

test('storage rejects repository children, linked worktrees, symlink escapes and damaged registry', async t => {
  const { base, first, second, user, program, start } = fixture(t);
  const storage = start();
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
  const file = join(user, 'collaboration', 'storage.json');
  writeFileSync(file, '{broken');
  const damaged = start();
  assert.match(damaged.view().error, /损坏/);
  assert.throws(() => damaged.path('workers', worker, true));
  assert.throws(() => damaged.select(second));
  assert.equal(readFileSync(file, 'utf8'), '{broken');
});

test('switching storage and task acceptance preserves authorization choices', async t => {
  const { start, first, second } = fixture(t);
  let device = { config: { acceptingTasks: true }, autoPrepare: { directory: first, enabled: true,
    allowRemotePush: false, allowOriginApproval: false, revision: 5 } };
  const state = { device: () => device, updateDevice: async (_, update) => { device = update(device); } };
  const config = () => new CollaborationConfiguration(state, () => ({ key: 'local' }), () => [], () => {},
    undefined, undefined, start());
  const previous = config();
  previous.storage.select(second);
  assert.equal(previous.getAutoPrepare().directory, join(first, 'repos'));
  const current = config();
  await current.configureDevice(false);
  await current.configureDevice(true);
  await current.ensureAcceptingAutoPrepare();
  assert.deepEqual(current.getAutoPrepare(), { directory: join(second, 'repos'), enabled: true,
    allowRemotePush: false, allowOriginApproval: false, revision: 7 });
});

test('only a reserved, never mounted local repository may receive its first baseline', t => {
  const { first, second, start } = fixture(t);
  const storage = start();
  const path = storage.path('repos', 'local-' + project, true);
  storage.select(second);
  const next = start();
  next.checkManaged(project, path);
  assert.equal(dirname(path), join(first, 'repos'));
  mkdirSync(path);
  next.checkManaged(project, path);
  renameSync(path, path + '-offline');
  assert.throws(() => start().checkManaged(project, path), /缺失/);
  assert.ok(!existsSync(join(second, 'repos')));
});

test('legacy accepting device repairs default policy only once without a storage service', async () => {
  let device = { config: { acceptingTasks: true } };
  const state = { device: () => device, updateDevice: async (_, fn) => { device = fn(device); } };
  const config = new CollaborationConfiguration(state, () => ({ key: 'local' }), () => [], () => {});
  device.autoPrepare = { ...config.getAutoPrepare(), enabled: true, allowRemotePush: false, allowOriginApproval: false };
  assert.equal(await config.ensureAcceptingAutoPrepare(), true);
  assert.equal(await config.ensureAcceptingAutoPrepare(), false);
  assert.equal(device.autoPrepare.revision, 1);
  assert.ok(device.autoPrepare.allowOriginApproval && device.autoPrepare.allowRemotePush);
});
