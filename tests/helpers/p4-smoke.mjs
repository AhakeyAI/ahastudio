// Phases of scripts/sqlite-p4-smoke.cjs, each run in its own real Electron main process.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SystemWakeQueue } from '../../dist-electron/agent-runtime/wake-queue.js';
import { openProfile } from '../../dist-electron/persistence/sqlite/client.js';
import { applyPendingRestore, createProfileBackup, listBackups, prepareRestore, requestRestore } from '../../dist-electron/persistence/profile-backup.js';
import { RuntimeDeliveryLedger } from '../../dist-electron/workstream/runtime-delivery-ledger.js';
import { WorkstreamHttpServer } from '../../dist-electron/workstream/workstream-http.js';
import { WorkstreamService } from '../../dist-electron/workstream/workstream-service.js';
import { WorkstreamStore } from '../../dist-electron/workstream/workstream-store.js';

async function runtime(root) {
  const profilesRoot = join(root, 'profiles');
  const restore = await applyPendingRestore(profilesRoot);
  const dir = join(profilesRoot, 'default');
  const profile = await openProfile(dir);
  const store = new WorkstreamStore({ db: profile.orchestration, rootDir: () => dir });
  const ledger = new RuntimeDeliveryLedger(store);
  const report = await ledger.recover();
  await store.load({ orchestratorCwd: root, cliId: 'codex' });
  const service = new WorkstreamService({ store, outbox: ledger.outbox(), endpointUrl: () => http.url, availableClis: () => ['codex'] });
  await service.recoverSpace();
  const http = new WorkstreamHttpServer(service, { receipts: ledger.receipts() });
  await http.listen();
  const call = async (tool, body, mutationId) => {
    const ws = store.getDefaultWorkstreamId();
    const creds = service.orchestratorCredentials(ws, 'smoke');
    const res = await fetch(`${http.url}/${tool}`, { method: 'POST', body: JSON.stringify(body),
      headers: { authorization: `Bearer ${creds.token}`, 'content-type': 'application/json', 'x-aha-mutation-id': mutationId } });
    return res.json();
  };
  const close = async () => { await service.close(); await http.close(); store.close(); await profile.close(); };
  return { profilesRoot, dir, profile, store, ledger, report, restore, service, call, close };
}

const titles = async (rt) => (await rt.profile.orchestration.listTasks({ workstreamId: rt.store.getDefaultWorkstreamId() })).tasks.map((t) => t.title);

export async function smoke(root, phase) {
  const rt = await runtime(root);
  const ws = rt.store.getDefaultWorkstreamId();
  if (phase === 'write') {
    const created = await rt.call('CreateTask', { title: '冒烟任务' }, 'smoke-mutation-0001');
    assert.equal(created.mutation.replayed, false);
    const queue = new SystemWakeQueue({ windowMs: 10, journal: rt.ledger.wakeJournal() });
    queue.addResolver((key) => (key === ws ? { scope: 'Workstream', title: 'w', isSuspended: () => false, isBusy: () => true, deliver: async () => ({ status: 'accepted' }) } : null));
    queue.enqueue(ws, { priority: 'P1', kind: 'notice', text: '重启后仍在队列' });
    await rt.store.flushDurable();
    const gen = await createProfileBackup(rt.profile, { profileRoot: rt.dir, backupsRoot: join(rt.dir, 'backups') });
    assert.equal(gen.manifest.complete, true);
    await rt.call('CreateTask', { title: '备份之后' }, 'smoke-mutation-0002');
    // A CLI turn handed over just before the crash.
    rt.ledger.outbox().begin({ kind: 'cli-turn', agentId: rt.store.getWorkstream(ws).orchestratorAgentId, target: '@orchestrator', dedupeKey: 'smoke-turn' });
    await rt.store.flushDurable();
    return { crash: true, generation: gen.id };
  }
  try {
    if (phase === 'recover') {
      assert.deepEqual(rt.report.outbox.unknown, ['cli-turn:smoke-turn']);
      assert.equal(rt.report.wakes.queued, 1);
      const replay = await rt.call('CreateTask', { title: '冒烟任务' }, 'smoke-mutation-0001');
      assert.equal(replay.mutation.replayed, true, 'replayed after a real crash and restart');
      assert.deepEqual(await titles(rt), ['冒烟任务', '备份之后']);
      const [gen] = await listBackups(join(rt.dir, 'backups'));
      await rt.close();
      requestRestore(rt.profilesRoot, await prepareRestore({ generationDir: gen.dir, profilesRoot: rt.profilesRoot, openProfile }));
      return { replayed: true, restoreArmed: gen.id };
    }
    assert.equal(phase, 'restored');
    assert.equal(rt.restore.applied, true);
    assert.equal(rt.report.restored, true);
    assert.equal(rt.report.wakes.dropped, 1, 'the queued wake of the old run is not delivered');
    assert.deepEqual(await titles(rt), ['冒烟任务']);
    const replay = await rt.call('CreateTask', { title: '冒烟任务' }, 'smoke-mutation-0001');
    assert.equal(replay.mutation.replayed, true, 'receipts travel with the restored generation');
    return { restored: rt.restore.generation, preservedAs: rt.restore.preservedAs };
  } finally {
    if (phase !== 'recover') await rt.close();
  }
}

export function record(root, phase, result) {
  writeFileSync(join(root, phase), `${process.pid} ${process.versions.electron} ${process.versions.node} ${JSON.stringify(result)}`);
}
