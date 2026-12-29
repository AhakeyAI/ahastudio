import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import electron from 'electron';

import { ClaudeSessionDriver } from '../dist-electron/agent-drivers/claude/claude-session-driver.js';
import { registerAgentSessionsIpc } from '../dist-electron/ipc/agent-sessions.js';
import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { makeRuntime, tmpDir } from './helpers/workstream-harness.mjs';

const cwd = process.cwd();

async function until(read, timeout = 4_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Expected condition was not met in time');
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 0; // avoids OS killProcessTree calls on fake processes
  child.exit = (code = 0) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.stdout.end();
    setImmediate(() => child.emit('close', code, null));
  };
  child.stdin.on('finish', () => child.exit(0));
  child.stdin.on('close', () => child.exit(0));
  child.kill = () => {
    child.exit(0);
    return true;
  };
  return child;
}

/** Controlled fake AgentSessionDriver for deterministic optimistic launch tests. */
function makeControlledDriver(events, opts = {}) {
  let openResolve;
  let openReject;
  const openGate = new Promise((resolve, reject) => {
    openResolve = resolve;
    openReject = reject;
  });
  openGate.catch(() => {});
  let alive = true;
  let busy = false;
  let closing = false;
  let exited = false;
  let sessionId = null;
  let exitResolve;
  const exitConfirmed = new Promise((resolve) => { exitResolve = resolve; });
  const openInputs = [];
  const turns = [];
  let closedCount = 0;

  const driver = {
    provider: opts.provider ?? 'codex',
    capabilities: { resume: true, steer: false, policies: ['read-only', 'workspace-write', 'full-auto'] },
    get alive() { return alive; },
    get busy() { return busy; },
    get closing() { return closing; },
    get processExited() { return exited; },
    exitConfirmed,
    get sessionId() { return sessionId; },
    latestTurnKey: null,
    async open(input) {
      openInputs.push(input);
      const id = await openGate;
      sessionId = id;
      return id;
    },
    async startTurn(input) {
      if (!alive || busy) return { status: 'not_accepted', reason: 'not ready' };
      busy = true;
      turns.push(input);
      events.onTurnStarted(input.turnKey);
      queueMicrotask(() => {
        if (!alive) return;
        busy = false;
        events.onTurnCompleted(input.turnKey, {
          turnId: `turn-${turns.length}`,
          stopReason: 'completed',
          finalText: `reply:${input.prompt}`,
          diff: null,
          usage: null,
          error: null,
        });
      });
      return { status: 'accepted' };
    },
    async interrupt() { return false; },
    async waitForIdle() { return !busy; },
    read() { return null; },
    redactText(text) { return text; },
    async close() {
      closedCount += 1;
      closing = true;
      alive = false;
      exited = true;
      exitResolve();
      openReject(new Error('driver closed'));
    },
  };

  return {
    driver,
    openInputs,
    turns,
    closedCount: () => closedCount,
    finishOpen: (id = 'thread-1') => openResolve(id),
    failOpen: (message = 'handshake failed') => openReject(new Error(message)),
  };
}

test('createOptimistic flushes journal first, returns starting immediately, passes deferOptionalMcp, and transitions to idle', async (t) => {
  let flushes = 0;
  let flushGateResolve;
  const flushGate = new Promise((resolve) => { flushGateResolve = resolve; });
  const recordedRows = [];
  const journal = {
    failure: null,
    subscribe: () => () => {},
    session: (row) => { recordedRows.push(row); },
    sink: () => ({
      beginTurn: () => {},
      completeTurn: () => {},
      upsertItem: () => {},
      removeItem: () => {},
      meta: () => {},
    }),
    claim: () => {},
    flush: async () => {
      flushes += 1;
      await flushGate;
    },
  };

  const spawned = [];
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events) => {
      const ctrl = makeControlledDriver(events);
      spawned.push(ctrl);
      return ctrl.driver;
    },
    history: {
      journal,
      port: { historyPage: async () => ({ turns: [], more: false }), historyText: async () => null },
      sessions: [],
    },
  });
  t.after(() => manager.dispose());

  let created = null;
  const pendingCreate = manager.createOptimistic({ cwd, policy: 'workspace-write' }).then((info) => {
    created = info;
    return info;
  });

  await delay(20);
  assert.equal(created, null, 'createOptimistic must wait for journal.flush() before returning');
  assert.equal(flushes, 1);
  assert.equal(spawned.length, 0, 'driver must not launch before durable flush succeeds');

  flushGateResolve();
  const info = await pendingCreate;
  assert.equal(info.status, 'starting');
  assert.equal(recordedRows.length >= 1, true);
  await until(() => spawned.length === 1 && spawned[0].openInputs.length === 1);
  assert.equal(spawned[0].openInputs[0].deferOptionalMcp, true);
  assert.equal(manager.sessionInfo(info.id)?.status, 'starting');

  spawned[0].finishOpen('thread-opt-1');
  await until(() => manager.sessionInfo(info.id)?.status === 'idle');
  assert.equal(manager.sessionInfo(info.id)?.providerSessionId, 'thread-opt-1');
});

test('messages enqueued while starting automatically drain once connect reaches idle', async (t) => {
  const spawned = [];
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events) => {
      const ctrl = makeControlledDriver(events);
      spawned.push(ctrl);
      return ctrl.driver;
    },
  });
  t.after(() => manager.dispose());

  const info = await manager.createOptimistic({ cwd, policy: 'workspace-write' });
  assert.equal(info.status, 'starting');

  const queued = await manager.enqueue(info.id, { text: 'hello while starting' });
  assert.deepEqual(queued, { ok: true, queued: true });
  assert.equal(manager.sessionInfo(info.id)?.queued.length, 1);

  spawned[0].finishOpen('thread-drain-1');
  await until(() => spawned[0].turns.length === 1 && manager.sessionInfo(info.id)?.status === 'idle');
  assert.equal(spawned[0].turns[0].prompt, 'hello while starting');
  assert.equal(manager.sessionInfo(info.id)?.queued.length, 0);
  assert.equal(manager.sessionInfo(info.id)?.queuePaused, false);
});

test('failed optimistic connect pauses queued messages without losing them, and retry/send reconnects cleanly', async (t) => {
  const spawned = [];
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events) => {
      const ctrl = makeControlledDriver(events);
      spawned.push(ctrl);
      return ctrl.driver;
    },
  });
  t.after(() => manager.dispose());

  // Case 1: fail with a queued message -> queuePaused=true, retry fails -> still preserved, retry succeeds -> delivered.
  const info = await manager.createOptimistic({ cwd, policy: 'workspace-write' });
  await manager.enqueue(info.id, { text: 'important prompt' });
  await until(() => spawned.length === 1);

  spawned[0].failOpen('network down');
  await until(() => manager.sessionInfo(info.id)?.status === 'failed');
  let snap = manager.sessionInfo(info.id);
  assert.equal(snap.queuePaused, true);
  assert.equal(snap.queued.length, 1);
  assert.equal(snap.queued[0].text, 'important prompt');
  assert.match(snap.error, /network down/);

  // First retry also fails: queued message must be restored, never dropped.
  assert.equal(manager.resumeQueue(info.id), true);
  await until(() => spawned.length === 2);
  spawned[1].failOpen('still down');
  await until(() => manager.sessionInfo(info.id)?.status === 'failed' && manager.sessionInfo(info.id)?.queuePaused === true);
  assert.equal(manager.sessionInfo(info.id)?.queued.length, 1);
  assert.equal(manager.sessionInfo(info.id)?.queued[0].text, 'important prompt');

  // Second retry succeeds: queued message is delivered.
  assert.equal(manager.resumeQueue(info.id), true);
  await until(() => spawned.length === 3);
  spawned[2].finishOpen('thread-recovered');
  await until(() => spawned[2].turns.length === 1 && manager.sessionInfo(info.id)?.status === 'idle');
  assert.equal(spawned[2].turns[0].prompt, 'important prompt');
  assert.equal(manager.sessionInfo(info.id)?.queued.length, 0);

  // Case 2: empty failed session can recover via resumeQueue() (UI "重试启动") or direct send().
  const emptyFail = await manager.createOptimistic({ cwd, policy: 'workspace-write' });
  await until(() => spawned.length === 4);
  spawned[3].failOpen('cli crashed');
  await until(() => manager.sessionInfo(emptyFail.id)?.status === 'failed');

  assert.equal(manager.resumeQueue(emptyFail.id), true);
  await until(() => spawned.length === 5 && manager.sessionInfo(emptyFail.id)?.status === 'starting');
  spawned[4].finishOpen('thread-empty-recovered');
  await until(() => manager.sessionInfo(emptyFail.id)?.status === 'idle');
  assert.equal(manager.sessionInfo(emptyFail.id)?.providerSessionId, 'thread-empty-recovered');

  // Case 3: direct send() on a failed-before-start session reconnects and sends.
  const sendFail = await manager.createOptimistic({ cwd, policy: 'workspace-write' });
  await until(() => spawned.length === 6);
  spawned[5].failOpen('cold start error');
  await until(() => manager.sessionInfo(sendFail.id)?.status === 'failed');

  const sendPromise = manager.send(sendFail.id, { text: 'send triggers reconnect' });
  await until(() => spawned.length === 7);
  spawned[6].finishOpen('thread-send-recovered');
  const delivery = await sendPromise;
  assert.equal(delivery.status, 'accepted');
  await until(() => spawned[6].turns.length === 1 && manager.sessionInfo(sendFail.id)?.status === 'idle');
  assert.equal(spawned[6].turns[0].prompt, 'send triggers reconnect');
});

test('closing a session during starting cleanly stops the driver and ignores late open settlement', async (t) => {
  const spawned = [];
  const changes = [];
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events) => {
      const ctrl = makeControlledDriver(events);
      spawned.push(ctrl);
      return ctrl.driver;
    },
  });
  manager.onSessionChange((change) => changes.push(change));
  t.after(() => manager.dispose());

  const info = await manager.createOptimistic({ cwd, policy: 'workspace-write' });
  await until(() => spawned.length === 1 && spawned[0].openInputs.length === 1);

  await manager.close(info.id);
  assert.equal(manager.sessionInfo(info.id), undefined);
  assert.ok(spawned[0].closedCount() >= 1);

  const changesAfterClose = changes.length;
  await delay(30);
  assert.equal(changes.length, changesAfterClose, 'late rejection after close must not emit stale session updates');
  assert.deepEqual(manager.list(), []);
});

test('CodexAppServerPilot deferOptionalMcp skips open() wait, bounds Turn 1 to <=500ms, and keeps requiredMcpTool blocking', async (t) => {
  const wireCodex = (child, { mcpMode = 'slow-ready', mcpDelayMs = 80 } = {}) => {
    const methods = [];
    let mcpPolls = 0;
    const send = (obj) => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
    createInterface({ input: child.stdin }).on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (!msg.method) return;
      methods.push(msg.method);
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { userAgent: 'mock' } });
      } else if (msg.method === 'thread/start') {
        send({
          id: msg.id,
          result: {
            thread: { id: 'codex-thread-1' },
            sandbox: { type: 'workspaceWrite' },
            approvalPolicy: 'on-request',
            model: 'gpt-5',
          },
        });
      } else if (msg.method === 'mcpServerStatus/list') {
        mcpPolls += 1;
        if (mcpMode === 'never') {
          setTimeout(() => {
            if (!child.stdout.writableEnded) send({ id: msg.id, result: { data: [{ name: 'aha', tools: {} }] } });
          }, mcpDelayMs);
        } else if (mcpMode === 'slow-ready') {
          setTimeout(() => {
            if (!child.stdout.writableEnded) {
              send({ id: msg.id, result: { data: [{ name: 'aha', tools: { MemoryRead: { name: 'MemoryRead' } } }] } });
            }
          }, mcpDelayMs);
        } else if (mcpMode === 'missing-required') {
          send({ id: msg.id, result: { data: [{ name: 'aha', tools: {} }] } });
        }
      } else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 'turn-1' } } });
        send({ method: 'turn/completed', params: { threadId: 'codex-thread-1', turn: { id: 'turn-1', status: 'completed', items: [] } } });
      }
    });
    return { methods, getMcpPolls: () => mcpPolls };
  };

  // 1) Deferred optional MCP: open() returns fast without waiting for slow MCP; background warmup flips optionalMcpReady=true.
  const child1 = fakeChild();
  wireCodex(child1, { mcpMode: 'slow-ready', mcpDelayMs: 220 });
  const pilot1 = new CodexAppServerPilot(child1, {
    onTurnStarted: () => {}, onTurnCompleted: () => {}, onRequest: async () => ({ decision: 'decline' }), onExit: () => {},
  }, 5_000, [], null, false, 'MemoryRead');
  t.after(() => pilot1.close(true));

  const t0 = Date.now();
  const threadId = await pilot1.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'direct', deferOptionalMcp: true });
  const openMs = Date.now() - t0;
  assert.equal(threadId, 'codex-thread-1');
  assert.ok(openMs < 180, `open() should not block on 220ms optional MCP warmup (took ${openMs}ms)`);
  await until(() => pilot1.optionalMcpReady === true);

  // 2) Turn 1 bounded wait (<=500ms) when optional MCP never finishes within 4s budget, AND background polling aborts once Turn 1 starts.
  const child2 = fakeChild();
  const stats2 = wireCodex(child2, { mcpMode: 'never', mcpDelayMs: 60 });
  const pilot2 = new CodexAppServerPilot(child2, {
    onTurnStarted: () => {}, onTurnCompleted: () => {}, onRequest: async () => ({ decision: 'decline' }), onExit: () => {},
  }, 5_000, [], null, false, 'MemoryRead');
  t.after(() => pilot2.close(true));

  await pilot2.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'direct', deferOptionalMcp: true });
  const turnStart = Date.now();
  const delivery = await pilot2.startTurn({ turnKey: 'k1', prompt: 'hi' });
  const turnMs = Date.now() - turnStart;
  assert.equal(delivery.status, 'accepted');
  assert.ok(turnMs >= 430 && turnMs < 1_200, `Turn 1 should converge within ~500ms bound (took ${turnMs}ms)`);
  const pollsAtTurnStart = stats2.getMcpPolls();
  await delay(650);
  assert.equal(stats2.getMcpPolls(), pollsAtTurnStart, 'M-3: deferred optional MCP polling must stop once Turn 1 begins');

  // 3) requiredMcpTool MUST still strictly block and reject even when deferOptionalMcp: true.
  const child3 = fakeChild();
  wireCodex(child3, { mcpMode: 'missing-required' });
  const pilot3 = new CodexAppServerPilot(child3, {
    onTurnStarted: () => {}, onTurnCompleted: () => {}, onRequest: async () => ({ decision: 'decline' }), onExit: () => {},
  }, 5_000, [], 'CreateTask', false, null);
  t.after(() => pilot3.close(true));

  await assert.rejects(
    pilot3.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'direct', deferOptionalMcp: true }),
    /CreateTask/,
  );
});

test('ClaudeSessionDriver deferOptionalMcp skips open() wait, bounds Turn 1 to <=500ms, aborts poll on Turn 1, and keeps requiredTool blocking', async (t) => {
  const wireClaude = (child, { mcpMode = 'slow-ready', mcpDelayMs = 220 } = {}) => {
    let mcpPolls = 0;
    const send = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);
    createInterface({ input: child.stdin }).on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.type === 'control_request') {
        const sub = msg.request?.subtype;
        if (sub === 'initialize') {
          send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { capabilities: {}, models: [{ value: 'claude-sonnet', displayName: 'Sonnet', isDefault: true }] } } });
        } else if (sub === 'get_settings' || sub === 'set_permission_mode') {
          send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
        } else if (sub === 'mcp_status') {
          mcpPolls += 1;
          if (mcpMode === 'slow-ready') {
            setTimeout(() => {
              if (!child.stdout.writableEnded) {
                send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mcpServers: [{ name: 'aha', status: 'connected', tools: ['MemoryRead'] }] } } });
              }
            }, mcpDelayMs);
          } else if (mcpMode === 'never') {
            setTimeout(() => {
              if (!child.stdout.writableEnded) {
                send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mcpServers: [{ name: 'aha', status: 'connecting', tools: [] }] } } });
              }
            }, mcpDelayMs);
          } else if (mcpMode === 'missing-required') {
            send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mcpServers: [{ name: 'aha', status: 'failed', tools: [] }] } } });
          }
        }
      } else if (msg.type === 'user') {
        send({ type: 'result', subtype: 'success', result: 'ok', is_error: false });
      }
    });
    return { getMcpPolls: () => mcpPolls };
  };

  // 1) Deferred optional MCP: open() does not wait; background warmup sets optionalMcpReady=true.
  const child1 = fakeChild();
  wireClaude(child1, { mcpMode: 'slow-ready', mcpDelayMs: 220 });
  const driver1 = new ClaudeSessionDriver(child1, {
    onTurnStarted: () => {}, onTurnCompleted: () => {}, onRequest: async () => ({ decision: 'decline' }), onExit: () => {},
  }, {
    sessionId: 'claude-defer-1', policy: 'workspace-write', executionScope: 'direct',
    scanDiskSkills: () => [],
    ahaMcp: { role: 'coordinator', requiredTool: null, warmTool: 'MemoryRead', approvedTools: ['MemoryRead'] },
  });
  t.after(() => driver1.close(true));

  const t0 = Date.now();
  await driver1.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'direct', deferOptionalMcp: true });
  const openMs = Date.now() - t0;
  assert.ok(openMs < 180, `Claude open() should not block on 220ms optional MCP warmup (took ${openMs}ms)`);
  await until(() => driver1.optionalMcpReady === true);

  // 2) Turn 1 bounded wait (<=500ms) when optional MCP stays connecting, AND background polling aborts once Turn 1 starts.
  const child2 = fakeChild();
  const stats2 = wireClaude(child2, { mcpMode: 'never', mcpDelayMs: 60 });
  const driver2 = new ClaudeSessionDriver(child2, {
    onTurnStarted: () => {}, onTurnCompleted: () => {}, onRequest: async () => ({ decision: 'decline' }), onExit: () => {},
  }, {
    sessionId: 'claude-defer-2', policy: 'workspace-write', executionScope: 'direct',
    scanDiskSkills: () => [],
    ahaMcp: { role: 'coordinator', requiredTool: null, warmTool: 'MemoryRead', approvedTools: ['MemoryRead'] },
  });
  t.after(() => driver2.close(true));

  await driver2.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'direct', deferOptionalMcp: true });
  const turnStart = Date.now();
  const delivery = await driver2.startTurn({ turnKey: 'c1', prompt: 'hello' });
  const turnMs = Date.now() - turnStart;
  assert.equal(delivery.status, 'accepted');
  assert.ok(turnMs >= 430 && turnMs < 1_200, `Claude Turn 1 should converge within ~500ms bound (took ${turnMs}ms)`);
  const pollsAtTurnStart = stats2.getMcpPolls();
  await delay(650);
  assert.equal(stats2.getMcpPolls(), pollsAtTurnStart, 'M-3: Claude deferred optional MCP polling must stop once Turn 1 begins');

  // 3) requiredTool MUST still strictly block and reject even when deferOptionalMcp: true.
  const child3 = fakeChild();
  wireClaude(child3, { mcpMode: 'missing-required' });
  const driver3 = new ClaudeSessionDriver(child3, {
    onTurnStarted: () => {}, onTurnCompleted: () => {}, onRequest: async () => ({ decision: 'decline' }), onExit: () => {},
  }, {
    sessionId: 'claude-req-3', policy: 'workspace-write', executionScope: 'direct',
    scanDiskSkills: () => [],
    ahaMcp: { role: 'coordinator', requiredTool: 'CreateTask', approvedTools: ['CreateTask'] },
  });
  t.after(() => driver3.close(true));

  await assert.rejects(
    driver3.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'direct', deferOptionalMcp: true }),
    /CreateTask/,
  );
});

test('agent-sessions:create uses createOptimistic and checks only the requested provider', async (t) => {
  const handlers = new Map();
  const original = electron.ipcMain.handle;
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  t.after(() => { electron.ipcMain.handle = original; });

  const win = { isDestroyed: () => false, webContents: { id: 11, isDestroyed: () => false, send: () => {} } };
  const ctx = { liveWindow: () => win, getCurrentCwd: () => cwd };
  const invoke = (ch, payload) => handlers.get(ch)({ sender: { id: 11 } }, payload);

  const spawned = [];
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, events) => {
      const ctrl = makeControlledDriver(events);
      spawned.push(ctrl);
      return ctrl.driver;
    },
  });
  t.after(() => manager.dispose());

  let listCalls = 0;
  const checkedProviders = [];
  const ipc = registerAgentSessionsIpc(ctx, manager, {
    drivers: {
      list: () => {
        listCalls += 1;
        return [];
      },
      has: (id) => id === 'codex',
    },
    isDriverInstalled: (provider) => {
      checkedProviders.push(provider);
      return provider === 'codex';
    },
  });
  t.after(() => ipc.dispose());

  const missing = await invoke('agent-sessions:create', { cwd, provider: 'claude', policy: 'workspace-write' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /没有安装/);
  assert.equal(listCalls, 0, 'create must not scan all 6 drivers via drivers.list()');
  assert.deepEqual(checkedProviders, ['claude']);

  const ok = await invoke('agent-sessions:create', { cwd, provider: 'codex', policy: 'workspace-write' });
  assert.equal(ok.ok, true);
  assert.equal(ok.session.status, 'starting');
  assert.equal(listCalls, 0);
  assert.deepEqual(checkedProviders, ['claude', 'codex']);

  await until(() => spawned.length === 1);
  spawned[0].finishOpen('ipc-thread-1');
  await until(() => manager.sessionInfo(ok.session.id)?.status === 'idle');
});

test('workstream:create resolves multiple repositories in parallel while preserving order and first-error semantics', async (t) => {
  const handlers = new Map();
  const original = electron.ipcMain.handle;
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  t.after(() => { electron.ipcMain.handle = original; });

  const root = tmpDir(t);
  const repoA = mkdtempSync(join(tmpdir(), 'aha-ws-repo-a-'));
  const repoB = mkdtempSync(join(tmpdir(), 'aha-ws-repo-b-'));
  const repoC = mkdtempSync(join(tmpdir(), 'aha-ws-repo-c-'));
  t.after(() => {
    rmSync(repoA, { recursive: true, force: true });
    rmSync(repoB, { recursive: true, force: true });
    rmSync(repoC, { recursive: true, force: true });
  });

  const rt = await makeRuntime(t, { root, repo: repoA });
  const win = { isDestroyed: () => false, webContents: { id: 19, isDestroyed: () => false, send: () => {} } };
  const ctx = { liveWindow: () => win, getCurrentCwd: () => root };
  const invoke = (ch, payload) => handlers.get(ch)({ sender: { id: 19 } }, payload);

  const delays = new Map([[repoA, 140], [repoB, 140], [repoC, 140]]);
  const failPaths = new Set();
  const ipc = registerWorkstreamIpc(ctx, {
    service: rt.service,
    orchestratorSessionId: () => null,
    ensureOrchestratorSession: async () => 'agent-session-00000000-0000-0000-0000-000000000001',
    sendToOrchestrator: async () => ({ accepted: true }),
    resolveRepo: async (path) => {
      await delay(delays.get(path) ?? 10);
      if (failPaths.has(path)) return null;
      const suffix = path === repoA ? 'a' : path === repoB ? 'b' : 'c';
      return { rootPath: path, defaultBranch: `branch-${suffix}` };
    },
  });
  t.after(() => ipc.dispose());

  const start = Date.now();
  const res = await invoke('workstream:create', {
    title: 'Parallel Repos',
    goal: 'test parallel resolveRepo',
    repoPaths: [repoA, repoB, repoC],
  });
  const elapsed = Date.now() - start;
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.workstream.repos.map((r) => [r.rootPath, r.defaultBranch]),
    [[repoA, 'branch-a'], [repoB, 'branch-b'], [repoC, 'branch-c']],
  );
  // Sequential would take >= 420ms; parallel should finish well below 350ms.
  assert.ok(elapsed < 350, `Expected parallel resolveRepo (<350ms), took ${elapsed}ms`);

  // Error order preservation: repoA fails slower (120ms) than repoB (20ms), error must still report repoA first.
  delays.set(repoA, 120);
  delays.set(repoB, 20);
  failPaths.add(repoA);
  failPaths.add(repoB);
  const failedRes = await invoke('workstream:create', { title: 'Fail Order', goal: '', repoPaths: [repoA, repoB] });
  assert.equal(failedRes.ok, false);
  assert.ok(failedRes.error.includes(repoA), `Expected error to report first failing repo ${repoA}, got: ${failedRes.error}`);
});

test('H-3: Workstream Orchestrator failedBeforeStart recovers via prepareWake and wakeSession with fresh connect', async (t) => {
  const spawned = [];
  const manager = new AgentSessionManager({
    workstreamInstructions: (_id, wsId) => `[orchestrator ${wsId}]`,
    launch: (_id, _cwd, events) => {
      const ctrl = makeControlledDriver(events);
      spawned.push(ctrl);
      return ctrl.driver;
    },
  });
  t.after(() => manager.dispose());

  const orch = await manager.createOptimistic({
    cwd,
    policy: 'workspace-write',
    workstreamId: 'ws_orch01',
    sessionRole: 'orchestrator',
  });
  assert.equal(orch.status, 'starting');
  await until(() => spawned.length === 1);

  // While still starting, prepareWake must not spawn a duplicate process.
  const whileStarting = await manager.prepareWake(orch.id);
  assert.equal(whileStarting.ready, false);
  assert.equal(spawned.length, 1);

  // Initial startup fails -> status='failed', providerSessionId=null (failedBeforeStart).
  spawned[0].failOpen('initial connect timeout');
  await until(() => manager.sessionInfo(orch.id)?.status === 'failed');
  assert.equal(manager.sessionInfo(orch.id)?.providerSessionId, null);

  // Case 1: prepareWake reconnects fresh (no resumeSessionId) and fails again -> returns ready:false cleanly.
  const prepFail = manager.prepareWake(orch.id);
  await until(() => spawned.length === 2);
  assert.equal(spawned[1].openInputs[0].resumeSessionId, undefined, 'failedBeforeStart must connect fresh, not resume');
  spawned[1].failOpen('still unavailable');
  const prepFailRes = await prepFail;
  assert.equal(prepFailRes.ready, false);
  assert.match(prepFailRes.reason, /still unavailable/);

  // Case 2: prepareWake reconnects fresh and succeeds -> ready:true, then wakeSession delivers system turn.
  const prepOk = manager.prepareWake(orch.id);
  await until(() => spawned.length === 3);
  assert.equal(spawned[2].openInputs[0].resumeSessionId, undefined);
  spawned[2].finishOpen('orch-thread-recovered');
  const prepOkRes = await prepOk;
  assert.deepEqual(prepOkRes, { ready: true });
  assert.equal(manager.sessionInfo(orch.id)?.status, 'idle');

  const wakeDelivery = await manager.wakeSession(orch.id, '[wake] task done');
  assert.equal(wakeDelivery.status, 'accepted');
  await until(() => spawned[2].turns.length === 1 && manager.sessionInfo(orch.id)?.status === 'idle');
  assert.equal(spawned[2].turns[0].prompt, '[wake] task done');

  // Case 3: direct wakeSession on a failedBeforeStart Orchestrator (without separate prepareWake) also reconnects fresh.
  const orch2 = await manager.createOptimistic({
    cwd,
    policy: 'workspace-write',
    workstreamId: 'ws_orch02',
    sessionRole: 'orchestrator',
  });
  await until(() => spawned.length === 4);
  spawned[3].failOpen('cold error');
  await until(() => manager.sessionInfo(orch2.id)?.status === 'failed');

  const directWake = manager.wakeSession(orch2.id, '[wake] objective update');
  await until(() => spawned.length === 5);
  assert.equal(spawned[4].openInputs[0].resumeSessionId, undefined);
  spawned[4].finishOpen('orch2-thread-1');
  const directWakeRes = await directWake;
  assert.equal(directWakeRes.status, 'accepted');
  await until(() => spawned[4].turns.length === 1 && manager.sessionInfo(orch2.id)?.status === 'idle');
  assert.equal(spawned[4].turns[0].prompt, '[wake] objective update');
});

test('H-4 & L-3: AgentSessionView hides switcher when queued messages exist and keeps starting shimmer reachable', () => {
  const src = readFileSync(new URL('../src/components/AgentSessionView.tsx', import.meta.url), 'utf8');
  assert.match(src, /const hasQueued = Boolean\(info\?\.queued\?\.length\);/);
  assert.match(src, /const startingChat =[\s\S]*?!hasQueued/);
  assert.match(src, /timeline\?\.turns\.length \|\| hasQueued \|\| hidden/);
  assert.match(src, /stillEmpty[\s\S]*?!session\.queued\?\.length/);
  assert.match(src, /: info && canEdit && !starting/);
});
