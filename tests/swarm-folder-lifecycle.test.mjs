import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchCompanionHttpAction } from '../dist-electron/orchestration/companion-cli-router.js';
import { RuntimeSwarms } from '../dist-electron/workstream/runtime-swarms.js';
import { AgentAdmission } from '../dist-electron/agent-runtime/admission.js';
import { WorkspaceWriteMutex, writeScopeKey } from '../dist-electron/agent-runtime/workspace-write-mutex.js';
import { buildSwarmSnapshot } from '../dist-electron/swarm/swarm-view.js';
import { makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { prepareWorkerWorktreePlacement } from '../dist-electron/orchestration/worker-worktree-placement.js';

for (const mode of ['folder', 'unborn']) {
  test(`P0b Swarm ${mode} is shared-folder; explicit Git worktrees are rejected`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'aha-p0b-swarm-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspace = join(root, 'project'); mkdirSync(workspace);
    if (mode === 'unborn') execFileSync('git', ['init', '-q', workspace]);
    const before = readdirSync(workspace).sort();
    const store = new SwarmStore(); store.load();
    const service = new SwarmService({ store, endpointUrl: () => 'http://127.0.0.1:1/swarm', availableClis: () => ['codex'], launchDriver: () => { throw new Error('not started in this test'); } });
    t.after(async () => { await service.dispose(); store.close(); });
    const session = await service.createSwarm({ title: 'folder team', objective: 'test', repoPath: workspace });
    assert.equal(session.workspaceKind, 'folder');
    assert.equal(session.targetBranch, null);
    assert.equal(service.status(session.id).workspaceKind, 'folder');
    assert.ok(store.listPosts(session.id).some(post => post.text.includes('普通文件夹模式')));
    assert.deepEqual(readdirSync(workspace).sort(), before);
    const coordinator = { swarmId: session.id, role: 'coordinator', name: 'coordinator', memberId: null };
    await assert.rejects(service.addMember(coordinator, { name: 'bad', cli: 'codex', brief: 'x', workspace: 'worktree' }), error => error.data?.reason === 'folder_no_git_worktree');
    await assert.rejects(service.addMember(coordinator, { name: 'bad', cli: 'codex', brief: 'x', workspace: 'integration' }), error => error.data?.reason === 'folder_no_git_worktree');
    const cli = await dispatchCompanionHttpAction({}, 'worktree', 'create', { cwd: workspace }, { signal: new AbortController().signal });
    assert.equal(cli.body.code, mode === 'folder' ? 'folder_no_git_worktree' : 'git_unborn_head');
    for (const tool of ['GitCommit', 'GitPush', 'GitMerge', 'GitCleanup']) await assert.rejects(service.gitTool(coordinator, tool, {}), error => error.code === 'git_capability_unavailable');
    await assert.rejects(prepareWorkerWorktreePlacement({ baseCwd: workspace, taskId: 'x', worktree: true }), error => error.code === (mode === 'folder' ? 'folder_no_git_worktree' : 'git_unborn_head'));
    const writer = await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'write in shared folder' });
    assert.equal(writer.workspaceMode, 'shared-folder');
    assert.equal(writer.cwd, realpathSync(workspace));
    assert.equal(writer.worktreePath, null);
  });

  test(`nested Swarm stores ${mode} capability and announces snapshots before the start post`, async t => {
    const root = tmpDir(t, 'aha-nested-');
    const repo = join(root, 'project'); mkdirSync(repo);
    if (mode === 'unborn') execFileSync('git', ['init', '-q', repo]);
    const rt = await makeRuntime(t, { root, repo, repoBinding: mode === 'folder'
      ? { kind: 'folder', gitState: 'none', defaultBranch: null } : { kind: 'git', gitState: 'unborn' } });
    const store = new RuntimeSwarms({ store: rt.store, ownerFor: () => rt.ws.id, taskForSwarm: () => null });
    await store.hydrate();
    const swarm = new SwarmService({ store, availableClis: () => ['codex'], ...rt.service.swarmHooks() });
    rt.service.attachSwarm(swarm);
    t.after(async () => { await swarm.dispose(); store.close(); });
    rt.service.orchestratorCredentials(rt.ws.id, 'test-session');
    const { swarmId } = await rt.service.startTaskSwarm(rt.service.personCaller(rt.ws.id), { objective: 'test' });
    await store.flushDurable();
    assert.equal(store.getSession(swarmId).targetBranch, null);
    assert.match(store.listPosts(swarmId)[0].text, /普通文件夹模式/);
    await store.hydrate();
    assert.equal(store.getSession(swarmId).workspaceKind, 'folder');
  });
}

test('Swarm unknown acceptance fences the next writer until OS exit and a completed post-turn', async t => {
  const repo = tmpDir(t, 'aha-swarm-turn-');
  const mutex = new WorkspaceWriteMutex(), admission = new AgentAdmission({ writeMutex: mutex });
  const store = new SwarmStore(); store.load();
  const order = [];
  let confirm, closing = false;
  const service = new SwarmService({
    store, admission, exitConfirmMs: 10, endpointUrl: () => 'http://127.0.0.1:1/swarm', availableClis: () => ['codex'],
    snapshotManager: { async capture(_root, opts) {
      order.push(opts.trigger);
      return { snapshot: { snapshotId: 'a'.repeat(64) } };
    } },
    launchDriver(spec) {
      let exited;
      const exitConfirmed = new Promise(resolve => { exited = resolve; });
      if (spec.memberName === 'first') confirm = exited;
      return { provider: 'codex', alive: true, busy: false, exitConfirmed, sessionId: spec.memberName,
        async open() { return this.sessionId; }, redactText: text => text,
        async startTurn({ turnKey }) {
          order.push(spec.memberName);
          if (spec.memberName === 'first') return { status: 'unknown_acceptance', reason: 'transport lost' };
          setImmediate(() => spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText: 'ok', usage: null, error: null }));
          return { status: 'accepted' };
        },
        async close() { if (spec.memberName === 'first') closing = true; else exited(); },
      };
    },
  });
  t.after(async () => { confirm?.(); await service.dispose(); admission.close(); store.close(); });
  const session = await service.createSwarm({ title: 'writers', objective: 'test', repoPath: repo });
  const caller = { swarmId: session.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const add = name => service.addMember(caller, { name, cli: 'codex', brief: 'test' });
  const first = await add('first');
  await waitFor(() => closing);
  const second = await add('second');
  await waitFor(() => admission.waitReason(second.id) === 'write-lock');
  const snapshot = buildSwarmSnapshot(service, session.id, 0, id => id);
  assert.equal(snapshot.members.find(m => m.id === second.id).writeLockHolder, '@first');
  assert.equal(store.getMember(first.id).lastOutcomeUnknown, true);
  assert.deepEqual(order, ['pre-turn', 'first']);
  confirm();
  await waitFor(() => order.length === 6 && !mutex.holderOf(writeScopeKey(repo)));
  assert.deepEqual(order, ['pre-turn', 'first', 'post-turn', 'pre-turn', 'second', 'post-turn']);
});
