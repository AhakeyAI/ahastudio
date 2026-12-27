import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentAdmission } from '../dist-electron/agent-runtime/admission.js';
import { WorkspaceWriteMutex } from '../dist-electron/agent-runtime/workspace-write-mutex.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { WorkspaceSnapshotManager } from '../dist-electron/snapshots/snapshot-manager.js';
import { makeRuntime, waitFor } from './helpers/workstream-harness.mjs';

test('shared-folder turn captures pre/post and binds stale ack tokens to the measured tree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-p0b-turn-'));
  const workspace = join(root, 'project'); mkdirSync(workspace);
  const profile = await openProfile(join(root, 'snapshot-profile'));
  const mutex = new WorkspaceWriteMutex();
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 0, maxRunningPerCli: 0 }), writeMutex: mutex });
  const snapshots = new WorkspaceSnapshotManager(profile.appState, join(root, 'snapshot-profile', 'snapshots'));
  const rt = await makeRuntime(t, { root, repo: workspace, repoBinding: { kind: 'folder', gitState: 'none', defaultBranch: null },
    behaviors: { writer: async () => { writeFileSync(join(workspace, 'note.txt'), 'first\n'); return 'done'; } },
    extra: { admission, snapshotManager: snapshots },
  });
  t.after(async () => { admission.close(); await profile.close(); rmSync(root, { recursive: true, force: true }); });
  assert.deepEqual(readdirSync(workspace), [], 'binding does not write into an empty folder');
  const user = rt.service.personCaller(rt.ws.id);
  await rt.service.spawnAgent(user, { handle: 'writer', cli: 'codex', brief: 'write note' });
  const agent = await waitFor(() => rt.store.listAgents(rt.ws.id).find(a => a.handle === 'writer' && a.turnCount === 1), { label: 'folder turn' });
  await waitFor(async () => (await snapshots.list(workspace)).snapshots.length === 2, { label: 'post-turn snapshot' });
  const list = await snapshots.list(workspace);
  assert.deepEqual(list.snapshots.map(s => s.trigger).sort(), ['post-turn', 'pre-turn']);
  assert.ok(agent.lastSnapshotId);
  assert.equal(readFileSync(join(workspace, 'note.txt'), 'utf8'), 'first\n');

  rt.store.markAgentOutcomeUnknown(rt.ws.id, agent.id, 'synthetic crash');
  const measured = await rt.service.runner.measureOutcome(rt.store.getAgent(rt.ws.id, agent.id));
  assert.equal(measured.snapshot.worktreeHead, null);
  assert.equal(measured.snapshot.snapshotId, agent.lastSnapshotId);
  assert.match(measured.summary.diffStat, /note\.txt/);
  const inspection = rt.store.recordOutcomeInspection(rt.ws.id, agent.id, measured.snapshot);
  writeFileSync(join(workspace, 'note.txt'), 'second\n');
  const changed = await rt.service.runner.measureOutcome(rt.store.getAgent(rt.ws.id, agent.id));
  assert.notEqual(changed.snapshot.dirtyHash, measured.snapshot.dirtyHash);
  assert.equal(rt.store.acknowledgeUnknownOutcome(rt.ws.id, agent.id, { via: 'ack-token', ackToken: inspection.ackToken, current: changed.snapshot }).code, 'outcome_changed');
  const fresh = rt.store.recordOutcomeInspection(rt.ws.id, agent.id, changed.snapshot);
  assert.equal(rt.store.acknowledgeUnknownOutcome(rt.ws.id, agent.id, { via: 'ack-token', ackToken: fresh.ackToken, current: changed.snapshot }).ok, true);
});

test('parked writer keeps its lease through OS exit and post-turn, readers run and restore/GC refuse', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-folder-fence-'));
  const repo = join(root, 'empty'); mkdirSync(repo);
  const profile = await openProfile(join(root, 'profile'));
  const mutex = new WorkspaceWriteMutex();
  const admission = new AgentAdmission({ writeMutex: mutex });
  const snapshots = new WorkspaceSnapshotManager(profile.appState, join(root, 'objects'), undefined, Date.now,
    (path, run) => mutex.snapshotExclusive(path, run));
  const capture = snapshots.capture.bind(snapshots);
  let releasePost, postStarted = false, second = false, reader = false;
  const gate = new Promise(resolve => { releasePost = resolve; });
  snapshots.capture = async (path, options) => {
    if (options.trigger === 'post-turn') { postStarted = true; await gate; }
    return capture(path, options);
  };
  const rt = await makeRuntime(t, { root, repo, repoBinding: { kind: 'folder', gitState: 'none' },
    extra: { admission, snapshotManager: snapshots }, behaviors: {
      first: async ({ request, driver, cwd }) => {
        driver.hung = driver.holdExit = true;
        writeFileSync(join(cwd, 'partial'), 'unfinished');
        await request({ command: 'npm install example', cwd, personOnly: true });
      },
      second: async () => { second = true; },
      reader: async () => { reader = true; },
    } });
  t.after(async () => { releasePost(); admission.close(); await profile.close(); rmSync(root, { recursive: true, force: true }); });
  const user = rt.service.personCaller(rt.ws.id);
  const spawn = (handle, readOnly = false) => rt.service.spawnAgent(user, { handle, readOnly, cli: 'codex', brief: handle });
  const first = await spawn('first');
  await waitFor(() => rt.service.runner.isParked(first.agentId));
  const writer = rt.drivers[0];
  const next = await spawn('second');
  await spawn('reader', true);
  await waitFor(() => reader && admission.waitReason(next.agentId) === 'write-lock');
  const view = rt.service.agentView(rt.store.getAgent(rt.ws.id, next.agentId));
  assert.equal(view.writeLockHolder, '@first');
  assert.equal(view.queuedFor, 'write-lock');
  const baseline = rt.store.getAgent(rt.ws.id, first.agentId).lastSnapshotId;
  await assert.rejects(snapshots.restoreSnapshot(repo, baseline), { code: 'workspace_write_locked' });
  await assert.rejects(snapshots.reclaimConfirm(repo, (await snapshots.reclaimPreview(repo)).token), { code: 'workspace_write_locked' });
  await assert.rejects(rt.service.runner.stopRuntime(first.agentId), /无法确认/);
  assert.equal(second || postStarted, false);
  writer.confirmExit();
  await waitFor(() => postStarted);
  assert.equal(second, false);
  assert.equal(admission.waitReason(next.agentId), 'write-lock');
  releasePost();
  await waitFor(() => second && rt.store.getAgent(rt.ws.id, next.agentId).turnCount === 1);
  await rt.close();
  assert.equal((await snapshots.list(repo)).snapshots.length, 2, 'the unchanged second turn reuses the first post-turn');
});

test('post-turn failure posts a redacted Board warning and releases the folder', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-p0c-audit-'));
  const repo = join(root, 'workspace'); mkdirSync(repo);
  const profile = await openProfile(join(root, 'profile'));
  const mutex = new WorkspaceWriteMutex();
  const admission = new AgentAdmission({ writeMutex: mutex });
  const snapshots = new WorkspaceSnapshotManager(profile.appState, join(root, 'objects'));
  const capture = snapshots.capture.bind(snapshots);
  snapshots.capture = async (path, opts) => {
    if (opts.trigger === 'post-turn') throw new Error('DO_NOT_DISCLOSE ' + path);
    return capture(path, opts);
  };
  const rt = await makeRuntime(t, { root, repo, repoBinding: { kind: 'folder', gitState: 'none' },
    extra: { admission, snapshotManager: snapshots }, behaviors: { writer: async () => 'done' } });
  t.after(async () => { admission.close(); await profile.close(); rmSync(root, { recursive: true, force: true }); });
  await rt.service.spawnAgent(rt.service.personCaller(rt.ws.id), { handle: 'writer', cli: 'codex', brief: 'write' });
  const warning = await waitFor(() => rt.store.listBoardEvents(rt.ws.id).find(e => e.summary?.includes('快照告警')));
  assert.ok(!JSON.stringify(warning).includes('DO_NOT_DISCLOSE'));
  assert.ok(!JSON.stringify(warning).includes(repo));
  await mutex.snapshotExclusive(repo, async () => {});
});
