import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, readdirSync, existsSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter, once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { PassThrough } from 'node:stream';
import { checkArchitecture } from '../scripts/check-architecture.mjs';
import { ipcMain } from 'electron';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { createProfileBackup } from '../dist-electron/persistence/profile-backup.js';
import { sqliteSharedSpace } from '../dist-electron/persistence/sqlite-shared-space.js';
import { TimelineJournal } from '../dist-electron/agent-runtime/timeline-journal.js';
import { setAgentOutputPaused, trackAgentOutput } from '../dist-electron/agent-drivers/stream-pressure.js';
import { registerProfileSearchIpc } from '../dist-electron/ipc/profile-search.js';

const workstreamId = 'ws_default';
const session = { id: 'first', kind: 'direct', cliId: 'codex', workstreamId, createdAt: 1, updatedAt: 1,
  agentId: null, swarmId: null, providerThreadId: null, payload: null };
const turn = { key: 't', dispatchId: 'd', generation: 1, status: 'completed', startedAt: 1, prompt: '修复数据库迁移失败' };
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-p5-'));
  const dir = join(root, 'profile');
  let p = await openProfile(dir);
  t.after(async () => {
    await p.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    root, dir, get p() { return p; },
    async reopen() { await p.close(); p = await openProfile(dir); },
    db(name, fn) {
      const db = new DatabaseSync(join(dir, name + '.db'));
      try { return fn(db); } finally { db.close(); }
    },
    task: (title, extra = {}) => p.orchestration.createTask({ workstreamId, at: 1, title, ...extra }),
  };
}
const count = async (s, text) => (await s.query(text)).hits.length;

test('P5 literal FTS, Han substrings, paths, mixed identifiers, field allowlist and redaction before indexing', async t => {
  const f = await fixture(t);
  await f.p.appState.saveSettings({ revision: 0, document: {}, secrets: { voicePolishApiKeyEncrypted: 'ciphercanary' } });
  const s = f.p.startSearch({ secrets: ['opaqueValue'] });
  await s.sync();
  await f.p.history.writeHistory({ sessions: [session], turns: [
    { sessionId: session.id, turn }, { sessionId: session.id, turn: { ...turn, key: 'system', origin: 'system', prompt: 'hostcanary' } },
  ], items: [
    { sessionId: session.id, turnKey: 't', item: { id: '1', role: 'assistant', kind: 'message', text: '任务 src/db/SchemaLoader.ts opaqueValue sk-secretcanary01234567890123456 password=xyzcanary', wire: 'wirecanary' } },
    { sessionId: session.id, turnKey: 't', item: { id: '2', kind: 'command', output: 'commandcanary' } },
  ] });
  await s.sync();
  for (const q of ['数据库','迁移','迁','修复数据库迁移失败','src/db/SchemaLoader.ts','loader','任务 schema']) assert.equal(await count(s,q),1,q);
  for (const q of ['"*','"" NEAR (','数据库 OR nowhere','missing*','NOT ("数据库")','wirecanary','hostcanary','commandcanary',
    'ciphercanary','opaqueValue','xyzcanary','secretcanary01234567890123456']) assert.equal(await count(s,q),0,q);
  assert.doesNotMatch(JSON.stringify(await s.query('loader')), /canary|opaqueValue/);
  f.db('search', db => {
    db.exec("CREATE VIRTUAL TABLE temp.v USING fts5vocab(main,words,'row')");
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT term FROM v').all()), /canary|opaquevalue/);
  });
  await f.p.history.writeHistory({ sessions: [{ ...session, closedAt: 3 }] });
  assert.equal(await count(s,'迁移'),0);
  await s.sync();
  assert.equal(f.db('search', db => db.prepare('SELECT count(*) n FROM docs').get().n),0);
});

test('P5 full-text chunks are joined before redaction, incomplete content and non-message blobs stay out', async t => {
  const f = await fixture(t);
  const s = f.p.startSearch({ secrets: ['joinedcredential'] });
  await s.sync();
  const chunks = ['head '.repeat(17000) + 'joined', 'credential tailcanary'];
  const sessionId = session.id;
  const write = { sessionId, turnKey: turn.key, itemId: 'reply', field: 'text', start: 0, offset: 0 };
  await f.p.history.writeHistory({
    sessions: [session], turns: [{ sessionId, turn }],
    items: [{ sessionId, turnKey: turn.key, item: { kind: 'message', role: 'assistant', id: 'reply',
      text: 'partialcanary', fullText: { text: chunks.join('').length } } }],
    texts: [{ ...write, chunks: [chunks[0]], truncate: false }, { ...write, field: 'output', chunks: ['blobcanary'], truncate: true }],
  });
  await s.sync();
  assert.equal(await count(s,'partialcanary'),0);
  assert.equal(await count(s,'head'),0);
  await f.p.history.writeHistory({ texts: [{ ...write, start:1, offset:chunks[0].length, chunks:[chunks[1]], truncate:true }] });
  await s.sync();
  assert.equal(await count(s,'tailcanary'),1);
  assert.equal(await count(s,'head'),1);
  assert.equal(await count(s,'joinedcredential'),0);
  assert.equal(await count(s,'blobcanary'),0);
  assert.doesNotMatch(JSON.stringify(await s.query('tailcanary')),/joinedcredential/);
});

test('P5 invisible owners stay out, provisional sessions become searchable on promotion', async t => {
  const f = await fixture(t);
  const s = f.p.startSearch();
  const ws = 'ws_pending';
  const missing = { ...session, id: 'agent', kind: 'workstream-agent', agentId: 'nonexistent' };
  await f.p.history.writeHistory({ sessions: [missing, { ...session, workstreamId: ws }], turns: [
    { sessionId: session.id, turn }, { sessionId: missing.id, turn: { ...turn, prompt: 'unauthorized' } },
  ] });
  await s.sync();
  assert.equal(await count(s,'数据库'),0);
  assert.equal(await count(s,'unauthorized'),0);
  await f.p.orchestration.createWorkstream({ id:ws, title:'Promoted', orchestratorCwd:'/repo', at:2 });
  await s.sync();
  assert.equal(await count(s,'数据库'),1);
  assert.equal(await count(s,'unauthorized'),0);
});

test('P5 task and linked Board deletion, updated content and Workstream cascades are checked even with stale hits', async t => {
  const f = await fixture(t);
  const s = f.p.startSearch();
  const o = f.p.orchestration;
  await f.task('oldtitle', { board: { kind: 'task-transition', from: 'host', summary: 'linkedentry' } });
  await o.createWorkstream({ id: 'ws_two', title: 'Two', orchestratorCwd: '/two', at: 2 });
  await f.task('otherws', { workstreamId: 'ws_two' });
  await s.sync();
  assert.equal(await count(s,'linkedentry'),1);
  assert.equal(await count(s,'otherws'),1);
  await o.updateTask({ workstreamId, taskId: 'TASK-1', expectedVersion: 1, patch: { title: 'newtitle' }, at: 3 });
  assert.equal(await count(s,'oldtitle'),0);
  await s.sync();
  assert.equal(await count(s,'newtitle'),1);
  await o.deleteTask({ workstreamId, taskId: 'TASK-1', at: 4 });
  const ws = await o.getWorkstream({ id: 'ws_two' });
  await o.deleteWorkstream({ id: ws.id, expectedRevision: ws.revision, at: 4 });
  for (const q of ['newtitle','linkedentry','otherws']) assert.equal(await count(s,q),0);
  await s.sync();
  assert.equal(f.db('search', db => db.prepare('SELECT count(*) n FROM docs').get().n),0);
  assert.ok(f.db('runtime', db => db.prepare('SELECT count(*) n FROM search_changes WHERE removed=1').get().n) >= 2);
});

test('P5 repeated consumption, feed transaction rollback, and tail gaps rebuild from live objects', async t => {
  const f = await fixture(t);
  const s = f.p.startSearch();
  await s.sync();
  const head = () => f.db('runtime', db => db.prepare('SELECT max(seq) n FROM search_changes').get().n ?? 0);
  const before = head();
  await assert.rejects(f.task('rolledback', { board: { kind: 'chat', summary: 'bad', from: 'host' } }));
  assert.equal(head(),before);
  await f.task('firstentry');
  await s.sync();
  await f.p.close();
  f.db('search', db => db.exec('UPDATE progress SET runtime=0'));
  await f.reopen();
  const again = f.p.startSearch();
  assert.equal((await again.sync()).rebuilds,0);
  assert.equal(await count(again,'firstentry'),1);
  await f.p.close();
  f.db('runtime', db => db.exec(`UPDATE tasks SET title='aftergap'; DELETE FROM search_changes WHERE seq=(SELECT max(seq) FROM search_changes)`));
  await f.reopen();
  const recovered = f.p.startSearch();
  assert.equal((await recovered.sync()).rebuilds,1);
  assert.equal(await count(recovered,'aftergap'),1);
});

test('P5 damaged, newer, missing index and stray sidecars heal independently, backup excludes all derived stores', async t => {
  const f = await fixture(t);
  await f.task('authoritative');
  await f.p.appState.saveModels({ provider: 'x', models: ['a'] });
  const path = join(f.dir, 'search.db');
  await f.p.startSearch().sync();
  for (const kind of ['corrupt','version','missing']) {
    await f.p.close();
    if (kind === 'corrupt') writeFileSync(path, 'not a database');
    if (kind === 'version') f.db('search', db => db.exec('PRAGMA user_version=88'));
    if (kind === 'missing') {
      rmSync(path);
      for (const suffix of ['-wal','-shm','-journal']) writeFileSync(path + suffix, 'bad');
    }
    await f.reopen();
    const s = f.p.startSearch();
    await f.task('parallelwrite');
    const stats = await s.sync();
    assert.equal(stats.rebuilds,1,kind);
    assert.equal(await count(s,'authoritative'),1);
  }
  const gen = await createProfileBackup(f.p, { profileRoot: f.dir, backupsRoot: join(f.dir,'backups') });
  assert.doesNotMatch(readdirSync(gen.dir, { recursive: true }).join(','), /search\.db|model-catalog|caches/);
  const usage = await f.p.startSearch().status();
  for (const key of ['search','caches','backups','runtime','app','free']) assert.ok(usage[key] > 0,key);
  await f.p.appState.clearModels();
  assert.equal((await f.p.startSearch().status()).caches,0);
  assert.ok(existsSync(join(gen.dir,'manifest.json')));
  assert.equal(await count(f.p.startSearch(),'authoritative'),1);
});

test('P5 rebuild refuses an active external WAL reader and preserves history on retry', async t => {
  const f = await fixture(t);
  const s = f.p.startSearch();
  await f.task('keepme');
  await s.sync();
  const other = new DatabaseSync(join(f.dir, 'search.db'));
  try {
    other.exec('BEGIN; SELECT * FROM docs');
    await assert.rejects(s.rebuild());
    assert.equal(other.prepare('SELECT count(*) n FROM docs').get().n,1);
    await f.task('concurrent');
  } finally { other.close(); }
  await s.rebuild();
  assert.equal(await count(s,'keepme'),1);
  assert.equal(await count(s,'concurrent'),1);
});

test('P5 registered Markdown only, external edits and deletes reconcile without DB writes', async t => {
  const f = await fixture(t);
  const id = '00000000-0000-4000-8000-000000000005';
  await f.p.appState.saveProject({ projectId: id, commonDir: '/a', identity: 'a', lastActive: 1 });
  const mem = join(f.dir,'memory',id,'memory');
  mkdirSync(mem,{ recursive:true });
  writeFileSync(join(mem, 'topic.md'), 'firstword');
  writeFileSync(join(f.dir,'memory','USER_MEMORY.md'), 'userword');
  writeFileSync(join(f.dir,'memory','unregistered.md'), 'outsideword');
  linkSync(join(f.dir,'memory','unregistered.md'),join(mem,'linked.md'));
  const space = sqliteSharedSpace(f.p.orchestration, join(f.dir,'shared-space'));
  await space.write({ workstreamId, path:'plan.md', content:'spaceword', mime:'text/markdown', actor:'user' });
  const path = join(f.dir,'shared-space',workstreamId,'plan.md');
  const s = f.p.startSearch({ reconcileMs: 1000 });
  await s.sync();
  for (const q of ['spaceword','userword','firstword']) assert.equal(await count(s,q),1);
  assert.equal(await count(s,'outsideword'),0);
  writeFileSync(path,'otherword');
  writeFileSync(join(mem,'topic.md'),'freshword');
  assert.equal(await count(s,'spaceword'),0);
  const end = Date.now() + 6000;
  while (!(await count(s,'freshword')) && Date.now()<end) await delay(100);
  assert.equal(await count(s,'freshword'),1);
  assert.equal(await count(s,'otherword'),1);
  rmSync(path);
  assert.equal(await count(s,'otherword'),0);
  await s.sync();
  assert.equal(readFileSync(join(mem,'topic.md'),'utf8'),'freshword');
});

test('P5 cancellation releases requests, close drains worker and low space pauses only derived work', async t => {
  const f = await fixture(t);
  await f.task('cancelme');
  const s = f.p.startSearch();
  await s.sync();
  const calls = Array.from({ length: 50 }, () => {
    const controller = new AbortController();
    const call = s.query('cancelme',controller.signal);
    controller.abort();
    return call;
  });
  assert.ok((await Promise.allSettled(calls)).every(x => x.status === 'rejected'));
  assert.equal(s.pending(),0);
  assert.equal(await count(s,'cancelme'),1);
  await s.pause(true);
  await assert.rejects(s.rebuild(), /未保存/);
  await s.pause(false);
  await s.rebuild();
  await f.reopen();
  const low = f.p.startSearch({ reserveBytes: Number.MAX_SAFE_INTEGER });
  await assert.rejects(low.sync(),/空间不足/);
  assert.match((await low.status()).warning, /空间不足/);
  await f.task('stillwritable');
  assert.equal((await f.p.orchestration.listTasks({ workstreamId })).tasks.length,2);
});

test('P5 journal pauses real streams, bounds queued writes and defers final status until text and items are durable', async () => {
  const pipe = new PassThrough();
  pipe.on('data', () => {});
  const untrack = trackAgentOutput(pipe);
  const writes = [], pressure = [];
  const journal = new TimelineJournal({ maxBytes: 4096, highWaterBytes: 8192, maxEntries: 3,
    onPressure: pause => { pressure.push(pause); setAgentOutputPaused(pause); },
    port: { async writeHistory(batch) { await delay(2); writes.push(batch); } } });
  try {
    const sink = journal.sink(session.id);
    journal.session(session);
    const running = { ...turn, status:'running', items:[] };
    sink.turn(running);
    for (let i = 0; i < 60; i++) {
      await journal.writable();
      sink.text({ itemId: 'i', turnKey: 't', field:'output', start:i, offset:i*1024, chunks:['x'.repeat(1024)], truncate:i===59 });
      if (journal.stats().pendingBytes >= 8192) assert.ok(pipe.isPaused());
    }
    sink.item(running, { kind:'command', id:'i', status:'completed' });
    sink.turn({ ...turn, items:[] });
    sink.settled();
    await journal.close();
    assert.ok(pressure.length > 2 && !pipe.isPaused());
    assert.ok(journal.stats().peakPendingBytes < 12000);
    assert.deepEqual(writes.flatMap(b=>b.texts.map(x=>x.start)), Array.from({length:60},(_,i)=>i));
    assert.equal(writes.at(-1).turns.at(-1).turn.status,'completed');
    assert.ok(writes.slice(0,-1).every(b=>b.turns.every(t=>t.turn.status==='running')));
  } finally { untrack(); pipe.destroy(); setAgentOutputPaused(false); }
});

test('P5 architecture protects search internals and the Profile-owned Worker launcher', t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-p5-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'electron'));
  const modules = ['search-client','search-worker','search-index','search-sources','search-changes'];
  writeFileSync(join(root,'electron','main.ts'), modules.map(name => `import './persistence/sqlite/${name}.js';`).join('\n'));
  const { violations } = checkArchitecture({ repoRoot: root, trackedFiles: [] });
  for (const name of modules) assert.ok(violations.some(v => v.includes(name)),name);
});

test('P5 IPC denies strangers and subframes, accepts neither paths nor SQL as maintenance parameters', async t => {
  const handlers = new Map();
  const original = { handle: ipcMain.handle, removeHandler: ipcMain.removeHandler };
  ipcMain.handle = (name, fn) => handlers.set(name,fn);
  ipcMain.removeHandler = name => handlers.delete(name);
  let cleared = 0;
  const unregister = registerProfileSearchIpc({ isPersonSender: id => id === 1, search: {
    query: async text => text, status: async () => ({}),
  }, clearModels: async () => { cleared++; } });
  t.after(() => { unregister(); Object.assign(ipcMain,original); });
  const frame = {};
  const person = { sender:{ id:1, mainFrame:frame }, senderFrame:frame };
  const maintain = handlers.get('profile-search:maintain');
  assert.equal((await maintain({ ...person, senderFrame:{} },'clear-cache')).ok,false);
  assert.equal((await maintain({ ...person, sender:{ ...person.sender, id:2 } },'clear-cache')).ok,false);
  assert.equal((await maintain(person,'clear-cache','/tmp')).ok,false);
  assert.equal((await maintain(person,{ sql:'DROP TABLE docs' })).ok,false);
  assert.equal(cleared,0);
  assert.equal((await maintain(person,'clear-cache')).ok,true);
  assert.equal(cleared,1);
  assert.equal((await handlers.get('profile-search:query')(person,{ sql:'SELECT 1' })).ok,false);
});

test('P5 R1 H1 queued sync and rebuild each finish their own maintenance pass', async t => {
  const f = await fixture(t);
  await f.p.history.writeHistory({
    sessions: [session],
    turns: Array.from({ length: 1024 }, (_, i) => ({
      sessionId: session.id, turn: { ...turn, key: 'k' + i, generation: i + 1 },
    })),
  });
  const s = f.p.startSearch();
  await s.sync();
  // The first rebuild yields between 256-key pages. Both requests queue behind it.
  const [first, sync, second] = await Promise.all([s.rebuild(), s.sync(), s.rebuild()]);
  assert.equal(second.rebuilds, first.rebuilds + 1);
  for (const result of [first, sync, second]) {
    assert.deepEqual([result.ready, result.rebuilding, result.warning], [true, false, '']);
  }
  assert.equal(await count(s, '迁移'), 50);
});

test('P5 R1 H2 invalid replacement downgrades readiness and queries return the storage warning', async t => {
  const f = await fixture(t);
  const s = f.p.startSearch();
  assert.ok((await s.sync()).ready);
  const alias = join(f.root, 'linked.db');
  linkSync(join(f.dir, 'search.db'), alias);
  try {
    await assert.rejects(s.sync());
    const usage = await s.status();
    assert.equal(usage.ready, false);
    assert.ok(usage.warning);
    await assert.rejects(s.query('missing'), { message: usage.warning });
  } finally { rmSync(alias); }
  assert.ok((await s.sync()).ready);
});

test('P5 R1 H2 a failed exclusive probe leaves no open search connection', async t => {
  const f = await fixture(t);
  const s = f.p.startSearch();
  await s.sync();
  const reader = new DatabaseSync(join(f.dir, 'search.db'));
  try {
    reader.exec('BEGIN; SELECT * FROM docs');
    await assert.rejects(s.rebuild());
    reader.exec('COMMIT');
    // A leaked WAL handle prevents this transition even after the external reader commits.
    assert.equal(reader.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete');
  } finally { reader.close(); }
  assert.ok((await s.rebuild()).ready);
});

// Fail one authority RPC before dispatch. All subsequent writes and reads use real connections.
function failOnce(t, method, code) {
  const post = Worker.prototype.postMessage;
  const mock = t.mock.method(Worker.prototype, 'postMessage', function (message, ...args) {
    if (message.cmd?.call?.method !== method) return post.call(this, message, ...args);
    mock.mock.restore();
    queueMicrotask(() => this.emit('message', { id: message.id, error: { code, message: 'injected' } }));
  });
}

test('P5 R1 M1 writes recover only their own database across methods, reads and caches cannot resume', async t => {
  const f = await fixture(t);
  const s = f.p.startSearch();
  const { appState, history, orchestration } = f.p;
  await s.sync();
  failOnce(t, 'saveSetup', 'DISK_FULL');
  await assert.rejects(appState.saveSetup({ commonDir: '/repo', command: 'a', revision: '1' }), { code: 'DISK_FULL' });
  await appState.readSettings();
  await f.task('runtimehealthy');
  await appState.saveModels({ provider:'test', models:['blocked'] });
  assert.deepEqual(await appState.readModels(), {});
  assert.match((await s.status()).warning, /未保存/);
  failOnce(t, 'createTask', 'IO');
  await assert.rejects(f.task('transient'), { code: 'IO' });
  await appState.saveSettings({ revision: 0, document: {}, secrets: {} });
  await orchestration.appMeta();
  await history.historyPage({ sessionId:'missing' });
  assert.match((await s.status()).warning, /未保存/);
  await history.writeHistory({ sessions:[session] });
  await appState.saveModels({ provider:'test', models:['resumed'] });
  assert.deepEqual(await appState.readModels(), { test:['resumed'] });
  assert.equal((await s.sync()).warning, '');
});

test('P5 R1 M1 corruption stays latched across a successful retry until reopen', async t => {
  const f = await fixture(t);
  const s = f.p.startSearch();
  await s.sync();
  failOnce(t, 'createTask', 'CORRUPT');
  await assert.rejects(f.task('failed'), { code: 'CORRUPT' });
  await f.task('retry');
  await assert.rejects(s.sync(), /未保存/);
  await f.reopen();
  assert.equal((await f.p.startSearch().sync()).warning, '');
});

test('P5 R1 M1 resume clears unsaved warning immediately and catches up without a timer tick', async t => {
  const f = await fixture(t);
  const s = f.p.startSearch();
  await s.sync();
  await s.pause(true);
  await f.task('resumecheck');
  assert.match((await s.status()).warning, /未保存/);
  await s.pause(false);
  assert.equal((await s.status()).warning, '');
  assert.equal(await count(s, 'resumecheck'), 1);
});

test('P5 R1 M2 credentials trigger an immediate rebuild even without sync', async t => {
  const f = await fixture(t);
  await f.task('keyrotation safe');
  const s = f.p.startSearch();
  const before = await s.sync();
  await s.secrets(['keyrotation']);
  const current = await s.status();
  assert.ok(current.rebuilds > before.rebuilds && (current.rebuilding || current.ready));
  await s.sync();
  assert.equal(await count(s, 'keyrotation'), 0);
  assert.equal(await count(s, 'safe'), 1);
});

test('P5 R1 M3 stopPlatform releases backpressure before requesting driver shutdown', () => {
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  const stop = main.slice(main.indexOf('stopPlatform = () => {'));
  const resume = stop.indexOf('setAgentOutputPaused(false)');
  assert.ok(resume >= 0 && resume < stop.indexOf('agentSessions.dispose()') && resume < stop.indexOf('shutdownAgentPlatform('));
});

test('P5 R1 M3 Codex close releases a parked pipe and a subsequent pressure signal cannot stall interrupt', async () => {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const pilot = new CodexAppServerPilot(child, { onExit() {} });
  pilot.active = { id: 'turn' };
  let interrupted = false;
  child.stdin.on('data', data => {
    const request = JSON.parse(data);
    assert.equal(request.method, 'turn/interrupt');
    pilot.active = null;
    child.stdout.write(JSON.stringify({ id: request.id, result: {} }) + '\n');
    interrupted = true;
    child.emit('exit', 0);
  });
  try {
    setAgentOutputPaused(true);
    assert.ok(child.stdout.isPaused());
    const closing = pilot.close(true);
    setAgentOutputPaused(true);
    assert.equal(child.stdout.isPaused(), false);
    await closing;
    assert.ok(interrupted && pilot.processExited);
  } finally {
    setAgentOutputPaused(false);
    await pilot.close();
  }
});

test('P5 R1 L1 provisional Workstreams cannot expose task, board or space hits', async t => {
  const f = await fixture(t);
  const ws = 'ws_hidden';
  await f.p.orchestration.createWorkstream({ id: ws, title:'Hidden', orchestratorCwd:'/repo', at:1 });
  await f.task('scopeprobe', { workstreamId:ws, board:{ kind:'task-transition', from:'host', summary:'scopeprobe' } });
  const space = sqliteSharedSpace(f.p.orchestration, join(f.dir,'shared-space'));
  await space.write({ workstreamId:ws, path:'scope.md', content:'scopeprobe', mime:'text/markdown', actor:'user' });
  const s = f.p.startSearch();
  await s.sync();
  assert.equal(await count(s,'scopeprobe'),3);
  f.db('runtime', db => db.prepare('UPDATE workstreams SET provisional=1 WHERE id=?').run(ws));
  assert.equal(await count(s,'scopeprobe'),0);
  await s.rebuild();
  assert.equal(await count(s,'scopeprobe'),0);
});

// Inject filesystem and close failures only in a disposable Worker, never in production.
async function searchFault(t, fault) {
  const f = await fixture(t);
  mkdirSync(join(f.dir, 'attachments'));
  const entry = new URL('../dist-electron/persistence/sqlite/search-worker.js', import.meta.url).href;
  const worker = new Worker(`
    const { parentPort: port, workerData: data } = require('node:worker_threads');
    const fs = require('node:fs');
    const { DatabaseSync } = require('node:sqlite');
    const { basename } = require('node:path');
    const read = fs.readdirSync, remove = fs.rmSync;
    const fail = code => { throw Object.assign(new Error(code), { code }); };
    let attempts = 0;
    fs.readdirSync = (path, ...args) => {
      if (data.fault === 'missing' && basename(path) === 'attachments') fail('ENOENT');
      return read(path, ...args);
    };
    fs.rmSync = (path, ...args) => {
      if (data.fault === 'busy' && basename(path) === 'search.db-wal' && ++attempts === 2) fail('EBUSY');
      return remove(path, ...args);
    };
    require('node:module').syncBuiltinESMExports();
    const realClose = DatabaseSync.prototype.close;
    const closePort = port.close.bind(port);
    let closed = 0;
    if (data.fault === 'close') {
      DatabaseSync.prototype.close = function () {
        realClose.call(this);
        if (++closed === 1) {
          setImmediate(() => port.postMessage({ closed, portClosed: false }));
          fail('EIO');
        }
      };
      port.close = () => { port.postMessage({ closed, portClosed: true }); closePort(); };
    }
    import(data.entry);
  `, { eval: true, workerData: { entry, fault, root: f.dir, profile: f.p.profileId, secrets: [] } });
  const request = async type => {
    const response = once(worker, 'message', { signal: AbortSignal.timeout(10000) });
    worker.postMessage({ id: 1, cmd: { type }, sent: performance.now() });
    return (await response)[0];
  };
  try {
    const reply = await request('sync');
    assert.equal(reply.error, undefined);
    if (fault === 'busy') {
      const rebuild = await request('rebuild');
      assert.equal(rebuild.error, undefined);
      return rebuild.value;
    }
    return fault === 'close' ? await request('close') : reply.value;
  } finally { await worker.terminate(); }
}

test('P5 R1 L1 storage statistics tolerate disappearing directories', async t => {
  assert.equal((await searchFault(t, 'missing')).attachments, 0);
});

test('P5 R1 L1 a failed index close cannot prevent closing both readers and the port', async t => {
  assert.deepEqual(await searchFault(t, 'close'), { closed: 3, portClosed: true });
});

test('P5 R1 L1 Windows retries a transient sidecar deletion failure', { skip: process.platform !== 'win32' }, async t => {
  assert.equal((await searchFault(t, 'busy')).ready, true);
});
