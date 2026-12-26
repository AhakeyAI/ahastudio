// SQLite P2: durable conversation and sub-agent timelines in runtime.db (no session cap, no output
// trimming, paged reads, provider identity epochs, attachment claims, drain and failure visibility).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { ipcMain } from 'electron';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { DurableTimelines, TimelineHistoryReader, TimelineJournal } from '../dist-electron/agent-runtime/timeline-journal.js';
import { attachmentKey, collectAttachments } from '../dist-electron/agent-runtime/attachment-gc.js';
import { WorkerTimeline, TIMELINE_LIMITS } from '../dist-electron/orchestration/worker-timeline.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot, codexItemUpdate } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { registerAgentSessionsIpc } from '../dist-electron/ipc/agent-sessions.js';

const cwd = process.cwd();
const MiB = 1024 * 1024;

/** Deterministic text (seed 0xA1A0; see docs/sqlite-storage.md) so failures reproduce. */
function seeded(seed = 0xA1A0) {
  let state = seed >>> 0;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  return (length) => {
    const parts = [];
    while (length > 0) {
      const line = `${next().toString(36)} ${next().toString(16)} lorem ipsum ${next() % 997}\n`;
      parts.push(line.slice(0, length));
      length -= line.length;
    }
    return parts.join('');
  };
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-p2-'));
  const dir = join(root, 'profile');
  let profile = await openProfile(dir);
  const journals = [];
  t.after(async () => {
    for (const journal of journals) await journal.close(200).catch(() => {});
    await profile.close().catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    root, dir,
    get history() { return profile.history; },
    journal(options = {}) {
      const journal = new TimelineJournal({ port: profile.history, ...options });
      journals.push(journal);
      return journal;
    },
    async reopen() {
      for (const journal of journals.splice(0)) await journal.close();
      await profile.close();
      profile = await openProfile(dir);
      return profile.history;
    },
    inspect(fn) {
      const db = new DatabaseSync(join(dir, 'runtime.db'), { readOnly: true });
      try { return fn(db); } finally { db.close(); }
    },
  };
}

function directRecord(id, at = 1, extra = {}) {
  return { id, kind: 'direct', workstreamId: null, agentId: null, swarmId: null, cliId: 'codex', providerThreadId: null, createdAt: at, updatedAt: at, payload: null, ...extra };
}

function timelineFor(journal, id, options = {}) {
  journal.session(directRecord(id));
  return new WorkerTimeline({ workerHandle: id, cliId: 'codex', model: null, readOnly: false, history: journal.sink(id), ...options });
}

/** One finished turn with a command whose output is streamed in `chunk`-sized deltas. */
function commandTurn(timeline, dispatchId, output, { chunk = 256 * 1024, items = 1 } = {}) {
  timeline.beginTurn({ dispatchId, prompt: `run ${dispatchId}` });
  for (let i = 0; i < items; i += 1) {
    const id = `cmd-${i}`;
    timeline.apply({ type: 'item', item: { id, kind: 'command', command: `build ${i}`, status: 'running' } });
    for (let at = 0; at < output.length; at += chunk) {
      timeline.apply({ type: 'delta', id, kind: 'command', field: 'output', delta: output.slice(at, at + chunk) });
    }
    timeline.apply({ type: 'item', item: { id, kind: 'command', status: 'completed', exitCode: 0 } });
  }
  timeline.completeTurn({ status: 'completed' });
}

async function readAll(history, sessionId, turnKey, itemId, field) {
  let text = '';
  for (;;) {
    const slice = await history.historyText({ sessionId, turnKey, itemId, field, offset: text.length });
    assert.ok(slice.text.length <= 256 * 1024);
    text += slice.text;
    if (slice.done) return { text, total: slice.total };
  }
}

test('large output is kept whole and redacted across streamed fragments; the live copy stays capped', async t => {
  const fx = await fixture(t);
  const journal = fx.journal();
  const secret = 'sk-p2-SECRET-0123456789';
  const timeline = timelineFor(journal, 'agent-session-00000000-0000-4000-8000-000000000001', {
    redact: (text) => text.replaceAll(secret, '[REDACTED]'),
  });
  const body = seeded()(3 * MiB);
  // The secret straddles a streamed fragment boundary.
  const output = body.slice(0, 256 * 1024 - 7) + secret + body.slice(256 * 1024 - 7);
  commandTurn(timeline, 'd1', output);
  const live = timeline.snapshot().turns[0].items[0];
  assert.ok(live.output.length <= TIMELINE_LIMITS.output + 64, 'the live copy keeps its cap');
  assert.equal(live.fullText.output, output.length - secret.length + '[REDACTED]'.length);
  await journal.flush();
  const turnKey = timeline.snapshot().turns[0].key;
  const full = await readAll(fx.history, 'agent-session-00000000-0000-4000-8000-000000000001', turnKey, 'cmd-0', 'output');
  assert.equal(full.text, output.replace(secret, '[REDACTED]'));
  assert.equal(full.total, full.text.length);
  assert.ok(!full.text.includes(secret));
  assert.ok(journal.stats().peakPendingBytes > 0);
});

test('a long prompt is stored in full and paged reads stay within 50 turns / 1 MiB', async t => {
  const fx = await fixture(t);
  const journal = fx.journal();
  const id = 'agent-session-00000000-0000-4000-8000-000000000002';
  const timeline = timelineFor(journal, id);
  const prompt = seeded()(100 * 1024);
  const first = structuredClone(timeline.beginTurn({ dispatchId: 'long', prompt }));
  timeline.completeTurn({ status: 'completed' });
  const text = seeded(7)(40 * 1024);
  for (let i = 0; i < 120; i += 1) commandTurn(timeline, `t${i}`, text);
  await journal.flush();
  assert.equal(first.fullText?.prompt, prompt.length);
  assert.ok(first.prompt.length < prompt.length, 'the live prompt keeps its cap');
  assert.equal((await readAll(fx.history, id, first.key, '', 'prompt')).text, prompt);

  const seen = [];
  let before = null;
  let pages = 0;
  for (;;) {
    const page = await fx.history.historyPage({ sessionId: id, beforeTurn: before });
    pages += 1;
    assert.ok(page.turns.length <= 50);
    assert.ok(page.bytes <= MiB + 64 * 1024, `page ${pages} is ${page.bytes} bytes`);
    seen.unshift(...page.turns.map((turn) => turn.key));
    if (!page.more) break;
    before = page.turns[0].key;
  }
  assert.equal(seen.length, 121);
  assert.equal(new Set(seen).size, 121);
  assert.equal(seen[0], first.key);
  assert.ok(pages >= 3);
});

test('a turn larger than a page returns its newest items first and continues with beforeItem', async t => {
  const fx = await fixture(t);
  const journal = fx.journal();
  const id = 'agent-session-00000000-0000-4000-8000-000000000003';
  const timeline = timelineFor(journal, id);
  commandTurn(timeline, 'small', 'ok\n');
  commandTurn(timeline, 'huge', seeded()(60 * 1024), { items: 80 });
  await journal.flush();
  const page = await fx.history.historyPage({ sessionId: id });
  assert.equal(page.turns.length, 1);
  const [turn] = page.turns;
  assert.equal(turn.dispatchId, 'huge');
  assert.ok(page.more && turn.itemsBefore > 0);
  assert.ok(page.bytes <= MiB + 64 * 1024);
  const ids = turn.items.map((item) => item.id);
  let beforeItem = turn.itemsBefore;
  while (beforeItem) {
    const next = await fx.history.historyPage({ sessionId: id, beforeTurn: turn.key, beforeItem });
    assert.equal(next.turns.length, 1);
    ids.unshift(...next.turns[0].items.map((item) => item.id));
    beforeItem = next.turns[0].itemsBefore ?? 0;
  }
  assert.deepEqual(ids, Array.from({ length: 80 }, (_, i) => `cmd-${i}`));
  const rest = await fx.history.historyPage({ sessionId: id, beforeTurn: turn.key });
  assert.equal(rest.turns[0].dispatchId, 'small');
  assert.equal(rest.more, false);
});

test('four concurrent log streams keep turn headers with their data across a lost write acknowledgement', async t => {
  const fx = await fixture(t);
  const history = fx.history;
  const writes = [], pressure = [];
  const journal = fx.journal({
    retryDelayMs: () => 60_000, onPressure: paused => pressure.push(paused),
    port: { async writeHistory(batch) {
      writes.push(batch);
      await history.writeHistory(batch);
      if (writes.length === 1) throw Object.assign(new Error('lost acknowledgement'), { code: 'IO' });
    } },
  });
  const ids = [0, 1, 2, 3].map(i => 'stream' + i);
  const streams = ids.map(id => timelineFor(journal, id));
  const output = (id, i) => (id + ':' + i + '\n').padEnd(128 * 1024, 'x');
  // Fixed schedule: three complete rounds reach the same journal before its first microtask.
  for (let i = 0; i < 3; i++) {
    streams.forEach((timeline, n) => commandTurn(timeline, 'd' + i, output(ids[n], i), { items: 2, chunk: 16384 }));
  }
  assert.deepEqual(pressure, [true]);
  await assert.rejects(journal.flush(), /lost acknowledgement/);
  await journal.flush();
  assert.deepEqual(pressure, [true, false]);
  assert.equal(journal.stats().pendingBytes, 0);
  assert.equal(journal.stats().pendingEntries, 0);
  assert.equal(journal.stats().failures, 1);
  const committed = writes.slice(1);
  assert.equal(committed.flatMap(b => b.turns).length, 12, 'no extra running headers for later turns');
  assert.equal(committed.flatMap(b => b.items).length, 24);
  for (const batch of committed) {
    assert.ok(batch.turns.every(row => row.turn.status === 'completed'));
    for (const row of batch.items) {
      const chunks = batch.texts.filter(x => x.sessionId === row.sessionId && x.turnKey === row.turnKey && x.itemId === row.item.id);
      assert.equal(chunks.flatMap(x => x.chunks).join('').length, 128 * 1024);
    }
  }
  const reopened = await fx.reopen();
  for (const sessionId of ids) {
    const page = await reopened.historyPage({ sessionId });
    assert.deepEqual(page.turns.map(row => row.key), ['d0#1', 'd1#2', 'd2#3']);
    for (const [i, turn] of page.turns.entries()) {
      assert.equal(turn.status, 'completed');
      assert.deepEqual(turn.items.map(item => item.id), ['cmd-0', 'cmd-1']);
      for (const item of turn.items) {
        assert.equal((await readAll(reopened, sessionId, turn.key, item.id, 'output')).text, output(sessionId, i));
      }
    }
  }
});

test('the live snapshot of a durable timeline drops whole turns and item prefixes instead of cutting text', async t => {
  const fx = await fixture(t);
  const journal = fx.journal();
  const timeline = timelineFor(journal, 'agent-session-00000000-0000-4000-8000-000000000004');
  const text = seeded()(50 * 1024);
  for (let i = 0; i < 10; i += 1) commandTurn(timeline, `t${i}`, text, { items: 10 });
  const snapshot = timeline.snapshot(MiB);
  assert.equal(snapshot.olderHistory, true);
  assert.ok(snapshot.turns.length < 10);
  for (const turn of snapshot.turns) {
    for (const item of turn.items) assert.equal(item.output, text, 'kept items are never shortened');
  }
  const huge = timelineFor(journal, 'agent-session-00000000-0000-4000-8000-000000000005');
  commandTurn(huge, 'one', text, { items: 40 });
  const single = huge.snapshot(MiB);
  assert.equal(single.turns.length, 1);
  const [turn] = single.turns;
  assert.equal(turn.itemsBefore, 40 - turn.items.length);
  assert.equal(turn.items[0].id, `cmd-${turn.itemsBefore}`);
});

test('more than 20 conversations and their history survive a restart through the session manager', async t => {
  const fx = await fixture(t);
  const dir = mkdtempSync(join(cwd, '.agent-session-p2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = async (history) => {
    const journal = new TimelineJournal({ port: history });
    const sessions = await history.historySessions({ kind: 'direct' });
    const manager = new AgentSessionManager({
      launch: (_id, workdir, events) => new CodexAppServerPilot(
        spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), 'normal', join(dir, 'rpc.jsonl')], { cwd: workdir, stdio: 'pipe', windowsHide: true }),
        events, 850, [], null,
      ),
      history: { journal, port: history, sessions },
    });
    return { manager, journal };
  };
  const first = await make(fx.history);
  const ids = [];
  for (let i = 0; i < 22; i += 1) {
    const { id } = await first.manager.create({ cwd, policy: 'read-only', title: `会话 ${i}` });
    ids.push(id);
    await first.manager.send(id, { text: `第 ${i} 条消息` });
  }
  const deadline = Date.now() + 15_000;
  while (first.manager.list().some((s) => s.status === 'running') && Date.now() < deadline) await delay(25);
  await first.manager.dispose();
  await first.journal.close();
  const history = await fx.reopen();
  assert.equal((await history.historySessions({ kind: 'direct' })).length, 22);
  const second = await make(history);
  t.after(() => second.manager.dispose());
  assert.deepEqual(new Set(second.manager.list().map((s) => s.id)), new Set(ids));
  for (const [i, id] of ids.entries()) {
    assert.equal(second.manager.getTimeline(id).turns.length, 0, 'turns stay in storage until a view asks');
    const timeline = await second.manager.timeline(id);
    assert.equal(timeline.turns.length, 1);
    assert.equal(timeline.turns[0].prompt, `第 ${i} 条消息`);
    assert.equal(timeline.turns[0].status, 'completed');
  }
});

test('write failures are visible on the session, refuse new durable work, retry without loss and recover', async t => {
  const fx = await fixture(t);
  let failing = false;
  const port = {
    writeHistory: (batch) => failing ? Promise.reject(Object.assign(new Error('磁盘已满'), { code: 'FULL' })) : fx.history.writeHistory(batch),
    historyPage: (input) => fx.history.historyPage(input),
    historyText: (input) => fx.history.historyText(input),
  };
  const failures = [];
  const journal = new TimelineJournal({ port, retryDelayMs: () => 20, onFailure: (f) => failures.push(f) });
  let turns = 0;
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events) => {
      const driver = {
        provider: 'pi', capabilities: { resume: true, steer: true, policies: ['read-only', 'full-auto'] },
        alive: true, busy: false, closing: false, sessionId: null, latestTurnKey: null,
        async open({ resumeSessionId }) { return (driver.sessionId = resumeSessionId ?? 'pi-thread-1'); },
        async startTurn({ turnKey }) {
          turns += 1;
          setImmediate(() => events.onTurnCompleted(turnKey, { turnId: `t-${turns}`, stopReason: 'completed', finalText: 'done', diff: null, usage: null, error: null }));
          return { status: 'accepted' };
        },
        async interrupt() { return false; },
        async waitForIdle() { return true; },
        read() { return null; },
        redactText: (text) => text,
        async close() { driver.alive = false; driver.closing = true; },
      };
      return driver;
    },
    history: { journal, port, sessions: [] },
  });
  t.after(async () => { await manager.dispose(); await journal.close(200).catch(() => {}); });
  const { id } = await manager.create({ cwd, policy: 'read-only', provider: 'pi' });
  const info = () => manager.list().find((s) => s.id === id);
  failing = true;
  assert.equal((await manager.send(id, { text: '第一条' })).status, 'accepted');
  const until = async (read) => {
    const deadline = Date.now() + 5_000;
    while (!read() && Date.now() < deadline) await delay(10);
    assert.ok(read());
  };
  await until(() => info().storageError);
  assert.equal(info().storageError.code, 'FULL');
  assert.ok(failures.length >= 1 && failures[0].sessionIds.includes(id));
  const refused = await manager.send(id, { text: '第二条' });
  assert.equal(refused.status, 'not_accepted');
  assert.match(refused.reason, /会话记录暂时无法保存（磁盘已满）/);
  await assert.rejects(manager.create({ cwd, policy: 'read-only', provider: 'pi' }), /会话记录暂时无法保存/);
  assert.equal(turns, 1, 'a refused message never reaches the CLI');
  failing = false;
  await until(() => info().storageError === null && journal.failure === null);
  await journal.flush();
  const page = await fx.history.historyPage({ sessionId: id });
  assert.equal(page.turns.length, 1);
  assert.equal(page.turns[0].prompt, '第一条');
  assert.equal(page.turns[0].status, 'completed');
  // Retried writes are idempotent: one turn row.
  assert.equal(fx.inspect((db) => db.prepare('SELECT count(*) n FROM session_turns WHERE session_id=?').get(id).n), 1);
  assert.equal((await manager.send(id, { text: '恢复后' })).status, 'accepted');
  await manager.dispose();
  await journal.close();
});
test('closing the journal drains queued writes, and reports what stayed unsaved when it cannot', async t => {
  const fx = await fixture(t);
  const journal = new TimelineJournal({ port: fx.history, intervalMs: 60_000 });
  const id = 'agent-session-00000000-0000-4000-8000-000000000007';
  const timeline = timelineFor(journal, id);
  for (let i = 0; i < 30; i += 1) commandTurn(timeline, `t${i}`, `line ${i}\n`);
  timeline.beginTurn({ dispatchId: 'last', prompt: 'final turn' });
  timeline.completeTurn({ status: 'completed' });
  await journal.close();
  const history = await fx.reopen();
  const page = await history.historyPage({ sessionId: id });
  assert.equal(page.turns.length, 31);
  assert.equal(page.turns.at(-1).prompt, 'final turn');
  assert.equal(page.turns.at(-1).status, 'completed');

  const stuck = new TimelineJournal({ port: { ...history, writeHistory: () => Promise.reject(new Error('只读介质')) }, retryDelayMs: () => 10 });
  stuck.session(directRecord('agent-session-00000000-0000-4000-8000-000000000008'));
  await assert.rejects(stuck.close(150), /会话记录有 1 项未能保存：只读介质/);
});

test('startup recovery marks interrupted turns; provider identities keep epochs across CLI handoff and /clear', async t => {
  const fx = await fixture(t);
  // Everything below lands in one queued batch, so earlier threads must not be overwritten.
  const journal = fx.journal({ intervalMs: 60_000 });
  let clock = 1_000;
  const now = () => (clock += 1);
  const owner = { id: 'workstream:agent-1', kind: 'workstream-agent', workstreamId: 'ws-1', agentId: 'agent-1', swarmId: null, cliId: 'codex' };
  const durable = new DurableTimelines(journal, fx.history, [], now);
  const timeline = new WorkerTimeline({ workerHandle: owner.id, cliId: 'codex', model: null, readOnly: false, now, ...durable.bind(owner, 'thread-a') });
  timeline.setMeta({ providerSessionId: 'thread-a' });
  commandTurn(timeline, 'd1', 'codex work\n');
  // Rollover / `/clear`: a fresh provider thread, same CLI.
  timeline.setMeta({ providerSessionId: 'thread-b' });
  commandTurn(timeline, 'd2', 'after clear\n');
  // Cross-CLI handoff.
  timeline.setMeta({ cliId: 'claude', providerSessionId: 'claude-1' });
  timeline.beginTurn({ dispatchId: 'd3', prompt: 'still running at exit' });
  timeline.apply({ type: 'item', item: { id: 'x', kind: 'command', command: 'sleep', status: 'running' } });
  await journal.flush();
  const identities = await fx.history.historyIdentities(owner.id);
  assert.deepEqual(identities.map((row) => [row.epoch, row.provider, row.threadId, row.supersededAt === null]),
    [[1, 'codex', 'thread-a', false], [2, 'codex', 'thread-b', false], [3, 'claude', 'claude-1', true]]);
  assert.deepEqual(await fx.history.historyByThread({ provider: 'codex', threadId: 'thread-a' }), [{ sessionId: owner.id, epoch: 1, current: false }]);
  assert.deepEqual(fx.inspect((db) => db.prepare('SELECT epoch FROM session_turns WHERE session_id=? ORDER BY ordinal').all(owner.id).map((r) => r.epoch)), [1, 2, 3]);

  const history = await fx.reopen();
  assert.deepEqual(await history.recoverHistory({ now: 5 }), { turns: 1, at: 5 });
  const rows = await history.historySessions({ kind: 'workstream-agent', includeClosed: true });
  assert.equal(rows[0].lastGeneration, 3);
  const journal2 = new TimelineJournal({ port: history });
  t.after(() => journal2.close(200).catch(() => {}));
  const reborn = new DurableTimelines(journal2, history, rows, now);
  const next = new WorkerTimeline({ workerHandle: owner.id, cliId: 'claude', model: null, readOnly: false, now, ...reborn.bind({ ...owner, cliId: 'claude' }, 'claude-1') });
  await reborn.load(owner.id, next);
  const loaded = next.snapshot();
  assert.deepEqual(loaded.turns.map((turn) => turn.status), ['completed', 'completed', 'interrupted']);
  assert.equal(loaded.turns[2].items[0].status, 'failed');
  next.beginTurn({ dispatchId: 'd1', prompt: 'same dispatch id after restart' });
  next.completeTurn({ status: 'completed' });
  await journal2.flush();
  const keys = (await history.historyPage({ sessionId: owner.id })).turns.map((turn) => turn.key);
  assert.equal(new Set(keys).size, 4, 'a rebuilt timeline never reuses a stored turn key');
  assert.equal((await history.historyIdentities(owner.id)).length, 3, 'rebinding the same thread adds no epoch');
});

test('attachment files are removed only after every claim is released and the grace period passed', async t => {
  const fx = await fixture(t);
  const root = join(fx.root, 'attachments');
  const write = (path, ageMs) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), 'x');
    const at = new Date(Date.now() - ageMs);
    utimesSync(join(root, path), at, at);
  };
  const open = 'agent-session-00000000-0000-4000-8000-0000000000a1';
  const closed = 'agent-session-00000000-0000-4000-8000-0000000000a2';
  const day = 24 * 60 * 60 * 1000;
  write(`${open}/a.png`, 3 * day);
  write(`${closed}/held.png`, 3 * day);
  write(`${closed}/released.png`, 3 * day);
  write(`${closed}/orphan-old.png`, 3 * day);
  write(`${closed}/orphan-new.png`, 0);
  assert.equal(attachmentKey(root, join(root, closed, 'held.png')), `${closed}/held.png`);
  assert.equal(attachmentKey(root, join(fx.root, 'elsewhere.png')), null);
  const journal = fx.journal();
  const now = Date.now();
  journal.session(directRecord(closed, now - 3 * day));
  journal.session(directRecord('agent-session-00000000-0000-4000-8000-0000000000a3', now - 3 * day));
  for (const [sessionId, path] of [[closed, 'released.png'], ['agent-session-00000000-0000-4000-8000-0000000000a3', 'held.png']]) {
    const timeline = new WorkerTimeline({ workerHandle: sessionId, cliId: 'codex', model: null, readOnly: false, history: journal.sink(sessionId) });
    timeline.beginTurn({ dispatchId: 'd', prompt: 'p' });
    journal.claim({ path: `${closed}/${path}`, sessionId, turnKey: 'd#1', at: now - 3 * day });
  }
  journal.session(directRecord(closed, now - 3 * day, { closedAt: now - 2 * day }));
  await journal.flush();
  const result = await collectAttachments({ root, openSessions: new Set([open]), claims: fx.history, now });
  assert.deepEqual(new Set(result.removed), new Set([`${closed}/released.png`, `${closed}/orphan-old.png`]));
  assert.ok(existsSync(join(root, open, 'a.png')));
  assert.deepEqual(new Set(readdirSync(join(root, closed))), new Set(['held.png', 'orphan-new.png']));
  assert.deepEqual(await fx.history.attachmentClaims([`${closed}/released.png`]), []);
});

test('history reads use indexes (EXPLAIN QUERY PLAN) and a reader flushes queued writes first', async t => {
  const fx = await fixture(t);
  const journal = fx.journal({ intervalMs: 60_000 });
  const id = 'agent-session-00000000-0000-4000-8000-000000000009';
  const timeline = timelineFor(journal, id);
  commandTurn(timeline, 'd1', 'queued only\n');
  const reader = new TimelineHistoryReader(journal, fx.history);
  assert.equal((await reader.page(id)).turns[0].items[0].output, 'queued only\n');
  const plans = fx.inspect((db) => Object.fromEntries(Object.entries({
    page: 'SELECT * FROM session_turns WHERE session_id=? AND ordinal<? ORDER BY ordinal DESC LIMIT 51',
    items: 'SELECT ordinal,bytes,payload FROM session_items WHERE session_id=? AND turn_key=? AND ordinal<? ORDER BY ordinal DESC',
    text: 'SELECT offset,text FROM session_blobs WHERE session_id=? AND turn_key=? AND item_id=? AND field=? AND offset<? AND offset+chars>? ORDER BY offset',
    thread: "SELECT session_id FROM agent_provider_identities WHERE provider=? AND account_scope='' AND thread_id=? ORDER BY bound_at",
    open: 'SELECT * FROM agent_sessions WHERE kind=? AND closed_at IS NULL ORDER BY created_at',
  }).map(([name, query]) => [name, db.prepare(`EXPLAIN QUERY PLAN ${query}`).all().map((row) => row.detail).join(' | ')])));
  for (const [name, plan] of Object.entries(plans)) {
    assert.match(plan, /USING (COVERING )?INDEX|USING PRIMARY KEY/, `${name}: ${plan}`);
    assert.doesNotMatch(plan, /^SCAN \w+$|\| SCAN \w+$/, `${name}: ${plan}`);
  }
});

test('turn and item ordering stays monotonic across long-text batching and failed-batch retries', async t => {
  const fx = await fixture(t);
  // Normal path: Turn 2 carries a >16K prompt (`texts`), Turn 1 does not, both in one batch.
  const journal = fx.journal({ intervalMs: 60_000 });
  const id1 = 'agent-session-00000000-0000-4000-8000-000000000011';
  const patches = [];
  const tl1 = timelineFor(journal, id1, { onPatch: (c) => { if (c.turn) patches.push(structuredClone(c.turn)); } });
  tl1.beginTurn({ dispatchId: 'd1', prompt: 'turn 1 short', startedAt: 100 });
  tl1.apply({ type: 'item', item: { id: 'm1', kind: 'message', role: 'assistant', text: 'reply 1', status: 'completed' } });
  tl1.beginTurn({ dispatchId: 'd2', prompt: 'X'.repeat(20_000), startedAt: 200 });
  tl1.completeTurn({ status: 'completed' });
  await journal.flush();
  const page1 = await fx.history.historyPage({ sessionId: id1 });
  assert.deepEqual(page1.turns.map((turn) => turn.key), ['d1#1', 'd2#2']);
  assert.equal(patches.find((p) => p.key === 'd2#2')?.fullText?.prompt, 20_000, 'fullText.prompt is present on the synchronous beginTurn patch');

  // Retry path: batch 1 fails while a newer item and newer turn arrive in the queue.
  let failFirst = true;
  let releaseFirst;
  const port = {
    writeHistory: async (batch) => {
      if (failFirst) {
        failFirst = false;
        await new Promise((resolve) => { releaseFirst = resolve; });
        throw Object.assign(new Error('transient'), { code: 'BUSY' });
      }
      return fx.history.writeHistory(batch);
    },
    historyPage: (input) => fx.history.historyPage(input),
    historyText: (input) => fx.history.historyText(input),
  };
  const retryJournal = new TimelineJournal({ port, intervalMs: 5, retryDelayMs: () => 15 });
  t.after(() => retryJournal.close(200).catch(() => {}));
  const id2 = 'agent-session-00000000-0000-4000-8000-000000000012';
  const tl2 = timelineFor(retryJournal, id2);
  tl2.beginTurn({ dispatchId: 'd1', prompt: 'first turn', startedAt: 100 });
  tl2.apply({ type: 'item', item: { id: 'item-0', kind: 'notice', level: 'info', text: 'first' } });
  while (!releaseFirst) await delay(5);
  tl2.apply({ type: 'item', item: { id: 'item-1', kind: 'notice', level: 'info', text: 'second' } });
  tl2.completeTurn({ status: 'completed' });
  tl2.beginTurn({ dispatchId: 'd2', prompt: 'second turn', startedAt: 200 });
  tl2.completeTurn({ status: 'completed' });
  releaseFirst();
  await delay(60);
  await retryJournal.flush();
  const page2 = await fx.history.historyPage({ sessionId: id2 });
  assert.deepEqual(page2.turns.map((turn) => turn.key), ['d1#1', 'd2#2']);
  assert.deepEqual(page2.turns[0].items.map((item) => item.id), ['item-0', 'item-1']);
});

test('closing the journal rejects when an in-flight batch times out and cancels pending retries', async () => {
  // In-flight batch exceeds timeout -> close() must reject (never resolve silently).
  let releaseWrite;
  const slowJournal = new TimelineJournal({
    port: {
      writeHistory: () => new Promise((resolve) => { releaseWrite = resolve; }),
      historyPage: async () => ({ turns: [], more: false, bytes: 0 }),
      historyText: async () => ({ text: '', offset: 0, total: 0, done: true }),
    },
    intervalMs: 5,
  });
  slowJournal.session(directRecord('agent-session-00000000-0000-4000-8000-000000000013'));
  await assert.rejects(slowJournal.close(50), /会话记录有 \d+ 项未能保存：写入超时/);
  releaseWrite?.();

  // Orphaned retry timer must never fire writeHistory after close() returns.
  let closed = false;
  let callsAfterClose = 0;
  const retryJournal = new TimelineJournal({
    port: {
      writeHistory: async () => {
        if (closed) callsAfterClose += 1;
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      },
      historyPage: async () => ({ turns: [], more: false, bytes: 0 }),
      historyText: async () => ({ text: '', offset: 0, total: 0, done: true }),
    },
    intervalMs: 5,
    retryDelayMs: () => 50,
  });
  retryJournal.session(directRecord('agent-session-00000000-0000-4000-8000-000000000014'));
  await delay(20);
  await assert.rejects(retryJournal.close(20), /会话记录有 \d+ 项未能保存：EIO/);
  closed = true;
  await delay(120);
  assert.equal(callsAfterClose, 0);
});

test('a completion event with empty or truncated output never wipes fuller streamed history', async t => {
  const fx = await fixture(t);
  const journal = fx.journal();
  const id = 'agent-session-00000000-0000-4000-8000-000000000015';
  const tl = timelineFor(journal, id);
  tl.beginTurn({ dispatchId: 'd1', prompt: 'run' });
  tl.apply({ type: 'item', item: { id: 'cmd-1', kind: 'command', command: 'big', status: 'running' } });
  const expected = seeded(42)(160 * 1024);
  for (let at = 0; at < expected.length; at += 8192) {
    tl.apply({ type: 'delta', id: 'cmd-1', kind: 'command', field: 'output', delta: expected.slice(at, at + 8192) });
  }
  const emptyUpdate = codexItemUpdate({ type: 'commandExecution', id: 'cmd-1', command: 'big', status: 'completed', aggregatedOutput: '' }, Date.now());
  assert.equal('output' in emptyUpdate, false, 'empty aggregatedOutput is omitted');
  // Even a provider that sends a shorter completion summary directly must not wipe streamed blobs.
  tl.apply({ type: 'item', item: { id: 'cmd-1', kind: 'command', status: 'completed', output: 'truncated summary', exitCode: 0 } });
  tl.completeTurn({ status: 'completed' });
  await journal.flush();
  const full = await readAll(fx.history, id, 'd1#1', 'cmd-1', 'output');
  assert.equal(full.text, expected);
  assert.equal(tl.snapshot().turns[0].items[0].fullText?.output, expected.length);
});

test('a single oversized turn sets more: false when no older turns exist', async t => {
  const fx = await fixture(t);
  const journal = fx.journal();
  const id = 'agent-session-00000000-0000-4000-8000-000000000016';
  const tl = timelineFor(journal, id);
  commandTurn(tl, 'only', seeded(9)(40 * 1024), { items: 40 });
  await journal.flush();
  const page = await fx.history.historyPage({ sessionId: id });
  assert.equal(page.turns.length, 1);
  assert.ok(page.turns[0].itemsBefore > 0);
  assert.equal(page.more, false, 'no older turns exist before ordinal 0');
});

test('shared journal failure surfaces across all sessions, preserves queued messages and blocks bypasses; create aborts on dispose', async t => {
  const fx = await fixture(t);
  let failing = false;
  const port = {
    writeHistory: (batch) => failing ? Promise.reject(Object.assign(new Error('SQLITE_FULL'), { code: 'FULL' })) : fx.history.writeHistory(batch),
    historyPage: (input) => fx.history.historyPage(input),
    historyText: (input) => fx.history.historyText(input),
  };
  const journal = new TimelineJournal({ port, intervalMs: 5, retryDelayMs: () => 25 });
  const finishers = new Map();
  const manager = new AgentSessionManager({
    launch: (sessionId, _cwd, events) => {
      const driver = {
        provider: 'pi', capabilities: { resume: true, steer: true, policies: ['read-only', 'full-auto'] },
        alive: true, busy: false, closing: false, sessionId: `pi-${sessionId}`, latestTurnKey: null,
        async open({ resumeSessionId }) { return (driver.sessionId = resumeSessionId ?? `pi-${sessionId}`); },
        async startTurn({ turnKey }) {
          finishers.set(sessionId, () => events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null }));
          return { status: 'accepted' };
        },
        async interrupt() { return false; },
        async waitForIdle() { return true; },
        read() { return null; },
        redactText: (text) => text,
        async close() { driver.alive = false; driver.closing = true; },
      };
      return driver;
    },
    history: { journal, port, sessions: [] },
  });
  t.after(async () => { await manager.dispose(); await journal.close(200).catch(() => {}); });
  const sA = await manager.create({ cwd, policy: 'read-only', provider: 'pi' });
  const sB = await manager.create({ cwd, policy: 'read-only', provider: 'pi' });
  assert.equal((await manager.send(sB.id, { text: 'running turn' })).status, 'accepted');
  assert.deepEqual(await manager.enqueue(sB.id, { text: 'queued before failure' }), { ok: true, queued: true });
  await journal.flush();
  // Fail on a sub-agent timeline so neither sA nor sB is in failure.sessionIds.
  failing = true;
  journal.session({ id: 'workstream:wsa_fail', kind: 'workstream-agent', workstreamId: null, agentId: 'wsa_fail', swarmId: null, cliId: 'codex', providerThreadId: 'sub1', createdAt: 1, updatedAt: 1, payload: null });
  const deadline = Date.now() + 2_000;
  while (!journal.failure && Date.now() < deadline) await delay(10);
  const infos = manager.list();
  assert.ok(infos.every((info) => info.storageError?.code === 'FULL'), 'every open direct session displays the storage error banner');
  assert.equal((await manager.enqueue(sB.id, { text: 'blocked while failing' })).ok, false);
  assert.throws(() => manager.adopt({
    providerSessionId: 'old-thread', cwd, title: 'x', policy: 'read-only',
    timeline: (id) => new WorkerTimeline({ workerHandle: id, cliId: 'codex', model: null, readOnly: true }).snapshot(),
  }), /会话记录暂时无法保存/);
  assert.equal((await manager.wakeSession(sA.id, 'system wake')).status, 'not_accepted');
  assert.equal((await manager.rolloverSession(sA.id, 'rollover')).status, 'not_accepted');
  assert.equal((await manager.compactSession(sA.id)).status, 'not_accepted');
  // Completing sB's running turn must pause the queue and preserve the previously queued message.
  finishers.get(sB.id)();
  await delay(30);
  const bAfter = manager.list().find((s) => s.id === sB.id);
  assert.equal(bAfter.queuePaused, true);
  assert.equal(bAfter.queued.length, 1);
  assert.equal(bAfter.queued[0].text, 'queued before failure');
  failing = false;
  while (journal.failure) await delay(10);
  await delay(10);
  assert.ok(manager.list().every((info) => info.storageError === null));

  // Shutdown race: create() waiting on journal.flush() must never leave an unclosed driver after dispose().
  let releaseFlush;
  let launched = 0;
  let closedDrivers = 0;
  const racePort = {
    writeHistory: () => new Promise((resolve) => { releaseFlush = resolve; }),
    historyPage: async () => ({ turns: [], more: false, bytes: 0 }),
    historyText: async () => ({ text: '', offset: 0, total: 0, done: true }),
  };
  const raceJournal = new TimelineJournal({ port: racePort, intervalMs: 5 });
  const raceManager = new AgentSessionManager({
    launch: () => {
      launched += 1;
      return {
        provider: 'pi', capabilities: { resume: true, steer: true, policies: ['read-only'] },
        alive: true, busy: false, closing: false, sessionId: 'leak', latestTurnKey: null,
        async open() { return 'leak'; },
        async startTurn() { return { status: 'accepted' }; },
        async interrupt() { return false; },
        async waitForIdle() { return true; },
        read() { return null; },
        redactText: (text) => text,
        async close() { closedDrivers += 1; },
      };
    },
    history: { journal: raceJournal, port: racePort, sessions: [] },
  });
  const creating = raceManager.create({ cwd, policy: 'read-only', provider: 'pi' });
  while (!releaseFlush) await delay(5);
  const disposing = raceManager.dispose();
  await delay(15);
  releaseFlush();
  await Promise.all([creating, disposing]);
  assert.equal(launched, closedDrivers, 'no unclosed driver survives dispose()');
  await raceJournal.close();
});

test('turn epochs stay accurate across post-start thread binding and same-millisecond /clear', async t => {
  const fx = await fixture(t);
  const journal = fx.journal({ intervalMs: 60_000 });
  // Case 1: /clear turn starts at t=200 before new thread id arrives at t=205.
  const id1 = 'agent-session-00000000-0000-4000-8000-000000000017';
  journal.session(directRecord(id1, 100, { cliId: 'claude', providerThreadId: 'claude-1', updatedAt: 100 }));
  const tl1 = new WorkerTimeline({ workerHandle: id1, cliId: 'claude', model: null, readOnly: false, history: journal.sink(id1) });
  tl1.setMeta({ providerSessionId: 'claude-1' });
  tl1.beginTurn({ dispatchId: 'd1', prompt: 'turn 1', startedAt: 110 });
  tl1.completeTurn({ status: 'completed' });
  await journal.flush();
  tl1.setMeta({ providerSessionId: null });
  tl1.beginTurn({ dispatchId: 'd2', prompt: 'turn 2', startedAt: 200, freshContext: true });
  journal.session(directRecord(id1, 100, { cliId: 'claude', providerThreadId: 'claude-2', updatedAt: 205 }));
  tl1.setMeta({ providerSessionId: 'claude-2' });
  tl1.completeTurn({ status: 'completed' });
  await journal.flush();
  assert.deepEqual(
    fx.inspect((db) => db.prepare('SELECT turn_key, epoch FROM session_turns WHERE session_id=? ORDER BY ordinal').all(id1).map((r) => [r.turn_key, r.epoch])),
    [['d1#1', 1], ['d2#2', 2]],
  );

  // Case 2: Turn 1 and /clear + Turn 2 happen in the exact same millisecond (t=1000) in one batch.
  const id2 = 'agent-session-00000000-0000-4000-8000-000000000018';
  journal.session(directRecord(id2, 1000, { cliId: 'codex', providerThreadId: 'th-1', updatedAt: 1000 }));
  const tl2 = new WorkerTimeline({ workerHandle: id2, cliId: 'codex', model: null, readOnly: false, history: journal.sink(id2) });
  tl2.setMeta({ providerSessionId: 'th-1' });
  tl2.beginTurn({ dispatchId: 'd1', prompt: 'same ms 1', startedAt: 1000 });
  tl2.completeTurn({ status: 'completed' });
  journal.session(directRecord(id2, 1000, { cliId: 'codex', providerThreadId: 'th-2', updatedAt: 1000 }));
  tl2.setMeta({ providerSessionId: 'th-2' });
  tl2.beginTurn({ dispatchId: 'd2', prompt: 'same ms 2', startedAt: 1000, freshContext: true });
  tl2.completeTurn({ status: 'completed' });
  await journal.flush();
  assert.deepEqual(
    fx.inspect((db) => db.prepare('SELECT turn_key, epoch FROM session_turns WHERE session_id=? ORDER BY ordinal').all(id2).map((r) => [r.turn_key, r.epoch])),
    [['d1#1', 1], ['d2#2', 2]],
  );
});

test('closing a session via IPC flushes queued attachment claims before running attachment GC', async t => {
  const fx = await fixture(t);
  const attRoot = join(fx.root, 'attachments-ipc');
  // Long batch window so claim + close stay queued unless IPC flushes before GC.
  const journal = fx.journal({ intervalMs: 60_000 });
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events) => {
      const driver = {
        provider: 'pi', capabilities: { resume: true, steer: true, policies: ['read-only'] },
        alive: true, busy: false, closing: false, sessionId: 'pi-att', latestTurnKey: null,
        async open() { return 'pi-att'; },
        async startTurn({ turnKey }) {
          setImmediate(() => events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null }));
          return { status: 'accepted' };
        },
        async interrupt() { return false; },
        async waitForIdle() { return true; },
        read() { return null; },
        redactText: (text) => text,
        async close() { driver.alive = false; driver.closing = true; },
      };
      return driver;
    },
    history: { journal, port: fx.history, sessions: [], attachmentKey: (path) => attachmentKey(attRoot, path) },
  });
  t.after(() => manager.dispose());
  const handlers = new Map();
  const prevHandle = ipcMain.handle;
  ipcMain.handle = (channel, fn) => { handlers.set(channel, fn); };
  t.after(() => { ipcMain.handle = prevHandle; });
  const ipc = registerAgentSessionsIpc(
    { liveWindow: () => ({ webContents: { id: 1, isDestroyed: () => false, send: () => {} }, isDestroyed: () => false }), getCurrentCwd: () => cwd },
    manager,
    { attachmentsDir: () => attRoot, attachmentClaims: fx.history, history: new TimelineHistoryReader(journal, fx.history) },
  );
  t.after(() => ipc.dispose());
  const { id } = await manager.create({ cwd, policy: 'read-only', provider: 'pi' });
  const file = join(attRoot, id, 'old.png');
  mkdirSync(join(attRoot, id), { recursive: true });
  writeFileSync(file, 'png');
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
  utimesSync(file, twoDaysAgo, twoDaysAgo);
  assert.equal((await manager.send(id, { text: 'see image', attachments: [{ type: 'localImage', path: file, name: 'old.png' }] })).status, 'accepted');
  const closeHandler = handlers.get('agent-sessions:close');
  assert.ok(closeHandler);
  const res = await closeHandler({ sender: { id: 1 } }, { id });
  assert.equal(res.ok, true);
  // Let the fire-and-forget collect() settle after flushing journal.
  await delay(100);
  assert.equal(existsSync(file), true, 'an attachment claimed right before close keeps its 24h post-release grace period');
});

test('releasing large settled turns from memory preserves every log across a SQLite restart', async t => {
  const fx = await fixture(t);
  const journal = fx.journal();
  const id = 'memory-test';
  const timeline = timelineFor(journal, id);
  const volatile = new WorkerTimeline({ workerHandle: 'volatile', cliId: 'codex', model: null, readOnly: false });
  // Cover inline output at the boundary and paged text above it.
  const output = n => String(n).padEnd(n % 2 ? 65537 : 65536, 'x');
  for (let n = 0; n < 48; n++) {
    for (const tl of [timeline, volatile]) commandTurn(tl, 'd' + n, output(n), { items: 2, chunk: 16384 });
  }
  assert.ok(!timeline.turnByKey('d0#1'));
  assert.equal(timeline.snapshot().olderHistory, true);
  assert.ok(volatile.turnByKey('d0#1'));
  await journal.flush();
  const history = await fx.reopen();
  const turns = new Map();
  const keys = [];
  for (;;) {
    const page = await history.historyPage({ sessionId: id, beforeTurn: keys[0] ?? null });
    assert.ok(page.turns.length);
    for (const turn of page.turns) turns.set(turn.key, turn);
    keys.unshift(...page.turns.map(turn => turn.key));
    if (!page.more) break;
  }
  assert.deepEqual(keys, Array.from({ length: 48 }, (_, n) => 'd' + n + '#' + (n + 1)));
  for (const [n, key] of keys.entries()) {
    const items = turns.get(key).items;
    assert.deepEqual(items.map(item => item.id), ['cmd-0', 'cmd-1']);
    for (const item of items) {
      const actual = item.fullText?.output ? (await readAll(history, id, key, item.id, 'output')).text : item.output;
      assert.equal(actual, output(n));
    }
  }
});
