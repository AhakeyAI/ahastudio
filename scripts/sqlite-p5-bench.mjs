// Run after build:electron. All DB calls, including EXPLAIN, run on workers.
// --compare <baseline dist-electron> runs the same workload on fresh copies of a single seed.
// --interleave <baseline> <intermediate> rotates three builds during each shared rebuild.
import { cpSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import assert from 'node:assert/strict';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { TimelineJournal } from '../dist-electron/agent-runtime/timeline-journal.js';
import { WorkerTimeline } from '../dist-electron/orchestration/worker-timeline.js';

const MiB = 1024 ** 2;
const stats = list => {
  const sorted = [...list].sort((a,b) => a-b);
  const pct = p => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(3);
  return { n: list.length, p50: pct(.50), p95: pct(.95), max: pct(1) };
};
const clock = performance.now.bind(performance);
const session = id => ({ id, kind: 'direct', cliId: 'codex', workstreamId: null, providerThreadId: id,
  agentId: null, swarmId: null, payload: null, createdAt: 1, updatedAt: 1 });
const workstreamId = 'ws_default';
let seed = 0xA1A0;
const random = () => seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;

async function populate(p) {
  await p.history.writeHistory({ sessions: [session('bench')] });
  for (let n = 0; n < 100000; n += 500) {
    const turns = [], items = [];
    for (let i = n; i < n + 500; i++) {
      const key = 't' + i;
      const text = `build ${random().toString(36)} src/lib/taskRunner.ts ${i % 5 ? '复查日志' : '修复数据库迁移失败'} release${i % 100}`;
      turns.push({ sessionId: 'bench', turn: { key, dispatchId: key, status: 'completed', startedAt: i, generation: i + 1, prompt: '' } });
      items.push({ sessionId: 'bench', turnKey: key, item: { kind: 'message', id: 'reply', role: 'assistant', status: 'completed', text } });
    }
    await p.history.writeHistory({ turns, items });
  }
  for (let i = 0; i < 1000; i++) await p.orchestration.createTask({ workstreamId, title: '工作安排 ' + i, at: i });
  for (let i = 0; i < 10000; i++) await p.orchestration.appendBoardEvent({ workstreamId, at: i,
    event: { kind: 'agent-message', from: 'host', summary: '进度 ' + random().toString(36) } });
}

async function warm(search) {
  const result = {};
  for (const [name, query] of Object.entries({ regular: 'build', one: '迁', two: '迁移', chinese: '数据库',
    path: 'src/lib/taskRunner.ts', mixed: '数据库 runner', selective: 'release30' })) {
    const db = [], end = [], wait = [];
    for (let i = -10; i < 100; i++) {
      const start = clock();
      const row = await search.query(query);
      const elapsed = clock() - start;
      assert.equal(row.hits.length, 50, query);
      if (i >= 0) { db.push(row.dbMs); end.push(elapsed); wait.push(row.waitMs); }
    }
    result[name] = { db: stats(db), end: stats(end), wait: stats(wait) };
  }
  return result;
}

async function load(dir, p, search, options = {}) {
  const { Journal = TimelineJournal, Timeline = WorkerTimeline, turns = 400, readers = true, diagnose = false } = options;
  // A write span includes worker queuing, serialization and the response. It can
  // overlap producer work. Do not add the two times together.
  let producerMs = 0, pausedAt = 0, pausedMs = 0, writeMs = 0, turnRows = 0, itemRows = 0;
  const writes = [];
  const journal = new Journal(diagnose ? {
    onPressure(paused) {
      if (paused) pausedAt = clock();
      else pausedMs += clock() - pausedAt;
    },
    port: { async writeHistory(batch) {
      turnRows += batch.turns.length;
      itemRows += batch.items.length;
      const t = clock();
      await p.history.writeHistory(batch);
      const duration = clock() - t;
      writes.push(duration);
      writeMs += duration;
    } },
  } : { port: p.history });
  const loop = monitorEventLoopDelay({ resolution: 5 });
  const queue = [], control = [], pages = [], writeWait = [];
  let wal = 0, rss = 0, stop = false;
  const sample = () => {
    const bytes = ['app-state','runtime','search'].map(name => statSync(join(dir, name + '.db-wal'), { throwIfNoEntry: false })?.size ?? 0);
    wal = Math.max(wal, bytes.reduce((a,b) => a+b,0));
    rss = Math.max(rss, process.memoryUsage.rss());
  };
  const timer = setInterval(sample, 25);
  loop.enable();
  p.observeQueue((type,ms) => queue.push(ms));
  const start = clock();
  const rebuild = search ? search.rebuild().then(() => clock() - start) : Promise.resolve(0);
  const commands = (async () => {
    while (readers && !stop) {
      const t = clock();
      await p.orchestration.setActiveWorkstream({ workstreamId, at: control.length });
      control.push(clock() - t);
      await delay(5);
    }
  })();
  const read = (async () => {
    let beforeTurn;
    while (readers && !stop) {
      const t = clock();
      const page = await p.history.historyPage({ sessionId: 'bench', beforeTurn });
      pages.push(clock() - t);
      beforeTurn = page.more ? page.turns[0].key : undefined;
    }
  })();
  const first = {};
  async function stream(n) {
    const id = (options.prefix ?? 'stream') + n;
    journal.session(session(id));
    const tl = new Timeline({ workerHandle: id, cliId: 'codex', model: null, readOnly: false, history: journal.sink(id) });
    const fragment = 'build output 123'.repeat(8192);
    assert.equal(fragment.length, 128 * 1024);
    for (let i = 0; i < turns; i++) {
      tl.beginTurn({ dispatchId: 'd' + i, prompt: 'step ' + i });
      for (let j = 0; j < 2; j++) {
        const t = clock();
        await journal.writable();
        const ready = clock();
        writeWait.push(ready - t);
        tl.apply({ type: 'item', item: { id: 'cmd' + j, kind: 'command', command: 'build', status: 'running' } });
        for (let k = 0; k < fragment.length; k += 16384) {
          tl.apply({ type: 'delta', id: 'cmd' + j, kind: 'command', field: 'output', delta: fragment.slice(k,k+16384) });
        }
        tl.apply({ type: 'item', item: { id: 'cmd' + j, kind: 'command', status: 'completed' } });
        if (diagnose) producerMs += clock() - ready;
        await yieldTurn();
      }
      tl.completeTurn({ status: 'completed' });
      if (n === 0 && (i === 39 || i === turns - 1)) {
        await journal.flush();
        const t = clock();
        const page = await p.history.historyPage({ sessionId: id });
        first[(i + 1) / 4 + 'MiB'] = { turns: page.turns.length, bytes: page.bytes, ms: +(clock() - t).toFixed(2) };
        assert.ok(page.turns.length <= 50 && page.bytes <= 1048576);
      }
    }
  }
  try {
    await Promise.all([0,1,2,3].map(stream));
    await journal.close();
    const streamMs = Math.round(clock() - start);
    // Capture samples completed by the last write separately from the
    // original P5 window, which includes the remaining index rebuild.
    const counts = [control.length, pages.length, queue.length];
    const rebuildMs = Math.round(await rebuild);
    stop = true;
    await Promise.all([read,commands]);
    const journalStats = journal.stats();
    assert.ok(journalStats.pauses > 0 && !journalStats.pendingBytes);
    const active = (rows, n) => n ? stats(rows.slice(0, n)) : null;
    const duringWrites = {
      control: active(control, counts[0]), page: active(pages, counts[1]), writerQueue: active(queue, counts[2]),
      ...(diagnose ? { producerMs: Math.round(producerMs), pausedMs: Math.round(pausedMs), writeMs: Math.round(writeMs),
        writes: stats(writes), turnRows, itemRows } : {}),
    };
    return { streamMs, rebuildMs, first, duringWrites, control: control.length ? stats(control) : null,
      page: pages.length ? stats(pages) : null, writerQueue: stats(queue),
      producerWait: stats(writeWait), loop: { p50: loop.percentile(50)/1e6, p95: loop.percentile(95)/1e6, max: loop.max/1e6 },
      rss, wal, journalStats };
  } finally { stop = true; clearInterval(timer); loop.disable(); p.observeQueue(); }
}

async function bench() {
  const dir = mkdtempSync(join(tmpdir(),'aha-p5-bench-'));
  const p = await openProfile(dir);
  try {
    await populate(p);
    const start = clock();
    const search = p.startSearch();
    await search.sync();
    const coldBuildMs = Math.round(clock() - start);
    const hot = await warm(search);
    const baseline = [], basePage = [];
    for (let i = -10; i < 100; i++) {
      const t = clock();
      await p.orchestration.setActiveWorkstream({ workstreamId, at: i + 10 });
      const u = clock();
      await p.history.historyPage({ sessionId: 'bench' });
      if (i >= 0) { baseline.push(u - t); basePage.push(clock() - u); }
    }
    const cancel = [], control = [];
    for (let i = 0; i < 100; i++) {
      const controller = new AbortController();
      const requests = Array.from({ length: 8 }, () => search.query('build', controller.signal));
      const at = clock();
      const command = p.orchestration.setActiveWorkstream({ workstreamId, at:i }).then(() => control.push(clock() - at));
      controller.abort();
      assert.ok((await Promise.allSettled(requests)).every(x => x.status === 'rejected'));
      cancel.push(clock() - at);
      assert.equal(search.pending(), 0);
      await command;
    }
    const cancelMs = { drain: stats(cancel), control: stats(control) };
    const concurrent = await load(dir, p, search);
    await search.sync();
    assert.equal((await search.query('step 399')).hits.length, 4);
    for (let i = 0; i < 4; i++) {
      const result = await p.history.historyText({ sessionId:'stream'+i, turnKey:'d399#400', itemId:'cmd1', field:'output' });
      assert.equal(result.total, 128 * 1024);
    }
    const plans = await new Promise((resolve,reject) => {
      const w = new Worker(new URL(import.meta.url), { workerData: dir });
      w.once('message', resolve);
      w.once('error', reject);
    });
    console.log(JSON.stringify({ node: process.version, electron: process.versions.electron, cpu: cpus()[0].model,
      seed: '0xA1A0', coldBuildMs, hot, cancelMs, baseline: stats(baseline), basePage: stats(basePage), concurrent, plans }, null, 2));
  } finally { await p.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

async function buildAt(version, dir) {
  if (!dir) throw new Error('Missing compiled dist-electron path for ' + version);
  const from = file => import(pathToFileURL(resolve(dir, file + '.js')).href);
  return { version, Journal: (await from('agent-runtime/timeline-journal')).TimelineJournal,
    Timeline: (await from('orchestration/worker-timeline')).WorkerTimeline };
}

// Keep hardware and index activity as similar as possible within a triplet. Each
// version takes each position equally often. Distinct ids prevent accidental updates.
async function interleave(root, seedDir, versions) {
  const orders = [[0, 1, 2], [2, 1, 0], [1, 2, 0], [0, 2, 1], [2, 0, 1], [1, 0, 2]];
  const turns = 32;
  for (let trial = 0; trial < 3; trial++) {
    const dir = mkdtempSync(join(root, 'window-'));
    cpSync(seedDir, dir, { recursive: true });
    const p = await openProfile(dir);
    try {
      const search = p.startSearch();
      await search.sync();
      let done = false;
      const rebuild = search.rebuild().then(() => { done = true; });
      const rows = [];
      for (let group = 0; group < 4; group++) {
        const order = orders[(trial * 4 + group) % orders.length];
        for (const index of order) {
          const prefix = 'group' + group + '-' + index + '-';
          const variant = versions[index];
          const result = await load(dir, p, null, { ...variant, turns, prefix, diagnose: true });
          assert.equal(result.duringWrites.itemRows, turns * 8);
          assert.equal(result.journalStats.failures, 0);
          rows.push({ mode: 'shared', trial, group, version: variant.version, turns, prefix, rebuilding: !done, ...result });
        }
      }
      await rebuild;
      await search.sync();
      const stored = await p.history.historySessions({ kind: 'direct' });
      for (const row of rows) {
        for (let i = 0; i < 4; i++) {
          const sessionId = row.prefix + i;
          assert.equal(stored.find(s => s.id === sessionId)?.turnCount, turns);
          const text = await p.history.historyText({ sessionId, turnKey: 'd31#32', itemId: 'cmd1', field: 'output' });
          assert.equal(text.text, 'build output 123'.repeat(8192));
        }
        console.log(JSON.stringify(row));
      }
    } finally {
      await p.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

async function compare(baseline, threeWay) {
  const versions = [await buildAt('baseline', baseline), { version: 'current', Journal: TimelineJournal, Timeline: WorkerTimeline }];
  if (threeWay) versions.splice(1, 0, await buildAt('intermediate', process.argv[4]));
  // Change only the producer and journal. Both use the exact same SQLite worker.
  const root = mkdtempSync(join(tmpdir(), 'aha-p5-compare-'));
  const seedDir = join(root, 'seed');
  try {
    const seedProfile = await openProfile(seedDir);
    try {
      await populate(seedProfile);
      await seedProfile.startSearch().sync();
    } finally { await seedProfile.close(); }
    if (threeWay) return await interleave(root, seedDir, versions);
    for (const mode of ['warmup', 'write', 'read-write', 'rebuild']) {
      const turns = mode === 'rebuild' ? 400 : mode === 'warmup' ? 48 : 120;
      const order = mode === 'warmup' ? [0, 1] : mode === 'rebuild' ? [0, 1, 1, 0] : [0, 1, 1, 0, 1, 0, 0, 1];
      for (const index of order) {
        const variant = versions[index];
        const dir = mkdtempSync(join(root, 'trial-'));
        cpSync(seedDir, dir, { recursive: true });
        const p = await openProfile(dir);
        try {
          const search = mode === 'rebuild' ? p.startSearch() : null;
          await search?.sync();
          const result = await load(dir, p, search, { ...variant, turns, readers: mode !== 'write', diagnose: true });
          assert.equal(result.journalStats.failures, 0);
          assert.equal(result.journalStats.pendingEntries, 0);
          assert.equal(result.duringWrites.itemRows, turns * 8);
          await search?.sync();
          if (search) assert.equal((await search.query('step 399')).hits.length, 4);
          const rows = await p.history.historySessions({ kind: 'direct' });
          for (let i = 0; i < 4; i++) {
            const sessionId = 'stream' + i;
            assert.equal(rows.find(row => row.id === sessionId)?.turnCount, turns);
            const text = await p.history.historyText({ sessionId, turnKey: 'd' + (turns - 1) + '#' + turns,
              itemId: 'cmd1', field: 'output' });
            assert.equal(text.text, 'build output 123'.repeat(8192));
          }
          if (mode !== 'warmup') console.log(JSON.stringify({ node: process.version, mode, version: variant.version, turns, ...result }));
        } finally {
          await p.close();
          rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
      }
    }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
}

if (isMainThread) {
  if (['--compare', '--interleave'].includes(process.argv[2])) {
    await compare(process.argv[3], process.argv[2] === '--interleave');
  }
  else await bench();
}
else {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(workerData, 'runtime.db'), { readOnly: true });
  const plans = {};
  for (const [name,sql] of Object.entries({
    page: 'SELECT * FROM session_turns WHERE session_id=? AND ordinal<? ORDER BY ordinal DESC LIMIT 51',
    item: 'SELECT payload FROM session_items WHERE session_id=? AND turn_key=? AND item_id=?',
    thread: "SELECT session_id FROM agent_provider_identities WHERE provider=? AND account_scope='' AND thread_id=? ORDER BY bound_at",
    board: 'SELECT * FROM board_events WHERE workstream_id=? AND seq<? ORDER BY seq DESC LIMIT 50',
    feed: 'SELECT seq,key FROM search_changes WHERE seq>? AND seq<=? ORDER BY seq LIMIT 256',
  })) {
    plans[name] = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(r => r.detail);
    assert.match(plans[name].join(' '), /SEARCH /);
  }
  plans.sqlite = db.prepare('SELECT sqlite_version() AS v').get().v;
  db.close();
  parentPort.postMessage(plans);
}
