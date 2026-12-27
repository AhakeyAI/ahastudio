import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentAdmission } from '../dist-electron/agent-runtime/admission.js';
import { WorkspaceWriteMutex, writeScopeKey } from '../dist-electron/agent-runtime/workspace-write-mutex.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { WriterFence } from '../dist-electron/agent-runtime/writer-fence.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('same folder writers serialize, readers and other folders run, OS exit fence controls release', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-p0b-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = join(root, 'a'), b = join(root, 'b'); mkdirSync(a); mkdirSync(b);
  const mutex = new WorkspaceWriteMutex();
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 0, maxRunningPerCli: 0 }), writeMutex: mutex });
  t.after(() => admission.close());
  const pumped = [];
  const running = new Set();
  const request = (id, path, priority = 2) => ({ id, cliId: 'codex', priority, ...(path ? { writeScopeKey: writeScopeKey(path) } : {}),
    eligible: () => true, running: () => running.has(id), pump: () => pumped.push(id) });
  assert.equal(admission.admit(request('writer-a', a)), true); running.add('writer-a');
  assert.equal(admission.admit(request('writer-b', a)), false);
  assert.equal(admission.waitReason('writer-b'), 'write-lock');
  assert.equal(admission.admit(request('reader', null)), true);
  assert.equal(admission.admit(request('other-folder', b)), true);
  assert.equal(mutex.holderOf(writeScopeKey(a)).holderId, 'writer-a');
  // A lost transport or a timed-out close does not release the lease. The caller releases only
  // after its WriterFence confirms OS exit and the post-turn snapshot finishes.
  running.delete('writer-a'); admission.poke(); await tick();
  assert.equal(mutex.holderOf(writeScopeKey(a)).holderId, 'writer-a');
  assert.equal(admission.admit(request('writer-b', a)), false);
  admission.releaseWrite('writer-a'); await tick();
  assert.ok(pumped.includes('writer-b'));
  assert.equal(admission.admit(request('writer-b', a)), true);
  assert.equal(mutex.holderOf(writeScopeKey(a)).holderId, 'writer-b');
  admission.releaseWrite('writer-b'); admission.releaseWrite('writer-b');
  assert.equal(mutex.holderOf(writeScopeKey(a)), null);
});

test('priority waiters are notified before later arrivals and release is idempotent', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-p0b-order-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const key = writeScopeKey(root), mutex = new WorkspaceWriteMutex(), order = [];
  const holder = mutex.tryAcquire(key, 'first', '@first', () => {});
  mutex.tryAcquire(key, 'low', '@low', () => order.push('low'), 3);
  mutex.tryAcquire(key, 'urgent', '@urgent', () => order.push('urgent'), 0);
  holder.release(); holder.release();
  assert.equal(mutex.tryAcquire(key, 'late', '@late', () => {}, 4), null);
  await tick();
  assert.deepEqual(order, ['urgent']);
  const next = mutex.tryAcquire(key, 'urgent', '@urgent', () => {}, 0);
  next.release();
  await tick();
  assert.deepEqual(order, ['urgent', 'low']);
});

test('a direct writable conversation shares the same directory lease with background agents', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-p0b-direct-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const key = writeScopeKey(root), mutex = new WorkspaceWriteMutex();
  let events, started;
  let exit;
  const driver = { exitConfirmed:new Promise(resolve=>exit=resolve),provider: 'codex', alive: true, busy: false, sessionId: 'direct-test',
    async open() { return this.sessionId; },
    async startTurn(input) { started = input; this.busy = true; return { status: 'accepted' }; },
    async close() { this.alive = false; this.busy = false; },
    read() { return null; }, redactText: text => text,
  };
  const manager = new AgentSessionManager({ swarmLobby: () => true, swarmLobbyInstructions: () => 'lobby', launch: (_id, _cwd, handlers) => { events = handlers; return driver; },
    beginDirectFolderTurn: async ({ sessionId, cwd, readOnly }) => {
      if (readOnly) return null;
      const lease = mutex.tryAcquire(writeScopeKey(cwd), sessionId, '@direct', () => {});
      if (!lease) throw new Error('目录正在写入');
      return { finish: async () => lease.release() };
    },
  });
  t.after(() => manager.dispose());
  const session = await manager.create({ cwd: root, policy: 'workspace-write' });
  assert.equal((await manager.send(session.id, { text: 'edit' })).status, 'accepted');
  assert.equal(mutex.holderOf(key).holderId, session.id);
  assert.equal(mutex.tryAcquire(key, 'background', '@background', () => {}), null);
  events.onTurnCompleted(started.turnKey, { turnId: started.turnKey, stopReason: 'completed', finalText: '', diff: null, usage: null, error: null });
  await tick();
  assert.equal(mutex.holderOf(key).holderId,session.id);
  exit();
  await tick();
  assert.equal(mutex.holderOf(key), null);
  assert.ok(mutex.tryAcquire(key, 'background', '@background', () => {}));
  mutex.forceReleaseByHolder('background');
});

test('a timed-out stop retains the directory lease until the OS exit is confirmed', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-p0b-exit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const key = writeScopeKey(root), mutex = new WorkspaceWriteMutex();
  const lease = mutex.tryAcquire(key, 'agent-a', '@a', () => {});
  let confirmExit;
  const driver = { processExited: false, exitConfirmed: new Promise(resolve => { confirmExit = resolve; }), async close() {} };
  const fence = new WriterFence({ exitConfirmMs: 10, unconfirmedError: () => new Error('stop_unconfirmed'),
    onExited: id => mutex.forceReleaseByHolder(id) });
  fence.register('agent-a', { driver, stopping: false });
  await assert.rejects(fence.stop('agent-a'), /stop_unconfirmed/);
  assert.equal(mutex.holderOf(key).holderId, 'agent-a');
  assert.equal(mutex.tryAcquire(key, 'agent-b', '@b', () => {}), null);
  driver.processExited = true;
  confirmExit();
  await tick(); await tick();
  assert.equal(mutex.holderOf(key), null);
  const next = mutex.tryAcquire(key, 'agent-b', '@b', () => {});
  assert.ok(next);
  next.release(); lease.release();
});
