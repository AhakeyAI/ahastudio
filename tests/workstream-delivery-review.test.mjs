// The person's one review at the end (ADR D7.1): merging the checked integration result into the target from the
// app, what may and may not be in the way, taking it back, and the Workstream decisions listed for the person.
// Real Git and the real Workstream service throughout.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { WorkstreamDeliveries } from '../dist-electron/workstream/workstream-deliveries.js';
import { WorkstreamObjectives } from '../dist-electron/workstream/workstream-objective.js';
import { summarizeWorkstream } from '../dist-electron/workstream/workstream-view.js';
import { git, makeRepo, makeRuntime, tmpDir } from './helpers/workstream-harness.mjs';

const PRESET = { config: { ceiling: 'push-branch', allowedRemotes: ['origin'], pushApproval: 'always' }, goal: 'push-branch' };
const reason = (expected) => (error) => { assert.equal(error.data?.reason, expected, error.message); return true; };

/** A Workstream whose one agent branch is merged into the integration, ready for the person. */
async function ready(t) {
  const root = tmpDir(t);
  const repo = makeRepo(root, { 'README.md': '# app\n', 'notes.md': 'notes\n', '.gitignore': '.env\n' });
  const rows = new Map();
  const terminals = new Set();
  const objectives = new WorkstreamObjectives({
    readObjectives: async () => [], saveObjective: async ({ workstreamId, objective }) => { rows.set(workstreamId, objective); },
  });
  const rt = await makeRuntime(t, { root, repo, behaviors: {}, extra: { objectives, terminalsAt: (path) => [...terminals].some((dir) => resolve(dir) === resolve(path)) } });
  const { service, store, ws } = rt;
  await service.updateGitDelivery(ws.id, PRESET);
  const worktree = join(root, 'wt-dev');
  git(repo, 'worktree', 'add', '-q', '-b', 'aha/dev', worktree, 'main');
  writeFileSync(join(worktree, 'feature.txt'), 'feature\n');
  git(worktree, 'add', 'feature.txt');
  git(worktree, 'commit', '-q', '-m', 'feat: add the feature');
  const dev = store.insertAgent(ws.id, {
    role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'codex', cwd: worktree, workspaceMode: 'worktree', worktreePath: worktree,
    branch: 'aha/dev', ownsBranch: true, repoId: ws.primaryRepoId ?? store.getWorkstream(ws.id).primaryRepoId,
  });
  const orchestrator = service.authenticate(service.orchestratorCredentials(ws.id).token);
  const tool = (name, args) => service.git.run(orchestrator, name, args);
  const head = (ref = 'main') => git(repo, 'rev-parse', ref).trim();
  const prepared = await tool('GitMerge', { action: 'prepare' });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const merged = await tool('GitMerge', { action: 'merge', source: 'dev', expectedSourceOid: head('aha/dev') });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  const deliver = async () => {
    const { review } = await service.git.deliveryReview(ws.id);
    return service.git.deliverToTarget(ws.id, { headOid: review.headOid, targetOid: review.targetOid });
  };
  return { ...rt, terminals, repo, dev, tool, head, deliver, orchestrator, attention: () => service.attention(ws.id).map((one) => one.kind) };
}

test('the person merges exactly what they reviewed, keeps their own changes, and takes it back', { timeout: 300_000 }, async (t) => {
  const rt = await ready(t);
  const { service, store, ws, repo, head } = rt;
  const before = head();
  const { review } = await service.git.deliveryReview(ws.id);
  assert.deepEqual([review.targetBranch, review.commits, review.files, review.sources, review.blocked], ['main', ['feat: add the feature'], [{ status: 'A', path: 'feature.txt' }], ['dev'], null]);
  assert.deepEqual(rt.attention(), ['deliver']);
  assert.equal(summarizeWorkstream(service, ws.id).attention.length, 1);

  // The coordinator itself still may not: its ceiling has no target delivery.
  await assert.rejects(rt.tool('GitMerge', { action: 'finalize', verifiedOid: review.headOid }), reason('permission_denied'));
  await assert.rejects(service.git.deliverToTarget(ws.id, { headOid: review.headOid, targetOid: review.headOid }), reason('stale_review'));
  await service.updateGitDelivery(ws.id, { config: { protectedBranches: ['main'] } });
  await assert.rejects(rt.deliver(), reason('not_deliverable'));
  await service.updateGitDelivery(ws.id, { config: { protectedBranches: [] } });

  // A running Orchestrator in the main checkout is not in the way; the person's unrelated work stays.
  store.updateAgent(ws.id, store.getWorkstream(ws.id).orchestratorAgentId, { status: 'running' });
  writeFileSync(join(repo, 'notes.md'), 'my own edit\n');
  writeFileSync(join(repo, 'scratch.txt'), 'untracked\n');
  writeFileSync(join(repo, '.env'), 'SECRET=1\n');
  const delivery = await rt.deliver();
  assert.equal(head(), review.headOid);
  assert.equal(readFileSync(join(repo, 'feature.txt'), 'utf8'), 'feature\n');
  assert.equal(readFileSync(join(repo, 'notes.md'), 'utf8'), 'my own edit\n');
  assert.ok(existsSync(join(repo, 'scratch.txt')));
  assert.deepEqual([(await service.git.deliveryReview(ws.id)).review, rt.attention()], [null, []]);

  await service.git.undoDelivery(ws.id, delivery.id);
  assert.equal(head(), before);
  assert.equal(existsSync(join(repo, 'feature.txt')), false);
  assert.equal(readFileSync(join(repo, 'notes.md'), 'utf8'), 'my own edit\n');
  assert.ok(existsSync(join(repo, 'scratch.txt')) && existsSync(join(repo, '.env')));
  await assert.rejects(service.git.undoDelivery(ws.id, delivery.id), /已经撤销/);
  assert.ok((await service.git.deliveryReview(ws.id)).review, 'it can be merged again');
  assert.equal((await rt.deliver()).afterOid, review.headOid);
});

test('overlapping local changes, later commits and a pushed target refuse without touching anything', { timeout: 300_000 }, async (t) => {
  const { service, ws, repo, head, deliver, terminals } = await ready(t);
  const before = head();
  writeFileSync(join(repo, 'feature.txt'), 'my own version\n');
  await assert.rejects(deliver(), (error) => reason('target_dirty')(error) && /feature\.txt/.test(error.message));
  assert.equal(head(), before);
  assert.equal(readFileSync(join(repo, 'feature.txt'), 'utf8'), 'my own version\n');
  git(repo, 'clean', '-fq', 'feature.txt');

  const delivery = await deliver();
  writeFileSync(join(repo, 'feature.txt'), 'edited after the merge\n');
  await assert.rejects(service.git.undoDelivery(ws.id, delivery.id), reason('target_dirty'));
  assert.equal(readFileSync(join(repo, 'feature.txt'), 'utf8'), 'edited after the merge\n');
  git(repo, 'checkout', '--', 'feature.txt');
  // `reset --keep` would drop what is staged, so the person's staged work refuses and stays exactly as it is.
  writeFileSync(join(repo, 'notes.md'), 'staged\n');
  writeFileSync(join(repo, 'new.txt'), 'new\n');
  git(repo, 'add', 'notes.md', 'new.txt');
  writeFileSync(join(repo, 'notes.md'), 'staged and edited\n');
  const status = git(repo, 'status', '--porcelain');
  await assert.rejects(service.git.undoDelivery(ws.id, delivery.id), (error) => reason('target_dirty')(error) && /已暂存.*new\.txt/.test(error.message));
  assert.equal(git(repo, 'status', '--porcelain'), status);
  assert.equal(head(), delivery.afterOid);
  git(repo, 'rm', '-q', '--cached', 'new.txt');
  git(repo, 'clean', '-fq', 'new.txt');
  git(repo, 'checkout', 'HEAD', '--', 'notes.md');
  // A real Git failure is reported as one, not as overlapping changes.
  const refLock = join(repo, '.git', 'refs', 'heads', 'main.lock');
  writeFileSync(refLock, '');
  await assert.rejects(service.git.undoDelivery(ws.id, delivery.id), (error) => reason('git_failed')(error) && /main\.lock/.test(error.message));
  rmSync(refLock);
  git(repo, 'reset', '-q', '--hard', 'HEAD');
  // An open terminal in the checkout is in the way, as for the merge.
  terminals.add(repo);
  await assert.rejects(service.git.undoDelivery(ws.id, delivery.id), reason('target_busy'));
  terminals.clear();
  assert.equal(head(), delivery.afterOid);
  git(repo, 'update-ref', 'refs/remotes/origin/main', delivery.afterOid);
  await assert.rejects(service.git.undoDelivery(ws.id, delivery.id), reason('already_pushed'));
  git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');
  git(repo, 'commit', '--allow-empty', '-q', '-m', 'later work');
  await assert.rejects(service.git.undoDelivery(ws.id, delivery.id), reason('target_moved'));
  assert.notEqual(head(), before);
});

test('a target that moved on goes back through the coordinator instead of ending in a dead end', { timeout: 300_000 }, async (t) => {
  const rt = await ready(t);
  const { service, ws, repo, head, wakes } = rt;
  writeFileSync(join(repo, 'notes.md'), 'committed by the person\n');
  git(repo, 'commit', '-qam', 'docs: notes');
  const { review } = await service.git.deliveryReview(ws.id);
  assert.equal(review.needsUpdate, true);
  await assert.rejects(rt.deliver(), reason('not_deliverable'));
  service.git.requestTargetUpdate(ws.id);
  const deadline = Date.now() + 20_000;
  while (!wakes.some((text) => text.includes('[deliver]')) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(wakes.some((text) => text.includes('source="main"')), 'the coordinator is told how');
  const updated = await rt.tool('GitMerge', { action: 'merge', source: 'main' });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.deepEqual(service.git.snapshot(ws.id).integration.sources.map((s) => s.label), ['dev'], 'the target is not listed as an agent');
  assert.equal(service.git.snapshot(ws.id).integration.targetOid, head());
  await rt.deliver();
  assert.equal(readFileSync(join(repo, 'notes.md'), 'utf8'), 'committed by the person\n');
  assert.ok(existsSync(join(repo, 'feature.txt')));
});

test('attention: objective decisions replace the separate merge row; a pause of the person is not a request', { timeout: 300_000 }, async (t) => {
  const { service, ws, attention } = await ready(t);
  const loop = service.objectives;
  const goal = { goal: 'Ship it', criteria: ['works'], limits: { maxFollowUps: 10, maxHours: 8, maxAgentTurns: null } };
  await loop.report(ws.id, { status: 'propose', ...goal }, () => 'ok');
  assert.deepEqual(attention(), ['objective-draft']);
  await service.setObjective(ws.id, goal);
  assert.deepEqual(attention(), []);
  await loop.act(ws.id, 'pause');
  assert.deepEqual(attention(), []);
  await loop.act(ws.id, 'resume');
  await loop.report(ws.id, { status: 'blocked', reason: 'needs a key' }, () => 'ok');
  assert.deepEqual(attention(), ['objective-paused']);
  await loop.act(ws.id, 'resume');
  await loop.report(ws.id, { status: 'achieved', evidence: ['ran it'] }, () => 'ok');
  assert.deepEqual(attention(), ['objective-review'], 'one review for the claim and the merge');
  await loop.act(ws.id, 'confirm');
  assert.deepEqual(attention(), ['deliver'], 'confirmed without merging: the result still waits');
});

test('deliveries survive a restart in app-state.db and go with the Workstream', async (t) => {
  const dir = tmpDir(t);
  let profile = await openProfile(join(dir, 'profile'));
  const entry = { id: 'd1', integrationId: 'i', repoRootPath: dir, targetBranch: 'main', beforeOid: 'a'.repeat(40), afterOid: 'b'.repeat(40), commits: 2, at: '2026-01-01T00:00:00.000Z', undoneAt: null };
  const first = new WorkstreamDeliveries(profile.appState);
  await first.save('ws_a', entry);
  await first.save('ws_b', entry);
  await first.forget('ws_b');
  await profile.close();
  profile = await openProfile(join(dir, 'profile'));
  const again = new WorkstreamDeliveries(profile.appState);
  await again.load();
  const loaded = [again.list('ws_a'), again.list('ws_b')];
  await profile.close();
  assert.deepEqual(loaded, [[entry], []]);
});
