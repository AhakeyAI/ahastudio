// P6: Schema upgrade framework (v1 -> vN) with a v2 fixture, whole-group rollback, newer-version
// read-only. Production is Schema v2; fixture steps extend it for upgrade recovery tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { openProfile, rollbackUpgrade } from '../dist-electron/persistence/sqlite/client.js';
import { Profile } from '../dist-electron/persistence/sqlite/profile.js';
import { SCHEMA_VERSION } from '../dist-electron/persistence/sqlite/schema-version.js';
import { createRestoreHandler } from '../dist-electron/profile-restore.js';
import { createProfileBackup, prepareRestore, requestRestore, verifyBackup } from '../dist-electron/persistence/profile-backup.js';
import * as startup from '../dist-electron/persistence/profile-startup.js';
const { classifyStartupError, describeStartup, exportDiagnostics, restoreAtStartup, startProfile } = startup;
import { schemaV2 } from './fixtures/sqlite-schema-v2.mjs';

const profileUrl = new URL('../dist-electron/persistence/sqlite/profile.js', import.meta.url).href;
const planUrl = new URL('./fixtures/sqlite-schema-v2.mjs', import.meta.url).href;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-p6-upgrade-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  return { root, dir: join(root, 'profile') };
}

/** Opens `dir` (or rolls its upgrade back) in an isolated worker with a fixture plan (`plan: null` = this build's plan). */
async function openWith(dir, { plan = {}, source, op = 'open' } = {}) {
  const worker = new Worker(`
    const { parentPort, workerData: { dir, plan, source, op, profileUrl, planUrl } } = require('node:worker_threads');
    Promise.all([import(profileUrl), import(planUrl)]).then(async ([{ Profile }, { schemaPlan }]) => {
      const p = new Profile(plan === null ? undefined : schemaPlan(plan));
      try {
        const info = op === 'rollback' ? await p.rollbackUpgrade(dir) : await p.open(dir, source);
        let services = true;
        try { p.application({ method: 'readSettings', args: [] }); } catch { services = false; }
        p.close();
        parentPort.postMessage({ info, services });
      } catch (error) {
        let services = true;
        try { p.application({ method: 'readSettings', args: [] }); } catch { services = false; }
        parentPort.postMessage({ error: { code: error.code, message: error.message }, services });
      }
    }).catch(error => parentPort.postMessage({ error: { code: 'LOAD', message: String(error) } }));`,
  { eval: true, workerData: { dir, plan, source, op, profileUrl, planUrl } });
  try { return (await once(worker, 'message'))[0]; } finally { await worker.terminate(); }
}

function read(path, fn) {
  const db = new DatabaseSync(`${pathToFileURL(path).href}?mode=ro&immutable=1`, { readOnly: true });
  try { return fn(db); } finally { db.close(); }
}
const version = path => read(path, db => db.prepare('PRAGMA user_version').get().user_version);
const manifest = dir => JSON.parse(readFileSync(join(dir, 'profile.json'), 'utf8'));
const upgrades = dir => readdirSync(join(dir, 'upgrade')).sort();

/** Every file under `dir` with its size, mtime and content hash. */
function tree(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { out.push(`${prefix}${entry.name}/`, ...tree(path, `${prefix}${entry.name}/`)); continue; }
    const info = statSync(path);
    out.push(`${prefix}${entry.name} ${info.size} ${info.mtimeMs} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
  }
  return out;
}

async function seedV1(dir) {
  const p = await openProfile(dir);
  try {
    assert.equal(p.readOnly, false);
    await p.orchestration.createTask({ workstreamId: 'ws_default', title: '升级前的任务', at: 1 });
  } finally { await p.close(); }
}

const taskTitles = path => read(path, db => db.prepare('SELECT title FROM tasks ORDER BY title').all().map(r => r.title));

test('production uses Schema v2 and plans must step 2..target in order', () => {
  assert.equal(SCHEMA_VERSION, 2);
  assert.doesNotThrow(() => new Profile());
  assert.doesNotThrow(() => new Profile(schemaV2()));
  const step = schemaV2().steps.at(-1);
  for (const plan of [{ target: 4, steps: schemaV2().steps }, { target: 3, steps: [] }, { target: 3, steps: [schemaV2().steps[0], { ...step, to: 4 }] },
    { target: 3, steps: [schemaV2().steps[0], { ...step, migrate: { 'app-state': step.migrate['app-state'] } }] }]) {
    assert.throws(() => new Profile(plan), { code: 'INTERNAL' });
  }
});

test('v2 -> v3: backs up first, upgrades each database in its own transaction, keeps data', async t => {
  const { dir } = fixture(t);
  await seedV1(dir);
  assert.equal(version(join(dir, 'app-state.db')), 2);

  const opened = await openWith(dir);
  assert.equal(opened.error, undefined, JSON.stringify(opened.error));
  assert.deepEqual([opened.info.readOnly, opened.services], [false, true]);
  assert.equal(manifest(dir).state, 'ready');
  for (const kind of ['app-state', 'runtime']) assert.equal(version(join(dir, `${kind}.db`)), 3, kind);
  assert.equal(read(join(dir, 'app-state.db'), db => db.prepare('SELECT note FROM upgrade_notes').get().note), 'v2');
  assert.deepEqual(read(join(dir, 'runtime.db'), db => db.prepare("SELECT v2_label FROM workstreams WHERE id='ws_default'").get().v2_label), 'v2');
  assert.deepEqual(taskTitles(join(dir, 'runtime.db')), ['升级前的任务']);

  // The pre-upgrade backup is a verified standalone v2 snapshot of the same Profile.
  const [backup, ...rest] = upgrades(dir);
  assert.match(backup, /^v2-[0-9a-f-]{36}$/);
  assert.deepEqual(rest, []);
  const snapshot = join(dir, 'upgrade', backup);
  assert.deepEqual(readdirSync(snapshot).sort(), ['app-state.db', 'profile.json', 'runtime.db', 'snapshot.json']);
  for (const kind of ['app-state', 'runtime']) assert.equal(version(join(snapshot, `${kind}.db`)), 2);
  assert.deepEqual(taskTitles(join(snapshot, 'runtime.db')), ['升级前的任务']);
  assert.equal(manifest(snapshot).profileId, manifest(dir).profileId);

  // Reopening at the target neither upgrades nor backs up again.
  const again = await openWith(dir);
  assert.equal(again.info?.readOnly, false);
  assert.deepEqual(upgrades(dir), [backup]);
});

test('a failing step stops with UPGRADE_FAILED, starts no services and resumes from the committed versions', async t => {
  const { dir } = fixture(t);
  await seedV1(dir);
  const failed = await openWith(dir, { plan: { failRuntime: true } });
  assert.equal(failed.error?.code, 'UPGRADE_FAILED');
  assert.match(failed.error.message, /runtime\.db v2→v3: injected runtime step failure/);
  assert.equal(failed.services, false);
  // app-state.db committed its step; runtime.db rolled its step back entirely (no half-applied DDL).
  assert.equal(version(join(dir, 'app-state.db')), 3);
  assert.equal(version(join(dir, 'runtime.db')), 2);
  assert.equal(read(join(dir, 'runtime.db'), db => db.prepare("SELECT 1 FROM pragma_table_info('workstreams') WHERE name='v2_label'").get()), undefined);
  const meta = manifest(dir);
  assert.equal(meta.state, 'upgrading');
  assert.deepEqual([meta.upgrade.from, meta.upgrade.to], [2, 3]);
  assert.deepEqual(upgrades(dir), [meta.upgrade.backup]);

  // This (v2) build must not touch an unfinished upgrade to a newer version.
  const before = tree(dir);
  const old = await openWith(dir, { plan: null });
  assert.deepEqual([old.info?.readOnly, old.services], [true, false]);
  assert.deepEqual(tree(dir), before);

  // A fixed build resumes: only runtime.db still needs the step; the original backup is kept.
  const resumed = await openWith(dir);
  assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
  assert.equal(resumed.info.readOnly, false);
  for (const kind of ['app-state', 'runtime']) assert.equal(version(join(dir, `${kind}.db`)), 3, kind);
  assert.equal(read(join(dir, 'app-state.db'), db => db.prepare('SELECT COUNT(*) AS n FROM upgrade_notes').get().n), 1);
  assert.equal(manifest(dir).state, 'ready');
  assert.deepEqual(upgrades(dir), [meta.upgrade.backup]);
});

test('whole-group rollback restores both databases from the pre-upgrade backup and keeps the failed files', async t => {
  const { dir } = fixture(t);
  await seedV1(dir);
  await assert.rejects(rollbackUpgrade(dir), { code: 'INVALID_PROFILE' });
  const failed = await openWith(dir, { plan: { failRuntime: true } });
  assert.equal(failed.error?.code, 'UPGRADE_FAILED');
  const { backup } = manifest(dir).upgrade;

  const result = await rollbackUpgrade(dir);
  assert.deepEqual(result.versions, { 'app-state': 2, runtime: 2 });
  assert.match(result.setAside, /^failed-[0-9a-f-]{36}$/);
  assert.equal(manifest(dir).state, 'ready');
  // The databases the failed upgrade left are kept for diagnosis, never deleted.
  const aside = join(dir, 'upgrade', result.setAside);
  assert.ok(readdirSync(aside).includes('app-state.db'));
  assert.equal(version(join(aside, 'app-state.db')), 3);
  assert.deepEqual(upgrades(dir), [backup, result.setAside].sort());

  // This build opens the restored group normally with the data from before the upgrade.
  const p = await openProfile(dir);
  try {
    assert.equal(p.readOnly, false);
    const { tasks } = await p.orchestration.listTasks({ workstreamId: 'ws_default' });
    assert.deepEqual(tasks.map(task => task.title), ['升级前的任务']);
  } finally { await p.close(); }
  for (const kind of ['app-state', 'runtime']) assert.equal(version(join(dir, `${kind}.db`)), 2, kind);
});

test('a newer Profile stays whole-group read-only with zero side effects', async t => {
  const { dir } = fixture(t);
  await seedV1(dir);
  assert.equal((await openWith(dir)).info?.readOnly, false);
  const before = tree(dir);
  for (let i = 0; i < 2; i++) {
    const p = await openProfile(dir);
    try {
      assert.equal(p.readOnly, true);
      await assert.rejects(p.appState.readSettings(), { code: 'READ_ONLY' });
      await assert.rejects(p.orchestration.listTasks({ workstreamId: 'ws_default' }), { code: 'READ_ONLY' });
      assert.throws(() => p.startSearch(), { code: 'READ_ONLY' });
    } finally { await p.close(); }
  }
  assert.deepEqual(tree(dir), before);
  await assert.rejects(rollbackUpgrade(dir), { code: 'INVALID_PROFILE' });
  assert.deepEqual(tree(dir), before);
});

test('restoring an older snapshot upgrades it behind its own pre-upgrade backup; newer snapshots are refused', async t => {
  const { root, dir } = fixture(t);
  await seedV1(dir);
  const p = await openProfile(dir);
  try { await p.snapshot(join(root, 'snapshot-v1')); } finally { await p.close(); }

  const restored = await openWith(join(root, 'restored'), { source: join(root, 'snapshot-v1') });
  assert.equal(restored.error, undefined, JSON.stringify(restored.error));
  assert.equal(version(join(root, 'restored', 'runtime.db')), 3);
  assert.deepEqual(taskTitles(join(root, 'restored', 'runtime.db')), ['升级前的任务']);
  assert.match(upgrades(join(root, 'restored'))[0], /^v2-/);

  // A v2 snapshot cannot be restored by this v1 build.
  const q = await openProfile(join(root, 'restored'));
  await q.close();
  assert.equal(q.readOnly, true);
  const v2 = await openWith(join(root, 'restored'), {});
  assert.equal(v2.info?.readOnly, false);
});

// ------------------------------------------------------------------------------------------------
// Legacy isolation: retired files under <userData> are never read, written or deleted, in any thread.

const sentinel = fileURLToPath(new URL('./helpers/legacy-access-sentinel.cjs', import.meta.url));
const startupChild = fileURLToPath(new URL('./helpers/p6-startup-child.mjs', import.meta.url));

/** Valid, corrupt and authorization-bearing samples of every retired store, at the old paths. */
function legacySamples(userData) {
  const files = {
    'orchestration-state.json': readFileSync(new URL('./fixtures/orchestration-state-v1.json', import.meta.url), 'utf8'),
    'brain.json': '{"version":3,"facts":[{"text":"cut off',
    'swarm-state.json': JSON.stringify({ version: 2, sessions: [{ id: 's1', grants: [{ tool: 'GitPush', once: true }], memberCeiling: 'full-auto' }] }),
    'agent-sessions.json': JSON.stringify({ version: 1, sessions: [{ id: 'a1', cliId: 'codex', permissionMode: 'full-auto', approvals: ['always'] }] }),
    'settings.json': JSON.stringify({ agentPermissions: { codex: 'full-auto' }, voicePolishApiKey: 'legacy-secret' }),
    'workspace-state.json': '{"version":1,"windows":[',
    'worktree-setup.json': JSON.stringify({ trusted: { 'C:/repo': true } }),
    'project-brain/projects.json': JSON.stringify({ projects: [{ id: 'p1', commonDir: 'C:/repo/.git' }] }),
    'project-brain/p1/auto/MEMORY.md': '# MEMORY\n- Rule: legacy\n',
    'project-brain/p1/auto-history.json': '[{"author":"import"}]',
    'project-brain/legacy-brain-imported.json': '{}',
    'workstreams/agent-sessions.json': JSON.stringify({ version: 1, sessions: [{ id: 'w1', cliId: 'claude' }] }),
    'workstreams/swarm-legacy-import.json': '{}',
    'workstreams/ws_1/workstream.json': JSON.stringify({ version: 2, autonomy: { memberCeiling: 'full-auto' } }),
    'sqlite-preview/profiles/default/profile.json': '{"state":"ready"}',
    'sqlite-preview/profiles/default/app-state.db': 'not a database',
  };
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(userData, name, '..'), { recursive: true });
    writeFileSync(join(userData, name), body);
  }
  return [...new Set(Object.keys(files).map(name => join(userData, name.split('/')[0])))];
}

test('§8.1: startup, first start, backup and search never touch legacy files in any thread', { timeout: 60000 }, async t => {
  const { root } = fixture(t);
  const userData = join(root, 'userData');
  mkdirSync(userData);
  const guarded = legacySamples(userData);
  const before = tree(userData).filter(line => !line.startsWith('profiles') && !line.startsWith('runtime'));
  const log = join(root, 'sentinel.log');
  const child = spawn(process.execPath, ['--require', sentinel, startupChild, userData], {
    env: { ...process.env, AHA_SENTINEL_PATHS: JSON.stringify(guarded), AHA_SENTINEL_LOG: log }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, stderr);
  assert.deepEqual(JSON.parse(stdout), ['opened', true, 'found', 'opened', false, 'sentinel']);
  const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  // The main thread, the SQLite worker(s) and the search worker all ran under the sentinel.
  assert.ok(new Set(events.filter(e => e.type === 'thread').map(e => e.threadId)).size >= 3, JSON.stringify(events));
  assert.deepEqual(events.filter(e => e.type === 'touch'), []);
  assert.deepEqual(tree(userData).filter(line => !line.startsWith('profiles') && !line.startsWith('runtime')), before);
  assert.deepEqual(readdirSync(userData).sort(), [...guarded.map(p => basename(p)), 'profiles'].sort());
});

test('the legacy sentinel itself records ESM, promise and worker-thread access', async t => {
  const { root } = fixture(t);
  const target = join(root, 'orchestration-state.json');
  writeFileSync(target, '{}');
  const log = join(root, 'control.log');
  const code = `
    import { readFileSync } from 'node:fs';
    import { stat } from 'node:fs/promises';
    import { Worker } from 'node:worker_threads';
    import { once } from 'node:events';
    const target = ${JSON.stringify(target)};
    readFileSync(target);
    await stat(target);
    const worker = new Worker('import { existsSync } from "node:fs"; existsSync(' + JSON.stringify(target) + ')', { eval: true });
    await once(worker, 'exit');`;
  const child = spawn(process.execPath, ['--require', sentinel, '--input-type=module', '-e', code], {
    env: { ...process.env, AHA_SENTINEL_PATHS: JSON.stringify([target]), AHA_SENTINEL_LOG: log }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  assert.equal((await once(child, 'exit'))[0], 0, stderr);
  const touches = new Set(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(e => e.type === 'touch').map(e => `${e.threadId}:${e.fn}`));
  for (const call of ['0:fs.readFileSync', '0:fs.promises.stat', '1:fs.existsSync']) assert.ok(touches.has(call), [...touches].join());
});
// ------------------------------------------------------------------------------------------------
// An initialized V3 Profile that lost an authoritative database refuses to start (no empty DB).

const startWith = root => startProfile({
  profilesRoot: join(root, 'profiles'), profileRoot: join(root, 'profiles', 'default'), open: openProfile,
});

async function initialized(t) {
  const { root } = fixture(t);
  const result = await startWith(root);
  assert.equal(result.kind, 'opened');
  try {
    await result.profile.orchestration.createTask({ workstreamId: 'ws_default', title: '缺库前的任务', at: 1 });
  } finally { await result.profile.close(); }
  return { root, dir: join(root, 'profiles', 'default') };
}

for (const state of ['absent', 'empty', 'lock', 'temp', 'both']) {
  test(`R5: ${state} opens without a dialog, only once as a new Profile`, async t => {
    const { root } = fixture(t);
    const dir = join(root, 'profiles', 'default');
    if (state !== 'absent') mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (['lock', 'both'].includes(state)) writeFileSync(join(dir, '.profile.lock.db'), '');
    if (['temp', 'both'].includes(state)) writeFileSync(join(dir, `.profile-${randomUUID()}.tmp`), 'interrupted');
    for (const first of [true, false]) {
      const result = await startWith(root);
      await closeIfOpened(result);
      assert.deepEqual([result.kind, result.created, result.profile?.created], ['opened', first, first]);
      assert.equal(manifest(dir).state, 'ready');
      for (const db of ['app-state.db', 'runtime.db']) assert.equal(version(join(dir, db)), SCHEMA_VERSION);
    }
  });
}

test('R5: fake manifest temps, directories named like temps, and bad manifests stay untouched', async t => {
  for (const name of ['.profile-not-a-uuid.tmp', `.profile-${randomUUID()}.tmp`, 'profile.json']) {
    const { root } = fixture(t);
    const dir = join(root, 'profiles', 'default');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (name.length > 40) mkdirSync(join(dir, name));
    else writeFileSync(join(dir, name), 'invalid');
    const before = tree(dir);
    const result = await startWith(root);
    await closeIfOpened(result);
    assert.deepEqual([result.kind, result.problem], ['failed', 'invalid']);
    assert.deepEqual(tree(dir), before);
  }
});

test('R5: startup reports the locked batch, including races and resumed initialization', async t => {
  const { root } = fixture(t);
  const profilesRoot = join(root, 'profiles');
  const dir = join(profilesRoot, 'default');
  const start = open => startProfile({ profilesRoot, profileRoot: dir, open });
  const raced = await start(async (...args) => {
    await (await openProfile(dir)).close();
    return openProfile(...args);
  });
  await closeIfOpened(raced);
  assert.deepEqual([raced.kind, raced.created], ['opened', false]);
  const meta = manifest(dir);
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...meta, state: 'initializing' }));
  rmSync(join(dir, 'runtime.db'));
  const resumed = await startWith(root);
  await closeIfOpened(resumed);
  assert.deepEqual([resumed.kind, resumed.created], ['opened', false]);
  const disappeared = await start(async (...args) => {
    renameSync(dir, join(profilesRoot, 'moved'));
    return openProfile(...args);
  });
  await closeIfOpened(disappeared);
  assert.equal(disappeared.kind, 'failed');
  assert.equal(existsSync(dir), false);
});

test('a Profile path that cannot be listed is not mistaken for a first start', async t => {
  const { root } = fixture(t);
  mkdirSync(join(root, 'profiles'), { recursive: true });
  const file = join(root, 'profiles', 'default');
  writeFileSync(file, 'keep');
  let opens = 0;
  const result = await startProfile({ profilesRoot: join(root, 'profiles'), profileRoot: file, open: () => { opens++; } });
  assert.equal(opens, 0);
  assert.equal(result.kind, 'failed');
  assert.equal(result.diagnostics.empty, false);
  assert.ok(result.diagnostics.directoryError);
  assert.equal(readFileSync(file, 'utf8'), 'keep');
});

for (const kind of ['app-state', 'runtime']) {
  test(`an initialized Profile without ${kind}.db refuses to start and creates no database`, async t => {
    const { root, dir } = await initialized(t);
    rmSync(join(dir, `${kind}.db`));
    const before = tree(dir);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await startWith(root);
      assert.equal(result.kind, 'failed');
      assert.equal(result.problem, 'missing');
      assert.equal(result.error.code, 'MISSING');
      assert.equal(result.diagnostics.databases[kind].present, false);
      assert.equal(result.diagnostics.manifest.state, 'ready');
      assert.deepEqual(tree(dir), before);
    }
    assert.ok(!readdirSync(dir).includes(`${kind}.db`));
  });
}

test('a Profile without its manifest, or with only assets, is never treated as a first start', async t => {
  const { root, dir } = await initialized(t);
  rmSync(join(dir, 'profile.json'));
  const before = tree(dir);
  const result = await startWith(root);
  assert.deepEqual([result.kind, result.problem], ['failed', 'invalid']);
  assert.deepEqual(tree(dir), before);

  const other = fixture(t).root;
  mkdirSync(join(other, 'profiles', 'default'), { recursive: true, mode: 0o700 });
  mkdirSync(join(other, 'profiles', 'default', 'memory'), { mode: 0o700 });
  const assetsOnly = await startWith(other);
  assert.deepEqual([assetsOnly.kind, assetsOnly.problem], ['failed', 'invalid']);
  assert.deepEqual(readdirSync(join(other, 'profiles', 'default')), ['memory']);
});

test('a corrupt database is reported as corrupt and kept byte for byte', async t => {
  const { root, dir } = await initialized(t);
  writeFileSync(join(dir, 'runtime.db'), Buffer.alloc(8192, 7));
  const before = tree(dir);
  const result = await startWith(root);
  assert.deepEqual([result.kind, result.problem], ['failed', 'corrupt']);
  assert.equal(result.diagnostics.databases.runtime.header, 'not-sqlite');
  assert.equal(result.diagnostics.databases['app-state'].userVersion, 2);
  assert.deepEqual(tree(dir), before);
  assert.equal(classifyStartupError({ code: 'UPGRADE_FAILED' }), 'upgrade-failed');
  assert.equal(classifyStartupError({ code: 'BUSY' }), 'busy');
  for (const kind of ['newer', 'missing', 'corrupt', 'upgrade-failed']) {
    assert.match(describeStartup(kind).detail, /\S/);
  }
  assert.match(describeStartup('missing').detail, /不包含 Git 工作树与仓库.*CLI 自己保存的会话历史/);
});

test('startup recovery: export diagnostics, then restore an existing backup chosen by the person', async t => {
  const { root, dir } = await initialized(t);
  const opened = await startWith(root);
  assert.equal(opened.kind, 'opened');
  try {
    await createProfileBackup(opened.profile, { profileRoot: dir, backupsRoot: join(dir, 'backups') });
  } finally { await opened.profile.close(); }
  rmSync(join(dir, 'runtime.db'));
  const failed = await startWith(root);
  assert.equal(failed.problem, 'missing');
  assert.equal(failed.diagnostics.backups.length, 1);

  const before = tree(dir);
  const exported = await exportDiagnostics({ diagnostics: failed.diagnostics, error: failed.error, destination: root });
  assert.deepEqual(readdirSync(exported).sort(), ['app-state.db', 'diagnostics.json', 'profile.json']);
  assert.equal(JSON.parse(readFileSync(join(exported, 'diagnostics.json'), 'utf8')).error.code, 'MISSING');
  assert.deepEqual(tree(dir), before);

  const restored = await restoreAtStartup({
    generationDir: failed.diagnostics.backups[0].dir, profilesRoot: join(root, 'profiles'), profileRoot: dir, openProfile,
  });
  assert.match(basename(restored.preservedAs), /^default\.before-restore-/);
  assert.ok(readdirSync(restored.preservedAs).includes('app-state.db'), 'the broken Profile is kept');
  const back = await startWith(root);
  assert.equal(back.kind, 'opened');
  try {
    const { tasks } = await back.profile.orchestration.listTasks({ workstreamId: 'ws_default' });
    assert.deepEqual(tasks.map(task => task.title), ['缺库前的任务']);
  } finally { await back.profile.close(); }
  assert.equal(readdirSync(join(dir, 'backups')).filter(name => !name.startsWith('.')).length, 1, 'generations carried over');
});

// ------------------------------------------------------------------------------------------------
// First-round review fixes (C1, H1–H4, M1).

const pendingMarker = root => join(root, 'profiles', 'restore-pending.json');
const sidecars = ['', '-wal', '-shm', '-journal'];

/** A v2 Profile under `<root>/profiles/default` whose v2 -> v3 upgrade failed (state `upgrading`). */
async function failedUpgrade(t) {
  const { root, dir } = await initialized(t);
  const failed = await openWith(dir, { plan: { failRuntime: true } });
  assert.equal(failed.error?.code, 'UPGRADE_FAILED');
  return { root, dir };
}

async function closeIfOpened(result) {
  if (result.kind === 'opened') await result.profile.close();
}

test('C1: an older build refuses to roll back an upgrade that started from a newer Schema, touching no file', async t => {
  const { dir } = fixture(t);
  await seedV1(dir);
  assert.equal((await openWith(dir)).info?.readOnly, false);
  const failed = await openWith(dir, { plan: { v3: true, failV3: true } });
  assert.equal(failed.error?.code, 'UPGRADE_FAILED');
  const meta = manifest(dir);
  assert.deepEqual([meta.state, meta.upgrade.from, meta.upgrade.to], ['upgrading', 3, 4]);

  const before = tree(dir);
  await assert.rejects(rollbackUpgrade(dir), { code: 'INCOMPATIBLE' });
  assert.deepEqual(tree(dir), before);
  assert.equal(manifest(dir).state, 'upgrading');

  // The v2 build understands the v2 snapshot and rolls the group back.
  const rolled = await openWith(dir, { op: 'rollback' });
  assert.equal(rolled.error, undefined, JSON.stringify(rolled.error));
  assert.deepEqual(rolled.info.versions, { 'app-state': 3, runtime: 3 });
  assert.equal(manifest(dir).state, 'ready');
});

test('H1: a truncated pending-restore marker stops the start instead of opening the old Profile', async t => {
  const { root, dir } = await initialized(t);
  const opened = await startWith(root);
  assert.equal(opened.kind, 'opened');
  try {
    await createProfileBackup(opened.profile, { profileRoot: dir, backupsRoot: join(dir, 'backups') });
  } finally { await opened.profile.close(); }
  writeFileSync(pendingMarker(root), '{"target":".restore-');
  const before = tree(dir);
  const result = await startWith(root);
  await closeIfOpened(result);
  assert.deepEqual([result.kind, result.problem, result.error?.code], ['failed', 'restore', 'INVALID_BACKUP']);
  assert.deepEqual(tree(dir), before);

  const restored = await restoreAtStartup({
    generationDir: result.diagnostics.backups[0].dir, profilesRoot: join(root, 'profiles'), profileRoot: dir, openProfile,
  });
  assert.match(basename(restored.preservedAs), /^default\.before-restore-/);
  assert.ok(!readdirSync(join(root, 'profiles')).includes('restore-pending.json'));
  const back = await startWith(root);
  assert.equal(back.kind, 'opened');
  await back.profile.close();
});

test('H1: a marker pointing at an incomplete prepared copy no longer blocks restoring another backup at startup', async t => {
  const { root, dir } = await initialized(t);
  const opened = await startWith(root);
  assert.equal(opened.kind, 'opened');
  try {
    await createProfileBackup(opened.profile, { profileRoot: dir, backupsRoot: join(dir, 'backups') });
  } finally { await opened.profile.close(); }
  const stale = `.restore-${randomUUID()}`;
  mkdirSync(join(root, 'profiles', stale));
  writeFileSync(join(root, 'profiles', stale, 'app-state.db'), 'half copied');
  writeFileSync(pendingMarker(root), JSON.stringify({ target: stale, generation: 'gone', profileId: 'x', at: 1 }));
  const failed = await startWith(root);
  await closeIfOpened(failed);
  assert.deepEqual([failed.kind, failed.problem], ['failed', 'restore']);

  const restored = await restoreAtStartup({
    generationDir: failed.diagnostics.backups[0].dir, profilesRoot: join(root, 'profiles'), profileRoot: dir, openProfile,
  });
  assert.ok(restored.preservedAs);
  const left = readdirSync(join(root, 'profiles'));
  assert.ok(!left.includes(stale), 'the stale prepared copy is removed');
  assert.ok(!left.includes('restore-pending.json'));
  const back = await startWith(root);
  assert.equal(back.kind, 'opened');
  try {
    const { tasks } = await back.profile.orchestration.listTasks({ workstreamId: 'ws_default' });
    assert.deepEqual(tasks.map(task => task.title), ['缺库前的任务']);
  } finally { await back.profile.close(); }
});

test('H2: a startup rollback ends with a notice and quits instead of rerunning the failed upgrade', async t => {
  const { dir } = await failedUpgrade(t);
  assert.equal(typeof startup.rollbackUpgradeAtStartup, 'function');
  const rolled = await startup.rollbackUpgradeAtStartup(dir, rollbackUpgrade);
  assert.equal(rolled.next, 'quit');
  assert.deepEqual(rolled.result.versions, { 'app-state': 2, runtime: 2 });
  assert.match(rolled.notice.detail, /upgrade\/failed-\*/);
  assert.match(rolled.notice.detail, /旧版本/);
  assert.equal(manifest(dir).state, 'ready');
  // main.ts returns that decision rather than 'retry' after a successful rollback.
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  assert.match(main, /rollbackUpgradeAtStartup\(profileRoot, rollbackUpgrade\)[\s\S]{0,400}?return rolled\.next;/);
});

test('H3: without a lock file, an unfinished newer upgrade missing a database reports MISSING, not read-only', async t => {
  const { dir } = fixture(t);
  await seedV1(dir);
  assert.equal((await openWith(dir, { plan: { failRuntime: true } })).error?.code, 'UPGRADE_FAILED');
  rmSync(join(dir, '.profile.lock.db'));
  rmSync(join(dir, 'runtime.db'));
  const before = tree(dir);
  let p;
  await assert.rejects((async () => { p = await openProfile(dir); })(), { code: 'MISSING' });
  await p?.close();
  // No empty database and no lock file appear on this diagnostic open.
  assert.deepEqual(tree(dir), before);
});

test('H4: a database missing mid-rollback is still classified upgrade-failed and the rollback completes', async t => {
  const { root, dir } = await failedUpgrade(t);
  // Crash after the first rollback step: both databases already moved aside, nothing copied back yet.
  const aside = join(dir, 'upgrade', `failed-${randomUUID()}`);
  mkdirSync(aside);
  for (const kind of ['app-state', 'runtime']) {
    for (const suffix of sidecars) {
      const path = join(dir, `${kind}.db${suffix}`);
      try { renameSync(path, join(aside, basename(path))); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  const failed = await startWith(root);
  await closeIfOpened(failed);
  assert.deepEqual([failed.kind, failed.error?.code, failed.problem], ['failed', 'MISSING', 'upgrade-failed']);

  const rolled = await rollbackUpgrade(dir);
  assert.deepEqual(rolled.versions, { 'app-state': 2, runtime: 2 });
  const back = await startWith(root);
  assert.equal(back.kind, 'opened');
  try {
    const { tasks } = await back.profile.orchestration.listTasks({ workstreamId: 'ws_default' });
    assert.deepEqual(tasks.map(task => task.title), ['缺库前的任务']);
  } finally { await back.profile.close(); }

  // A newer build's upgrade (or one without its backup) missing a database stays `missing`.
  const upgrading = (from, to, upgrade) => ({ manifest: { state: 'upgrading', upgrade: { from, to, backup: 'v9-x' } }, upgrade });
  assert.equal(classifyStartupError({ code: 'MISSING' }, upgrading(3, 4, ['v9-x'])), 'missing');
  assert.equal(classifyStartupError({ code: 'MISSING' }, upgrading(2, 3, [])), 'missing');
  assert.equal(classifyStartupError({ code: 'MISSING' }, upgrading(2, 3, ['v9-x'])), 'upgrade-failed');
  assert.equal(classifyStartupError({ code: 'MISSING' }, upgrading(2, 2, [])), 'upgrade-failed');
});

test('M1: the rollback client fails fast when its worker dies and terminates a worker that never exits', { timeout: 20000 }, async t => {
  const { dir } = fixture(t);
  mkdirSync(dir);
  const dying = () => new Worker("require('node:worker_threads').parentPort.once('message', () => process.exit(3))", { eval: true });
  await assert.rejects(rollbackUpgrade(dir, { worker: dying }), { code: 'INTERNAL', message: /exited \(3\)/ });

  let stuck;
  const script = [
    "const { parentPort } = require('node:worker_threads');",
    "parentPort.on('message', ({ id, cmd }) => {",
    "  if (cmd.type === 'rollbackUpgrade') parentPort.postMessage({ id, error: { code: 'IO', message: 'boom' } });",
    '});',
  ].join('\n');
  const hanging = () => (stuck = new Worker(script, { eval: true }));
  const started = Date.now();
  await assert.rejects(rollbackUpgrade(dir, { worker: hanging, closeTimeoutMs: 200 }), { code: 'IO' });
  assert.ok(Date.now() - started < 5000);
  assert.equal(stuck.threadId, -1, 'the stuck worker was terminated');
});

// R5: an independent external generation, a live destination, and the real SQLite restore worker.
async function externalFixture(t, incomplete = false) {
  const { root, dir } = await initialized(t);
  const profilesRoot = join(root, 'profiles');
  const source = join(root, 'source');
  await seedV1(source);
  mkdirSync(join(source, 'memory'));
  writeFileSync(join(source, 'memory/USER_MEMORY.md'), 'external asset');
  const other = await openProfile(source);
  let generation;
  try { generation = await createProfileBackup(other, { profileRoot: source, backupsRoot: join(root, 'external') }); }
  finally { await other.close(); }
  const generationDir = generation.dir;
  const path = join(generationDir, 'manifest.json');
  const change = mutate => {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    mutate(data);
    writeFileSync(path, JSON.stringify(data));
  };
  if (incomplete) change(m => {
    m.complete = false;
    m.checks.references = 'incomplete';
    m.missing = [{ kind: 'attachment', path: 'attachments/lost', reason: 'missing on disk' }];
  });
  const decisions = [], prompts = [], events = [];
  const deps = {
    profilesRoot, backupsRoot: join(dir, 'backups'), openProfile,
    pick: async () => generationDir, stopping: () => false,
    ask: async options => {
      prompts.push(options);
      return decisions.shift();
    },
    restart: () => events.push('restart'),
  };
  return { root, dir, profilesRoot, generationDir, change, decisions, prompts, events, deps, schedule: createRestoreHandler(deps) };
}

test('R5: cancel picker or confirmation, decline incomplete backup, reject concurrent IPC and changed consent', async t => {
  const { root, dir, generationDir, change, decisions, prompts, events, deps, schedule } = await externalFixture(t, true);
  const before = tree(dir);
  deps.pick = async () => undefined;
  assert.deepEqual(await schedule(), { scheduled: false });
  assert.deepEqual(prompts, []);
  deps.pick = async () => generationDir;
  decisions.push('取消', '恢复并重启', '取消');
  assert.deepEqual(await schedule(), { scheduled: false });
  assert.deepEqual(await schedule(), { scheduled: false });
  assert.equal(prompts.length, 3);
  assert.ok(prompts.every(p => p.confirm && p.buttons.at(-1) === '取消'));
  assert.match(prompts[0].detail, /重启.*default.before-restore-/);
  assert.match(prompts[2].detail, /attachments\/lost/);
  let release;
  deps.pick = () => new Promise(resolve => { release = resolve; });
  const first = schedule();
  await assert.rejects(schedule(), /正在选择/);
  release(undefined);
  assert.deepEqual(await first, { scheduled: false });
  deps.pick = async () => generationDir;
  deps.ask = async options => {
    if (options.buttons[0] === '仍然恢复') change(m => { m.missing[0].path = 'attachments/other'; });
    return options.buttons[0];
  };
  await assert.rejects(schedule(), /校验/);
  assert.deepEqual(events, []);
  assert.equal(existsSync(pendingMarker(root)), false);
  assert.deepEqual(tree(dir), before);
});

test('R5: invalid IDs, paths, metadata, links and changed bytes never arm a restore', async t => {
  const { root, dir, generationDir, prompts, events, deps, schedule } = await externalFixture(t);
  const before = tree(dir);
  const edits = [
    m => { m.id = '../../outside'; }, m => { m.id = '-'.repeat(36); },
    m => { m.schemaVersion = SCHEMA_VERSION + 1; }, m => { m.complete = 'false'; },
    m => { m.complete = false; }, m => { m.assets[0].path = 'memory/../../outside'; },
    m => { m.assets[0].path = 'memory/..\\..\\outside'; }, m => { m.assets.push(m.assets[0]); },
    m => { m.assets[0].size++; }, m => { m.db['runtime.db'] = '0'.repeat(64); },
  ];
  for (const [i, edit] of edits.entries()) {
    const copy = join(root, 'invalid-' + i);
    cpSync(generationDir, copy, { recursive: true });
    const path = join(copy, 'manifest.json');
    const m = JSON.parse(readFileSync(path, 'utf8'));
    edit(m);
    writeFileSync(path, JSON.stringify(m));
    deps.pick = async () => copy;
    await assert.rejects(schedule(), /校验|不兼容/);
  }
  const db = join(generationDir, 'db');
  renameSync(db, join(root, 'outside'));
  symlinkSync(join(root, 'outside'), db, 'junction');
  deps.pick = async () => generationDir;
  await assert.rejects(schedule(), /校验/);
  rmSync(db);
  renameSync(join(root, 'outside'), db);
  writeFileSync(join(generationDir, 'assets/memory/USER_MEMORY.md'), 'tampered');
  deps.pick = async () => generationDir;
  await assert.rejects(schedule(), /校验/);
  assert.deepEqual(prompts, []);
  assert.deepEqual(events, []);
  assert.equal(existsSync(pendingMarker(root)), false);
  assert.deepEqual(tree(dir), before);
});

for (const incomplete of [false, true]) {
  test(`R5: ${incomplete ? 'twice-confirmed incomplete' : 'complete'} backup switches only on restart with rollback copy`, async t => {
    const { root, dir, profilesRoot, generationDir, decisions, prompts, events, schedule } = await externalFixture(t, incomplete);
    const selected = await verifyBackup(generationDir);
    const live = await openProfile(dir);
    const oldId = live.profileId;
    try {
      decisions.push('恢复并重启', '仍然恢复');
      assert.deepEqual(await schedule(), { scheduled: true });
      assert.equal(prompts.length, incomplete ? 2 : 1);
      assert.deepEqual(events, ['restart']);
      assert.equal(JSON.parse(readFileSync(pendingMarker(root))).generation, selected.id);
      assert.equal(manifest(dir).profileId, oldId);
      assert.equal(readdirSync(profilesRoot).some(n => n.startsWith('default.before-restore-')), false);
      await live.orchestration.createTask({ workstreamId: 'ws_default', title: 'still live', at: 2 });
      await assert.rejects(prepareRestore({ profilesRoot, generationDir, openProfile, confirmed: selected, allowIncomplete: incomplete }),
        { code: 'RESTORE_CONFLICT' });
    } finally { await live.close(); }
    for (const first of [true, false]) {
      const switched = await startWith(root);
      await closeIfOpened(switched);
      assert.deepEqual([switched.kind, switched.created, switched.restored?.applied], ['opened', false, first]);
      assert.equal(manifest(dir).profileId, selected.profileId);
      assert.deepEqual(taskTitles(join(dir, 'runtime.db')), ['升级前的任务']);
      assert.equal(readFileSync(join(dir, 'memory/USER_MEMORY.md'), 'utf8'), 'external asset');
      assert.equal(existsSync(pendingMarker(root)), false);
      const copies = readdirSync(profilesRoot).filter(n => n.startsWith('default.before-restore-'));
      assert.equal(copies.length, 1);
      const old = join(profilesRoot, copies[0]);
      assert.equal(manifest(old).profileId, oldId);
      assert.deepEqual(taskTitles(join(old, 'runtime.db')), ['still live', '缺库前的任务']);
    }
  });
}

test('R5: invalid or missing prepared copies block before open and a switch interrupted at either rename resumes', async t => {
  const { root, dir, profilesRoot, generationDir } = await externalFixture(t);
  const prepared = await prepareRestore({ generationDir, profilesRoot, openProfile });
  requestRestore(profilesRoot, prepared);
  const before = tree(dir);
  const asset = join(prepared.target, 'memory/USER_MEMORY.md');
  writeFileSync(asset, 'tampered');
  assert.equal((await startWith(root)).problem, 'restore');
  writeFileSync(asset, 'external asset');
  renameSync(prepared.target, join(root, 'missing'));
  assert.equal((await startWith(root)).problem, 'restore');
  assert.deepEqual(tree(dir), before);
  renameSync(dir, join(profilesRoot, 'default.before-restore-1'));
  assert.equal((await startWith(root)).problem, 'restore');
  assert.equal(existsSync(dir), false);
  renameSync(join(root, 'missing'), prepared.target);
  const marker = readFileSync(pendingMarker(root));
  const { applyPendingRestore } = await import('../dist-electron/persistence/profile-backup.js');
  assert.equal((await applyPendingRestore(profilesRoot)).applied, true);
  writeFileSync(pendingMarker(root), marker);
  const resumed = await startWith(root);
  await closeIfOpened(resumed);
  assert.deepEqual([resumed.kind, resumed.created, resumed.restored?.applied], ['opened', false, true]);
  assert.deepEqual(tree(join(profilesRoot, 'default.before-restore-1')), before);
});

test('R5: even an invalid pending marker protects an empty Profile and cannot be superseded online', async t => {
  const { root, dir, profilesRoot, generationDir } = await externalFixture(t);
  renameSync(dir, join(root, 'aside'));
  writeFileSync(pendingMarker(root), '{');
  assert.equal((await startWith(root)).problem, 'restore');
  assert.equal(existsSync(dir), false);
  await assert.rejects(prepareRestore({ generationDir, profilesRoot, openProfile }), { code: 'RESTORE_CONFLICT' });
  assert.equal(readFileSync(pendingMarker(root), 'utf8'), '{');
});


test('R5: ID restore skips the picker, rejects incomplete local entries and still requires confirmation', async t => {
  const { root, dir, generationDir, change, decisions, deps, schedule } = await externalFixture(t, true);
  const id = (await verifyBackup(generationDir)).id;
  deps.backupsRoot = join(root, 'external');
  deps.pick = async () => assert.fail('ID restore must not pick a path');
  await assert.rejects(schedule(id), /不完整/);
  change(m => { m.complete = true; m.checks.references = 'ok'; m.missing = []; });
  decisions.push('取消', '恢复并重启');
  assert.deepEqual(await schedule(id), { scheduled: false });
  assert.equal(existsSync(pendingMarker(root)), false);
  const before = tree(dir);
  assert.deepEqual(await schedule(id), { scheduled: true });
  assert.deepEqual(tree(dir), before);
  assert.equal(JSON.parse(readFileSync(pendingMarker(root))).generation, id);
});

test('I-1: quit after preparation removes only this attempt, preserving live data, backups and sibling copies', async t => {
  const { root, dir, profilesRoot, generationDir, decisions, events, deps, schedule } = await externalFixture(t);
  const sibling = await prepareRestore({ generationDir, profilesRoot, openProfile });
  cpSync(generationDir, join(dir, 'backups', basename(generationDir)), { recursive: true });
  cpSync(dir, join(profilesRoot, 'default.before-restore-1'), { recursive: true });
  const before = tree(root);
  let candidate;
  deps.openProfile = (target, ...args) => {
    candidate = target;
    return openProfile(target, ...args);
  };
  deps.stopping = () => !!candidate;
  decisions.push('恢复并重启');
  assert.deepEqual(await schedule(), { scheduled: false });
  assert.ok(candidate && candidate !== sibling.target);
  assert.equal(existsSync(candidate), false);
  assert.equal(existsSync(pendingMarker(root)), false);
  assert.deepEqual(events, []);
  assert.deepEqual(tree(root), before);
});

test('I-1: quit leaves a concurrently published request for the same generation intact', async t => {
  const { root, profilesRoot, generationDir, decisions, events, deps, schedule } = await externalFixture(t);
  const other = await prepareRestore({ generationDir, profilesRoot, openProfile });
  let published;
  deps.openProfile = (...args) => {
    requestRestore(profilesRoot, other);
    published = readFileSync(pendingMarker(root));
    return openProfile(...args);
  };
  deps.stopping = () => !!published;
  decisions.push('恢复并重启');
  assert.deepEqual(await schedule(), { scheduled: false });
  assert.deepEqual(events, []);
  assert.deepEqual(readFileSync(pendingMarker(root)), published);
  assert.deepEqual(readdirSync(profilesRoot).filter(name => name.startsWith('.restore-')), [basename(other.target)]);
  const switched = await startWith(root);
  await closeIfOpened(switched);
  assert.deepEqual([switched.kind, switched.restored?.applied], ['opened', true]);
});

test('I-1: a failed relaunch preserves the published target for the next startup', async t => {
  const { root, profilesRoot, generationDir, decisions, deps, schedule } = await externalFixture(t);
  const selected = await verifyBackup(generationDir);
  deps.restart = () => { throw new Error('relaunch failed'); };
  decisions.push('恢复并重启');
  await assert.rejects(schedule(), /自动重启失败/);
  const marker = JSON.parse(readFileSync(pendingMarker(root)));
  assert.equal(marker.generation, selected.id);
  assert.equal(manifest(join(profilesRoot, marker.target)).profileId, selected.profileId);
  const switched = await startWith(root);
  await closeIfOpened(switched);
  assert.deepEqual([switched.kind, switched.restored?.applied], ['opened', true]);
});

test('R5: stopping during confirmation or substituting another database before worker validation cannot arm a switch', async t => {
  const { root, dir, profilesRoot, generationDir, events, deps, schedule } = await externalFixture(t);
  let stopping = false;
  deps.stopping = () => stopping;
  deps.ask = async () => { stopping = true; return '恢复并重启'; };
  assert.deepEqual(await schedule(), { scheduled: false });
  stopping = false;
  deps.ask = async () => '恢复并重启';
  const source = await openProfile(dir);
  const swapped = join(root, 'swapped');
  try { await source.snapshot(swapped); } finally { await source.close(); }
  deps.openProfile = (target, _source, options) => openProfile(target, swapped, options);
  await assert.rejects(schedule(), /校验/);
  assert.deepEqual(events, []);
  assert.deepEqual(readdirSync(profilesRoot), ['default']);
  assert.ok(existsSync(generationDir));
});


test('R5-1: failed and interrupted reselection after the first rename keep the old barrier, including the same generation', async t => {
  const { root, dir, profilesRoot, generationDir, change } = await externalFixture(t);
  const input = { generationDir, profilesRoot, profileRoot: dir, openProfile };
  const old = await prepareRestore(input);
  requestRestore(profilesRoot, old);
  const preserved = join(profilesRoot, 'default.before-restore-1');
  renameSync(dir, preserved);
  writeFileSync(join(old.target, 'memory/USER_MEMORY.md'), 'invalid');
  const marker = readFileSync(pendingMarker(root));
  const oldTree = tree(old.target);
  const original = tree(preserved);
  const blocked = async () => {
    const result = await startWith(root);
    await closeIfOpened(result);
    assert.deepEqual([result.kind, result.problem], ['failed', 'restore']);
    assert.equal(existsSync(dir), false);
    assert.deepEqual(tree(preserved), original);
    assert.deepEqual(readFileSync(pendingMarker(root)), marker);
    assert.deepEqual(tree(old.target), oldTree);
  };
  await blocked();
  // Valid files and hashes, but the verified database belongs to a different Profile.
  change(m => { m.profileId = randomUUID(); });
  const confirmed = await verifyBackup(generationDir);
  await assert.rejects(restoreAtStartup({ ...input, confirmed, openProfile: async (...args) => {
    assert.notEqual(args[0], old.target);
    assert.deepEqual(tree(old.target), oldTree);
    assert.deepEqual(readFileSync(pendingMarker(root)), marker);
    return openProfile(...args);
  } }), /Incompatible Profile/);
  await blocked();
  change(m => { m.profileId = old.manifest.profileId; });
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { restoreAtStartup } from './dist-electron/persistence/profile-startup.js';
    await restoreAtStartup({ ...JSON.parse(process.argv[1]), openProfile: () => process.exit(42) });
  `, JSON.stringify(input)], { stdio: ['ignore', 'ignore', 'inherit'] });
  assert.equal((await once(child, 'exit'))[0], 42);
  await blocked();
  await restoreAtStartup(input);
  assert.equal(existsSync(old.target), false);
  assert.equal(existsSync(pendingMarker(root)), false);
  assert.deepEqual(tree(preserved), original);
  const back = await startWith(root);
  await closeIfOpened(back);
  assert.deepEqual([back.kind, back.created, back.restored?.applied], ['opened', false, false]);
  assert.equal(manifest(dir).profileId, old.manifest.profileId);
});

test('R5-1: startup reselection cannot replace valid or concurrently changed requests', async t => {
  const { root, dir, profilesRoot, generationDir } = await externalFixture(t);
  const input = { generationDir, profilesRoot, profileRoot: dir, openProfile };
  const old = await prepareRestore(input);
  const marker = requestRestore(profilesRoot, old);
  await assert.rejects(restoreAtStartup(input), { code: 'RESTORE_CONFLICT' });
  for (const newer of [JSON.stringify(marker), '{different']) {
    writeFileSync(pendingMarker(root), '{');
    await assert.rejects(restoreAtStartup({ ...input, openProfile: (...args) => {
      writeFileSync(pendingMarker(root), newer);
      return openProfile(...args);
    } }), { code: 'RESTORE_CONFLICT' });
    assert.equal(readFileSync(pendingMarker(root), 'utf8'), newer);
    assert.equal(existsSync(old.target), true);
  }
});

test('R5-3: missing, malformed and wrong fingerprints block both sides of the second rename despite a rollback copy', async t => {
  const { root, dir, profilesRoot, generationDir } = await externalFixture(t);
  const prepared = await prepareRestore({ generationDir, profilesRoot, openProfile });
  const marker = requestRestore(profilesRoot, prepared);
  renameSync(dir, join(profilesRoot, 'default.before-restore-1'));
  for (const switched of [false, true]) {
    if (switched) renameSync(prepared.target, dir);
    for (const fingerprint of [undefined, 'broken', '0'.repeat(64)]) {
      const value = JSON.stringify({ ...marker, fingerprint });
      writeFileSync(pendingMarker(root), value);
      const result = await startWith(root);
      await closeIfOpened(result);
      assert.deepEqual([result.kind, result.problem], ['failed', 'restore']);
      assert.match(describeStartup(result.problem).detail, /重新选择备份/);
      assert.equal(readFileSync(pendingMarker(root), 'utf8'), value);
      assert.equal(existsSync(dir), switched);
    }
  }
});
