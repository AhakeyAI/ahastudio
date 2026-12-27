// SQLite P4: delivery and recovery. MCP mutation receipts end to end (proxy -> control plane ->
// runtime.db), persisted system wakes, the transactional outbox, crash reconciliation and whole-group
// Profile backup / restore. Fault injection covers: failure before commit, a lost response after
// commit, a lost acknowledgement after send, and the process (with its SQLite worker) killed mid-write.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js';
import { MUTATION_RECEIPT_RETENTION_MS } from '../dist-electron/agent-runtime/mutation-guard.js';
import { SystemWakeQueue } from '../dist-electron/agent-runtime/wake-queue.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import * as delivery from '../dist-electron/persistence/sqlite/runtime-delivery.js';
import {
  applyPendingRestore, createProfileBackup, listBackups, prepareRestore, requestRestore, rotateBackups, verifyBackup,
} from '../dist-electron/persistence/profile-backup.js';
import { RuntimeDeliveryLedger } from '../dist-electron/workstream/runtime-delivery-ledger.js';
import { RuntimeSwarms } from '../dist-electron/workstream/runtime-swarms.js';
import { SwarmHttpServer, swarmControlMount } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { WorkstreamHttpServer, workstreamControlMount } from '../dist-electron/workstream/workstream-http.js';
import { WorkstreamService } from '../dist-electron/workstream/workstream-service.js';
import { listenSafeLoopback } from '../dist-electron/shared/loopback-port.js';
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js';

const require = createRequire(import.meta.url);
const mcp = require('../dist-electron/agent-runtime/agent-mcp-server.cjs');
const here = fileURLToPath(new URL('.', import.meta.url));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label = 'condition', timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(20);
  }
}

// node:test runs per-test cleanup hooks FIFO: remove directories only after every handle is closed.
const roots = [];
/** Git writes its objects read-only; Node 24 on Windows then retries `rm` for minutes. Clear the bit first. */
function writable(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    try {
      if (entry.isDirectory()) writable(full);
      else chmodSync(full, 0o666);
    } catch { /* already gone */ }
  }
}

// A SIGKILLed Electron-as-Node child may release its directory handles a little after it exits.
after(async () => {
  for (const root of roots) {
    try { writable(root); } catch { /* removed */ }
    for (let attempt = 0; ; attempt += 1) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); break; } catch (error) {
        if (attempt >= 20) { console.warn(`could not remove ${root}: ${error.message}`); break; }
        await delay(250);
      }
    }
  }
});
function tmp(_t, prefix = 'aha-p4-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

/** Opens the Profile the way the desktop does: delivery recovery first, then the store loads committed state. */
async function openRuntime(t, root, { service: withService = false, launchDriver } = {}) {
  const dir = join(root, 'profile');
  const profile = await openProfile(dir);
  const store = new WorkstreamStore({ db: profile.orchestration, rootDir: () => dir });
  const ledger = new RuntimeDeliveryLedger(store);
  const report = await ledger.recover();
  await store.load({ orchestratorCwd: root, cliId: 'codex' });
  let service = null;
  let http = null;
  if (withService) {
    service = new WorkstreamService({
      store, outbox: ledger.outbox(), endpointUrl: () => http.url, availableClis: () => ['codex'],
      ...(launchDriver ? { launchDriver } : {}),
    });
    await service.recoverSpace();
    http = new WorkstreamHttpServer(service, { receipts: ledger.receipts() });
    await http.listen();
  }
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await service?.close(); } catch { /* fenced store */ }
    try { await http?.close(); } catch { /* already closed */ }
    store.close();
    await profile.close().catch(() => undefined);
  };
  t.after(close);
  return { dir, profile, db: profile.orchestration, store, ledger, report, service, http, close };
}

async function post(url, tool, token, body, mutationId) {
  const res = await fetch(`${url}/${tool}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(mutationId ? { 'x-aha-mutation-id': mutationId } : {}) },
  });
  return { status: res.status, idempotent: res.headers.get('x-aha-idempotency'), body: await res.json() };
}

/** Runs tests/helpers/p4-crash-child.mjs, waits for READY and kills it with SIGKILL (process + worker). */
async function crashChild(root, scenario, { afterReadyMs = 0 } = {}) {
  const child = spawn(process.execPath, ['--import', pathToFileURL(join(here, 'register-electron-stub.mjs')).href,
    join(here, 'helpers', 'p4-crash-child.mjs'), root, scenario], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  let out = '';
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const data = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`child ${scenario} not ready: ${err}`)); }, 60_000);
    child.stdout.on('data', (d) => {
      out += d;
      const line = out.split('\n').find((l) => l.startsWith('READY '));
      if (line) { clearTimeout(timer); resolve(JSON.parse(line.slice(6))); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`child ${scenario} exited ${code}: ${err}`)); });
  });
  if (afterReadyMs) await delay(afterReadyMs);
  child.kill('SIGKILL');
  await exited;
  return data;
}

// ---------------------------------------------------------------------------------------------

test('P4: schema mirrors, triggers and retention cover the client retry window', async (t) => {
  const source = readFileSync(join(here, '..', 'electron', 'agent-runtime', 'wake-queue.ts'), 'utf8');
  const union = /kind: ((?:'[a-z-]+' \| )*'[a-z-]+');/.exec(source)[1].match(/'([a-z-]+)'/g).map((s) => s.slice(1, -1));
  assert.deepEqual([...delivery.WAKE_KINDS], union);
  assert.ok(MUTATION_RECEIPT_RETENTION_MS > mcp.MCP_RETRY_WINDOW_MS * 1000, 'receipts outlive every retry by far');
  const root = tmp(t);
  const rt = await openRuntime(t, root);
  assert.equal(rt.report.epoch, 1);
  await rt.close();
  // A pre-P4 layout (no delivery triggers) is refused, never altered in place.
  const db = new DatabaseSync(join(rt.dir, 'runtime.db'));
  db.exec('DROP TRIGGER outbox_space_begin');
  db.close();
  await assert.rejects(openProfile(rt.dir), (error) => error.code === 'INCOMPATIBLE');
});

test('P4 fault 1: a failure before commit leaves no receipt, change or intent; the retry then runs exactly once', async (t) => {
  const root = tmp(t);
  let rt = await openRuntime(t, root);
  const at = Date.now();
  await assert.rejects(rt.db.commitRuntime([
    { method: 'claimMutation', input: { scope: 's', id: 'mutation-a-0001', action: 'x', digest: 'b'.repeat(64), at } },
    { method: 'createTask', input: { workstreamId: 'ws_default', title: 'half', at } },
    { method: 'beginOutbox', input: { id: 'cli-turn:a', kind: 'cli-turn', target: 'x', dedupeKey: 'a', recovery: 'manual', state: 'sending', at } },
    { method: 'createTask', input: { workstreamId: 'missing', title: 'boom', at } },
  ]));
  assert.equal(await rt.db.mutationReceipt({ scope: 's', id: 'mutation-a-0001' }), null);
  assert.equal((await rt.db.listTasks({ workstreamId: 'ws_default' })).tasks.length, 0);
  assert.equal((await rt.db.listOutbox()).length, 0);
  await rt.close();

  // Through the real control plane: the commit carrying the claim and the task never reaches SQLite.
  rt = await openRuntime(t, root, { service: true });
  const ws = rt.store.createWorkstream({ title: 'P4', orchestratorCwd: root });
  await rt.store.flushDurable();
  const commit = rt.db.commitRuntime;
  rt.db.commitRuntime = (edits) => (edits.some((e) => e.method === 'claimMutation') ? Promise.reject(new Error('injected: worker refused the batch')) : commit(edits));
  let creds = rt.service.orchestratorCredentials(ws.id, 'c1');
  const first = await post(rt.http.url, 'CreateTask', creds.token, { title: '只建一次' }, 'mutation-task-0001');
  assert.ok(first.status >= 400);
  await rt.close();
  rt = await openRuntime(t, root, { service: true });
  assert.equal(rt.service.tasks.listTasks(ws.id).length, 0, 'nothing of the failed batch is visible');
  creds = rt.service.orchestratorCredentials(ws.id, 'c2');
  const batches = [];
  const realCommit = rt.db.commitRuntime;
  rt.db.commitRuntime = (edits) => { batches.push(edits.map((e) => e.method)); return realCommit(edits); };
  const retry = await post(rt.http.url, 'CreateTask', creds.token, { title: '只建一次' }, 'mutation-task-0001');
  const receipted = batches.find((methods) => methods.includes('claimMutation'));
  assert.ok(receipted.includes('createTask') && receipted.includes('settleMutation'), `one transaction: ${JSON.stringify(batches)}`);
  assert.equal(retry.status, 200);
  assert.equal(retry.idempotent, 'mutation-id-v1');
  assert.deepEqual(retry.body.mutation, { id: 'mutation-task-0001', replayed: false });
  const again = await post(rt.http.url, 'CreateTask', creds.token, { title: '只建一次' }, 'mutation-task-0001');
  assert.deepEqual(again.body.mutation, { id: 'mutation-task-0001', replayed: true });
  assert.equal(again.body.result.task.id, retry.body.result.task.id);
  assert.equal(rt.service.tasks.listTasks(ws.id).length, 1);
  const conflict = await post(rt.http.url, 'CreateTask', creds.token, { title: '别的参数' }, 'mutation-task-0001');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'mutation_conflict');
  // A refused call is replayed as the same refusal, not executed again.
  const missing = await post(rt.http.url, 'UpdateTask', creds.token, { taskId: 'TASK-99', status: 'done' }, 'mutation-upd-0001');
  const missingAgain = await post(rt.http.url, 'UpdateTask', creds.token, { taskId: 'TASK-99', status: 'done' }, 'mutation-upd-0001');
  assert.equal(missingAgain.status, missing.status);
  assert.equal(missingAgain.body.code, missing.body.code);
  assert.equal(missingAgain.body.mutation.replayed, true);
  // Without a mutation id nothing is claimed as deduplicated.
  const plain = await post(rt.http.url, 'CreateTask', creds.token, { title: '无 ID' });
  assert.equal(plain.body.mutation, undefined);
  assert.equal(rt.service.tasks.listTasks(ws.id).length, 2);
  // Receipt, task and board event share one transaction: the receipt row is completed.
  const scope = `workstream:${ws.id}:${ws.orchestratorAgentId}`;
  assert.equal((await rt.db.mutationReceipt({ scope, id: 'mutation-task-0001' })).state, 'completed');
});

test('P4 fault 2: a response lost after commit is retried by the MCP proxy with the same mutation id and replayed', async (t) => {
  const root = tmp(t);
  const rt = await openRuntime(t, root, { service: true });
  const ws = rt.store.createWorkstream({ title: 'P4 proxy', orchestratorCwd: root });
  await rt.store.flushDurable();
  const creds = rt.service.orchestratorCredentials(ws.id, 'c1');
  const host = new URL(rt.http.url);
  let dropped = 0;
  const seen = [];
  const proxy = createServer((client) => {
    const upstream = connect(Number(host.port), host.hostname);
    let dropNext = false;
    client.on('data', (chunk) => {
      const text = chunk.toString('latin1');
      const m = /x-aha-mutation-id: ([^\r\n]+)/i.exec(text);
      if (/POST \/workstream\/CreateTask/.test(text)) {
        seen.push(m?.[1]);
        if (dropped === 0) { dropped += 1; dropNext = true; }
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      // The host committed and answered; the answer never reaches the proxy.
      if (dropNext) { client.destroy(); upstream.destroy(); return; }
      client.write(chunk);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    upstream.on('end', () => client.end());
  });
  await listenSafeLoopback(proxy);
  t.after(() => new Promise((resolve) => proxy.close(resolve)));
  const input = new PassThrough();
  const output = new PassThrough();
  const done = mcp.runAgentMcpServer({ endpoint: { url: `http://127.0.0.1:${proxy.address().port}/workstream`, token: creds.token }, input, output, retryDelaysMs: [50, 100, 200] });
  const replies = new Map();
  let buffer = '';
  output.on('data', (d) => {
    buffer += d;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      const msg = JSON.parse(line);
      if (msg.id !== undefined) replies.set(msg.id, msg);
    }
  });
  const rpc = (id, method, params) => { input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); return waitFor(() => replies.get(id), method); };
  await rpc(1, 'tools/list', {});
  const reply = await rpc(2, 'tools/call', { name: 'CreateTask', arguments: { title: '回包丢失' } });
  assert.equal(reply.result.isError, false, reply.result.content[0].text);
  assert.equal(JSON.parse(reply.result.content[0].text).task.title, '回包丢失');
  assert.equal(seen.length, 2, 'one retry');
  assert.equal(seen[0], seen[1], 'the retry reuses the business identity');
  assert.notEqual(seen[0], '2', 'the JSON-RPC id is not the identity');
  assert.equal(rt.service.tasks.listTasks(ws.id).length, 1, 'no duplicate business change');
  input.end();
  await done;
});

test('P4 fault 3a: a wake in flight when the process died becomes unknown and is never re-sent', async (t) => {
  const root = tmp(t);
  await crashChild(root, 'wake');
  const rt = await openRuntime(t, root);
  const wakes = await rt.db.listWakes({ queueKey: 'ws_default' });
  const lost = wakes.find((w) => w.dedupeKey === 'notice:1');
  assert.equal(lost.state, 'unknown');
  assert.equal(lost.reason, 'restart_during_delivery');
  assert.equal(lost.targetGeneration, 'gen-1:thread-1');
  assert.equal(lost.attempts, 1);
  assert.ok(rt.report.wakes.unknown.includes(lost.id));
  // The Orchestrator may have taken that turn (I4): it stays paused until the person clears it.
  assert.equal(rt.store.isWakeSuspended('ws_default'), true);
  const pending = await rt.ledger.pendingWakes();
  assert.deepEqual(pending.map((w) => w.dedupeKey), ['msg:2'], 'only the never-sent wake comes back');
  const delivered = [];
  const queue = new SystemWakeQueue({ windowMs: 5, journal: rt.ledger.wakeJournal() });
  queue.addResolver((key) => (key === 'ws_default' ? { scope: 'Workstream', title: 'd', isSuspended: () => rt.store.isWakeSuspended(key),
    isBusy: () => false, deliver: async (p) => { delivered.push(p); return { status: 'accepted' }; } } : null));
  assert.equal(queue.restore(pending), 1);
  await delay(60);
  assert.equal(delivered.length, 0, 'suspended target: nothing delivered');
  queue.close();
});

test('P4: wake journal states — not sent, received, unknown, confirmed — and dedupe', async (t) => {
  const root = tmp(t);
  const rt = await openRuntime(t, root);
  const results = [{ status: 'not_accepted', reason: 'busy' }, { status: 'accepted' }];
  let busy = false;
  const delivered = [];
  const queue = new SystemWakeQueue({ windowMs: 5, journal: rt.ledger.wakeJournal() });
  t.after(() => queue.close());
  queue.addResolver((key) => (key === 'k:1' ? { scope: 'Swarm', title: 't', isSuspended: () => false, isBusy: () => busy, generation: () => 'g7',
    deliver: async (prompt) => {
      delivered.push(prompt);
      const r = results.shift();
      if (r instanceof Error) throw r;
      // An accepted wake starts a turn: the target is busy until it ends.
      if (r.status === 'accepted') busy = true;
      return r;
    } } : null));
  assert.equal(queue.enqueue('k:1', { priority: 'P0', kind: 'notice', text: 'one', dedupeKey: 'd1' }), true);
  assert.equal(queue.enqueue('k:1', { priority: 'P0', kind: 'notice', text: 'dup', dedupeKey: 'd1' }), false);
  await waitFor(async () => (await rt.db.listWakes({ queueKey: 'k:1' }))[0]?.attempts === 1 && (await rt.db.listWakes({ queueKey: 'k:1' }))[0].state === 'queued', 'not accepted');
  queue.notifySessionIdle('k:1');
  await waitFor(async () => (await rt.db.listWakes({ queueKey: 'k:1' }))[0].state === 'accepted', 'accepted');
  const accepted = (await rt.db.listWakes({ queueKey: 'k:1' }))[0];
  assert.equal(accepted.attempts, 2);
  assert.equal(accepted.targetGeneration, 'g7');
  busy = true;
  queue.notifySessionIdle('k:1');
  await rt.store.flushDurable();
  assert.equal((await rt.db.listWakes({ queueKey: 'k:1' }))[0].state, 'accepted', 'a busy target has not finished the turn');
  busy = false;
  queue.notifySessionIdle('k:1');
  await rt.store.flushDurable();
  assert.equal((await rt.db.listWakes({ queueKey: 'k:1' }))[0].state, 'confirmed');
  results.push(new Error('transport closed'));
  queue.enqueue('k:1', { priority: 'P0', kind: 'notice', text: 'two', dedupeKey: 'd2' });
  await waitFor(async () => (await rt.db.listWakes({ queueKey: 'k:1' })).find((w) => w.dedupeKey === 'd2')?.state === 'unknown', 'unknown');
  const sends = delivered.length;
  queue.notifySessionIdle('k:1');
  await delay(50);
  assert.equal(delivered.length, sends, 'an unknown outcome is never re-sent');
  queue.enqueue('k:1', { priority: 'P1', kind: 'notice', text: 'three', stale: () => true });
  queue.enqueue('k:2', { priority: 'P1', kind: 'notice', text: 'gone' });
  queue.forget('k:2', 'target_gone');
  await waitFor(async () => (await rt.db.listWakes({ queueKey: 'k:1' })).some((w) => w.state === 'dropped'), 'stale dropped');
  await rt.store.flushDurable();
  assert.equal((await rt.db.listWakes({ queueKey: 'k:2' }))[0].state, 'dropped');
  // Shutdown (forget without a reason) keeps queued wakes for the next start.
  queue.enqueue('k:3', { priority: 'P2', kind: 'automation-digest', text: 'later' });
  queue.forget('k:3');
  await rt.store.flushDurable();
  assert.equal((await rt.db.listWakes({ queueKey: 'k:3' }))[0].state, 'queued');
});

test('P4 B3: retention drops settled wakes and outbox rows only; open and unknown rows (reviewed or not) always stay', async (t) => {
  const root = tmp(t);
  let rt = await openRuntime(t, root);
  const day = 24 * 60 * 60 * 1000;
  const old = Date.now() - 40 * day;
  const recent = Date.now() - day;
  const wake = async (id, key, at, settle) => {
    await rt.db.recordWake({ id, queueKey: key, priority: 'P1', kind: 'notice', text: id, at });
    if (settle === 'dropped') await rt.db.dropWakes({ ids: [id], reason: 'test', at });
    else if (settle) {
      await rt.db.claimWakes({ queueKey: key, deliveryId: `d-${id}`, ids: [id], leaseUntil: at + 1000, at });
      if (settle !== 'sending') await rt.db.settleWakes({ deliveryId: `d-${id}`, outcome: settle === 'confirmed' ? 'accepted' : settle, at });
      if (settle === 'confirmed') await rt.db.confirmWakes({ queueKey: key, at });
    }
  };
  await wake('w-confirmed', 'k:a', old, 'confirmed');
  await wake('w-accepted', 'k:b', old, 'accepted');
  await wake('w-dropped', 'k:c', old, 'dropped');
  await wake('w-unknown', 'k:d', old, 'unknown');
  await wake('w-queued', 'k:e', old, null);
  await wake('w-sending', 'k:f', old, 'sending');
  await wake('w-recent', 'k:g', recent, 'confirmed');
  await wake('w-newest', 'k:h', old, 'dropped');
  const intent = async (id, at, settle, recovery = 'manual', state = 'sending') => {
    await rt.db.beginOutbox({ id, kind: 'cli-turn', target: 'x', dedupeKey: id, recovery, state, leaseUntil: state === 'sending' ? at + 1000 : null, at });
    if (settle) await rt.db.settleOutbox({ id, state: settle, at });
  };
  await intent('o-acked', old, 'acked');
  await intent('o-failed', old, 'failed');
  await intent('o-cancelled', old, 'cancelled');
  await intent('o-unknown-open', old, 'unknown');
  await intent('o-unknown-resolved', old, 'unknown');
  await rt.db.resolveOutboxReview({ id: 'o-unknown-resolved', note: 'checked', at: old });
  await intent('o-recent', recent, 'acked');
  await intent('o-sending', old, null);
  await intent('o-pending', old, null, 'receiver-dedupe', 'pending');
  await rt.close();

  // Startup recovery: reclassification first, then retention in the same transaction.
  rt = await openRuntime(t, root);
  assert.deepEqual(rt.report.delivery, { wakesPruned: 3, outboxPruned: 3 });
  assert.deepEqual(rt.report.wakes.unknown, ['w-sending'], 'a wake mid-send becomes unknown, never pruned');
  assert.deepEqual(rt.report.outbox.unknown, ['o-sending']);
  const wakeStates = async () => Object.fromEntries((await rt.db.listWakes({ limit: 1000 })).map((w) => [w.id, w.state]));
  const outboxStates = async () => Object.fromEntries((await rt.db.listOutbox({ limit: 1000 })).map((o) => [o.id, `${o.state}${o.review ? `/${o.review}` : ''}`]));
  assert.deepEqual(await wakeStates(), {
    'w-unknown': 'unknown', 'w-queued': 'queued', 'w-sending': 'unknown', 'w-recent': 'confirmed', 'w-newest': 'dropped',
  }, 'the newest wake is kept so seq allocation never repeats');
  assert.deepEqual(await outboxStates(), {
    'o-unknown-open': 'unknown/open', 'o-unknown-resolved': 'unknown/resolved', 'o-recent': 'acked', 'o-sending': 'unknown/open', 'o-pending': 'pending',
  });
  assert.equal((await rt.ledger.openReviews()).length, 2, 'unreviewed unknown outcomes remain for the person');

  // The periodic pass: off when retention is 0, and nothing open or unknown goes even with a huge cut-off.
  await wake('w-late', 'k:i', old, 'dropped');
  await wake('w-tail', 'k:j', Date.now(), null);
  await intent('o-late', old, 'failed');
  assert.deepEqual(await new RuntimeDeliveryLedger(rt.store, { deliveryRetentionMs: 0 }).pruneRetention(), { receipts: 0, wakes: 0, outbox: 0 });
  assert.deepEqual(await rt.ledger.pruneRetention(), { receipts: 0, wakes: 2, outbox: 1 }, 'w-late, and w-newest once it is no longer the newest');
  const future = new RuntimeDeliveryLedger(rt.store, { now: () => Date.now() + 365 * day });
  assert.deepEqual(await future.pruneRetention(), { receipts: 0, wakes: 1, outbox: 1 }, 'w-recent and o-recent age out');
  assert.deepEqual(await wakeStates(), { 'w-unknown': 'unknown', 'w-queued': 'queued', 'w-sending': 'unknown', 'w-tail': 'queued' });
  assert.deepEqual(await outboxStates(), { 'o-unknown-open': 'unknown/open', 'o-unknown-resolved': 'unknown/resolved', 'o-sending': 'unknown/open', 'o-pending': 'pending' });
  await rt.db.recordWake({ id: 'w-after', queueKey: 'k:z', priority: 'P1', kind: 'notice', text: 'after', at: Date.now() });
  const seqs = (await rt.db.listWakes({ limit: 1000 })).map((w) => w.seq);
  assert.equal(new Set(seqs).size, seqs.length);
  assert.ok(seqs.at(-1) > Math.max(...seqs.slice(0, -1)), 'seq allocation stays monotonic after pruning');
});

test('P4 fault 3b: a CLI turn sent without acknowledgement becomes unknown, marks the agent, and is never re-dispatched', async (t) => {
  const root = tmp(t);
  const child = await crashChild(root, 'cli-turn');
  assert.equal(child.turns, 1);
  const turns = [];
  const rt = await openRuntime(t, root, {
    service: true,
    launchDriver: (spec) => ({ spec, provider: spec.cliId, alive: true, busy: false, closing: false, capabilities: { resume: true, steer: false },
      sessionId: null, processExited: true, exitConfirmed: Promise.resolve(), async open() { return 'x'; },
      async startTurn({ turnKey }) { turns.push(turnKey); return { status: 'accepted' }; }, async interrupt() { return false; },
      async waitForIdle() { return true; }, read() { return null; }, redactText: (s) => s, async close() { this.alive = false; } }),
  });
  const row = await rt.db.getOutbox({ id: child.outboxId });
  assert.equal(row.state, 'unknown');
  assert.equal(row.review, 'open');
  assert.equal(row.reason, 'restart_before_ack');
  const notices = (await rt.ledger.pendingWakes()).filter(w => w.queueKey === child.workstreamId && w.kind === 'notice');
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /hang.*InspectAgentOutcome/);
  assert.deepEqual(await rt.db.pendingWakes({ taskAgents: true }), []);
  assert.ok(rt.report.outbox.unknown.includes(child.outboxId));
  const launch = (await rt.db.listOutbox({ kind: 'cli-launch' }))[0];
  assert.equal(launch.state, 'acked');
  assert.equal(launch.externalRef, 'hang-hang');
  const agent = rt.store.getAgent(child.workstreamId, child.agentId);
  assert.equal(agent.lastOutcomeUnknown, true);
  assert.equal(rt.store.checkAgentWake(child.workstreamId, child.agentId, 'message').allowed, false);
  const board = (await rt.store.boardPage(child.workstreamId, {})).events.map((e) => e.summary);
  assert.ok(board.some((s) => s.includes('[恢复核查]') && s.includes('cli-turn')));
  await rt.service.sendMessage(rt.service.personCaller(child.workstreamId), { to: 'hang', message: '继续' }).catch(() => undefined);
  await delay(200);
  assert.equal(turns.length, 0, 'no blind re-dispatch while the outcome is unknown');
  assert.equal((await rt.ledger.openReviews()).length, 1);
  await rt.ledger.resolveReview(child.outboxId, '已核对');
  const resolved = await rt.db.getOutbox({ id: child.outboxId });
  assert.equal(resolved.review, 'resolved');
  assert.equal(resolved.state, 'unknown', 'reviewing never turns it into a send');
});

test('P4 fault 4: killing the process (and its SQLite worker) mid-write keeps receipt, change and intent atomic', async (t) => {
  const root = tmp(t);
  await crashChild(root, 'commit-kill', { afterReadyMs: 40 + Math.floor(Math.random() * 120) });
  const rt = await openRuntime(t, root);
  const tasks = [];
  for (let afterNumber = 0; ;) {
    const page = await rt.db.listTasks({ workstreamId: 'ws_default', afterNumber, limit: 200 });
    tasks.push(...page.tasks);
    if (!page.more) break;
    afterNumber = page.nextAfter;
  }
  assert.ok(tasks.length >= 25);
  assert.deepEqual(tasks.map((task) => task.number), tasks.map((_, i) => i + 1), 'no gap, no duplicate');
  const outbox = new Map((await rt.db.listOutbox({ kind: 'cli-turn', limit: 1000 })).map((r) => [r.dedupeKey, r]));
  for (const task of tasks) {
    const receipt = await rt.db.mutationReceipt({ scope: 'crash-test', id: task.title });
    assert.equal(receipt?.state, 'completed', `${task.title} receipt`);
    assert.ok(outbox.has(task.title), `${task.title} intent`);
  }
  assert.equal(outbox.size, tasks.length);
  const next = `mutation-kill-${String(tasks.length + 1).padStart(6, '0')}`;
  assert.equal(await rt.db.mutationReceipt({ scope: 'crash-test', id: next }), null, 'the interrupted batch left nothing');
});

test('P4: a receipt whose call never finished is reported as unknown and the call is not executed again', async (t) => {
  const root = tmp(t);
  const child = await crashChild(root, 'receipt');
  const rt = await openRuntime(t, root, { service: true, launchDriver: () => { throw new Error('no launches in this test'); } });
  assert.equal(rt.report.receipts.pending, 1);
  const creds = rt.service.orchestratorCredentials(child.workstreamId, 'c9');
  const retry = await post(rt.http.url, 'SpawnAgent', creds.token, { handle: 'once', cli: 'codex', readOnly: true, brief: 'only once' }, 'mutation-spawn-0001');
  assert.equal(retry.status, 409);
  assert.equal(retry.body.code, 'mutation_outcome_unknown');
  assert.equal(rt.store.listAgents(child.workstreamId).filter((a) => a.handle === 'once').length, 1);
});

test('P4: Git WAL and Shared Space intents are mirrored into the outbox in the same statement and swept when unverifiable', async (t) => {
  const root = tmp(t);
  let rt = await openRuntime(t, root, { service: true });
  const ws = rt.store.createWorkstream({ title: 'mirror', orchestratorCwd: root });
  await rt.store.flushDurable();
  const pending = { operationId: 'op-1', kind: 'commit', expectedSourceOid: null, expectedTargetOid: null, headOid: null, mergeHeadOid: null, startedAt: new Date().toISOString() };
  rt.store.updateAgent(ws.id, ws.orchestratorAgentId, { gitPendingAction: pending });
  await rt.store.flushDurable();
  let git = (await rt.db.listOutbox({ kind: 'git-action' }))[0];
  assert.equal(git.state, 'sending');
  assert.equal(git.recovery, 'verify');
  rt.store.updateAgent(ws.id, ws.orchestratorAgentId, { gitPendingAction: null });
  await rt.store.flushDurable();
  git = await rt.db.getOutbox({ id: git.id });
  assert.equal(git.state, 'acked');
  const written = await rt.service.space.writeDoc({ workstreamId: ws.id, path: 'a.md', mime: 'text/markdown', actor: 'user', content: Buffer.from('x') });
  assert.ok(written.ok);
  assert.equal((await rt.db.listOutbox({ kind: 'shared-space-write' }))[0].state, 'acked');
  rt.store.updateAgent(ws.id, ws.orchestratorAgentId, { gitPendingAction: { ...pending, operationId: 'op-2' } });
  await rt.store.flushDurable();
  await rt.close();
  rt = await openRuntime(t, root);
  // No Git recovery ran in this test, so the WAL is still open: after the sweep it waits for a person.
  const swept = await rt.ledger.sweep();
  assert.equal(swept.unknown.length, 1);
  assert.equal((await rt.db.getOutbox({ id: swept.unknown[0] })).review, 'open');
});

test('P4: whole-group backup, isolated verification and restore that revives no runtime authorization', async (t) => {
  const root = tmp(t);
  const profilesRoot = join(root, 'profiles');
  mkdirSync(profilesRoot);
  const live = join(profilesRoot, 'default');
  const dir = live;
  let profile = await openProfile(dir);
  let store = new WorkstreamStore({ db: profile.orchestration, rootDir: () => dir });
  let ledger = new RuntimeDeliveryLedger(store);
  await ledger.recover();
  await store.load({ orchestratorCwd: root, cliId: 'codex' });
  const service = new WorkstreamService({ store, outbox: ledger.outbox(), endpointUrl: () => '', availableClis: () => ['codex'] });
  await service.recoverSpace();
  const ws = store.createWorkstream({ title: '备份', orchestratorCwd: root });
  service.tasks.createTask(ws.id, { title: '恢复后仍在' });
  const doc = await service.space.writeDoc({ workstreamId: ws.id, path: 'notes/plan.md', mime: 'text/markdown', actor: 'user', content: Buffer.from('计划') });
  assert.ok(doc.ok);
  mkdirSync(join(dir, 'memory'), { recursive: true });
  writeFileSync(join(dir, 'memory', 'USER_MEMORY.md'), '- 偏好：中文\n');
  const queue = new SystemWakeQueue({ windowMs: 60_000, journal: ledger.wakeJournal() });
  queue.enqueue(ws.id, { priority: 'P1', kind: 'notice', text: 'queued before backup' });
  const worker = store.insertAgent(ws.id, { role: 'task-agent', title: 'old', handle: 'old', cliId: 'codex', cwd: root });
  service.runner.pump = () => {};
  service.runner.enqueueMessage(ws.id, worker.id, 'must not resume after restore');
  store.updateAgent(ws.id, worker.id, { status: 'running' });
  ledger.outbox().begin({ kind: 'cli-turn', agentId: ws.orchestratorAgentId, target: '@x', dedupeKey: 'turn-in-flight' });
  store.updateWorkstreamGit(ws.id, { gitIntegration: { id: 'int1', worktreePath: null, paused: false, takenOverByPerson: false, pauseReason: null, pendingAction: null, sources: [], conflictFiles: [], updatedAt: new Date().toISOString() } });
  await store.flushDurable();
  queue.close();
  const backupsRoot = join(dir, 'backups');
  const quiesced = [];
  const gen = await createProfileBackup(profile, { profileRoot: dir, backupsRoot, quiesce: async () => { quiesced.push('hold'); return () => quiesced.push('release'); } });
  assert.deepEqual(quiesced, ['hold', 'release']);
  assert.equal(gen.manifest.complete, true, JSON.stringify(gen.manifest.missing));
  assert.deepEqual(gen.manifest.assets.map((a) => a.path).sort(), [`shared-space/${ws.id}/notes/plan.md`, 'memory/USER_MEMORY.md'].sort());
  assert.equal((await verifyBackup(gen.dir)).id, gen.id);
  // Changes after the backup are what a restore gives up.
  service.tasks.createTask(ws.id, { title: '备份之后' });
  await store.flushDurable();
  await service.close();
  store.close();
  await profile.close();

  // A tampered copy is refused before anything is touched.
  const tampered = join(root, 'tampered');
  cpSync(gen.dir, tampered, { recursive: true });
  writeFileSync(join(tampered, 'assets', 'memory', 'USER_MEMORY.md'), 'evil');
  await assert.rejects(verifyBackup(tampered), /Checksum mismatch/);

  const omitted = join(root, 'omitted');
  cpSync(gen.dir, omitted, { recursive: true });
  const missingDoc = gen.manifest.assets.find(asset => asset.path.startsWith('shared-space/'));
  rmSync(join(omitted, 'assets', missingDoc.path));
  writeFileSync(join(omitted, 'manifest.json'), JSON.stringify({
    ...gen.manifest, assets: gen.manifest.assets.filter(asset => asset !== missingDoc),
  }));
  await assert.rejects(prepareRestore({ generationDir: omitted, profilesRoot, openProfile }), /Undeclared missing assets/);
  // Removing the claim from the external DB after the worker has opened its verified copies
  // must not hide an undeclared gap in the actual data about to be restored.
  await assert.rejects(prepareRestore({ generationDir: omitted, profilesRoot, openProfile: async (...args) => {
    const opened = await openProfile(...args);
    const external = new DatabaseSync(join(omitted, 'db', 'runtime.db'));
    try { assert.equal(external.prepare('DELETE FROM shared_space_docs').run().changes, 1); }
    finally { external.close(); }
    return opened;
  } }), /Undeclared missing assets/);
  const liveHash = sha(readFileSync(join(live, 'runtime.db')));
  const prepared = await prepareRestore({ generationDir: gen.dir, profilesRoot, openProfile });
  assert.equal(readFileSync(join(prepared.target, 'memory', 'USER_MEMORY.md'), 'utf8'), '- 偏好：中文\n');
  assert.equal(sha(readFileSync(join(live, 'runtime.db'))), liveHash, 'preparing never touches the live Profile');
  requestRestore(profilesRoot, prepared);
  const applied = await applyPendingRestore(profilesRoot);
  assert.equal(applied.applied, true);
  assert.equal(sha(readFileSync(join(applied.preservedAs, 'runtime.db'))), liveHash, 'the previous Profile is kept byte for byte');
  assert.ok(existsSync(join(live, 'backups')), 'generations move along with the Profile');
  assert.equal((await applyPendingRestore(profilesRoot)).applied, false, 'idempotent');

  profile = await openProfile(live);
  store = new WorkstreamStore({ db: profile.orchestration, rootDir: () => live });
  ledger = new RuntimeDeliveryLedger(store);
  const report = await ledger.recover();
  await store.load({ orchestratorCwd: root, cliId: 'codex' });
  t.after(async () => { store.close(); await profile.close().catch(() => undefined); });
  assert.equal(report.restored, true);
  assert.equal(report.wakes.dropped, 2, 'old coordinator wakes and task prompts are both dropped');
  assert.deepEqual(await profile.orchestration.pendingWakes({ taskAgents: true }), []);
  assert.equal(store.getAgent(ws.id, worker.id).lastOutcomeUnknown, true);
  assert.equal(store.getAgent(ws.id, worker.id).pendingMessageCount, 0);
  assert.equal((await ledger.pendingWakes()).length, 0);
  const turn = (await profile.orchestration.listOutbox({ kind: 'cli-turn' }))[0];
  assert.equal(turn.state, 'unknown', 'an unconfirmed external call is reviewed, not replayed');
  assert.equal(store.getWorkstream(ws.id).gitIntegration.paused, true);
  assert.equal(store.getWorkstream(ws.id).gitIntegration.pauseReason, 'restored_from_backup');
  const titles = (await profile.orchestration.listTasks({ workstreamId: ws.id })).tasks.map((task) => task.title);
  assert.deepEqual(titles, ['恢复后仍在']);
  assert.equal((await ledger.recover()).restored, false, 'sanitized once');
});

test('P4: restore refuses newer and incomplete generations and preserves a corrupt live Profile', async (t) => {
  const root = tmp(t);
  const profilesRoot = join(root, 'profiles');
  const live = join(profilesRoot, 'default');
  const profile = await openProfile(live);
  const backupsRoot = join(root, 'backups');
  const gens = [];
  for (let i = 0; i < 7; i++) gens.push(await createProfileBackup(profile, { profileRoot: live, backupsRoot, now: () => 1_700_000_000_000 + i * 1000 }));
  assert.equal((await listBackups(backupsRoot)).length, 5, 'rotation keeps 5 generations');
  await rotateBackups(backupsRoot, { maxBytes: 1 });
  assert.equal((await listBackups(backupsRoot)).length, 1, 'the newest complete generation is never deleted for space');
  await profile.close();

  // A generation written by a newer schema is refused and leaves nothing behind.
  const newest = (await listBackups(backupsRoot))[0];
  const future = join(root, 'future');
  cpSync(newest.dir, future, { recursive: true });
  const db = new DatabaseSync(join(future, 'db', 'runtime.db'));
  db.exec('PRAGMA user_version=3');
  db.close();
  const manifest = JSON.parse(readFileSync(join(future, 'manifest.json'), 'utf8'));
  manifest.db['runtime.db'] = sha(readFileSync(join(future, 'db', 'runtime.db')));
  const snap = JSON.parse(readFileSync(join(future, 'db', 'snapshot.json'), 'utf8'));
  snap.runtime = manifest.db['runtime.db'];
  writeFileSync(join(future, 'db', 'snapshot.json'), JSON.stringify(snap));
  manifest.db['snapshot.json'] = sha(readFileSync(join(future, 'db', 'snapshot.json')));
  writeFileSync(join(future, 'manifest.json'), JSON.stringify(manifest));
  await assert.rejects(prepareRestore({ generationDir: future, profilesRoot, openProfile }), (error) => error.code === 'INCOMPATIBLE');
  assert.deepEqual(readdirSync(profilesRoot).sort(), ['default']);

  // Matching hashes alone cannot re-enable queued external calls by stripping the restore fence.
  const stripped = join(root, 'stripped');
  cpSync(newest.dir, stripped, { recursive: true });
  const unsafe = new DatabaseSync(join(stripped, 'db/runtime.db'));
  unsafe.exec("DELETE FROM domain_revisions WHERE domain='restore-pending'");
  unsafe.close();
  const altered = structuredClone(newest.manifest);
  const snapshot = JSON.parse(readFileSync(join(stripped, 'db/snapshot.json')));
  snapshot.runtime = altered.db['runtime.db'] = sha(readFileSync(join(stripped, 'db/runtime.db')));
  writeFileSync(join(stripped, 'db/snapshot.json'), JSON.stringify(snapshot));
  altered.db['snapshot.json'] = sha(readFileSync(join(stripped, 'db/snapshot.json')));
  writeFileSync(join(stripped, 'manifest.json'), JSON.stringify(altered));
  await assert.rejects(prepareRestore({ generationDir: stripped, profilesRoot, openProfile }), /Missing restore marker/);
  assert.deepEqual(readdirSync(profilesRoot), ['default']);

  const incomplete = join(root, 'incomplete');
  cpSync(newest.dir, incomplete, { recursive: true });
  const m2 = JSON.parse(readFileSync(join(incomplete, 'manifest.json'), 'utf8'));
  m2.complete = false;
  m2.checks.references = 'incomplete';
  m2.missing = [{ kind: 'attachment', path: 'attachments/missing', reason: 'missing on disk' }];
  writeFileSync(join(incomplete, 'manifest.json'), JSON.stringify(m2));
  await assert.rejects(prepareRestore({ generationDir: incomplete, profilesRoot, openProfile }), (error) => error.code === 'INCOMPLETE_BACKUP');

  // The live Profile is corrupt: a restore keeps its bytes for diagnosis instead of deleting it.
  writeFileSync(join(live, 'runtime.db'), 'not a database');
  await assert.rejects(openProfile(live));
  const prepared = await prepareRestore({ generationDir: newest.dir, profilesRoot, openProfile });
  requestRestore(profilesRoot, prepared);
  const applied = await applyPendingRestore(profilesRoot);
  assert.equal(readFileSync(join(applied.preservedAs, 'runtime.db'), 'utf8'), 'not a database');
  const restored = await openProfile(live);
  assert.equal(restored.readOnly, false);
  await restored.close();
});

// ---------------------------------------------------------------------------------------------
// Round-1 review regressions (P4 R1-1 … R1-8).

/** A provider whose turns stay open until `finish()`; `steer` runs `onSteer` first (the test inspects storage there). */
class OpenTurnDriver {
  constructor(spec, registry, { onSteer } = {}) {
    this.spec = spec; this.provider = spec.cliId; this.alive = true; this.busy = false; this.closing = false; this.sessionId = null;
    this.capabilities = { resume: true, steer: true, policies: ['read-only', 'workspace-write', 'full-auto'] };
    this.turns = 0; this.current = null; this.steers = []; this.processExited = false;
    this.exitConfirmed = new Promise((resolve) => { this.confirmExit = () => { this.processExited = true; resolve(); }; });
    this.onSteer = onSteer;
    registry.push(this);
  }
  async open(input) { this.sessionId = input.resumeSessionId ?? `open-${this.spec.handle ?? this.spec.memberName}`; return this.sessionId; }
  async startTurn({ turnKey, prompt }) {
    this.prompt = prompt;
    this.turns += 1;
    this.busy = true;
    this.current = { turnKey, turnId: `prov-${this.turns}` };
    this.spec.events.onTimeline(turnKey, { type: 'turn_started', turnId: this.current.turnId });
    return { status: 'accepted', turnId: this.current.turnId };
  }
  async steer(turnId, text) {
    if (this.onSteer) await this.onSteer(turnId, text);
    this.steers.push({ turnId, text });
    return { turnId };
  }
  finish() {
    const turn = this.current;
    this.current = null;
    this.busy = false;
    this.spec.events.onTurnCompleted(turn.turnKey, { turnId: turn.turnId, stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null });
  }
  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() { this.alive = false; this.confirmExit(); }
}

function gitRepo(root) {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'p4@test.local');
  git('config', 'user.name', 'P4');
  writeFileSync(join(repo, 'README.md'), '# r\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return repo;
}

async function swarmRuntime(t, root, driverOptions = {}) {
  const rt = await openRuntime(t, root);
  const mesh = new RuntimeSwarms({ store: rt.store, ownerFor: () => rt.store.getDefaultWorkstreamId() });
  await mesh.hydrate();
  const drivers = [];
  let http;
  const brainPrompt = Object.assign(async () => '', driverOptions.brain ?? {});
  const service = new SwarmService({
    store: mesh, outbox: rt.ledger.outbox(), brainPrompt,
    launchDriver: (spec) => new OpenTurnDriver(spec, drivers, driverOptions),
    endpointUrl: () => http.url, availableClis: () => ['codex'],
  });
  http = new SwarmHttpServer(service, { receipts: rt.ledger.receipts() });
  await http.listen();
  t.after(async () => { for (const d of drivers) d.confirmExit(); await service.dispose(); await http.close(); });
  const swarm = await service.createSwarm({ title: 'r1', objective: 'r1', repoPath: gitRepo(root) });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  return { ...rt, mesh, service, http, swarm, coordinator, drivers };
}

test('P4 R1-1: post_message(steer) commits receipt, post and a cli-steer intent before driver.steer runs', async (t) => {
  const root = tmp(t);
  let seen = null;
  let rt = null;
  rt = await swarmRuntime(t, root, {
    onSteer: async () => {
      const scope = `swarm:${rt.swarm.id}:coordinator`;
      seen = {
        receipt: await rt.db.mutationReceipt({ scope, id: 'mutation-steer-0001' }),
        posts: (await rt.db.boardPage({ workstreamId: rt.store.getDefaultWorkstreamId(), limit: 50 })).events.filter((e) => e.kind === 'swarm-post').map((e) => e.summary),
        intents: (await rt.db.listOutbox({ kind: 'cli-steer' })).map((r) => r.state),
      };
    },
  });
  await rt.service.addMember(rt.coordinator, { name: 'worker', cli: 'codex', readOnly: true, brief: 'work' });
  await waitFor(() => rt.drivers[0]?.current && rt.service.store.findMember(rt.swarm.id, 'worker')?.state === 'working', 'working');
  const creds = rt.service.coordinatorCredentials(rt.swarm.id);
  const res = await post(rt.http.url, 'post_message', creds.token, { text: '@worker pivot now', steer: true }, 'mutation-steer-0001');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.result.steered, ['worker']);
  assert.equal(seen?.receipt?.state, 'pending', 'the claim is durable before the external steer');
  assert.ok(seen.posts.some((summary) => summary.includes('pivot now')), 'the post is durable before the external steer');
  assert.deepEqual(seen.intents, ['sending'], 'the steer intent is durable before it is sent');
  const [steer] = await rt.db.listOutbox({ kind: 'cli-steer' });
  assert.equal(steer.state, 'acked');
  assert.equal(steer.externalRef, 'prov-1');
  // Calls that cross awaits outside runtime.db claim first instead of holding the store's auto commit.
  assert.equal(swarmControlMount(rt.service).durableClaim('post_message', { steer: true }), true);
  assert.equal(swarmControlMount(rt.service).durableClaim('post_message', {}), false);
  assert.equal(workstreamControlMount({}).durableClaim('InspectAgentOutcome', {}), true);
});

test('P4 R1-2: a throw between the durable dispatch marker and the send cancels the cli-turn intent (runner and Swarm)', async (t) => {
  const root = tmp(t);
  let failNext = false;
  const brain = { correction: () => { if (failNext) { failNext = false; throw new Error('injected before send'); } return undefined; } };
  const drivers = [];
  const rt = await openRuntime(t, root, {
    service: true,
    launchDriver: (spec) => new OpenTurnDriver(spec, drivers),
  });
  rt.service.runner.deps.brainPrompt = Object.assign(async () => '', brain);
  const ws = rt.store.createWorkstream({ title: 'R1-2', repos: [{ rootPath: gitRepo(root), label: 'app' }] });
  await rt.store.flushDurable();
  const user = rt.service.personCaller(ws.id);
  await rt.service.spawnAgent(user, { handle: 'w', cli: 'codex', readOnly: true, brief: 'first' });
  await waitFor(() => drivers[0]?.current, 'first turn');
  drivers[0].finish();
  const agent = rt.store.listAgents(ws.id).find((a) => a.handle === 'w');
  await waitFor(() => rt.store.getAgent(ws.id, agent.id).status === 'idle', 'idle');
  failNext = true;
  await rt.service.sendMessage(user, { sessionId: 'w', message: 'second' }).catch(() => undefined);
  await waitFor(async () => (await rt.db.listOutbox({ kind: 'cli-turn' })).length === 2
    && (await rt.db.listOutbox({ kind: 'cli-turn' })).every((r) => r.state !== 'sending'), 'runner intent settled');
  const turns = await rt.db.listOutbox({ kind: 'cli-turn' });
  assert.deepEqual(turns.map((r) => r.state), ['acked', 'cancelled']);
  assert.equal(drivers[0].turns, 1, 'nothing reached the provider');
  const live = rt.store.getAgent(ws.id, agent.id);
  assert.equal(live.lastOutcomeUnknown, false);
  assert.notEqual(live.status, 'running');
  const retained = await rt.db.pendingWakes({ taskAgents: true });
  assert.equal(retained.length, 1);
  assert.match(retained[0].text, /second/);

  const root2 = tmp(t);
  let swarmFail = false;
  const sw = await swarmRuntime(t, root2, { brain: { correction: () => { if (swarmFail) { swarmFail = false; throw new Error('injected before send'); } return undefined; } } });
  await sw.service.addMember(sw.coordinator, { name: 'm', cli: 'codex', readOnly: true, brief: 'one' });
  await waitFor(() => sw.drivers[0]?.current, 'member turn');
  sw.drivers[0].finish();
  await waitFor(() => sw.service.store.findMember(sw.swarm.id, 'm')?.state === 'waiting', 'member waiting');
  swarmFail = true;
  sw.service.postMessage(sw.coordinator, { text: '@m again' });
  await waitFor(async () => (await sw.db.listOutbox({ kind: 'cli-turn' })).length === 2
    && (await sw.db.listOutbox({ kind: 'cli-turn' })).every((r) => r.state !== 'sending'), 'swarm intent settled');
  assert.deepEqual((await sw.db.listOutbox({ kind: 'cli-turn' })).map((r) => r.state), ['acked', 'cancelled']);
  await sw.close();
  const reopened = await openRuntime(t, root2);
  assert.deepEqual(reopened.report.outbox.unknown, [], 'a restart finds nothing to lock the member with');
});

test('P4 R1-3: desktop restores persisted wakes only after every wake target is wired; idle before settle still confirms', async (t) => {
  const main = readFileSync(join(here, '..', 'electron', 'main.ts'), 'utf8');
  const restoreAt = main.indexOf('systemWakes.restore(');
  assert.ok(restoreAt > main.indexOf('agentSessionGeneration = (sessionId)'), 'after AgentSessionManager');
  assert.ok(restoreAt > main.indexOf('swarmWakes = new SwarmCoordinatorWakes('), 'after the Swarm coordinator target');
  assert.ok(restoreAt > main.indexOf('workstreamSessions = {'), 'after the Orchestrator sessions');
  assert.ok(restoreAt > main.lastIndexOf('workstreamService.restoreOrchestratorSession('), 'after Orchestrators are rebound');

  const root = tmp(t);
  const rt = await openRuntime(t, root);
  const journal = rt.ledger.wakeJournal();
  let gate;
  const held = new Promise((resolve) => { gate = resolve; });
  let settling = false;
  const slow = { ...journal, settle: async (input) => { settling = true; await held; return journal.settle(input); } };
  let busy = false;
  const queue = new SystemWakeQueue({ windowMs: 5, journal: slow });
  t.after(() => queue.close());
  queue.addResolver((key) => (key === 'k:r3' ? { scope: 'Swarm', title: 't', isSuspended: () => false, isBusy: () => busy,
    deliver: async () => ({ status: 'accepted' }) } : null));
  queue.enqueue('k:r3', { priority: 'P0', kind: 'notice', text: 'fast turn' });
  await waitFor(() => settling, 'settle started');
  // The turn the wake started already ended before the accepted outcome was committed.
  queue.notifySessionIdle('k:r3');
  gate();
  await waitFor(async () => (await rt.db.listWakes({ queueKey: 'k:r3' }))[0]?.state === 'confirmed', 'confirmed', 3_000);
  busy = false;
  // A spurious idle notification while the target is still busy must not prematurely confirm.
  let gate2;
  const held2 = new Promise((resolve) => { gate2 = resolve; });
  let settling2 = false;
  const slow2 = { ...journal, settle: async (input) => { settling2 = true; await held2; return journal.settle(input); } };
  let busy2 = true;
  const queue2 = new SystemWakeQueue({ windowMs: 5, journal: slow2 });
  t.after(() => queue2.close());
  queue2.addResolver((key) => (key === 'k:r3b' ? { scope: 'Swarm', title: 't', isSuspended: () => false, isBusy: () => busy2,
    deliver: async () => ({ status: 'accepted' }) } : null));
  busy2 = false;
  queue2.enqueue('k:r3b', { priority: 'P0', kind: 'notice', text: 'still running' });
  await waitFor(() => settling2, 'settle2 started');
  busy2 = true;
  queue2.notifySessionIdle('k:r3b');
  gate2();
  await waitFor(async () => (await rt.db.listWakes({ queueKey: 'k:r3b' }))[0]?.state === 'accepted', 'accepted2', 3_000);
  await rt.store.flushDurable();
  assert.equal((await rt.db.listWakes({ queueKey: 'k:r3b' }))[0]?.state, 'accepted', 'still busy: must stay accepted');
});

test('P4 R1-4: concurrent backups are refused, rotation spares an active staging directory, held writes honour aborts and drain', async (t) => {
  const root = tmp(t);
  const dir = join(root, 'profiles', 'default');
  const profile = await openProfile(dir);
  t.after(() => profile.close().catch(() => undefined));
  const backupsRoot = join(dir, 'backups');
  let second = null;
  const gen = await createProfileBackup(profile, {
    profileRoot: dir, backupsRoot,
    quiesce: async () => {
      second = createProfileBackup(profile, { profileRoot: dir, backupsRoot }).then(() => 'ran', (error) => error.code);
      await rotateBackups(backupsRoot);
      return () => undefined;
    },
  });
  assert.equal(gen.manifest.complete, true);
  assert.equal(await second, 'BUSY');
  assert.equal((await listBackups(backupsRoot)).length, 1);
  // A quiesce failure removes its staging directory and releases activeStaging immediately.
  await assert.rejects(createProfileBackup(profile, {
    profileRoot: dir, backupsRoot,
    quiesce: async () => { throw new Error('quiesce failed'); },
  }), /quiesce failed/);
  assert.equal(readdirSync(backupsRoot).some((name) => name.startsWith('.staging-')), false);

  const server = new AgentControlPlaneServer();
  const calls = [];
  let finishWrite;
  server.mount({
    prefix: 'test', toolPattern: /^[A-Za-z]+$/, authenticate: (token) => (token === 'tok' ? { id: 'c' } : null),
    isReadCall: (tool) => tool === 'Read',
    dispatch: async (_c, tool) => { calls.push(tool); if (tool === 'Slow') await new Promise((resolve) => { finishWrite = resolve; }); return { tool }; },
    failure: (error) => ({ status: 500, body: { ok: false, error: String(error) } }),
  });
  await server.listen();
  t.after(() => server.close());
  const url = server.url('test');
  const call = (tool, signal) => fetch(`${url}/${tool}`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer tok' }, signal });
  const release = server.hold();
  const abort = new AbortController();
  const held = call('Write', abort.signal).catch(() => 'aborted');
  await delay(50);
  assert.equal((await (await call('Read')).json()).ok, true, 'reads still run while held');
  abort.abort();
  assert.equal(await held, 'aborted');
  await delay(50);
  release();
  await delay(100);
  assert.deepEqual(calls, ['Read'], 'a write whose client went away while held is never executed');
  const slow = call('Slow');
  await waitFor(() => finishWrite, 'slow write running');
  let drained = false;
  const drain = server.drainWrites().then(() => { drained = true; });
  await delay(50);
  assert.equal(drained, false, 'the drain waits for the write in flight');
  finishWrite();
  await drain;
  assert.equal((await (await slow).json()).ok, true);
});

test('P4 R1-5: Git mirror triggers survive empty branches and name the integration branch', async (t) => {
  const root = tmp(t);
  const rt = await openRuntime(t, root);
  const ws = rt.store.getDefaultWorkstreamId();
  const orch = rt.store.getWorkstream(ws).orchestratorAgentId;
  const startedAt = new Date().toISOString();
  await rt.db.updateAgent({ workstreamId: ws, agentId: orch, at: Date.now(), patch: { gitPendingAction: {
    operationId: 'op-empty', kind: 'commit', branch: '', expectedSourceOid: null, expectedTargetOid: null, headOid: null, mergeHeadOid: null, startedAt } } });
  assert.equal((await rt.db.listOutbox({ kind: 'git-action' }))[0].target, orch);
  const integration = { id: 'i1', integrationBranch: 'aha/integration/i1', worktreePath: null, paused: false, takenOverByPerson: false, pauseReason: null,
    sources: [], conflictFiles: [], updatedAt: startedAt,
    pendingAction: { operationId: 'op-merge', kind: 'merge', expectedSourceOid: null, expectedTargetOid: null, headOid: null, mergeHeadOid: null, startedAt } };
  const current = await rt.db.getWorkstream({ id: ws });
  await rt.db.updateWorkstream({ id: ws, expectedRevision: current.revision, at: Date.now(), patch: { gitIntegration: integration } });
  const merge = (await rt.db.listOutbox({ kind: 'git-action' })).find((r) => r.dedupeKey.endsWith(':op-merge'));
  assert.equal(merge.target, 'aha/integration/i1');
});

test('P4 R1-6: a leftover isolated restore directory does not block a new restore, an armed one does', async (t) => {
  const root = tmp(t);
  const profilesRoot = join(root, 'profiles');
  const dir = join(profilesRoot, 'default');
  const profile = await openProfile(dir);
  const gen = await createProfileBackup(profile, { profileRoot: dir, backupsRoot: join(root, 'backups') });
  await profile.close();
  const leftover = join(profilesRoot, `.restore-${gen.id}`);
  mkdirSync(leftover);
  writeFileSync(join(leftover, 'app-state.db'), 'half copied');
  const prepared = await prepareRestore({ generationDir: gen.dir, profilesRoot, openProfile });
  assert.ok(existsSync(join(prepared.target, 'runtime.db')));
  requestRestore(profilesRoot, prepared);
  assert.throws(() => requestRestore(profilesRoot, prepared), { code: 'RESTORE_CONFLICT' });
  await assert.rejects(prepareRestore({ generationDir: gen.dir, profilesRoot, openProfile }), (error) => error.code === 'RESTORE_CONFLICT');
});

test('P4 R1-8: a cancelled tools/call stops waiting for its retry backoff', async (t) => {
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  const input = new PassThrough();
  const output = new PassThrough();
  const done = mcp.runAgentMcpServer({ endpoint: { url: `http://127.0.0.1:${port}/workstream`, token: 't' }, input, output, retryDelaysMs: [10_000] });
  const replies = [];
  output.on('data', (d) => { for (const line of String(d).split('\n').filter(Boolean)) replies.push(JSON.parse(line)); });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'CreateTask', arguments: {} } })}\n`);
  await delay(300);
  const started = Date.now();
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } })}\n`);
  await waitFor(() => replies.some((r) => r.id === 7), 'cancelled reply', 5_000);
  assert.ok(Date.now() - started < 2_000, 'no 10 s backoff after cancellation');
  input.end();
  await done;
});

test('P4 task queue survives shutdown, isolates prompts and fences only the in-flight batch on restart', async t => {
  const root = tmp(t);
  const drivers = [];
  const opts = { service: true, launchDriver: spec => new OpenTurnDriver(spec, drivers) };
  const first = await openRuntime(t, root, opts);
  const ws = first.store.createWorkstream({ title: 'queue', repos: [{ rootPath: gitRepo(root), label: 'app' }] });
  const user = first.service.personCaller(ws.id);
  first.service.runner.pump = () => {}; // exit before the first dispatch
  const { agentId } = await first.service.spawnAgent(user, { handle: 'queued', cli: 'codex', readOnly: true, brief: 'original-brief' });
  await first.service.sendMessage(user, { sessionId: agentId, message: 'follow-up' });
  await first.close();

  const second = await openRuntime(t, root, opts);
  assert.deepEqual(await second.ledger.pendingWakes(), [], 'no task prompt in coordinator wakes');
  assert.equal(second.store.getAgent(ws.id, agentId).pendingMessageCount, 2);
  assert.equal(second.service.runner.queuedMessages(agentId), 2);
  second.service.runner.resumePendingMessages();
  await waitFor(() => drivers[0]?.current);
  assert.match(drivers[0].prompt, /original-brief[\s\S]*follow-up/);
  await second.service.sendMessage(user, { sessionId: agentId, message: 'still-queued' });
  await second.close();

  const third = await openRuntime(t, root, opts);
  const agent = third.store.getAgent(ws.id, agentId);
  assert.equal(agent.lastOutcomeUnknown, true);
  assert.equal(agent.pendingMessageCount, 1);
  assert.equal(third.service.runner.queuedMessages(agentId), 1);
  const wakes = await third.ledger.pendingWakes();
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /queued.*InspectAgentOutcome/);
  third.service.runner.resumePendingMessages();
  assert.equal(drivers.length, 1);
  third.service.acknowledgeUnknownOutcomeByPerson(ws.id, agentId);
  await waitFor(() => drivers[1]?.current);
  assert.match(drivers[1].prompt, /still-queued/);
  assert.doesNotMatch(drivers[1].prompt, /original-brief|follow-up/);
  drivers[1].finish();
  await third.store.flushDurable();
  assert.deepEqual(await third.db.pendingWakes({ taskAgents: true }), []);
});

test('P4 plain Swarm completion preserves history and makes a taskless team journalable', async t => {
  const rt = await swarmRuntime(t, tmp(t));
  const { service, swarm, coordinator, drivers } = rt;
  const token = service.coordinatorCredentials(swarm.id).token;
  const complete = () => post(rt.http.url, 'swarm', token, { action: 'complete' }, 'finish-' + Math.random());
  await service.addMember(coordinator, { name: 'reader', brief: 'look', cli: 'codex', readOnly: true });
  await waitFor(() => drivers[0]?.current);
  assert.equal((await complete()).body.ok, false);
  drivers[0].finish();
  assert.equal(swarm.phase, 'executing', 'idle alone is not completion');
  assert.equal((await complete()).body.ok, true);
  assert.equal((await rt.db.getSwarm({ swarmId: swarm.id })).phase, 'completed');
  assert.equal((await complete()).body.ok, true);
  const { swarmSessionClose } = await import('../dist-electron/memory-journal-host.js');
  assert.equal(swarmSessionClose(swarm).ref, 'swarm ' + swarm.id);
  assert.throws(() => service.postMessage(coordinator, { text: '@reader again' }), /已完成/);
  await assert.rejects(service.addMember(coordinator, { name: 'again', readOnly: true, cli: 'codex', brief: 'x' }), /已完成/);
  assert.ok(service.readBoard(coordinator, {}).length);
});

test('P4 the dispatch claim excludes a concurrent message, and an interrupt discards only the queued follow-up', async t => {
  const root = tmp(t);
  const drivers = [];
  const rt = await openRuntime(t, root, { service: true, launchDriver: spec => new OpenTurnDriver(spec, drivers) });
  const ws = rt.store.createWorkstream({ title: 'batch', repos: [{ rootPath: gitRepo(root), label: 'app' }] });
  const user = rt.service.personCaller(ws.id);
  const flush = rt.store.flushWorkstreamDurable.bind(rt.store);
  let injected = false;
  rt.store.flushWorkstreamDurable = async id => {
    await flush(id);
    const agent = rt.store.listAgents(id).find(a => a.handle === 'worker');
    if (!injected && agent?.status === 'running') {
      injected = true;
      await rt.service.sendMessage(user, { sessionId: agent.id, message: 'arrived-later' });
    }
  };
  const { agentId } = await rt.service.spawnAgent(user, { handle: 'worker', cli: 'codex', readOnly: true, brief: 'original' });
  await waitFor(() => drivers[0]?.current);
  assert.ok(injected);
  assert.doesNotMatch(drivers[0].prompt, /arrived-later/);
  assert.equal(rt.store.getAgent(ws.id, agentId).pendingMessageCount, 1);
  drivers[0].finish();
  await waitFor(() => drivers[0].turns === 2);
  assert.match(drivers[0].prompt, /arrived-later/);
  await rt.service.sendMessage(user, { sessionId: agentId, message: 'discard-me' });
  drivers[0].interrupt = async () => { drivers[0].finish(); return true; };
  assert.equal((await rt.service.runner.interrupt(ws.id, agentId)).dropped, 1);
  await rt.store.flushDurable();
  const rows = await rt.db.listWakes({ queueKey: 'task-agent:' + agentId });
  assert.deepEqual(rows.map(r => r.state), ['confirmed', 'confirmed', 'dropped']);
  assert.match(rows.at(-1).text, /discard-me/);
  assert.deepEqual(await rt.db.pendingWakes({ taskAgents: true }), []);
});

test('P4 count-only legacy queue triggers a single warning without fabricating a prompt', async t => {
  const root = tmp(t);
  const rt = await openRuntime(t, root);
  const id = rt.store.getDefaultWorkstreamId();
  const agent = rt.store.insertAgent(id, { role: 'task-agent', title: 'old', handle: 'old', cliId: 'codex', cwd: root });
  rt.store.updateAgent(id, agent.id, { status: 'pending', pendingMessageCount: 2 });
  await rt.store.flushDurable();
  await rt.close();
  const recovered = await openRuntime(t, root);
  await recovered.db.recoverRuntime({ at: Date.now() });
  const notices = await recovered.ledger.pendingWakes();
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /@old.*2 条排队消息缺少正文/);
  assert.deepEqual(await recovered.db.pendingWakes({ taskAgents: true }), []);
});

test('P4 deferred handoff keeps the original instructions across restart without starting by itself', async t => {
  const root = tmp(t);
  const drivers = [];
  const opts = { service: true, launchDriver: spec => new OpenTurnDriver(spec, drivers) };
  const first = await openRuntime(t, root, opts);
  const ws = first.store.createWorkstream({ title: 'handoff', repos: [{ rootPath: gitRepo(root), label: 'app' }] });
  const user = first.service.personCaller(ws.id);
  first.service.runner.pump = () => {};
  const { agentId } = await first.service.spawnAgent(user, { handle: 'reader', cli: 'codex', readOnly: true, brief: 'handoff-original' });
  await first.service.handoffAgent(user, { sessionId: agentId, targetCli: 'codex', autoStart: false });
  await first.close();

  const second = await openRuntime(t, root, opts);
  second.service.runner.resumePendingMessages();
  assert.equal(second.service.runner.queuedMessages(agentId), 0);
  assert.equal(drivers.length, 0);
  await second.service.sendMessage(user, { sessionId: agentId, message: 'go-ahead' });
  await waitFor(() => drivers[0]?.current);
  assert.match(drivers[0].prompt, /handoff-original[\s\S]*go-ahead/);
  assert.equal(drivers[0].prompt.split('handoff-original').length, 2);
  drivers[0].finish();
  await second.store.flushDurable();
  assert.deepEqual(await second.db.pendingWakes({ taskAgents: true }), []);
});
