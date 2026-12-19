import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ipcMain, safeStorage } from 'electron';
import { handleSecure, stopStateIpc } from '../dist-electron/ipc/validators.js';
import { registerDesktopIpc } from '../dist-electron/ipc/desktop.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { getSettings, installSettings, updateSettings } from '../dist-electron/store.js';
import { AutoMemory } from '../dist-electron/project-brain/auto-memory.js';
import { nodeMemoryFilesystem as raw } from '../dist-electron/project-brain/memory-fs.js';
import { TidyUpRunner } from '../dist-electron/project-brain/tidy-up-runner.js';
import { TIDY_UP_FAILURES, TIDY_UP_RUN_LIMIT_MS } from '../dist-electron/project-brain/tidy-up.js';
import { WorktreeSetup } from '../dist-electron/git/worktree-setup.js';
import { MemoryProjects } from '../dist-electron/project-brain/memory-projects.js';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-p1-review-'));
  const profile = await openProfile(dir);
  t.after(async () => {
    await profile.close();
    const objects = join(dir, 'repo', '.git', 'objects');
    if (process.platform === 'win32' && existsSync(objects)) {
      for (const entry of readdirSync(objects, { recursive: true })) {
        if (/^[a-f0-9]{2}[\\/][a-f0-9]{38,62}$/.test(entry)) chmodSync(join(objects, entry), 0o600);
      }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const db = profile.appState;
  const root = join(dir, 'memory');
  const memory = fs => new AutoMemory(root, { database: db, fs: { ...raw, ...fs } });
  return { dir, root, db, memory };
}

const denied = () => Object.assign(new Error('injected file failure'), { code: 'EACCES' });

test('failed exclusive seed and failed replace both allow immediate retry without restarting', async t => {
  const { memory, db } = await fixture(t);
  let seed = true, replace = true;
  const m = memory({
    writeText: async (...args) => { if (seed) { seed = false; throw denied(); } return raw.writeText(...args); },
    replaceText: async (...args) => { if (replace) { replace = false; throw denied(); } return raw.replaceText(...args); },
  });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(m.quickAdd('user', 'example'), { code: 'EACCES' });
    assert.deepEqual(await db.pendingFiles(), []);
  }
  await m.quickAdd('user', 'example');
  assert.equal((await m.history('user')).length, 1);
});

test('error after publication produces exactly one history row; a divergent edit is preserved and classified', async t => {
  const { memory, db } = await fixture(t);
  let external = false;
  const m = memory({ replaceText: async (path, before, next) => {
    if (external) writeFileSync(path, 'outside');
    else await raw.replaceText(path, before, next);
    throw denied();
  } });
  await m.quickAdd('user', 'published');
  assert.equal((await m.history('user')).length, 1);
  assert.deepEqual(await db.pendingFiles(), []);
  external = true;
  for (let n = 0; n < 2; n++) await assert.rejects(m.quickAdd('user', 'conflict'), { code: 'CONFLICT' });
  assert.equal(readFileSync(m.paths('user').file, 'utf8'), 'outside');
  const pending = await db.pendingFiles();
  assert.equal(pending.length, 1);
  await assert.rejects(db.beginFile({ ...pending[0], id: 'second' }), { code: 'CONFLICT' });
  assert.deepEqual(await db.pendingFiles(), pending);
});

test('a transient failure checking the file after a write error is retried before another intent', async t => {
  const { memory, db, root } = await fixture(t);
  let fail = true;
  const m = memory({
    writeText: async (...args) => { if (fail) throw denied(); return raw.writeText(...args); },
    readText: async path => { if (fail) throw denied(); return raw.readText(path); },
  });
  const path = join(root, 'retry.md');
  await assert.rejects(m.fs.writeText(path, 'first', { exclusive: true }), { code: 'EACCES' });
  assert.equal((await db.pendingFiles()).length, 1);
  fail = false;
  assert.equal(await m.fs.writeText(path, 'second'), true);
  assert.deepEqual(await db.pendingFiles(), []);
});

test('unconditional writes through equivalent paths read their predecessor inside the queue', async t => {
  const { memory, root } = await fixture(t);
  const m = memory();
  const path = join(root, 'a.md');
  const result = await Promise.all([m.fs.writeText(path, 'one'), m.fs.writeText(`${root}/./a.md`, 'two')]);
  assert.deepEqual(result, [true, true]);
  assert.equal(readFileSync(path, 'utf8'), 'two');
});

test('locking the keychain in the same session does not break unrelated edits or clear credentials', async t => {
  const { db } = await fixture(t);
  await installSettings(db);
  await updateSettings({ voicePolishApiKey: 'example', xfyunAsr: { apiKey: 'test' } });
  const { secrets } = await db.readSettings();
  t.mock.method(safeStorage, 'isEncryptionAvailable', () => false);
  await updateSettings({ handheldMode: 'handheld' });
  await updateSettings({ voicePolishApiKey: 'example', xfyunAsr: { apiKey: 'test' } });
  assert.deepEqual((await db.readSettings()).document, { schemaVersion: 2, handheldMode: 'handheld' });
  assert.equal(getSettings().voicePolishApiKeyEncrypted, secrets.voicePolishApiKeyEncrypted);
  assert.equal(getSettings().xfyunAsrEncrypted, secrets.xfyunAsrEncrypted);
  assert.deepEqual((await db.readSettings()).secrets, secrets);
  await assert.rejects(updateSettings({ voicePolishApiKey: 'new' }), /encryption/);
  await updateSettings({ voicePolishApiKey: undefined });
  assert.deepEqual((await db.readSettings()).secrets, { xfyunAsrEncrypted: secrets.xfyunAsrEncrypted });
});

test('tidy preserves batches and distinct completed runs at the same millisecond', async t => {
  const { db } = await fixture(t);
  const scope = 'user';
  for (const batch of [3, 1, 1]) {
    const { revision, state } = await db.readTidy(scope);
    for (let n = 0; n < batch; n++) state.runs.push({ startedAt: 42, endedAt: 42, error: 'offline' });
    await db.saveTidy({ scope, revision, state });
  }
  const { state } = await db.readTidy(scope);
  assert.equal(state.runs.length, 5);
  assert.equal(new Set(state.runs.map(r => r.seq)).size, 5);
});

test('normal shutdown after nine failures is unfinished, not a timeout or tenth failure', async t => {
  const { db, memory } = await fixture(t);
  const scope = 'user';
  await db.saveTidy({ scope, revision: 0, state: { runs: Array.from({ length: 9 }, (_, n) => ({ startedAt: n, endedAt: n, error: 'failure' })) } });
  const ready = Promise.withResolvers();
  const runner = new TidyUpRunner({ memory: memory(), awake: () => true, chats: async () => [],
    run: async (_, signal) => { ready.resolve(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))); },
  });
  await runner.tidyNow(scope);
  await ready.promise;
  await runner.close();
  const state = await runner.state(scope);
  assert.equal(state.runs.at(-1).error, TIDY_UP_FAILURES.unfinished);
  assert.equal(state.turnedOff, undefined);
  assert.equal(state.runs.length, 10);
});

test('a real timer expiry still counts as a failure even when stop immediately follows', async t => {
  const { db, memory } = await fixture(t);
  const scope = 'user';
  const runs = Array.from({ length: 9 }, () => ({ startedAt: 42, endedAt: 42, error: 'offline' }));
  await db.saveTidy({ scope, revision: 0, state: { runs } });
  const ready = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runner = new TidyUpRunner({ memory: memory(), awake: () => true, chats: async () => [], now: () => 42,
    run: async (_, signal) => { ready.resolve(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))); },
  });
  await runner.tidyNow(scope);
  await ready.promise;
  t.mock.timers.tick(TIDY_UP_RUN_LIMIT_MS);
  await runner.close();
  t.mock.timers.reset();
  const state = await runner.state(scope);
  assert.equal(state.runs.length, 10);
  assert.equal(state.runs.at(-1).error, TIDY_UP_FAILURES.timedOut);
  assert.equal(state.turnedOff, TIDY_UP_FAILURES.timedOut);
});

test('model cache rebuilds incompatible versions and wrong schemas even with current version', async t => {
  const { dir, db } = await fixture(t);
  const cache = join(dir, 'caches');
  mkdirSync(cache);
  await db.saveModels({ provider: 'stale', models: ['remove'] });
  for (const version of [99, 1]) {
    const dbFile = new DatabaseSync(join(cache, 'model-catalog.db'));
    try {
      if (version === 1) dbFile.exec('DROP TABLE models; CREATE TABLE models(old TEXT)');
      dbFile.exec(`PRAGMA user_version=${version}`);
    }
    finally { dbFile.close(); }
    await db.saveModels({ provider: 'test', models: [version] });
    assert.deepEqual(await db.readModels(), { test: [version] });
  }
});

test('drain waits for worktree setup saves and project bindings already accepted', async t => {
  const { dir, db } = await fixture(t);
  const accepted = Promise.withResolvers(), allow = Promise.withResolvers();
  const work = new WorktreeSetup({ ...db, saveSetup: async input => { accepted.resolve(); await allow.promise; return db.saveSetup(input); } }, async () => false);
  const saving = work.save(dir, 'node --version');
  await accepted.promise;
  let drained = false;
  const done = work.settled().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  allow.resolve();
  await Promise.all([done, saving]);
  const projects = await MemoryProjects.open(db);
  const binding = projects.bind(process.cwd());
  await projects.settled();
  assert.equal(projects.list().length, 1);
  assert.ok(await binding);
});

test('shutdown refuses new state IPC while draining requests accepted before their first SQL call', async t => {
  const { db } = await fixture(t);
  await installSettings(db);
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, handler) => handlers.set(channel, handler));
  registerDesktopIpc();
  const gate = Promise.withResolvers();
  handleSecure('test:delayed', { stateWrite: true, handler: async () => {
    await gate.promise;
    await updateSettings({ handheldMode: 'desktop' });
    return { ok: true };
  } });
  const accepted = handlers.get('test:delayed')({}, {});
  let drained = false;
  const done = stopStateIpc().then(() => { drained = true; });
  assert.equal((await handlers.get('settings:set-ui-preferences')({}, { handheldMode: 'handheld' })).ok, false);
  assert.equal((await handlers.get('test:delayed')({}, {})).ok, false);
  assert.equal(drained, false);
  gate.resolve();
  await done;
  assert.equal((await accepted).ok, true);
  assert.equal((await db.readSettings()).document.handheldMode, 'desktop');
});

test('worktree setup stop aborts running script and blocks late approval without waiting for script timeout', { timeout: 15000 }, async t => {
  const { dir, db } = await fixture(t);
  const cwd = join(dir, 'repo');
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'hang.cjs'), "require('fs').writeFileSync('started', '1'); setInterval(() => {}, 1000);\n");
  execFileSync('git', ['add', 'hang.cjs'], { cwd });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'], { cwd });
  const commonDir = realpathSync(join(cwd, '.git'));

  let prompts = 0;
  const running = new WorktreeSetup(db, async () => { prompts += 1; return true; });
  await running.save(commonDir, 'node hang.cjs');
  const preparing = assert.rejects(running.prepare(commonDir, cwd), /正在退出/);
  const marker = join(cwd, 'started');
  for (let i = 0; i < 200 && !existsSync(marker); i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(existsSync(marker), true, 'setup script did not start');
  const t0 = Date.now();
  await running.stop();
  assert.ok(Date.now() - t0 < 2000, 'stop() waited for setup script');
  await preparing;
  assert.equal(prompts, 1, 'stop() must not trigger a retry prompt');

  // A consent dialog answered after stop() must not write trust to a closing DB.
  rmSync(marker, { force: true });
  const dialogShown = Promise.withResolvers();
  const dialogGate = Promise.withResolvers();
  let trustCalled = false;
  const late = new WorktreeSetup({ ...db, trustSetup: async input => { trustCalled = true; return db.trustSetup(input); } }, async () => {
    dialogShown.resolve();
    await dialogGate.promise;
    return true;
  });
  await late.save(commonDir, 'node --version');
  const pending = assert.rejects(late.prepare(commonDir, cwd), /正在退出/);
  await dialogShown.promise;
  await late.stop();
  dialogGate.resolve();
  await pending;
  assert.equal(trustCalled, false);
});
