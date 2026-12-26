// P6: Schema upgrade framework (v2 -> vN) with a v3 fixture, whole-group rollback, newer-version
// read-only. Production stays at Schema v2; the v3 plan lives only in tests/fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { openProfile, rollbackUpgrade } from '../dist-electron/persistence/sqlite/client.js';
import { Profile } from '../dist-electron/persistence/sqlite/profile.js';
import { SCHEMA_VERSION } from '../dist-electron/persistence/sqlite/schema-version.js';
import { createProfileBackup } from '../dist-electron/persistence/profile-backup.js';
import * as startup from '../dist-electron/persistence/profile-startup.js';
const { classifyStartupError, describeStartup, exportDiagnostics, restoreAtStartup, startProfile } = startup;
import { schemaV3 } from './fixtures/sqlite-schema-v3.mjs';

const profileUrl = new URL('../dist-electron/persistence/sqlite/profile.js', import.meta.url).href;
const planUrl = new URL('./fixtures/sqlite-schema-v3.mjs', import.meta.url).href;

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
      const p = new Profile(op === 'seedV1' ? { target: 1, steps: [] } : plan === null ? undefined : schemaPlan(plan));
      try {
        const info = op === 'rollback' ? await p.rollbackUpgrade(dir) : await p.open(dir, source);
        if (op === 'seedV1') {
          p.orchestrate({ method: 'createTask', args: [{ workstreamId: 'ws_default', title: 'before v2', at: 1 }] });
        }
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

async function seedV2(dir) {
  const p = await openProfile(dir);
  try {
    assert.equal(p.readOnly, false);
    await p.orchestration.createTask({ workstreamId: 'ws_default', title: '升级前的任务', at: 1 });
  } finally { await p.close(); }
}

const taskTitles = path => read(path, db => db.prepare('SELECT title FROM tasks ORDER BY title').all().map(r => r.title));

test('production upgrades v1 and retains remote identity, revocation and receipt keys across restart', async t => {
  const { dir } = fixture(t);
  assert.equal((await openWith(dir, { op: 'seedV1' })).error, undefined);

  const identity = {
    remoteDeviceId: 'target', remoteOrigin: 'source', remoteTaskId: 'task', remoteAttemptId: 'attempt',
    remotePermissionRevoked: true, remoteReceiptKeys: ['receipt'],
  };
  const p = await openProfile(dir);
  try {
    await p.orchestration.createAgent({
      workstreamId: 'ws_default', at: 2,
      agent: { id: 'remote', role: 'task-agent', title: 'remote', handle: 'remote', cliId: 'codex', readOnly: false,
        workspaceMode: 'worktree', cwd: '/remote', status: 'running', ...identity },
    });
  } finally { await p.close(); }
  assert.match(upgrades(dir)[0], /^v1-/);
  assert.deepEqual(taskTitles(join(dir, 'runtime.db')), ['before v2']);
  const q = await openProfile(dir);
  try {
    const rows = await q.orchestration.listAgents({ workstreamId: 'ws_default' });
    const agent = rows.find(row => row.id === 'remote');
    for (const [key, value] of Object.entries(identity)) assert.deepEqual(agent[key], value, key);
  } finally { await q.close(); }
});

test('successive backup restores retain separate collaboration evidence without reactivating a device', async t => {
  const { root, dir } = fixture(t);
  let current = await openProfile(dir);
  try {
    for (const n of [1, 2]) {
      const app = current.appState;
      await app.saveCollaboration('devices', 0, { secret: n, revoked: true, pending: [n] });
      await app.saveCollaboration('storage', 0, { selected: 'old-' + n });
      const snapshot = join(root, 'snapshot-' + n);
      await current.snapshot(snapshot);
      assert.equal((await app.readCollaboration('devices')).document.secret, n);
      await current.close();
      current = await openProfile(join(root, 'restored-' + n), snapshot);
      for (const domain of ['devices', 'storage']) assert.equal((await current.appState.readCollaboration(domain)).document, null);
      assert.deepEqual(await current.appState.readCollaborationRecovery(), { count: n });
      for (let i = 1; i <= n; i++) {
        const record = await current.appState.readCollaborationRecovery(i);
        assert.deepEqual(record.devices, { secret: i, revoked: true, pending: [i] });
        assert.deepEqual(record.storage, { selected: 'old-' + i });
      }
    }
  } finally { await current.close(); }
});

test('production stays at Schema v2 and plans must step 2..target in order', () => {
  assert.equal(SCHEMA_VERSION, 2);
  assert.doesNotThrow(() => new Profile());
  assert.doesNotThrow(() => new Profile(schemaV3()));
  const [step] = schemaV3().steps;
  for (const plan of [{ target: 3, steps: [step] }, { target: 2, steps: [] }, { target: 2, steps: [{ ...step, to: 3 }] },
    { target: 2, steps: [{ ...step, migrate: { 'app-state': step.migrate['app-state'] } }] }]) {
    assert.throws(() => new Profile(plan), { code: 'INTERNAL' });
  }
});

test('v2 -> v3: backs up first, upgrades each database in its own transaction, keeps data', async t => {
  const { dir } = fixture(t);
  await seedV2(dir);
  assert.equal(version(join(dir, 'app-state.db')), 2);

  const opened = await openWith(dir);
  assert.equal(opened.error, undefined, JSON.stringify(opened.error));
  assert.deepEqual([opened.info.readOnly, opened.services], [false, true]);
  assert.equal(manifest(dir).state, 'ready');
  for (const kind of ['app-state', 'runtime']) assert.equal(version(join(dir, `${kind}.db`)), 3, kind);
  assert.equal(read(join(dir, 'app-state.db'), db => db.prepare('SELECT note FROM upgrade_notes').get().note), 'v3');
  assert.deepEqual(read(join(dir, 'runtime.db'), db => db.prepare("SELECT v3_label FROM workstreams WHERE id='ws_default'").get().v3_label), 'v3');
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
  await seedV2(dir);
  const failed = await openWith(dir, { plan: { failRuntime: true } });
  assert.equal(failed.error?.code, 'UPGRADE_FAILED');
  assert.match(failed.error.message, /runtime\.db v2→v3: injected runtime step failure/);
  assert.equal(failed.services, false);
  // app-state.db committed its step; runtime.db rolled its step back entirely (no half-applied DDL).
  assert.equal(version(join(dir, 'app-state.db')), 3);
  assert.equal(version(join(dir, 'runtime.db')), 2);
  assert.equal(read(join(dir, 'runtime.db'), db => db.prepare("SELECT 1 FROM pragma_table_info('workstreams') WHERE name='v3_label'").get()), undefined);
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
  await seedV2(dir);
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
  await seedV2(dir);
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
  await seedV2(dir);
  const p = await openProfile(dir);
  try { await p.snapshot(join(root, 'snapshot-v2')); } finally { await p.close(); }

  const restored = await openWith(join(root, 'restored'), { source: join(root, 'snapshot-v2') });
  assert.equal(restored.error, undefined, JSON.stringify(restored.error));
  assert.equal(version(join(root, 'restored', 'runtime.db')), 3);
  assert.deepEqual(taskTitles(join(root, 'restored', 'runtime.db')), ['升级前的任务']);
  assert.match(upgrades(join(root, 'restored'))[0], /^v2-/);

  // A v3 snapshot cannot be restored by this v2 build.
  const q = await openProfile(join(root, 'restored'));
  await q.close();
  assert.equal(q.readOnly, true);
  const v3 = await openWith(join(root, 'restored'), {});
  assert.equal(v3.info?.readOnly, false);
});

// ------------------------------------------------------------------------------------------------
// Legacy isolation: retired files under <userData> are never read, written or deleted, in any thread.

const sentinel = fileURLToPath(new URL('./helpers/legacy-access-sentinel.cjs', import.meta.url));
const startupChild = fileURLToPath(new URL('./helpers/p6-startup-child.mjs', import.meta.url));

/** Valid, corrupt and authorization-bearing samples of every retired store, at the old paths. */
function legacySamples(userData) {
  const files = {
    'collaboration/connection.json': '{"version":1,"devices":{}}',
    'collaboration/storage.json': '{"invalid":true}',
    'remote-worker-intents/retained': 'do not touch',
    'remote-review/retained': 'do not touch',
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
  assert.deepEqual(JSON.parse(stdout), ['first-start', 'opened', 'found', 'opened', 'sentinel']);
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
// An initialized V4 Profile that lost an authoritative database refuses to start (no empty DB).

const startWith = (root, create = false) => startProfile({
  profilesRoot: join(root, 'profiles'), profileRoot: join(root, 'profiles', 'default'), open: openProfile, create,
});

async function initialized(t) {
  const { root } = fixture(t);
  const result = await startWith(root, true);
  assert.equal(result.kind, 'opened');
  try {
    await result.profile.orchestration.createTask({ workstreamId: 'ws_default', title: '缺库前的任务', at: 1 });
  } finally { await result.profile.close(); }
  return { root, dir: join(root, 'profiles', 'default') };
}

test('an empty Profile is a first start and nothing is created until the person chooses', async t => {
  const { root } = fixture(t);
  const result = await startWith(root);
  assert.equal(result.kind, 'first-start');
  assert.deepEqual([result.diagnostics.exists, result.diagnostics.empty], [false, true]);
  assert.deepEqual(readdirSync(root), []);
  mkdirSync(join(root, 'profiles', 'default'), { recursive: true });
  writeFileSync(join(root, 'profiles', 'default', '.profile.lock.db'), '');
  assert.equal((await startWith(root)).kind, 'first-start');
});

test('a Profile path that cannot be listed is not mistaken for a first start', async t => {
  const { root } = fixture(t);
  mkdirSync(join(root, 'profiles'), { recursive: true });
  const file = join(root, 'profiles', 'default');
  writeFileSync(file, 'keep');
  const result = await startWith(root);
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
    for (const create of [false, true]) {
      const result = await startWith(root, create);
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
  const result = await startWith(root, true);
  assert.deepEqual([result.kind, result.problem], ['failed', 'invalid']);
  assert.deepEqual(tree(dir), before);

  const other = fixture(t).root;
  mkdirSync(join(other, 'profiles', 'default'), { recursive: true, mode: 0o700 });
  mkdirSync(join(other, 'profiles', 'default', 'memory'), { mode: 0o700 });
  const assetsOnly = await startWith(other, true);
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
  assert.equal(result.diagnostics.databases['app-state'].userVersion, SCHEMA_VERSION);
  assert.deepEqual(tree(dir), before);
  assert.equal(classifyStartupError({ code: 'UPGRADE_FAILED' }), 'upgrade-failed');
  assert.equal(classifyStartupError({ code: 'BUSY' }), 'busy');
  for (const kind of ['first-start', 'newer', 'missing', 'corrupt', 'upgrade-failed']) {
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
  await seedV2(dir);
  assert.equal((await openWith(dir)).info?.readOnly, false);
  const failed = await openWith(dir, { plan: { v4: true, failV4: true } });
  assert.equal(failed.error?.code, 'UPGRADE_FAILED');
  const meta = manifest(dir);
  assert.deepEqual([meta.state, meta.upgrade.from, meta.upgrade.to], ['upgrading', 3, 4]);

  const before = tree(dir);
  await assert.rejects(rollbackUpgrade(dir), { code: 'INCOMPATIBLE' });
  assert.deepEqual(tree(dir), before);
  assert.equal(manifest(dir).state, 'upgrading');

  // The v3 build understands the v3 snapshot and rolls the group back.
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
  await seedV2(dir);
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
  assert.equal(classifyStartupError({ code: 'MISSING' }, upgrading(1, 1, [])), 'upgrade-failed');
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
