// Idempotent orchestration writes: one execution per (action, caller, requestId).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { dispatchOrchestrationHttpAction } from '../dist-electron/orchestration/orchestration-http-router.js';
import { OrchestrationStore } from '../dist-electron/orchestration/orchestration-store.js';
import { RequestReceipts, requestPayloadHash } from '../dist-electron/orchestration/request-idempotency.js';

const require = createRequire(import.meta.url);
const { withRequestId } = require('../electron/orchestration/aha-orchestration-cli.cjs');

function fakeService({ fail = false } = {}) {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return {
    calls,
    release: () => release(),
    service: {
      store: new OrchestrationStore(),
      isAuthenticatedCallerActive: () => true,
      isStateReadOnly: () => false,
      assertStateWritable: () => {},
      // The router awaits durability after every write; holding it open keeps the first call in flight.
      waitForPendingWrites: () => gate,
      formatActionReceiptText: () => 'receipt',
      approve: (input, caller) => {
        calls.push({ input, caller });
        if (fail) throw new Error('boom');
        return { approved: input.id, n: calls.length };
      },
    },
  };
}

const ctx = (callerPaneId = 'pane-1') => ({ signal: new AbortController().signal, callerPaneId });

test('a retried write with the same requestId runs once and replays the first result', async () => {
  const fake = fakeService();
  const payload = { id: 'appr-1', requestId: 'req-00000001' };
  const first = dispatchOrchestrationHttpAction(fake.service, 'approve', payload, ctx());
  const concurrent = dispatchOrchestrationHttpAction(fake.service, 'approve', { ...payload, receiptText: true }, ctx());
  fake.release();
  const [a, b] = await Promise.all([first, concurrent]);
  const later = await dispatchOrchestrationHttpAction(fake.service, 'approve', payload, ctx());
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].input.requestId, undefined, 'requestId is not passed to the action');
  assert.deepEqual(a.body, { ok: true, result: { approved: 'appr-1', n: 1 } });
  assert.equal(b.body.replayed, true);
  assert.deepEqual(later.body.result, { approved: 'appr-1', n: 1 });
  assert.equal(later.body.replayed, true);
});

test('after restart a completed request replays and a started request requires reconciliation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-request-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { resolveFile: () => join(dir, 'state.json') };
  const payload = { id: 'appr-1', requestId: 'req-restart-01' };
  const first = fakeService();
  first.service.store = new OrchestrationStore(options);
  first.release();
  assert.equal((await dispatchOrchestrationHttpAction(first.service, 'approve', payload, ctx())).status, 200);
  const interrupted = 'req-restart-02';
  await first.service.store.beginRequest(JSON.stringify(['approve', 'pane-1', interrupted]), requestPayloadHash({ id: payload.id }));
  const next = fakeService();
  next.service.store = new OrchestrationStore(options);
  next.service.store.load();
  next.release();
  const replay = await dispatchOrchestrationHttpAction(next.service, 'approve', payload, ctx());
  assert.equal(replay.body.replayed, true);
  const unknown = await dispatchOrchestrationHttpAction(next.service, 'approve', { ...payload, requestId: interrupted }, ctx());
  assert.equal(unknown.status, 409);
  assert.equal(unknown.body.code, 'request_outcome_unknown');
  assert.equal(next.calls.length, 0);
  next.service.store.close();
});

test('reusing a requestId for a different payload is refused with request_mismatch', async () => {
  const fake = fakeService();
  fake.release();
  await dispatchOrchestrationHttpAction(fake.service, 'approve', { id: 'appr-1', requestId: 'req-00000002' }, ctx());
  const mismatch = await dispatchOrchestrationHttpAction(fake.service, 'approve', { id: 'appr-2', requestId: 'req-00000002' }, ctx());
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.code, 'request_mismatch');
  assert.equal(fake.calls.length, 1);
});

test('receipts are scoped by caller and an internal failure with unknown effects is fenced', async () => {
  const fake = fakeService();
  fake.release();
  const payload = { id: 'appr-1', requestId: 'req-00000003' };
  await dispatchOrchestrationHttpAction(fake.service, 'approve', payload, ctx('pane-1'));
  await dispatchOrchestrationHttpAction(fake.service, 'approve', payload, ctx('pane-2'));
  assert.equal(fake.calls.length, 2);

  const failing = fakeService({ fail: true });
  failing.release();
  const failed = await dispatchOrchestrationHttpAction(failing.service, 'approve', payload, ctx());
  assert.equal(failed.status, 500);
  const retry = await dispatchOrchestrationHttpAction(failing.service, 'approve', payload, ctx());
  assert.equal(retry.body.code, 'request_outcome_unknown');
  assert.equal(failing.calls.length, 1);
});

test('malformed requestIds are rejected and calls without one are not deduplicated', async () => {
  const fake = fakeService();
  fake.release();
  const bad = await dispatchOrchestrationHttpAction(fake.service, 'approve', { id: 'a', requestId: 'x' }, ctx());
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'invalid_argument');
  await dispatchOrchestrationHttpAction(fake.service, 'approve', { id: 'a' }, ctx());
  await dispatchOrchestrationHttpAction(fake.service, 'approve', { id: 'a' }, ctx());
  assert.equal(fake.calls.length, 2);
});

test('payload hash ignores key order and presentation fields', () => {
  assert.equal(requestPayloadHash({ a: 1, b: { c: 2, d: 3 } }), requestPayloadHash({ b: { d: 3, c: 2 }, a: 1, full: true, receiptText: true }));
  assert.notEqual(requestPayloadHash({ a: 1 }), requestPayloadHash({ a: 2 }));
});

test('receipts expire after their ttl', async () => {
  let now = 0;
  const receipts = new RequestReceipts(() => now, 1_000, 10);
  let runs = 0;
  const key = { action: 'approve', caller: 'p', requestId: 'req-00000004' };
  await receipts.run(key, {}, async () => ++runs);
  now = 5_000;
  await receipts.run(key, {}, async () => ++runs);
  assert.equal(runs, 2);
});

test('the CLI sends a fresh requestId for idempotent writes and reuses --retry-request', () => {
  const fresh = withRequestId('orchestration', 'worker-integrate', { worker: 'a' }, {});
  assert.match(fresh.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(fresh.payload.requestId, fresh.requestId);
  const retry = withRequestId('orchestration', 'worker-integrate', { worker: 'a' }, { retryRequest: 'req-00000005' });
  assert.equal(retry.payload.requestId, 'req-00000005');
  assert.deepEqual(withRequestId('orchestration', 'worker-list', {}, {}), { payload: {}, requestId: null });
  assert.deepEqual(withRequestId('orchestration', 'worker-integrate', { worker: 'a', mode: 'check' }, {}), {
    payload: { worker: 'a', mode: 'check' },
    requestId: null,
  });
  assert.deepEqual(withRequestId('orchestration', 'role-manage', { role: 'a', action: 'read' }, {}), {
    payload: { role: 'a', action: 'read' },
    requestId: null,
  });
  assert.throws(() => withRequestId('orchestration', 'approve', {}, { retryRequest: true }), /retry-request/);
});

test('AbortSignal decoupling: dropping the first HTTP caller during a concurrent retry keeps execution alive; single-caller abort cancels immediately', async () => {
  // 1. Concurrent retry survives first caller abort.
  const observedSignals = [];
  let finishExec;
  const execGate = new Promise((resolve) => { finishExec = resolve; });
  const service = {
    store: new OrchestrationStore(),
    isAuthenticatedCallerActive: () => true,
    isStateReadOnly: () => false,
    assertStateWritable: () => {},
    waitForPendingWrites: async () => {},
    delegateTask: async (input, signal) => {
      observedSignals.push(signal);
      await execGate;
      return { status: 'started', role: input.role, task: input.task };
    },
  };

  const caller1 = new AbortController();
  const caller2 = new AbortController();
  const payload = { role: 'builder', task: 'Ship feature', requestId: 'req-concurrent-01' };

  const p1 = dispatchOrchestrationHttpAction(service, 'delegate-task', payload, {
    signal: caller1.signal,
    callerPaneId: 'pane-1',
  });
  const p2 = dispatchOrchestrationHttpAction(service, 'delegate-task', payload, {
    signal: caller2.signal,
    callerPaneId: 'pane-1',
  });

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(observedSignals.length, 1);
  assert.equal(observedSignals[0].aborted, false);

  // Caller 1's HTTP connection drops while Caller 2 is still waiting.
  caller1.abort(new Error('socket hang up'));
  const r1 = await p1;
  assert.equal(r1.status, 500);
  assert.equal(observedSignals[0].aborted, false, 'shared execution must NOT abort while retry caller2 is still waiting');

  finishExec();
  const r2 = await p2;
  assert.equal(r2.status, 200);
  assert.equal(r2.body.ok, true);
  assert.equal(r2.body.replayed, true);
  assert.equal(r2.body.result.role, 'builder');

  // 2. Single caller abort cancels underlying execution signal immediately and does not cache failure.
  let singleSignal = null;
  let singleRuns = 0;
  const singleService = {
    store: new OrchestrationStore(),
    isAuthenticatedCallerActive: () => true,
    isStateReadOnly: () => false,
    assertStateWritable: () => {},
    waitForPendingWrites: async () => {},
    delegateTask: async (_input, signal) => {
      singleRuns += 1;
      singleSignal = signal;
      if (singleRuns === 1) {
        return new Promise(resolve => {
          signal.addEventListener('abort', () => resolve({ status: 'rejected' }), { once: true });
        });
      }
      return { status: 'started', role: 'builder' };
    },
  };

  const soloCaller = new AbortController();
  const soloReq = dispatchOrchestrationHttpAction(
    singleService,
    'delegate-task',
    { role: 'builder', task: 'Cancel me', requestId: 'req-solo-cancel-01' },
    { signal: soloCaller.signal, callerPaneId: 'pane-1' },
  );
  await new Promise((r) => setTimeout(r, 15));
  soloCaller.abort(new Error('MCP cancelled'));
  const soloRes = await soloReq;
  assert.equal(soloRes.status, 500);
  assert.equal(singleSignal.aborted, true, 'single caller cancellation propagates immediately');

  const retryAfterCancel = await dispatchOrchestrationHttpAction(
    singleService,
    'delegate-task',
    { role: 'builder', task: 'Cancel me', requestId: 'req-solo-cancel-01' },
    ctx('pane-1'),
  );
  assert.equal(retryAfterCancel.status, 200);
  assert.equal(singleRuns, 2, 'aborted call was not cached');
});

test('delegate-task, role-message, and role-manage writes are idempotent while read/check/rejected calls are not cached', async () => {
  let delegates = 0;
  let messages = 0;
  let manages = 0;
  let reads = 0;
  let checks = 0;
  let rejectNextDelegate = true;

  const service = {
    store: new OrchestrationStore(),
    isAuthenticatedCallerActive: () => true,
    isStateReadOnly: () => false,
    assertStateWritable: () => {},
    waitForPendingWrites: async () => {},
    delegateTask: async (input) => {
      delegates += 1;
      if (rejectNextDelegate) return { status: 'rejected', message: 'User declined' };
      return { status: 'started', role: input.role, n: delegates };
    },
    messageWorkerByRole: async (_caller, input) => ({ sent: input.message, n: ++messages }),
    manageWorkerByRole: async (_caller, input) => {
      if (input.action === 'read') return { action: 'read', output: { text: `line-${++reads}` } };
      return { action: input.action, n: ++manages };
    },
    workerIntegrate: async (input) => ({ mode: input.mode ?? 'squash', n: ++checks }),
  };

  // Rejected delegate-task is NOT cached, whereas started delegate-task IS cached.
  const d1 = await dispatchOrchestrationHttpAction(
    service,
    'delegate-task',
    { role: 'api', task: 'Build API', requestId: 'req-delegate-01' },
    ctx(),
  );
  assert.equal(d1.body.result.status, 'rejected');
  rejectNextDelegate = false;
  const d2 = await dispatchOrchestrationHttpAction(
    service,
    'delegate-task',
    { role: 'api', task: 'Build API', requestId: 'req-delegate-01' },
    ctx(),
  );
  assert.equal(d2.body.result.status, 'started');
  assert.equal(d2.body.replayed, undefined);
  const d3 = await dispatchOrchestrationHttpAction(
    service,
    'delegate-task',
    { role: 'api', task: 'Build API', requestId: 'req-delegate-01' },
    ctx(),
  );
  assert.equal(d3.body.replayed, true);
  assert.equal(delegates, 2);

  // role-message deduplicates on requestId.
  const m1 = await dispatchOrchestrationHttpAction(
    service,
    'role-message',
    { role: 'api', message: 'Add pagination', requestId: 'req-role-msg-01' },
    ctx(),
  );
  const m2 = await dispatchOrchestrationHttpAction(
    service,
    'role-message',
    { role: 'api', message: 'Add pagination', requestId: 'req-role-msg-01' },
    ctx(),
  );
  assert.equal(m1.body.result.n, 1);
  assert.equal(m2.body.replayed, true);
  assert.equal(messages, 1);

  // role-manage deduplicates mutating actions (`stop`) but never caches `action="read"`.
  await dispatchOrchestrationHttpAction(
    service,
    'role-manage',
    { role: 'api', action: 'stop', requestId: 'req-role-mgr-01' },
    ctx(),
  );
  const mg2 = await dispatchOrchestrationHttpAction(
    service,
    'role-manage',
    { role: 'api', action: 'stop', requestId: 'req-role-mgr-01' },
    ctx(),
  );
  assert.equal(mg2.body.replayed, true);
  assert.equal(manages, 1);

  const rd1 = await dispatchOrchestrationHttpAction(
    service,
    'role-manage',
    { role: 'api', action: 'read', requestId: 'req-role-read-01' },
    ctx(),
  );
  const rd2 = await dispatchOrchestrationHttpAction(
    service,
    'role-manage',
    { role: 'api', action: 'read', requestId: 'req-role-read-01' },
    ctx(),
  );
  assert.equal(rd1.body.result.output.text, 'line-1');
  assert.equal(rd2.body.result.output.text, 'line-2');

  // worker-integrate with mode="check" is never cached.
  await dispatchOrchestrationHttpAction(
    service,
    'worker-integrate',
    { worker: 'api', mode: 'check', requestId: 'req-int-check-01' },
    ctx(),
  );
  await dispatchOrchestrationHttpAction(
    service,
    'worker-integrate',
    { worker: 'api', mode: 'check', requestId: 'req-int-check-01' },
    ctx(),
  );
  assert.equal(checks, 2);
});

test('aha-mcp-server attaches requestId on mutating orchestration tools and omits it on read/check calls', async () => {
  const http = await import('node:http');
  const { PassThrough } = await import('node:stream');
  const { createInterface } = await import('node:readline');
  const { runMcpServer } = require('../electron/orchestration/aha-mcp-server.cjs');

  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      received.push({ url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (body.requestId === 'explicit-req-0001') {
        res.end(JSON.stringify({ ok: true, replayed: true, result: { status: 'completed' }, receiptText: 'Previously completed' }));
      } else {
        res.end(JSON.stringify({ ok: true, result: { status: 'started', action: body.action || 'ok', output: { text: 'hi' } } }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const savedUrl = process.env.AHA_ORCHESTRATION_URL;
  const savedTerm = process.env.AHA_TERMINAL_ID;
  process.env.AHA_ORCHESTRATION_URL = `http://127.0.0.1:${port}/orchestration`;
  process.env.AHA_TERMINAL_ID = 'pane-mcp-test';

  const mcpIn = new PassThrough();
  const mcpOut = new PassThrough();
  const replies = new Map();
  createInterface({ input: mcpOut }).on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined) replies.set(msg.id, msg);
  });
  const done = runMcpServer({ input: mcpIn, output: mcpOut });

  const callTool = async (id, name, args) => {
    mcpIn.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    while (!replies.has(id)) await new Promise((r) => setTimeout(r, 10));
  };

  try {
    await callTool(1, 'delegate_task', { role: 'builder', task: 'Write tests' });
    await callTool(2, 'message_worker', { role: 'builder', message: 'Check edge case', requestId: 'explicit-req-0001' });
    await callTool(3, 'manage_worker', { role: 'builder', action: 'stop' });
    await callTool(4, 'manage_worker', { role: 'builder', action: 'read' });
    await callTool(5, 'integrate_worker', { role: 'builder', mode: 'check' });
    await callTool(6, 'integrate_worker', { role: 'builder', mode: 'squash' });

    assert.match(received[0].body.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(received[1].body.requestId, 'explicit-req-0001');
    assert.equal(replies.get(2).result.content[0].text, 'Previously completed');
    assert.match(received[2].body.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(received[3].body.requestId, undefined);
    assert.equal(received[4].body.requestId, undefined);
    assert.match(received[5].body.requestId, /^[0-9a-f-]{36}$/);
  } finally {
    mcpIn.end();
    await done;
    await new Promise((resolve) => server.close(resolve));
    if (savedUrl === undefined) delete process.env.AHA_ORCHESTRATION_URL;
    else process.env.AHA_ORCHESTRATION_URL = savedUrl;
    if (savedTerm === undefined) delete process.env.AHA_TERMINAL_ID;
    else process.env.AHA_TERMINAL_ID = savedTerm;
  }
});
