// SQLite P4: delivery and recovery. MCP mutation receipts end to end (proxy -> control plane ->
// runtime.db), persisted system wakes, the transactional outbox, crash reconciliation and whole-group
// Profile backup / restore. Fault injection covers: failure before commit, a lost response after
// commit, a lost acknowledgement after send, and the process (with its SQLite worker) killed mid-write.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { MUTATION_RECEIPT_RETENTION_MS } from '../dist-electron/agent-runtime/mutation-guard.js';
import { SystemWakeQueue } from '../dist-electron/agent-runtime/wake-queue.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import * as delivery from '../dist-electron/persistence/sqlite/runtime-delivery.js';
import {
  applyPendingRestore, createProfileBackup, listBackups, prepareRestore, requestRestore, rotateBackups, verifyBackup,
} from '../dist-electron/persistence/profile-backup.js';
import { RuntimeDeliveryLedger } from '../dist-electron/workstream/runtime-delivery-ledger.js';
import { WorkstreamHttpServer } from '../dist-electron/workstream/workstream-http.js';
import { WorkstreamService } from '../dist-electron/workstream/workstream-service.js';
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
// A SIGKILLed Electron-as-Node child may release its directory handles a little after it exits.
after(async () => {
  for (const root of roots) {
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
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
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
    deliver: async (prompt) => { delivered.push(prompt); const r = results.shift(); if (r instanceof Error) throw r; return r; } } : null));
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
  assert.equal(report.wakes.dropped, 1, 'a queued wake of the old run is not delivered after a restore');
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
  db.exec('PRAGMA user_version=2');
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

  const incomplete = join(root, 'incomplete');
  cpSync(newest.dir, incomplete, { recursive: true });
  const m2 = JSON.parse(readFileSync(join(incomplete, 'manifest.json'), 'utf8'));
  m2.complete = false;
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
