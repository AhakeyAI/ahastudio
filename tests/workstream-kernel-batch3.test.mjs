// Workstreams kernel batch 3 (performance and storage): B1 incremental sidebar counters and the
// docs / comments read cache, B4 async, capped untracked-file hashing in measureOutcome (never read as
// clean when truncated), and B6 AskUser memory trimming with SQLite cursor paging for history.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { OUTCOME_TRUNCATED_HASH_PREFIX, WorkstreamAgentRunner } from '../dist-electron/workstream/workstream-agent-runner.js';
import { buildWorkstreamSnapshot, summarizeWorkstream } from '../dist-electron/workstream/workstream-view.js';
import { runtimeStore } from './helpers/sqlite-runtime.mjs';
import { makeRepo, makeRuntime, tmpDir } from './helpers/workstream-harness.mjs';

const question = (header = '方案') => ({
  header, question: 'A 还是 B？', context: '影响实现。', multiSelect: false,
  options: [{ label: 'A', description: '推荐' }, { label: 'B', description: '备选' }],
});

function count(target, method) {
  const original = target[method].bind(target);
  const calls = { n: 0 };
  target[method] = (...args) => {
    calls.n += 1;
    return original(...args);
  };
  return calls;
}

test('B1: sidebar counters are cached per Workstream and recomputed only after that Workstream changes', async (t) => {
  const root = tmpDir(t, 'aha-ws-b1-');
  const repo = makeRepo(root);
  const { service, store, ws } = await makeRuntime(t, { root, repo });
  const other = store.createWorkstream({ title: 'Other', repos: [{ rootPath: repo, label: 'app' }] });
  store.setActiveWorkstream(ws.id);
  const recount = count(service.tasks, 'statusCounts');

  let snap = await buildWorkstreamSnapshot(service);
  const all = snap.workstreams.length;
  assert.ok(all >= 2);
  assert.equal(recount.n, all, 'every Workstream computed once');
  await buildWorkstreamSnapshot(service);
  summarizeWorkstream(service, other.id);
  assert.equal(recount.n, all, 'unchanged Workstreams reuse their counters');

  service.tasks.createTask(other.id, { title: 'busy', status: 'in_progress' });
  snap = await buildWorkstreamSnapshot(service);
  assert.equal(recount.n, all + 1, 'only the changed Workstream is recomputed');
  assert.equal(snap.summaries[other.id].inProgress, 1);
  assert.equal(snap.summaries[ws.id].inProgress, 0);

  // Every store-owned counter invalidates at once (tasks, AskUser, unknown outcomes, deletes).
  const task = service.tasks.createTask(ws.id, { title: 'review', status: 'in_review' });
  service.askUser.enqueue(ws.id, { askedByAgentId: ws.orchestratorAgentId, questions: [question()] });
  const agent = store.insertAgent(ws.id, { role: 'task-agent', title: 'fixer', handle: 'fixer', cliId: 'codex', cwd: repo, readOnly: true });
  store.markAgentOutcomeUnknown(ws.id, agent.id, 'crash');
  let counts = summarizeWorkstream(service, ws.id);
  assert.deepEqual({ inReview: counts.inReview, pendingAsks: counts.pendingAsks, waitingOnYou: counts.waitingOnYou }, { inReview: 1, pendingAsks: 1, waitingOnYou: 1 });
  service.tasks.deleteTask(ws.id, task.id);
  store.acknowledgeUnknownOutcome(ws.id, agent.id, { via: 'person' });
  counts = summarizeWorkstream(service, ws.id);
  assert.equal(counts.inReview, 0, 'a deleted task leaves the counters');
  assert.equal(counts.waitingOnYou, 0, 'an acknowledged outcome leaves the counters');
  const generation = store.changeGeneration(ws.id);
  service.tasks.updateTask(ws.id, service.tasks.createTask(ws.id, { title: 'x' }).id, { status: 'in_progress' });
  assert.ok(store.changeGeneration(ws.id) > generation, 'the dirty marker moves synchronously with the mutation');
  assert.equal(summarizeWorkstream(service, ws.id).inProgress, 1);
});

test('B1: docs and comments are re-queried only after a docs / comments change', async (t) => {
  const root = tmpDir(t, 'aha-ws-b1-');
  const repo = makeRepo(root);
  const { service, ws } = await makeRuntime(t, { root, repo });
  const listDocs = count(service.space, 'listDocs');
  const listComments = count(service.space, 'listComments');

  await buildWorkstreamSnapshot(service);
  await buildWorkstreamSnapshot(service);
  assert.deepEqual([listDocs.n, listComments.n], [1, 1], 'a second snapshot reuses the cached lists');

  service.tasks.createTask(ws.id, { title: 'not a doc change' });
  await buildWorkstreamSnapshot(service);
  assert.deepEqual([listDocs.n, listComments.n], [1, 1], 'non-docs changes never re-query SQLite');

  const written = await service.space.writeDoc({ workstreamId: ws.id, path: 'notes.md', content: Buffer.from('# v1\n'), mime: 'text/markdown', actor: 'user' });
  assert.equal(written.ok, true);
  let snap = await buildWorkstreamSnapshot(service);
  assert.equal(listDocs.n, 2, 'a write invalidates at once');
  assert.deepEqual(snap.docs.map((d) => d.path), ['notes.md']);

  await service.space.addComment(ws.id, { docPath: 'notes.md', author: 'user', body: '看一下' });
  snap = await buildWorkstreamSnapshot(service);
  assert.equal(snap.docComments.length, 1, 'a comment invalidates at once');
  const [comment] = snap.docComments;
  await service.space.resolveComment(ws.id, comment.id);
  snap = await buildWorkstreamSnapshot(service);
  assert.equal(snap.docComments[0].status, 'resolved');

  const edited = await service.space.editTextDoc({ workstreamId: ws.id, path: 'notes.md', oldText: 'v1', newText: 'v2', actor: 'user' });
  assert.equal(edited.ok, true);
  snap = await buildWorkstreamSnapshot(service);
  assert.equal(snap.docs[0].version, 2);

  // An edit on disk observed by a read changes the row: the cached listing is dropped.
  writeFileSync(service.space.resolveReadableLocalPath(ws.id, 'notes.md'), '# outside\n');
  await service.space.getDoc(ws.id, 'notes.md');
  snap = await buildWorkstreamSnapshot(service);
  assert.equal(snap.docs[0].version, 3, 'an observed disk edit invalidates the cache');

  const removed = await service.space.deleteDoc({ workstreamId: ws.id, path: 'notes.md', actor: 'user' });
  assert.equal(removed.ok, true);
  snap = await buildWorkstreamSnapshot(service);
  assert.deepEqual([snap.docs.length, snap.docComments.length], [0, 0], 'a delete drops the doc and its comments');

  // A read that overlaps a change is served but never cached.
  const before = listDocs.n;
  const pending = buildWorkstreamSnapshot(service);
  await service.space.writeDoc({ workstreamId: ws.id, path: 'race.md', content: Buffer.from('r\n'), mime: 'text/markdown', actor: 'user' });
  await pending;
  snap = await buildWorkstreamSnapshot(service);
  assert.ok(listDocs.n >= before + 2, 'the overlapping read was not cached');
  assert.deepEqual(snap.docs.map((d) => d.path), ['race.md']);
});

test('B4: measureOutcome reads untracked files asynchronously and marks a capped measurement truncated, never clean', async (t) => {
  const root = tmpDir(t, 'aha-ws-b4-');
  const repo = makeRepo(root, { 'base.txt': 'ok\n' });
  const store = await runtimeStore(t, root);
  t.after(() => store.close());
  let lstatCalls = 0;
  const runnerWith = (limits) => {
    const runner = new WorkstreamAgentRunner({
      store, issueCredentials: () => ({ url: '', token: '' }), revokeCredentials: () => {},
      // An async seam proves the walk awaits each stat instead of blocking on it.
      lstat: async (target) => { lstatCalls += 1; return lstat(target); },
      ...(limits ? { outcomeHashLimits: limits } : {}),
    });
    t.after(() => runner.close());
    return runner;
  };
  const probe = { id: 'wsa_b4', handle: 'b4', worktreePath: repo, cwd: repo, workspaceMode: 'worktree', repoId: 'repo_app', lastTurnText: null, lastError: null };
  for (const name of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(repo, name), `${name}\n`.repeat(4));

  const full = runnerWith();
  const first = await full.measureOutcome(probe);
  const second = await full.measureOutcome(probe);
  assert.match(first.snapshot.dirtyHash, /^[0-9a-f]{64}$/);
  assert.equal(first.snapshot.dirtyHash, second.snapshot.dirtyHash, 'an untruncated measurement is stable');
  assert.equal(first.summary.untrackedTruncated, undefined);
  assert.equal(lstatCalls, 6);
  writeFileSync(join(repo, 'b.txt'), 'changed\n');
  assert.notEqual((await full.measureOutcome(probe)).snapshot.dirtyHash, first.snapshot.dirtyHash, 'content is still bound');

  const byFiles = runnerWith({ maxFiles: 2 });
  const capped = await byFiles.measureOutcome(probe);
  const again = await byFiles.measureOutcome(probe);
  assert.equal(capped.summary.untrackedTruncated.reason, 'files');
  assert.equal(capped.summary.untrackedTruncated.untrackedFiles, 3);
  assert.equal(capped.summary.untrackedTruncated.hashedFiles, 0, 'over the file cap nothing is read');
  assert.match(capped.summary.untrackedTruncated.note, /不能用 ackToken 核验/);
  assert.ok(capped.snapshot.dirtyHash.startsWith(OUTCOME_TRUNCATED_HASH_PREFIX), 'never null, never a content hash');
  assert.notEqual(capped.snapshot.dirtyHash, again.snapshot.dirtyHash, 'two truncated measurements never match');
  assert.match(capped.summary.statusPorcelain, /\?\? a\.txt/, 'the status summary is kept');

  const byBytes = runnerWith({ maxBytes: 30 });
  const big = await byBytes.measureOutcome(probe);
  assert.equal(big.summary.untrackedTruncated.reason, 'bytes');
  assert.ok(big.summary.untrackedTruncated.hashedBytes <= 30);
  assert.ok(big.summary.untrackedTruncated.hashedFiles < 3);

  // Streamed files (> 1 MiB) honour the byte budget too.
  writeFileSync(join(repo, 'large.bin'), Buffer.alloc(2 * 1024 * 1024, 1));
  const streamed = await runnerWith({ maxBytes: 1024 * 1024 + 512 }).measureOutcome(probe);
  assert.equal(streamed.summary.untrackedTruncated.reason, 'bytes');
  const whole = await runnerWith({ maxBytes: 8 * 1024 * 1024 }).measureOutcome(probe);
  assert.equal(whole.summary.untrackedTruncated, undefined);
  assert.match(whole.snapshot.dirtyHash, /^[0-9a-f]{64}$/);
});

test('B4: a truncated measurement issues no ackToken and can never verify an earlier inspection', async (t) => {
  const root = tmpDir(t, 'aha-ws-b4-');
  const repo = makeRepo(root);
  let truncated = true;
  const measureOutcome = async (agent) => ({
    snapshot: { worktreeHead: 'h', dirtyHash: truncated ? `${OUTCOME_TRUNCATED_HASH_PREFIX}${Math.random()}` : 'clean', timelineSeq: 0 },
    summary: { cwd: agent.cwd, worktreeHead: 'h', statusPorcelain: '?? x', diffStat: '', timelineSeq: 0, recentTimeline: [], lastTurnText: null, lastError: null,
      ...(truncated ? { untrackedTruncated: { truncated: true, reason: 'files', untrackedFiles: 900, hashedFiles: 0, hashedBytes: 0, maxFiles: 500, maxBytes: 1, note: '超过上限' } } : {}) },
  });
  const { service, store, ws } = await makeRuntime(t, { root, repo, extra: { measureOutcome } });
  const agent = store.insertAgent(ws.id, { role: 'task-agent', title: 'fixer', handle: 'fixer', cliId: 'codex', cwd: repo, readOnly: true });
  store.markAgentOutcomeUnknown(ws.id, agent.id, 'crash');
  const inspected = await service.inspectAgentOutcome(service.personCaller(ws.id), { agentId: agent.id });
  assert.equal(inspected.ackToken, null);
  assert.equal(inspected.untrackedTruncated.untrackedFiles, 900);
  assert.equal(store.getAgent(ws.id, agent.id).outcomeInspection ?? null, null, 'no inspection is recorded');
  assert.equal(store.getAgent(ws.id, agent.id).lastOutcomeUnknown, true);

  truncated = false;
  const token = (await service.inspectAgentOutcome(service.personCaller(ws.id), { agentId: agent.id })).ackToken;
  assert.ok(token);
  truncated = true;
  const current = (await measureOutcome(agent)).snapshot;
  const ack = store.acknowledgeUnknownOutcome(ws.id, agent.id, { via: 'ack-token', ackToken: token, current });
  assert.equal(ack.ok, false);
  assert.equal(ack.code, 'outcome_changed', 'a truncated measurement never matches a clean inspection');
  assert.equal(store.getAgent(ws.id, agent.id).lastOutcomeUnknown, true);
});

test('B6: settled AskUser cards leave memory; history pages from SQLite and pending survives a restart', async (t) => {
  const root = tmpDir(t, 'aha-ws-b6-');
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  const { service, store, ws } = rt;
  const asker = ws.orchestratorAgentId;
  const ask = (header, extra = {}) => service.askUser.enqueue(ws.id, { askedByAgentId: asker, questions: [question(header)], ...extra }).item;
  const answered = ask('答复');
  const dismissed = ask('跳过');
  const withdrawn = ask('撤回');
  const replaced = ask('旧卡');
  const replacement = ask('新卡', { supersedes: [replaced.id] });
  const pending = ask('待定');
  assert.equal(store.pendingAskCount(ws.id), 5);

  service.answerAskUser(ws.id, answered.id, { 0: { selectedLabels: ['A'] } });
  service.dismissAskUser(ws.id, dismissed.id);
  service.askUser.withdraw(ws.id, [withdrawn.id]);
  const resident = store.listAskUserItems(ws.id);
  assert.deepEqual(resident.map((i) => i.id).sort(), [replacement.id, pending.id].sort(), 'only pending cards stay in memory');
  assert.ok(resident.every((i) => i.status === 'pending'));
  assert.equal(store.pendingAskCount(ws.id), 2);
  assert.equal(service.askUser.get(ws.id, answered.id), null);
  assert.throws(() => service.answerAskUser(ws.id, answered.id, { 0: { selectedLabels: ['B'] } }), /不存在或已处理/, 'a settled card cannot be answered again');
  assert.deepEqual(service.askUser.withdraw(ws.id, [dismissed.id]).results, [{ askId: dismissed.id, status: 'not_found' }]);

  const pageOrder = (items) => [...items].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : 1)).map((i) => i.id);
  const snap = await buildWorkstreamSnapshot(service);
  const sqlitePending = (await store.askPage(ws.id, { status: 'pending', limit: 50 })).items.map((i) => i.id);
  assert.deepEqual(snap.askUserQueue.map((i) => i.id), sqlitePending, 'the resident list matches the SQLite page order');
  assert.equal(snap.summaries[ws.id].pendingAsks, 2);

  // History: cursor pages over every status, in (createdAt, id) order, one at a time.
  const seen = [];
  for (let after = null; ;) {
    const page = await store.askPage(ws.id, { after, limit: 1 });
    seen.push(...page.items);
    if (!page.more) break;
    after = page.cursor;
  }
  assert.deepEqual(seen.map((i) => i.id), pageOrder(seen));
  const statusOf = Object.fromEntries(seen.map((i) => [i.id, i.status]));
  assert.deepEqual([answered, dismissed, withdrawn, replaced, replacement, pending].map((i) => statusOf[i.id]),
    ['answered', 'dismissed', 'withdrawn', 'superseded', 'pending', 'pending']);
  assert.deepEqual(seen.find((i) => i.id === answered.id).answers, { 0: { selectedLabels: ['A'] } });
  assert.deepEqual((await store.askPage(ws.id, { status: 'answered', limit: 10 })).items.map((i) => i.id), [answered.id]);

  await rt.close();
  const reopened = await makeRuntime(t, { root, repo, workstreamId: ws.id });
  assert.deepEqual(reopened.store.listAskUserItems(ws.id).map((i) => i.id).sort(), [replacement.id, pending.id].sort(), 'a restart loads pending cards only');
  assert.equal((await reopened.store.askPage(ws.id, { limit: 50 })).items.length, 6);
});
