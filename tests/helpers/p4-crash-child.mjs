// Child process for tests/sqlite-p4.test.mjs: drives a real Profile into one in-flight delivery state,
// prints READY (plus a JSON line), and waits to be killed with SIGKILL by the parent (a real crash of
// the process and its SQLite worker, not a clean shutdown).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SystemWakeQueue } from '../../dist-electron/agent-runtime/wake-queue.js';
import { openProfile } from '../../dist-electron/persistence/sqlite/client.js';
import { RuntimeDeliveryLedger } from '../../dist-electron/workstream/runtime-delivery-ledger.js';
import { WorkstreamHttpServer } from '../../dist-electron/workstream/workstream-http.js';
import { WorkstreamService } from '../../dist-electron/workstream/workstream-service.js';
import { WorkstreamStore } from '../../dist-electron/workstream/workstream-store.js';

const [root, scenario] = process.argv.slice(-2);
const dir = join(root, 'profile');

/** A CLI driver whose turns are taken but never answered (sent, no acknowledgement). */
class HangDriver {
  constructor(spec, log) {
    this.spec = spec; this.provider = spec.cliId; this.alive = true; this.busy = false; this.closing = false;
    this.capabilities = { resume: true, steer: false, policies: ['read-only', 'workspace-write', 'full-auto'] };
    this.sessionId = null; this.processExited = false; this.exitConfirmed = new Promise(() => {});
    this.log = log;
  }
  async open() { this.sessionId = `hang-${this.spec.handle}`; return this.sessionId; }
  startTurn({ turnKey }) { this.busy = true; this.log.push(turnKey); return new Promise(() => {}); }
  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() { this.alive = false; }
}

async function waitFor(predicate) {
  for (;;) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function repo() {
  const path = join(root, 'repo');
  mkdirSync(path, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: path, windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'p4@test.local');
  git('config', 'user.name', 'P4');
  git('config', 'core.fsmonitor', 'false');
  writeFileSync(join(path, 'README.md'), '# p4\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return path;
}

const profile = await openProfile(dir);
const store = new WorkstreamStore({ db: profile.orchestration, rootDir: () => dir });
const ledger = new RuntimeDeliveryLedger(store);
await ledger.recover();
await store.load({ orchestratorCwd: root, cliId: 'codex' });
const ready = (data = {}) => process.stdout.write(`READY ${JSON.stringify(data)}\n`);

if (scenario === 'cli-turn' || scenario === 'receipt') {
  const turns = [];
  const service = new WorkstreamService({
    store, outbox: ledger.outbox(), endpointUrl: () => http.url, availableClis: () => ['codex'],
    launchDriver: (spec) => new HangDriver(spec, turns),
  });
  await service.recoverSpace();
  const http = new WorkstreamHttpServer(service, { receipts: ledger.receipts() });
  await http.listen();
  const ws = store.createWorkstream({ title: 'P4 crash', repos: [{ rootPath: repo(), label: 'app' }] });
  await store.flushDurable();
  if (scenario === 'cli-turn') {
    await service.spawnAgent(service.personCaller(ws.id), { handle: 'hang', cli: 'codex', readOnly: true, brief: 'do it' });
    const row = await waitFor(async () => {
      if (turns.length === 0) return null;
      return (await profile.orchestration.listOutbox({ kind: 'cli-turn' })).find((r) => r.state === 'sending');
    });
    ready({ workstreamId: ws.id, outboxId: row.id, agentId: row.agentId, turns: turns.length });
  } else {
    // The receipt's final batch never reaches the worker: the claim and the spawn are durable, the result is not.
    const commit = profile.orchestration.commitRuntime;
    profile.orchestration.commitRuntime = (edits) => (edits.some((e) => e.method === 'settleMutation') ? new Promise(() => {}) : commit(edits));
    const creds = service.orchestratorCredentials(ws.id, 'coord-1');
    void fetch(`${http.url}/SpawnAgent`, {
      method: 'POST', body: JSON.stringify({ handle: 'once', cli: 'codex', readOnly: true, brief: 'only once' }),
      headers: { authorization: `Bearer ${creds.token}`, 'content-type': 'application/json', 'x-aha-mutation-id': 'mutation-spawn-0001' },
    }).catch(() => undefined);
    await waitFor(async () => store.listAgents(ws.id).some((a) => a.handle === 'once')
      && (await profile.orchestration.mutationReceipt({ scope: `workstream:${ws.id}:${ws.orchestratorAgentId}`, id: 'mutation-spawn-0001' }))?.state === 'pending');
    await waitFor(async () => (await profile.orchestration.listAgents({ workstreamId: ws.id })).some((a) => a.handle === 'once'));
    ready({ workstreamId: ws.id, orchestratorAgentId: ws.orchestratorAgentId });
  }
} else if (scenario === 'wake') {
  const queue = new SystemWakeQueue({ windowMs: 10, journal: ledger.wakeJournal() });
  const delivered = [];
  queue.addResolver((key) => (key === 'ws_default' ? {
    scope: 'Workstream', title: 'default', isSuspended: () => false, isBusy: () => false, generation: () => 'gen-1:thread-1',
    deliver: (prompt) => { delivered.push(prompt); return new Promise(() => {}); },
  } : null));
  queue.enqueue('ws_default', { priority: 'P0', kind: 'notice', text: 'in flight when the app died', dedupeKey: 'notice:1' });
  await waitFor(async () => (await profile.orchestration.listWakes({ queueKey: 'ws_default' })).some((w) => w.state === 'sending'));
  // Queued behind the in-flight batch: never handed over.
  queue.enqueue('ws_default', { priority: 'P1', kind: 'agent-message', text: 'still queued', dedupeKey: 'msg:2' });
  await store.flushDurable();
  ready({ delivered: delivered.length });
} else if (scenario === 'commit-kill') {
  // Receipted batches (claim, business change, outbox intent, result) committed back to back until killed.
  let n = 0;
  const ws = store.getDefaultWorkstreamId();
  for (;;) {
    n += 1;
    const id = `mutation-kill-${String(n).padStart(6, '0')}`;
    const at = Date.now();
    store.stage({ method: 'claimMutation', input: { scope: 'crash-test', id, action: 'createTask', digest: 'a'.repeat(64), at } });
    store.stage({ method: 'createTask', allocated: n, input: { workstreamId: ws, title: id, at } });
    store.stage({ method: 'beginOutbox', input: { id: `cli-turn:${id}`, kind: 'cli-turn', workstreamId: ws, target: id, dedupeKey: id, recovery: 'manual', state: 'sending', at } });
    store.stage({ method: 'settleMutation', input: { scope: 'crash-test', id, state: 'completed', result: { status: 200, result: { n } }, at } });
    const flushed = store.flushDurable();
    if (n === 25) ready({ n });
    await flushed;
  }
} else {
  throw new Error(`unknown scenario ${scenario}`);
}
setInterval(() => {}, 1_000);
