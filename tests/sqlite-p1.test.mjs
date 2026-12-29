import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { safeStorage } from 'electron';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { WorkspaceStateStore } from '../dist-electron/persistence/workspace-state-store.js';
import { getSettings, installSettings, updateSettings } from '../dist-electron/store.js';
import { WorktreeSetup } from '../dist-electron/git/worktree-setup.js';
import { AutoMemory } from '../dist-electron/project-brain/auto-memory.js';
import { MemoryProjects } from '../dist-electron/project-brain/memory-projects.js';
import { initializeMemoryState, recoverMemory } from '../dist-electron/project-brain/sqlite-memory.js';
import { TidyUpRunner } from '../dist-electron/project-brain/tidy-up-runner.js';
import { TIDY_UP_FAILURES } from '../dist-electron/project-brain/tidy-up.js';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-p1-'));
  const dir = join(root, 'profile');
  const memory = join(dir, 'memory');
  let profile = await openProfile(dir);
  t.after(async () => {
    await profile.close();
    // Electron's Node 24 rmSync cannot unlink read-only loose Git objects on Windows.
    const objects = join(root, 'repo', '.git', 'objects');
    if (process.platform === 'win32' && existsSync(objects)) {
      for (const path of readdirSync(objects, { recursive: true })) {
        if (/^[a-f0-9]{2}[\\/][a-f0-9]{38,62}$/.test(path)) chmodSync(join(objects, path), 0o600);
      }
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    root, dir, memory, db: profile.appState,
    async reopen() {
      await profile.close();
      profile = await openProfile(dir);
      return profile.appState;
    },
    inspect(fn) {
      const db = new DatabaseSync(join(dir, 'app-state.db'), { readOnly: true });
      try { return fn(db); } finally { db.close(); }
    },
  };
}

test('workspace CAS rejects stale projections, rolls back malformed parts and preserves order on restart', async t => {
  const { db, reopen, inspect } = await fixture(t);
  const a = await WorkspaceStateStore.open(db), b = await WorkspaceStateStore.open(db);
  const first = { version: 1, activeWindowId: 'x', windows: [{ id: 'x', title: 'one' }, { id: 'y', title: 'two' }] };
  assert.equal(a.read(), null);
  const accepted = a.write(first);
  assert.equal(a.read(), null);
  await accepted;
  await assert.rejects(b.write(first), { code: 'CONFLICT' });
  assert.equal(b.read(), null);
  await assert.rejects(a.write({ ...first, windows: [{ id: 'x' }, { id: 'x' }] }));
  assert.deepEqual((await db.readWorkspace()).state, first);
  const final = { ...first, windows: [...first.windows].reverse() };
  await Promise.all([a.write({ ...first, windows: [] }), a.write(final)]);
  assert.equal(inspect(sql => sql.prepare('SELECT count(*) n FROM state_document_parts').get().n), 2);
  assert.deepEqual((await WorkspaceStateStore.open(await reopen())).read(), final);
});

test('settings publish only after commit; ciphertext survives failed decryption and unrelated edits', async t => {
  const { db, reopen, inspect } = await fixture(t);
  assert.ok(await installSettings(db));
  const key = 'demo-credential-p1';
  await Promise.all([updateSettings({ handheldMode: 'desktop' }), updateSettings({ voicePolishApiKey: key, xfyunAsr: { apiKey: key } })]);
  assert.equal(getSettings().handheldMode, 'desktop');
  const { document, secrets } = await db.readSettings();
  assert.ok(!JSON.stringify(document).includes(key));
  assert.equal(Object.keys(secrets).length, 2);
  assert.equal(inspect(sql => sql.prepare('SELECT count(*) n FROM app_secrets').get().n), 2);
  const next = await reopen();
  const original = safeStorage.isEncryptionAvailable;
  safeStorage.isEncryptionAvailable = () => false;
  try {
    assert.equal(await installSettings(next), false);
    assert.equal(getSettings().voicePolishApiKey, undefined);
    await updateSettings({ voiceLockEnabled: true });
    await assert.rejects(updateSettings({ voicePolishApiKey: 'no-plaintext' }));
    assert.deepEqual((await next.readSettings()).secrets, secrets);
  } finally { safeStorage.isEncryptionAvailable = original; }
  await installSettings(next);
  assert.equal(getSettings().voicePolishApiKey, key);
  await next.saveSettings(await next.readSettings());
  await assert.rejects(updateSettings({ handheldMode: 'handheld' }), { code: 'CONFLICT' });
  assert.equal(getSettings().handheldMode, 'desktop');
});

test('Forge tokens and settings credentials share app_secrets without touching each other', async t => {
  const { db, reopen, inspect } = await fixture(t);
  await installSettings(db);
  await updateSettings({ voicePolishApiKey: 'demo-credential-p1' });
  const token = Buffer.from('demo-forge-ciphertext').toString('base64');
  await db.saveForgeSecret({ host: 'github.com', ciphertext: 'old' });
  await db.saveForgeSecret({ host: 'github.com', ciphertext: token });
  await db.saveForgeSecret({ host: 'gitlab.example.org:8443', ciphertext: 'other' });
  for (const input of [{ host: '', ciphertext: token }, { host: 'GitHub.com/x', ciphertext: token },
    { host: 'github.com', ciphertext: '' }, { host: 'github.com', ciphertext: 'ghp_plaintext' }]) {
    await assert.rejects(db.saveForgeSecret(input), { code: 'INVALID_PROFILE' });
  }

  const next = await reopen();
  await installSettings(next);
  assert.ok(!JSON.stringify(getSettings()).includes(token), 'a Forge token never enters the settings object');
  await updateSettings({ handheldMode: 'desktop' });
  await updateSettings({ voicePolishApiKey: undefined });
  assert.deepEqual(await next.readForgeSecrets(), [
    { host: 'github.com', ciphertext: token }, { host: 'gitlab.example.org:8443', ciphertext: 'other' },
  ]);
  const { document, secrets } = await next.readSettings();
  assert.deepEqual(document, { schemaVersion: 2, handheldMode: 'desktop' });
  assert.deepEqual(secrets, {});

  await updateSettings({ voicePolishApiKey: 'demo-credential-p1' });
  await next.deleteForgeSecret('github.com');
  await installSettings(await reopen());
  await updateSettings({ handheldMode: 'handheld' });
  assert.equal(getSettings().voicePolishApiKey, 'demo-credential-p1');
  assert.ok(!inspect(sql => JSON.stringify([sql.prepare('SELECT * FROM app_secrets').all(), sql.prepare('SELECT * FROM state_documents').all()])).includes(token),
    'a deleted token leaves no copy behind');
  assert.deepEqual(inspect(sql => sql.prepare('SELECT name FROM app_secrets ORDER BY name').all().map(row => row.name)),
    ['forge:token:gitlab.example.org:8443', 'voicePolishApiKeyEncrypted']);
});

test('worktree approval CAS revokes stale trust; repository memory binding persists across restart', async t => {
  const { root, db, reopen } = await fixture(t);
  const cwd = join(root, 'repo');
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'p1'], { cwd });
  const commonDir = realpathSync(join(cwd, '.git'));
  const setup = new WorktreeSetup(db, async () => { await setup.save(commonDir, 'node --version'); return true; });
  assert.equal(await setup.command(commonDir), '');
  await setup.save(commonDir, 'node --version');
  const saved = await db.readSetup(commonDir);
  assert.equal(saved.trustedHead, null);
  await assert.rejects(setup.prepare(commonDir, cwd), /设置已改变/);
  await assert.rejects(db.trustSetup({ commonDir, revision: saved.revision, head: 'old' }), { code: 'CONFLICT' });
  const projects = await MemoryProjects.open(db);
  const [id, other] = await Promise.all([projects.bind(cwd), projects.bind(cwd)]);
  assert.ok(id && id === other);
  const next = await reopen();
  assert.equal((await next.readSetup(commonDir)).trustedHead, null);
  assert.equal(await (await MemoryProjects.open(next)).bind(cwd, false), id);

  // A consent already given must reach storage before the profile is released.
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const approving = new WorktreeSetup({ ...next, trustSetup: async input => {
    started.resolve();
    await release.promise;
    await next.trustSetup(input);
    throw new Error('stop before running the command');
  } }, async () => true);
  const prepared = assert.rejects(approving.prepare(commonDir, cwd), /stop before running/);
  await started.promise;
  let drained = false;
  const done = approving.settled().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  release.resolve();
  await Promise.all([done, prepared]);
  assert.ok((await (await reopen()).readSetup(commonDir)).trustedHead);
});

test('memory SQL history: no legacy import, redaction, protected lines, Undo and guarded external edit', async t => {
  const { db, memory, reopen } = await fixture(t);
  const key = randomUUID();
  mkdirSync(join(memory, key), { recursive: true });
  writeFileSync(join(memory, key, 'brain.json'), 'legacy');
  const m = new AutoMemory(memory, { database: db });
  await m.quickAdd(key, 'run the small suite');
  const [row] = await m.history(key);
  assert.equal(row.by.kind, 'person');
  assert.equal(readdirSync(join(memory, key)).some(n => n.includes('imported')), false);
  assert.ok(!existsSync(join(memory, key, 'auto-history.json')));
  const next = await reopen();
  const again = new AutoMemory(memory, { database: next, secrets: () => ['private-credential-123456'] });
  assert.ok(await again.undo(key, row.id));
  assert.ok(!(await again.read(key)).text.includes('small suite'));
  await assert.rejects(again.undo(key, row.id));
  await again.quickAdd(key, 'Rule: keep this', { dated: false });
  await assert.rejects(again.forget(key, 'Rule: keep this', { kind: 'agent', sessionId: 'agent' }));
  const { file } = again.paths(key);
  const before = readFileSync(file, 'utf8');
  writeFileSync(file, `${before}\neditor change`);
  assert.equal(await again.fs.replaceText(file, before, 'stale'), false);
  assert.match(readFileSync(file, 'utf8'), /editor change/);
  await again.record.noted(key, { kind: 'person' }, { added: [{ line: 'private-credential-123456', after: null }], removed: [] });
  const [redacted] = await again.history(key);
  assert.equal(redacted.undoable, false);
  assert.ok(!JSON.stringify(redacted).includes('private-credential-123456'));
  assert.deepEqual(await next.pendingFiles(), []);
});

test('file intents recover exactly one receipt, preserve conflicts, and mark interrupted tidy without advancing watermark', async t => {
  const { memory, db, reopen } = await fixture(t);
  mkdirSync(memory);
  const scope = 'user';
  const digest = text => createHash('sha256').update(text).digest('hex');
  const row = { id: randomUUID(), at: 100, by: { kind: 'person' }, change: { added: [{ line: 'hello', after: null }], removed: [] }, undoable: true };
  const op = { scope, id: randomUUID(), path: 'USER_MEMORY.md', before: null, after: digest('hello'), row };
  await db.beginFile(op);
  writeFileSync(join(memory, op.path), 'hello');
  await db.saveTidy({ scope, revision: 0, state: { through: 90, runs: [{ startedAt: 100 }] } });
  const next = await reopen();
  await recoverMemory(next, memory);
  await recoverMemory(next, memory);
  assert.equal((await next.history({ scope })).length, 1);
  const runner = new TidyUpRunner({ memory: new AutoMemory(memory, { database: next }) });
  const state = await runner.state(scope);
  assert.equal(state.through, 90);
  assert.equal(state.runs[0].error, TIDY_UP_FAILURES.unfinished);
  await next.beginFile({ ...op, id: randomUUID(), after: digest('another') });
  assert.deepEqual(await recoverMemory(next, memory), [op.path]);
  assert.equal(readFileSync(join(memory, op.path), 'utf8'), 'hello');
  assert.equal((await next.pendingFiles()).length, 1);
});

test('accepting an external edit clears only the reviewed intent and re-enables quick add after restart', async t => {
  const { memory, db, reopen } = await fixture(t);
  mkdirSync(memory);
  const path = 'USER_MEMORY.md';
  const file = join(memory, path);
  const row = { id: randomUUID(), at: 100, by: { kind: 'person' }, undoable: true, change: { added: [], removed: [] } };
  await db.beginFile({ id: randomUUID(), scope: 'user', path, before: null, after: 'unpublished', row });
  writeFileSync(file, '# outside\n');
  let next = await reopen();
  assert.deepEqual(await recoverMemory(next, memory, async () => false), [path]);
  await assert.rejects(new AutoMemory(memory, { database: next }).quickAdd('user', 'blocked'), { code: 'CONFLICT' });
  next = await reopen();
  assert.deepEqual(await recoverMemory(next, memory, async () => {
    writeFileSync(file, '# changed again\n');
    return true;
  }), [path], 'changed during confirmation');
  assert.deepEqual(await recoverMemory(next, memory, async (name, missing) => name === path && !missing), []);
  assert.equal(readFileSync(file, 'utf8'), '# changed again\n');
  assert.deepEqual(await next.history({ scope: 'user' }), []);
  assert.deepEqual(await next.pendingFiles(), []);
  await new AutoMemory(memory, { database: next }).quickAdd('user', 'works again');
  assert.match(readFileSync(file, 'utf8'), /works again/);
  assert.equal((await (await reopen()).history({ scope: 'user' })).length, 1);
});

test('Profile v1 Memory sidecars are adopted together once, leaving originals alone', async t => {
  const { memory, db, reopen } = await fixture(t);
  const scope = randomUUID();
  mkdirSync(join(memory, 'salvage'), { recursive: true });
  const path = join(memory, 'salvage', `${scope}.json`);
  const journal = join(memory, 'journal-state.json');
  writeFileSync(journal, '{"version":1,"since":1234}');
  writeFileSync(path, '{broken');
  await assert.rejects(initializeMemoryState(db, memory), /salvage/);
  assert.equal(await db.readJournal(), undefined);
  const source = { line: '- 2026-01-01 Fact: keep this', month: '2026-01', movedAt: 123, state: 'kept', expiries: 0 };
  const text = JSON.stringify({ sources: { key: source }, proposal: null });
  const held = randomUUID();
  writeFileSync(join(memory, 'salvage', `${held}.json.aha-guarded`), text);
  writeFileSync(path, text);
  await initializeMemoryState(db, memory);
  assert.equal(readFileSync(path, 'utf8'), text);
  assert.equal(await db.readJournal(), 1234);
  assert.deepEqual((await db.readSalvage(held)).document.sources.key, source);
  await db.saveJournal(5678);
  writeFileSync(path, '{broken again');
  const next = await reopen();
  await initializeMemoryState(next, memory);
  assert.equal(await next.readJournal(), 5678);
  assert.deepEqual((await next.readSalvage(scope)).document.sources.key, source);
  assert.equal(readFileSync(journal, 'utf8'), '{"version":1,"since":1234}');
});

test('file recovery commits salvage and history once, rejects stale ticks and discards both on conflict', async t => {
  const { memory, db, reopen } = await fixture(t);
  const scope = randomUUID();
  mkdirSync(join(memory, scope), { recursive: true });
  const path = join(scope, 'MEMORY.md');
  const row = { id: randomUUID(), at: 100, by: { kind: 'tidy-up' }, undoable: true, change: { added: [], removed: [] } };
  const salvage = { revision: 0, document: { sources: {}, legacyChecked: true } };
  const op = { id: randomUUID(), scope, path, before: null, after: createHash('sha256').update('published').digest('hex'), row, salvage };
  await db.beginFile(op);
  await assert.rejects(db.appendHistory({ scope, row: null, salvage }), { code: 'CONFLICT' });
  assert.equal((await db.readSalvage(scope)).revision, 0);
  writeFileSync(join(memory, path), 'published');
  const next = await reopen();
  await recoverMemory(next, memory);
  await recoverMemory(next, memory);
  assert.deepEqual(await next.readSalvage(scope), { ...salvage, revision: 1 });
  assert.deepEqual((await next.history({ scope })).map(h => h.row), [row]);
  await assert.rejects(next.beginFile(op), { code: 'CONFLICT' });
  await next.beginFile({ ...op, id: randomUUID(), salvage: { ...salvage, revision: 1 } });
  writeFileSync(join(memory, path), 'external');
  await recoverMemory(next, memory, async () => true);
  assert.deepEqual(await next.pendingFiles(), []);
  assert.equal((await next.readSalvage(scope)).revision, 1);
  assert.equal((await next.history({ scope })).length, 1);
});

test('history pagination retains more than 1000 old rows even at equal timestamps', async t => {
  const { db, memory } = await fixture(t);
  const m = new AutoMemory(memory, { database: db });
  for (let n = 0; n < 1001; n++) {
    await db.appendHistory({ scope: 'user', row: { id: String(n), by: { kind: 'person' }, at: 1,
      undoable: true, change: { added: [{ line: `fact-${n}`, after: null }], removed: [] } } });
  }
  const rows = await m.history('user');
  assert.equal(rows.length, 1001);
  assert.equal(rows[0].id, '1000');
  assert.equal(rows.at(-1).id, '0');
});

test('tidy failure ceiling and resumption survive process restarts without a JSON state file', async t => {
  const { db, memory, reopen } = await fixture(t);
  const key = randomUUID();
  let clock = Date.now();
  const runner = new TidyUpRunner({ memory: new AutoMemory(memory, { database: db }), now: () => ++clock,
    setting: () => ({ on: true, every: 'night', at: '03:00' }), awake: () => true,
    chats: async () => [{ title: 't', lines: [{ by: 'person', text: 'hello' }] }],
    run: async () => { throw new Error('offline'); },
  });
  for (let i = 0; i < 10; i++) {
    assert.ok((await runner.tidyNow(key)).started);
    for (let n = 0; n < 100 && (await runner.view(key)).running; n++) await new Promise(r => setTimeout(r, 10));
  }
  await runner.close();
  assert.ok((await runner.state(key)).turnedOff);
  const next = await reopen();
  const restarted = new TidyUpRunner({ memory: new AutoMemory(memory, { database: next }) });
  assert.equal((await restarted.state(key)).runs.length, 10);
  await restarted.resume(key);
  assert.equal((await restarted.state(key)).turnedOff, undefined);
  assert.ok(!existsSync(join(memory, key, 'tidy-up-state.json')));
});

test('disposable model cache may disappear without touching authority', async t => {
  const { db, dir, reopen } = await fixture(t);
  await db.saveModels({ provider: 'codex', models: [{ id: 'fixture' }] });
  assert.equal((await db.readModels()).codex[0].id, 'fixture');
  rmSync(join(dir, 'caches', 'model-catalog.db'));
  const next = await reopen();
  assert.deepEqual(await next.readModels(), {});
  writeFileSync(join(dir, 'caches', 'model-catalog.db'), 'not a database');
  assert.deepEqual(await next.readModels(), {});
  await next.saveModels({ provider: 'codex', models: [{ id: 'rebuilt' }] });
  assert.equal((await next.readModels()).codex[0].id, 'rebuilt');
  assert.equal((await next.readSettings()).revision, 0);
});
