// Workstreams W1a: crash-safe store (index + per-Workstream snapshots + board log), task records as the
// single source of truth, the Shared File Space (optimistic versions, reserved paths, path escapes),
// the non-blocking AskUser queue, backup recovery / newer-version read-only degradation, and the
// sticky `lastOutcomeUnknown` crash gate (docs/workstreams-plan-a-architecture.md v6 §4, §5.1, §8.2).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AskUserQueue } from '../dist-electron/workstream/ask-user-queue.js';
import {
  DEFAULT_SPACE_DOC_READ_MAX_BYTES,
  formatSpaceDocTextRead,
  LocalSharedSpaceProvider,
} from '../dist-electron/workstream/local-shared-space.js';
import { checkSharedSpacePath, SHARED_SPACE_MAX_DOC_BYTES } from '../dist-electron/workstream/shared-space-provider.js';
import {
  ORCHESTRATOR_HANDLE,
  UNCATEGORIZED_WORKSTREAM_TITLE,
  WORKSTREAM_BOARD_FILENAME,
  WORKSTREAM_STATE_FILENAME,
  WORKSTREAM_STATE_VERSION,
  WorkstreamStore,
} from '../dist-electron/workstream/workstream-store.js';
import { summarizeTaskNotes, WorkstreamTaskStore } from '../dist-electron/workstream/workstream-tasks.js';

function tmpRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-ws-w1a-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function openStore(root, options = {}) {
  const store = new WorkstreamStore({ rootDir: () => join(root, 'workstreams'), ...options });
  const notices = store.load();
  return { store, notices };
}

function reopen(store, root, options = {}) {
  store.close();
  return openStore(root, options);
}

function openSpace(root, store) {
  return new LocalSharedSpaceProvider({
    workstreamsRoot: () => join(root, 'workstreams'),
    assertWritable: store ? (id) => store.assertWritable(id) : undefined,
  });
}

function makeWorkstream(store, root, extra = {}) {
  return store.createWorkstream({
    title: 'Core Dev',
    goal: 'Ship Workstreams',
    repos: [
      { rootPath: join(root, 'repos', 'ahastudio'), label: 'ahastudio' },
      { rootPath: join(root, 'repos', 'docs-site'), label: 'docs-site', defaultBranch: 'trunk' },
    ],
    ...extra,
  });
}

const question = (header = '方案', extra = {}) => ({
  header,
  question: `选哪个${header}？`,
  context: '影响后续实现，先做无依赖部分。',
  multiSelect: false,
  options: [
    { label: 'A', description: '推荐' },
    { label: 'B', description: '备选' },
  ],
  ...extra,
});

function assertCode(fn, code) {
  assert.throws(fn, (error) => error?.code === code, `expected error code ${code}`);
}

// 1. Workstreams, repos, built-in default, reload, board log ------------------------------------

test('workstreams: create with multiple repos, default Orchestrator, repo binding rules and reload consistency', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);

  assert.match(ws.id, /^ws_[a-z0-9]{12}$/);
  assert.equal(ws.isDefault, false);
  assert.deepEqual(ws.repos.map((r) => [r.repoId, r.label, r.defaultBranch]), [
    ['repo_ahastudio', 'ahastudio', 'main'],
    ['repo_docs-site', 'docs-site', 'trunk'],
  ]);
  assert.equal(ws.primaryRepoId, 'repo_ahastudio');
  assert.equal(ws.orchestratorCwd, join(root, 'repos', 'ahastudio'));
  assert.equal(ws.nextTaskNumber, 1);
  assert.equal(store.getActiveWorkstreamId(), ws.id);

  const orchestrator = store.getAgent(ws.id, ws.orchestratorAgentId);
  assert.equal(orchestrator.role, 'orchestrator');
  assert.equal(orchestrator.handle, ORCHESTRATOR_HANDLE);
  assert.equal(orchestrator.cliId, 'codex', 'D6: Orchestrator defaults to codex');
  assert.equal(orchestrator.cwd, ws.orchestratorCwd);
  assert.equal(orchestrator.lastOutcomeUnknown, false);

  assertCode(() => store.createWorkstream({ title: 'x', orchestratorCwd: root, cliId: 'opencode' }), 'invalid_argument');
  assertCode(() => store.createWorkstream({ title: 'no cwd' }), 'invalid_argument');
  assertCode(() => store.createWorkstream({ title: 'rel', orchestratorCwd: 'relative/path' }), 'invalid_argument');

  // Duplicate roots are refused (case-insensitively on Windows); repo ids stay unique.
  const dupRoot = process.platform === 'win32' ? join(root, 'REPOS', 'AhaStudio') : join(root, 'repos', 'ahastudio');
  assertCode(() => store.bindRepo(ws.id, { rootPath: dupRoot }), 'duplicate');
  const third = store.bindRepo(ws.id, { rootPath: join(root, 'other', 'ahastudio'), label: 'ahastudio' });
  assert.notEqual(third.repoId, ws.primaryRepoId);
  assert.equal(store.updateRepo(ws.id, third.repoId, { defaultBranch: 'dev' }).defaultBranch, 'dev');

  // Unbinding the primary falls back to the first remaining repo; the Orchestrator cwd never drifts.
  assert.equal(store.unbindRepo(ws.id, 'repo_ahastudio'), true);
  assert.equal(store.getWorkstream(ws.id).primaryRepoId, 'repo_docs-site');
  assert.equal(store.getWorkstream(ws.id).orchestratorCwd, join(root, 'repos', 'ahastudio'));
  store.setPrimaryRepo(ws.id, third.repoId);
  assertCode(() => store.setPrimaryRepo(ws.id, 'repo_missing'), 'not_found');

  const agent = store.insertAgent(ws.id, { role: 'task-agent', title: 'Parser', handle: 'Parser', cliId: 'claude', cwd: root, repoId: third.repoId });
  assert.equal(agent.handle, 'parser');
  assertCode(() => store.insertAgent(ws.id, { role: 'task-agent', title: 'dup', handle: 'parser', cliId: 'claude', cwd: root }), 'duplicate');
  assertCode(() => store.insertAgent(ws.id, { role: 'task-agent', title: 'bad', handle: 'Bad Handle', cliId: 'claude', cwd: root }), 'invalid_argument');

  const before = { workstreams: store.listWorkstreams(), agents: store.listAgents(ws.id) };
  ({ store } = reopen(store, root));
  assert.deepEqual(store.listWorkstreams(), before.workstreams);
  assert.deepEqual(store.listAgents(ws.id), before.agents);
  assert.equal(store.getActiveWorkstreamId(), ws.id);
  assert.ok(existsSync(join(root, 'workstreams', 'index.json')));
  assert.ok(existsSync(join(root, 'workstreams', ws.id, WORKSTREAM_STATE_FILENAME)));
  store.close();
});

test('workstreams: the built-in 未分类 Workstream is created once and survives reload (D1)', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const first = store.ensureUncategorizedWorkstream({ orchestratorCwd: root });
  const again = store.ensureUncategorizedWorkstream({ orchestratorCwd: join(root, 'elsewhere') });
  assert.equal(again.id, first.id);
  assert.equal(first.title, UNCATEGORIZED_WORKSTREAM_TITLE);
  assert.equal(first.isDefault, true);
  assert.deepEqual(first.repos, []);
  assert.equal(store.getDefaultWorkstreamId(), first.id);
  makeWorkstream(store, root);

  ({ store } = reopen(store, root));
  assert.equal(store.ensureUncategorizedWorkstream({ orchestratorCwd: root }).id, first.id);
  assert.equal(store.listWorkstreams().filter((w) => w.isDefault).length, 1);
  store.close();
});

test('workstreams: a Workstream folder the index missed (crash between writes) is adopted on load', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  store.close();
  const dir = join(root, 'workstreams');
  rmSync(join(dir, 'index.json'), { force: true });
  rmSync(join(dir, 'index.json.bak'), { force: true });
  rmSync(join(dir, 'index-backups'), { recursive: true, force: true });

  ({ store } = openStore(root));
  assert.deepEqual(store.listWorkstreams().map((w) => w.id), [ws.id]);
  ({ store } = reopen(store, root));
  assert.deepEqual(store.listWorkstreams().map((w) => w.id), [ws.id], 'adoption is persisted into the index');
  store.close();
});

test('board events: append-only jsonl with monotonic seq, rolling archive, torn tail and lagging snapshot recovery', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root, { maxActiveBoardEvents: 5 });
  const ws = makeWorkstream(store, root);
  for (let i = 1; i <= 12; i += 1) {
    const event = store.appendBoardEvent(ws.id, { kind: 'agent-message', from: 'host', summary: `event ${i}` });
    assert.equal(event.seq, i);
    assert.equal(event.channel, 'workstream');
  }
  assert.equal(store.boardArchiveCount(ws.id), 2, '12 events with a cap of 5 roll twice');
  assert.deepEqual(store.listBoardEvents(ws.id).map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(store.listBoardEvents(ws.id, { since: 10 }).map((e) => e.seq), [11, 12]);
  assert.deepEqual(store.listBoardEvents(ws.id, { since: 2, limit: 3 }).map((e) => e.seq), [3, 4, 5]);

  ({ store } = reopen(store, root, { maxActiveBoardEvents: 5 }));
  assert.equal(store.appendBoardEvent(ws.id, { kind: 'agent-message', from: 'host', summary: 'after reload' }).seq, 13);

  // A crash can leave the log ahead of workstream.json and a torn final line: the log wins, the tail is skipped.
  store.close();
  const log = join(root, 'workstreams', ws.id, WORKSTREAM_BOARD_FILENAME);
  appendFileSync(log, `${JSON.stringify({ seq: 40, workstreamId: ws.id, kind: 'agent-message', from: 'host', summary: 'written before crash', refs: [], channel: 'workstream', taskId: null, swarmSessionId: null, createdAt: new Date().toISOString() })}\n{"seq": 41, "summ`);
  ({ store } = openStore(root, { maxActiveBoardEvents: 5 }));
  assert.equal(store.appendBoardEvent(ws.id, { kind: 'agent-message', from: 'host', summary: 'next' }).seq, 41);
  const tail = store.listBoardEvents(ws.id, { since: 12 }).map((e) => e.seq);
  assert.deepEqual(tail, [13, 40, 41]);
  store.close();
});

// 2. Tasks -----------------------------------------------------------------------------------------

test('tasks: monotonic TASK-N, in_review flow, link dedupe, field merge/filter, persistence and deletion semantics', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  let tasks = new WorkstreamTaskStore(store);

  const t1 = tasks.createTask(ws.id, {
    title: 'Ship W1a',
    notes: '## Acceptance\n- store',
    fields: { kind: 'feature', priority: 1 },
    links: [{ kind: 'session', sessionId: 'wsa_1' }, { kind: 'session', sessionId: 'wsa_1', label: 'dup' }],
    deliveryTarget: 'local-main',
  });
  const t2 = tasks.createTask(ws.id, { title: 'Write docs', repoId: 'repo_docs-site', stage: 'scoping', fields: { kind: 'docs' } });
  const t3 = tasks.createTask(ws.id, { title: 'Investigate flake', repoId: null, executionMode: 'swarm', swarmSessionId: 'sw_1' });
  assert.deepEqual([t1.id, t2.id, t3.id], ['TASK-1', 'TASK-2', 'TASK-3']);
  assert.equal(t1.status, 'todo');
  assert.equal(t1.repoId, 'repo_ahastudio', 'defaults to the primary repo');
  assert.equal(t1.links.length, 1, 'same target is stored once');
  assert.equal(t1.links[0].label, 'dup', 'last write wins for a duplicate target');
  assert.equal(t3.executionMode, 'swarm');
  assertCode(() => tasks.createTask(ws.id, { title: 'bad repo', repoId: 'repo_nope' }), 'invalid_argument');
  assertCode(() => tasks.createTask(ws.id, { title: '  ' }), 'invalid_argument');
  assertCode(() => tasks.createTask(ws.id, { title: 'bad field', fields: { 'bad key': 1 } }), 'invalid_argument');
  assertCode(() => tasks.createTask(ws.id, { title: 'bad status', status: 'blocked' }), 'invalid_argument');

  // task.json lives under tasks/, never inside the Shared File Space.
  const taskFile = join(root, 'workstreams', ws.id, 'tasks', 'TASK-1', 'task.json');
  assert.ok(existsSync(taskFile));
  assert.equal(existsSync(join(root, 'workstreams', ws.id, 'space', 'tasks', 'TASK-1', 'task.json')), false);

  let updated = tasks.updateTask(ws.id, 'TASK-1', {
    status: 'in_progress',
    stage: 'implementing',
    fields: { priority: 2, owner: 'parser' },
    addLinks: [
      { kind: 'document', path: 'tasks/TASK-1/plan.md', label: 'Plan' },
      { kind: 'pr', prUrl: 'https://github.com/o/r/pull/1', state: 'open' },
    ],
  });
  assert.deepEqual(updated.fields, { kind: 'feature', priority: 2, owner: 'parser' });
  assert.equal(updated.links.length, 3);
  updated = tasks.updateTask(ws.id, 'TASK-1', {
    status: 'in_review',
    removeFields: ['owner'],
    addLinks: [{ kind: 'pr', prUrl: 'https://github.com/o/r/pull/1', state: 'merged' }],
    removeLinks: [{ kind: 'session', sessionId: 'wsa_1' }],
  });
  assert.equal(updated.status, 'in_review');
  assert.equal(updated.completedAt, null);
  assert.deepEqual(updated.fields, { kind: 'feature', priority: 2 });
  assert.deepEqual(updated.links.map((l) => l.kind), ['document', 'pr']);
  assert.equal(updated.links.find((l) => l.kind === 'pr').state, 'merged');
  const done = tasks.updateTask(ws.id, 'TASK-1', { status: 'done' });
  assert.ok(done.completedAt);
  assert.equal(tasks.updateTask(ws.id, 'TASK-1', { status: 'in_progress' }).completedAt, null, 'reopening clears completedAt');
  tasks.updateTask(ws.id, 'TASK-1', { status: 'in_review', stage: null });

  const transitions = store.listBoardEvents(ws.id).filter((e) => e.kind === 'task-transition' && e.taskId === 'TASK-1').map((e) => e.summary);
  assert.ok(transitions.some((s) => s.includes('in_progress → in_review')));

  assert.deepEqual(tasks.listTasks(ws.id, { statuses: ['in_review'] }).map((x) => x.id), ['TASK-1']);
  assert.deepEqual(tasks.listTasks(ws.id, { repoId: 'repo_docs-site' }).map((x) => x.id), ['TASK-2']);
  assert.deepEqual(tasks.listTasks(ws.id, { repoId: null }).map((x) => x.id), ['TASK-3']);
  assert.deepEqual(tasks.listTasks(ws.id, { stage: 'scoping' }).map((x) => x.id), ['TASK-2']);
  assert.deepEqual(tasks.listTasks(ws.id, { query: 'FLAKE' }).map((x) => x.id), ['TASK-3']);
  assert.deepEqual(tasks.listTasks(ws.id, { fields: { kind: 'feature', priority: 2 } }).map((x) => x.id), ['TASK-1']);
  assert.deepEqual(tasks.listTasks(ws.id, { fields: { kind: 'feature', priority: 1 } }), []);

  // Reload: the task store reads task.json, nothing else.
  const snapshot = tasks.listTasks(ws.id);
  ({ store } = reopen(store, root));
  tasks = new WorkstreamTaskStore(store);
  assert.deepEqual(tasks.listTasks(ws.id), snapshot);

  // Soft delete hides and freezes; purge removes the folder; numbers are never reused.
  assert.equal(tasks.deleteTask(ws.id, 'TASK-2'), true);
  assert.equal(tasks.readTask(ws.id, 'TASK-2'), null);
  assert.ok(tasks.readTask(ws.id, 'TASK-2', { includeDeleted: true }).deletedAt);
  assert.deepEqual(tasks.listTasks(ws.id).map((x) => x.id), ['TASK-1', 'TASK-3']);
  assert.deepEqual(tasks.listTasks(ws.id, { includeDeleted: true }).map((x) => x.id), ['TASK-1', 'TASK-2', 'TASK-3']);
  assertCode(() => tasks.updateTask(ws.id, 'TASK-2', { title: 'revive' }), 'not_found');
  assert.equal(tasks.deleteTask(ws.id, 'TASK-3', { purge: true }), true);
  assert.equal(existsSync(join(root, 'workstreams', ws.id, 'tasks', 'TASK-3')), false);
  ({ store } = reopen(store, root));
  tasks = new WorkstreamTaskStore(store);
  assert.equal(tasks.createTask(ws.id, { title: 'after purge' }).id, 'TASK-4');
  assert.equal(tasks.readTask(ws.id, 'TASK-3'), null);
  store.close();
});

test('tasks: a torn task.json falls back to its .bak twin; a newer-version task.json is read-only', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  let tasks = new WorkstreamTaskStore(store);
  tasks.createTask(ws.id, { title: 'Survives torn write' });
  tasks.createTask(ws.id, { title: 'From the future' });
  const dir = join(root, 'workstreams', ws.id, 'tasks');
  writeFileSync(join(dir, 'TASK-1', 'task.json'), '{"version":1,"task":{"id":"TASK-1"');
  const future = JSON.parse(readFileSync(join(dir, 'TASK-2', 'task.json'), 'utf8'));
  future.version = 99;
  const futureRaw = JSON.stringify(future);
  writeFileSync(join(dir, 'TASK-2', 'task.json'), futureRaw);
  writeFileSync(join(dir, 'TASK-2', 'task.json.bak'), futureRaw);

  ({ store } = reopen(store, root));
  tasks = new WorkstreamTaskStore(store);
  assert.equal(tasks.readTask(ws.id, 'TASK-1').title, 'Survives torn write');
  assert.equal(tasks.readTask(ws.id, 'TASK-2').title, 'From the future');
  assert.equal(tasks.isTaskReadOnly(ws.id, 'TASK-2'), true);
  assertCode(() => tasks.updateTask(ws.id, 'TASK-2', { status: 'done' }), 'state_read_only');
  assertCode(() => tasks.deleteTask(ws.id, 'TASK-2'), 'state_read_only');
  assert.equal(readFileSync(join(dir, 'TASK-2', 'task.json'), 'utf8'), futureRaw);
  store.close();
});

// 3. Shared File Space ---------------------------------------------------------------------------

test('shared space: create/update with optimistic versions; conflicts never overwrite and keep exact bytes in .conflicts/', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const space = openSpace(root, store);
  const spaceRoot = join(root, 'workstreams', ws.id, 'space');

  const created = await space.writeDoc({ workstreamId: ws.id, path: 'setup-notes/env.md', content: Buffer.from('# Env\n'), mime: 'text/markdown', actor: 'orchestrator' });
  assert.equal(created.ok, true);
  assert.equal(created.doc.version, 1);
  assert.equal(created.doc.createdByAgentId, 'orchestrator');
  const v2 = await space.writeDoc({ workstreamId: ws.id, path: 'setup-notes/env.md', content: Buffer.from('# Env v2\n'), mime: 'text/markdown', actor: 'user', expectedVersion: 1 });
  assert.equal(v2.ok, true);
  assert.equal(v2.doc.version, 2);
  assert.equal(v2.doc.id, created.doc.id);

  // Whole-document overwrite without expectedVersion, or with a stale one, is refused.
  for (const expectedVersion of [undefined, 1, 7]) {
    const payload = randomBytes(4096);
    const res = await space.writeDoc({ workstreamId: ws.id, path: 'setup-notes/env.md', content: payload, mime: 'text/markdown', actor: 'parser', expectedVersion });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'version_conflict');
    assert.equal(res.currentVersion, 2);
    assert.match(res.conflictCopyPath, /^\.conflicts\/setup-notes\/env\.conflict-.+\.md$/);
    assert.deepEqual(readFileSync(join(spaceRoot, ...res.conflictCopyPath.split('/'))), payload, 'conflict copy keeps every byte');
  }
  assert.equal(readFileSync(join(spaceRoot, 'setup-notes', 'env.md'), 'utf8'), '# Env v2\n', 'original untouched');
  const fresh = await space.writeDoc({ workstreamId: ws.id, path: 'new.md', content: Buffer.from('x'), mime: 'text/markdown', actor: 'user', expectedVersion: 3 });
  assert.equal(fresh.code, 'version_conflict', 'creating with a non-zero expectedVersion is a conflict');

  const png = randomBytes(1024);
  const image = await space.writeDoc({ workstreamId: ws.id, path: 'tasks/TASK-1/shot.png', content: png, mime: 'image/png', actor: 'parser' });
  assert.equal(image.ok, true);
  assert.equal((await space.writeDoc({ workstreamId: ws.id, path: 'a.exe', content: Buffer.from('MZ'), mime: 'application/x-msdownload', actor: 'u' })).code, 'unsupported_mime');
  const big = await space.writeDoc({ workstreamId: ws.id, path: 'big.zip', content: Buffer.alloc(SHARED_SPACE_MAX_DOC_BYTES + 1), mime: 'application/zip', actor: 'u' });
  assert.equal(big.code, 'too_large');
  assert.equal(existsSync(join(spaceRoot, 'big.zip')), false);

  assert.deepEqual((await space.listDocs(ws.id)).map((d) => d.path), ['setup-notes/env.md', 'tasks/TASK-1/shot.png']);
  assert.deepEqual((await space.listDocs(ws.id, 'tasks/')).map((d) => d.path), ['tasks/TASK-1/shot.png']);
  const read = await space.getDoc(ws.id, 'tasks/TASK-1/shot.png');
  assert.deepEqual(read.content, png);
  assert.equal(await space.getDoc(ws.id, 'missing.md'), null);
  assert.equal(space.resolveReadableLocalPath(ws.id, 'setup-notes/env.md'), join(spaceRoot, 'setup-notes', 'env.md'));
  assert.equal(space.resolveReadableLocalPath(ws.id, '../workstream.json'), null);
  assert.equal(space.resolveReadableLocalPath(ws.id, 'missing.md'), null);

  // Reload from the manifest; an out-of-band edit (or a crash between content and manifest) is re-registered.
  space.close();
  writeFileSync(join(spaceRoot, 'setup-notes', 'env.md'), '# edited outside\n');
  const reopened = openSpace(root, store);
  const after = await reopened.getDoc(ws.id, 'setup-notes/env.md');
  assert.equal(after.doc.version, 3);
  assert.equal(after.doc.updatedByAgentId, 'host-recovery');
  assert.equal(after.content.toString('utf8'), '# edited outside\n');
  assert.equal((await reopened.getDoc(ws.id, 'tasks/TASK-1/shot.png')).doc.version, 1);
  reopened.close();
  store.close();
});

test('shared space: editTextDoc replays onto unrelated changes and refuses stale or ambiguous edits without touching the text', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const space = openSpace(root, store);
  const spaceRoot = join(root, 'workstreams', ws.id, 'space');
  const path = 'design/plan.md';
  await space.writeDoc({ workstreamId: ws.id, path, content: Buffer.from('intro\nTARGET line\noutro\nrepeat\nrepeat\n'), mime: 'text/markdown', actor: 'orchestrator' });

  const b = await space.editTextDoc({ workstreamId: ws.id, path, oldText: 'intro', newText: 'intro (by B)', actor: 'b', baseVersion: 1 });
  assert.equal(b.ok, true);
  assert.equal(b.doc.version, 2);
  // A still holds v1 but edits an unrelated line: safe replay onto v2.
  const a = await space.editTextDoc({ workstreamId: ws.id, path, oldText: 'TARGET line', newText: 'TARGET line (by A)', actor: 'a', baseVersion: 1 });
  assert.equal(a.ok, true);
  assert.equal(a.doc.version, 3);
  const merged = 'intro (by B)\nTARGET line (by A)\noutro\nrepeat\nrepeat\n';
  assert.equal(readFileSync(join(spaceRoot, 'design', 'plan.md'), 'utf8'), merged);

  // Stale edit whose original text is gone: conflict, original intact, edit kept in .conflicts/.
  const stale = await space.editTextDoc({ workstreamId: ws.id, path, oldText: 'intro\n', newText: 'X\n', actor: 'a', baseVersion: 1 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'version_conflict');
  assert.equal(stale.currentVersion, 3);
  assert.equal(JSON.parse(readFileSync(join(spaceRoot, ...stale.conflictCopyPath.split('/')), 'utf8')).newText, 'X\n');
  assert.equal((await space.editTextDoc({ workstreamId: ws.id, path, oldText: 'outro', newText: 'Y', actor: 'a', baseVersion: 9 })).code, 'version_conflict');
  assert.equal((await space.editTextDoc({ workstreamId: ws.id, path, oldText: 'nothing here', newText: 'Y', actor: 'a', baseVersion: 3 })).code, 'edit_no_match');
  assert.equal((await space.editTextDoc({ workstreamId: ws.id, path, oldText: 'repeat', newText: 'Y', actor: 'a' })).code, 'edit_no_match');
  assert.equal((await space.editTextDoc({ workstreamId: ws.id, path, oldText: 'repeat', newText: 'Y', actor: 'a', baseVersion: 1 })).code, 'version_conflict');
  assert.equal(readFileSync(join(spaceRoot, 'design', 'plan.md'), 'utf8'), merged);
  assert.equal((await space.editTextDoc({ workstreamId: ws.id, path: 'nope.md', oldText: 'a', newText: 'b', actor: 'a' })).code, 'not_found');
  await space.writeDoc({ workstreamId: ws.id, path: 'pic.png', content: randomBytes(16), mime: 'image/png', actor: 'a' });
  assert.equal((await space.editTextDoc({ workstreamId: ws.id, path: 'pic.png', oldText: 'a', newText: 'b', actor: 'a' })).code, 'unsupported_mime');
  space.close();
  store.close();
});

test('shared space: path traversal, absolute/drive/UNC paths, control chars and reserved host paths (incl. tasks/**/task.json) are invalid_path', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const tasks = new WorkstreamTaskStore(store);
  tasks.createTask(ws.id, { title: 'has metadata' });
  const space = openSpace(root, store);
  const spaceRoot = join(root, 'workstreams', ws.id, 'space');
  await space.writeDoc({ workstreamId: ws.id, path: 'tasks/TASK-1/plan.md', content: Buffer.from('plan'), mime: 'text/markdown', actor: 'u' });

  const rejected = [
    '../escape.md',
    'a/../../escape.md',
    '/etc/passwd',
    'C:/Windows/x.md',
    'C:\\Windows\\x.md',
    'c:x.md',
    '\\\\server\\share\\x.md',
    '//server/share/x.md',
    'a//b.md',
    'a/./b.md',
    'trailing/',
    'bad\u0001name.md',
    'nul.txt',
    'dir./x.md',
    '.space-manifest.json',
    '.Space-Manifest.json.bak',
    '.space-manifest-backups/space-manifest-1.json',
    '.conflicts/x.md',
    '.CONFLICTS/sub/x.md',
    'tasks/TASK-1/task.json',
    'TASKS/TASK-1/Task.JSON',
    'tasks/task.json',
    'tasks/TASK-1/sub/task.json',
  ];
  for (const path of rejected) {
    assert.equal(checkSharedSpacePath(path).ok, false, `checkSharedSpacePath should reject ${JSON.stringify(path)}`);
    const write = await space.writeDoc({ workstreamId: ws.id, path, content: Buffer.from('x'), mime: 'text/plain', actor: 'u' });
    assert.equal(write.code, 'invalid_path', `writeDoc ${JSON.stringify(path)}`);
    const edit = await space.editTextDoc({ workstreamId: ws.id, path, oldText: 'x', newText: 'y', actor: 'u' });
    assert.equal(edit.code, 'invalid_path', `editTextDoc ${JSON.stringify(path)}`);
  }
  assert.equal(checkSharedSpacePath('tasks/TASK-1/plan.md').ok, true);
  assert.equal(checkSharedSpacePath('notes/task.json').ok, true, 'task.json outside tasks/ is an ordinary doc');

  // The task store's task.json stays the single source of truth and is untouched by space writes.
  const taskFile = join(root, 'workstreams', ws.id, 'tasks', 'TASK-1', 'task.json');
  assert.equal(JSON.parse(readFileSync(taskFile, 'utf8')).task.title, 'has metadata');
  assert.equal(existsSync(join(spaceRoot, 'tasks', 'TASK-1', 'task.json')), false);
  assert.equal(existsSync(join(root, 'workstreams', ws.id, 'escape.md')), false);
  assert.ok(JSON.parse(readFileSync(join(spaceRoot, '.space-manifest.json'), 'utf8')).docs.length === 1, 'manifest not clobbered');

  // Symlink / junction escape: the link itself is refused, so nothing lands outside the space.
  const outside = join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(spaceRoot, 'evil'), process.platform === 'win32' ? 'junction' : 'dir');
  const escaped = await space.writeDoc({ workstreamId: ws.id, path: 'evil/pwn.md', content: Buffer.from('x'), mime: 'text/plain', actor: 'u' });
  assert.equal(escaped.code, 'invalid_path');
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(space.resolveReadableLocalPath(ws.id, 'evil/pwn.md'), null);
  space.close();
  store.close();
});

test('shared space: comments add, list, resolve and persist', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  let space = openSpace(root, store);
  await space.writeDoc({ workstreamId: ws.id, path: 'review.md', content: Buffer.from('# Review'), mime: 'text/markdown', actor: 'u' });
  const c1 = await space.addComment(ws.id, { docPath: 'review.md', author: 'user', body: '这里需要补测试', anchorText: '# Review' });
  await space.addComment(ws.id, { docPath: 'review.md', author: 'parser', body: '已补' });
  assert.equal(c1.status, 'open');
  await assert.rejects(space.addComment(ws.id, { docPath: 'missing.md', author: 'user', body: 'x' }), (e) => e.code === 'not_found');
  await assert.rejects(space.addComment(ws.id, { docPath: 'review.md', author: 'user', body: '  ' }), (e) => e.code === 'invalid_argument');
  const resolved = await space.resolveComment(ws.id, c1.id);
  assert.equal(resolved.status, 'resolved');
  assert.ok(resolved.resolvedAt);
  assert.equal(await space.resolveComment(ws.id, 'cmt_missing'), null);
  space.close();
  space = openSpace(root, store);
  assert.deepEqual((await space.listComments(ws.id, 'review.md')).map((c) => [c.author, c.status]), [['user', 'resolved'], ['parser', 'open']]);
  assert.equal((await space.listComments(ws.id)).length, 2);
  space.close();
  store.close();
});

// 4. AskUser queue -------------------------------------------------------------------------------

test('AskUser queue: validation, multiple pending groups, supersede, answer/dismiss and persistence (I7)', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  let queue = new AskUserQueue(store);
  const orch = ws.orchestratorAgentId;

  assertCode(() => queue.enqueue(ws.id, { askedByAgentId: orch, questions: [] }), 'invalid_argument');
  assertCode(() => queue.enqueue(ws.id, { askedByAgentId: orch, questions: [1, 2, 3, 4, 5].map((n) => question(`Q${n}`)) }), 'invalid_argument');
  assertCode(() => queue.enqueue(ws.id, { askedByAgentId: orch, questions: [question('这个标题明显超过了十二个字符')] }), 'invalid_argument');
  assertCode(() => queue.enqueue(ws.id, { askedByAgentId: orch, questions: [question('x', { context: '' })] }), 'invalid_argument');
  assertCode(() => queue.enqueue(ws.id, { askedByAgentId: orch, questions: [question('x', { options: [{ label: 'A', description: 'a' }] })] }), 'invalid_argument');
  assertCode(() => queue.enqueue(ws.id, { askedByAgentId: orch, questions: [question('x', { options: [{ label: 'A', description: 'a' }, { label: 'A', description: 'b' }] })] }), 'invalid_argument');
  assertCode(() => queue.enqueue(ws.id, { askedByAgentId: 'wsa_missing', questions: [question()] }), 'not_found');

  const first = queue.enqueue(ws.id, { askedByAgentId: orch, taskId: 'TASK-1', questions: [question('存储')] });
  assert.equal(first.item.status, 'pending');
  assert.equal(first.pending.length, 1, 'enqueue returns immediately with the queue state');
  const other = queue.enqueue(ws.id, { askedByAgentId: orch, taskId: 'TASK-2', questions: [question('UI'), question('多选', { multiSelect: true })] });
  assert.equal(other.pending.length, 2);

  // Context changed for TASK-1: the new card replaces the stale one in the same group only.
  const replacement = queue.enqueue(ws.id, { askedByAgentId: orch, taskId: 'TASK-1', questions: [question('存储v2')], replacePending: true });
  assert.deepEqual(replacement.superseded, [first.item.id]);
  assert.deepEqual(queue.listPending(ws.id).map((i) => i.id), [other.item.id, replacement.item.id]);
  const old = queue.get(ws.id, first.item.id);
  assert.equal(old.status, 'superseded');
  assert.equal(old.supersededById, replacement.item.id);
  assertCode(() => queue.answer(ws.id, first.item.id, { 0: { selectedLabels: ['A'] } }), 'invalid_argument');
  assertCode(() => queue.enqueue(ws.id, { askedByAgentId: orch, questions: [question()], supersedes: [first.item.id] }), 'not_found');

  assertCode(() => queue.answer(ws.id, other.item.id, { 0: { selectedLabels: ['A'] } }), 'invalid_argument');
  assertCode(() => queue.answer(ws.id, other.item.id, { 0: { selectedLabels: ['A', 'B'] }, 1: { selectedLabels: ['A'] } }), 'invalid_argument');
  assertCode(() => queue.answer(ws.id, other.item.id, { 0: { selectedLabels: ['Z'] }, 1: { selectedLabels: ['A'] } }), 'invalid_argument');
  assertCode(() => queue.answer(ws.id, other.item.id, { 0: { selectedLabels: ['A'] }, 1: { selectedLabels: ['A'] }, 2: { selectedLabels: ['A'] } }), 'invalid_argument');
  const answered = queue.answer(ws.id, other.item.id, { 0: { selectedLabels: [], customText: '都不要，换方案 C' }, 1: { selectedLabels: ['A', 'B'] } });
  assert.equal(answered.status, 'answered');
  assert.deepEqual(answered.answers[1].selectedLabels, ['A', 'B']);
  assertCode(() => queue.answer(ws.id, other.item.id, { 0: { selectedLabels: ['A'] }, 1: { selectedLabels: ['A'] } }), 'invalid_argument');
  const dismissed = queue.dismiss(ws.id, replacement.item.id);
  assert.equal(dismissed.status, 'dismissed');
  assert.deepEqual(queue.listPending(ws.id), []);
  assert.ok(store.listBoardEvents(ws.id).filter((e) => e.kind === 'ask-user').length >= 5);

  ({ store } = reopen(store, root));
  queue = new AskUserQueue(store);
  assert.deepEqual(
    store.listAskUserItems(ws.id).map((i) => [i.id, i.status]),
    [[first.item.id, 'superseded'], [other.item.id, 'answered'], [replacement.item.id, 'dismissed']],
  );
  assert.equal(queue.get(ws.id, other.item.id).answers[0].customText, '都不要，换方案 C');
  store.close();
});

// 5. Crash recovery and read-only degradation -----------------------------------------------------

test('fault injection: a torn primary workstream.json is recovered from the generational backup', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  store.insertAgent(ws.id, { role: 'task-agent', title: 'Parser', handle: 'parser', cliId: 'claude', cwd: root });
  const expected = store.listAgents(ws.id);
  // Reload once so the loaded primary is preserved as a generation.
  ({ store } = reopen(store, root));
  store.close();
  const file = join(root, 'workstreams', ws.id, WORKSTREAM_STATE_FILENAME);
  const intact = readFileSync(file, 'utf8');
  writeFileSync(file, intact.slice(0, Math.floor(intact.length / 2)));
  rmSync(`${file}.bak`, { force: true });
  assert.ok(readdirSync(join(root, 'workstreams', ws.id, 'workstream-backups')).length >= 1);

  let notices;
  ({ store, notices } = openStore(root));
  assert.ok(notices.some((n) => n.includes('recovered from')), notices.join('\n'));
  assert.equal(store.getPersistenceHealth().workstreams[ws.id].status, 'recovered_from_backup');
  assert.equal(store.getWorkstream(ws.id).title, 'Core Dev');
  assert.deepEqual(store.listAgents(ws.id), expected);
  assert.equal(store.isWorkstreamReadOnly(ws.id), false);
  store.bindRepo(ws.id, { rootPath: join(root, 'repos', 'third') });
  assert.ok(readdirSync(join(root, 'workstreams', ws.id)).some((n) => n.startsWith(`${WORKSTREAM_STATE_FILENAME}.corrupt-`)), 'torn primary is quarantined, not deleted');
  store.close();
});

test('fault injection: a newer-version workstream.json opens read-only, keeps history and refuses every write without rewriting it', async (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const other = store.createWorkstream({ title: 'Other', orchestratorCwd: root });
  new WorkstreamTaskStore(store).createTask(ws.id, { title: 'existing' });
  const agent = store.insertAgent(ws.id, { role: 'task-agent', title: 'Parser', handle: 'parser', cliId: 'claude', cwd: root });
  store.close();

  const file = join(root, 'workstreams', ws.id, WORKSTREAM_STATE_FILENAME);
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  parsed.version = 99;
  const futureRaw = JSON.stringify(parsed);
  writeFileSync(file, futureRaw);

  ({ store } = openStore(root));
  const tasks = new WorkstreamTaskStore(store);
  const queue = new AskUserQueue(store);
  const space = openSpace(root, store);
  assert.equal(store.isWorkstreamReadOnly(ws.id), true);
  assert.equal(store.getPersistenceHealth().workstreams[ws.id].status, 'read_only');
  assert.equal(store.getWorkstream(ws.id).title, 'Core Dev', 'history stays visible');
  assert.equal(tasks.readTask(ws.id, 'TASK-1').title, 'existing');
  assertCode(() => store.bindRepo(ws.id, { rootPath: join(root, 'x') }), 'state_read_only');
  assertCode(() => store.updateWorkstream(ws.id, { title: 'nope' }), 'state_read_only');
  assertCode(() => store.insertAgent(ws.id, { role: 'task-agent', title: 'x', handle: 'x', cliId: 'claude', cwd: root }), 'state_read_only');
  assertCode(() => store.archiveAgent(ws.id, agent.id, { keepWorkspace: true }), 'state_read_only');
  assertCode(() => store.appendBoardEvent(ws.id, { kind: 'agent-message', from: 'host', summary: 'x' }), 'state_read_only');
  assertCode(() => tasks.createTask(ws.id, { title: 'nope' }), 'state_read_only');
  assertCode(() => tasks.updateTask(ws.id, 'TASK-1', { status: 'done' }), 'state_read_only');
  assertCode(() => queue.enqueue(ws.id, { askedByAgentId: ws.orchestratorAgentId, questions: [question()] }), 'state_read_only');
  assert.equal((await space.writeDoc({ workstreamId: ws.id, path: 'a.md', content: Buffer.from('a'), mime: 'text/markdown', actor: 'u' })).code, 'read_only');
  await store.flushDurable();
  // Other Workstreams are unaffected.
  store.bindRepo(other.id, { rootPath: join(root, 'repos', 'ok') });
  space.close();
  store.close();
  assert.equal(readFileSync(file, 'utf8'), futureRaw, 'newer snapshot is never rewritten');

  // A newer index makes the whole store read-only.
  const indexFile = join(root, 'workstreams', 'index.json');
  const index = JSON.parse(readFileSync(indexFile, 'utf8'));
  index.version = 42;
  writeFileSync(indexFile, JSON.stringify(index));
  ({ store } = openStore(root));
  assert.equal(store.isReadOnly(), true);
  assertCode(() => store.createWorkstream({ title: 'x', orchestratorCwd: root }), 'state_read_only');
  assertCode(() => store.bindRepo(other.id, { rootPath: join(root, 'y') }), 'state_read_only');
  assertCode(() => store.setActiveWorkstream(other.id), 'state_read_only');
  store.close();
  assert.equal(JSON.parse(readFileSync(indexFile, 'utf8')).version, 42);
});

// 6. Crash gate: sticky lastOutcomeUnknown + two-step ackToken (v6 §5.1) ----------------------------

function crashFixture(t) {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const parser = store.insertAgent(ws.id, { role: 'task-agent', title: 'Parser', handle: 'parser', cliId: 'claude', cwd: root, taskId: 'TASK-1' });
  const asker = store.insertAgent(ws.id, { role: 'task-agent', title: 'Asker', handle: 'asker', cliId: 'claude', cwd: root });
  const idle = store.insertAgent(ws.id, { role: 'task-agent', title: 'Idle', handle: 'idle', cliId: 'claude', cwd: root });
  store.updateAgent(ws.id, parser.id, { status: 'running', pendingMessageCount: 2 });
  store.updateAgent(ws.id, asker.id, { status: 'running', waitingOn: 'permission' });
  store.updateAgent(ws.id, ws.orchestratorAgentId, { status: 'running' });
  // Simulated crash: the snapshot was durable, the process died mid-turn.
  ({ store } = reopen(store, root));
  return { root, store, ws, parser, asker, idle };
}

test('crash gate: load() marks running agents idle + lastOutcomeUnknown, clears waitingOn/inspection and logs a host board event', (t) => {
  const { store, ws, parser, asker, idle } = crashFixture(t);
  for (const id of [parser.id, asker.id, ws.orchestratorAgentId]) {
    const agent = store.getAgent(ws.id, id);
    assert.equal(agent.status, 'idle');
    assert.equal(agent.waitingOn, null);
    assert.equal(agent.lastOutcomeUnknown, true);
    assert.equal(agent.outcomeInspection, null);
    assert.equal(agent.pendingMessageCount, 0);
    assert.ok(agent.lastError);
  }
  assert.equal(store.getAgent(ws.id, idle.id).lastOutcomeUnknown, false, 'idle agents are untouched');
  const events = store.listBoardEvents(ws.id).filter((e) => e.kind === 'agent-outcome');
  assert.deepEqual(events.map((e) => e.to[0]).sort(), ['asker', 'orchestrator', 'parser']);
  assert.ok(events.every((e) => e.from === 'host'));
  assert.equal(events.find((e) => e.to[0] === 'parser').taskId, 'TASK-1');
  assert.equal(store.isWakeSuspended(ws.id), true, 'Orchestrator crash suspends all system wakes');

  for (const intent of ['message', 'mention', 'system', 'retry', 'revive']) {
    const gate = store.checkAgentWake(ws.id, parser.id, intent);
    assert.equal(gate.allowed, false);
    assert.equal(gate.code, 'outcome_unknown_requires_ack');
  }
  assert.equal(store.checkAgentWake(ws.id, ws.orchestratorAgentId, 'message').allowed, false, 'the Orchestrator is not privileged');
  assert.equal(store.checkAgentWake(ws.id, idle.id, 'message').allowed, true);

  // The flag cannot be patched away, and the agent cannot be put back to work.
  assertCode(() => store.updateAgent(ws.id, parser.id, { lastOutcomeUnknown: false }), 'invalid_argument');
  assertCode(() => store.updateAgent(ws.id, parser.id, { outcomeInspection: null }), 'invalid_argument');
  assertCode(() => store.updateAgent(ws.id, parser.id, { archived: undefined }), 'invalid_argument');
  assertCode(() => store.updateAgent(ws.id, parser.id, { status: 'running' }), 'outcome_unknown_requires_ack');
  assertCode(() => store.updateAgent(ws.id, parser.id, { status: 'pending' }), 'outcome_unknown_requires_ack');
  store.close();
});

test('crash gate: archiving keeps lastOutcomeUnknown sticky, so "archive then revive" cannot bypass the gate', (t) => {
  let { root, store, ws, parser } = crashFixture(t);
  const archived = store.archiveAgent(ws.id, parser.id, { keepWorkspace: true });
  assert.equal(archived.archived, 'computer-kept');
  assert.equal(archived.lastOutcomeUnknown, true);

  const revive = store.restoreArchivedAgent(ws.id, parser.id);
  assert.equal(revive.allowed, false);
  assert.equal(revive.code, 'outcome_unknown_requires_ack');
  assert.equal(store.getAgent(ws.id, parser.id).archived, 'computer-kept', 'refused revival changes nothing');
  assert.equal(store.checkAgentWake(ws.id, parser.id, 'message').allowed, false);

  // Archive state and the sticky flag survive a reload as well.
  ({ store } = reopen(store, root));
  const reloaded = store.getAgent(ws.id, parser.id);
  assert.equal(reloaded.archived, 'computer-kept');
  assert.equal(reloaded.lastOutcomeUnknown, true);
  assert.equal(store.restoreArchivedAgent(ws.id, parser.id).allowed, false);
  assert.equal(store.listAgents(ws.id).some((a) => a.id === parser.id), false, 'archived agents are hidden by default');
  assert.equal(store.listAgents(ws.id, { includeArchived: true }).some((a) => a.id === parser.id), true);

  // Only a verified ack unlocks revival.
  const inspection = store.recordOutcomeInspection(ws.id, parser.id, { worktreeHead: 'abc', dirtyHash: 'd1', timelineSeq: 7 });
  assert.equal(store.acknowledgeUnknownOutcome(ws.id, parser.id, { via: 'ack-token', ackToken: inspection.ackToken, current: { worktreeHead: 'abc', dirtyHash: 'd1', timelineSeq: 7 } }).ok, true);
  const revived = store.restoreArchivedAgent(ws.id, parser.id);
  assert.equal(revived.allowed, true);
  assert.equal(revived.agent.archived, undefined);
  assert.equal(revived.agent.lastOutcomeUnknown, false);
  store.close();
});

test('crash gate: ackToken must match the inspected snapshot, is one-time, and never survives a restart', (t) => {
  let { root, store, ws, parser } = crashFixture(t);
  const snap = { worktreeHead: 'abc123', dirtyHash: 'h1', timelineSeq: 42 };

  assert.equal(store.acknowledgeUnknownOutcome(ws.id, parser.id, { via: 'ack-token', ackToken: 'guess', current: snap }).code, 'not_inspected');
  assertCode(() => store.recordOutcomeInspection(ws.id, parser.id, { ...snap, timelineSeq: -1 }), 'invalid_argument');

  // Wrong token: refused and the inspection is burned, so the real token no longer works either.
  let inspection = store.recordOutcomeInspection(ws.id, parser.id, snap);
  assert.equal(store.getAgent(ws.id, parser.id).outcomeInspection.ackToken, inspection.ackToken);
  assert.equal(store.checkAgentWake(ws.id, parser.id, 'message').allowed, false, 'inspecting alone does not unlock');
  assert.equal(store.acknowledgeUnknownOutcome(ws.id, parser.id, { via: 'ack-token', ackToken: `${inspection.ackToken}x`, current: snap }).code, 'ack_token_mismatch');
  assert.equal(store.getAgent(ws.id, parser.id).outcomeInspection, null);
  assert.equal(store.acknowledgeUnknownOutcome(ws.id, parser.id, { via: 'ack-token', ackToken: inspection.ackToken, current: snap }).code, 'not_inspected');

  // Workspace or timeline changed after the inspection: refused.
  for (const changed of [{ ...snap, worktreeHead: 'def456' }, { ...snap, dirtyHash: 'h2' }, { ...snap, timelineSeq: 43 }]) {
    inspection = store.recordOutcomeInspection(ws.id, parser.id, snap);
    assert.equal(store.acknowledgeUnknownOutcome(ws.id, parser.id, { via: 'ack-token', ackToken: inspection.ackToken, current: changed }).code, 'outcome_changed');
    assert.equal(store.getAgent(ws.id, parser.id).lastOutcomeUnknown, true);
  }

  // Tokens are process-scoped: a restart drops them.
  inspection = store.recordOutcomeInspection(ws.id, parser.id, snap);
  ({ store } = reopen(store, root));
  assert.equal(store.getAgent(ws.id, parser.id).outcomeInspection, null);
  assert.equal(store.acknowledgeUnknownOutcome(ws.id, parser.id, { via: 'ack-token', ackToken: inspection.ackToken, current: snap }).code, 'not_inspected');

  // Matching token + unchanged snapshot clears the flag atomically and is logged.
  inspection = store.recordOutcomeInspection(ws.id, parser.id, snap);
  const ok = store.acknowledgeUnknownOutcome(ws.id, parser.id, { via: 'ack-token', ackToken: inspection.ackToken, current: { ...snap } });
  assert.equal(ok.ok, true);
  assert.equal(ok.agent.lastOutcomeUnknown, false);
  assert.equal(ok.agent.outcomeInspection, null);
  assert.equal(store.checkAgentWake(ws.id, parser.id, 'message').allowed, true);
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.kind === 'agent-outcome' && e.summary.includes('outcome_acknowledged')));
  assert.equal(store.acknowledgeUnknownOutcome(ws.id, parser.id, { via: 'ack-token', ackToken: inspection.ackToken, current: snap }).code, 'not_unknown', 'token is one-time');
  assertCode(() => store.recordOutcomeInspection(ws.id, parser.id, snap), 'invalid_argument');
  store.updateAgent(ws.id, parser.id, { status: 'running' });

  // A person's UI ack is the privileged path (no token needed) and resumes the Orchestrator's wakes.
  const person = store.acknowledgeUnknownOutcome(ws.id, ws.orchestratorAgentId, { via: 'person' });
  assert.equal(person.ok, true);
  assert.equal(store.isWakeSuspended(ws.id), false);
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.kind === 'agent-outcome' && e.from === 'user'));

  // Delivery with unknown acceptance re-arms the gate without a restart.
  store.markAgentOutcomeUnknown(ws.id, parser.id, 'unknown_acceptance：投递后连接断开');
  assert.equal(store.getAgent(ws.id, parser.id).status, 'idle');
  assert.equal(store.checkAgentWake(ws.id, parser.id, 'retry').code, 'outcome_unknown_requires_ack');
  store.close();
});

test('crash gate: a computer-deleted agent can never be woken, inspected or revived', (t) => {
  const { store, ws, parser, idle } = crashFixture(t);
  const deleted = store.archiveAgent(ws.id, parser.id, { keepWorkspace: false });
  assert.equal(deleted.archived, 'computer-deleted');
  assert.equal(deleted.lastOutcomeUnknown, true, 'deleting the workspace does not clear the flag either');
  assert.equal(store.checkAgentWake(ws.id, parser.id, 'message').code, 'agent_deleted');
  assert.equal(store.restoreArchivedAgent(ws.id, parser.id).code, 'agent_deleted');
  assertCode(() => store.recordOutcomeInspection(ws.id, parser.id, { worktreeHead: null, dirtyHash: null, timelineSeq: 0 }), 'agent_deleted');
  assert.equal(store.acknowledgeUnknownOutcome(ws.id, parser.id, { via: 'ack-token', ackToken: 'x', current: { worktreeHead: null, dirtyHash: null, timelineSeq: 0 } }).code, 'agent_deleted');
  assertCode(() => store.archiveAgent(ws.id, parser.id, { keepWorkspace: true }), 'agent_deleted');
  assertCode(() => store.archiveAgent(ws.id, ws.orchestratorAgentId, { keepWorkspace: true }), 'invalid_argument');

  store.archiveAgent(ws.id, idle.id, { keepWorkspace: false });
  assert.equal(store.checkAgentWake(ws.id, idle.id, 'revive').code, 'agent_deleted');
  assertCode(() => store.updateAgent(ws.id, idle.id, { status: 'running' }), 'agent_deleted');
  // The handle of a deleted agent may be reused by a new one.
  assert.equal(store.insertAgent(ws.id, { role: 'task-agent', title: 'Idle 2', handle: 'idle', cliId: 'codex', cwd: ws.orchestratorCwd }).handle, 'idle');
  store.close();
});

// 7. Review fixes (P1 x3, P2 x3) -------------------------------------------------------------------

test('review P1-1: archiveAgent refuses running / pending / waiting agents unless forced; forcing a running turn marks it unknown', (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const mk = (handle) => store.insertAgent(ws.id, { role: 'task-agent', title: handle, handle, cliId: 'claude', cwd: root });
  const running = mk('running');
  const pending = mk('pending');
  const waiting = mk('waiting');
  store.updateAgent(ws.id, running.id, { status: 'running' });
  store.updateAgent(ws.id, pending.id, { status: 'pending', pendingMessageCount: 1 });
  store.updateAgent(ws.id, waiting.id, { waitingOn: 'ask-user' });

  for (const agent of [running, pending, waiting]) {
    for (const keepWorkspace of [true, false]) {
      assertCode(() => store.archiveAgent(ws.id, agent.id, { keepWorkspace }), 'invalid_argument');
      assertCode(() => store.archiveAgent(ws.id, agent.id, { keepWorkspace, force: false }), 'invalid_argument');
    }
    assert.equal(store.getAgent(ws.id, agent.id).archived, undefined, 'a refused archive changes nothing');
  }

  const forcedRunning = store.archiveAgent(ws.id, running.id, { keepWorkspace: true, force: true });
  assert.equal(forcedRunning.archived, 'computer-kept');
  assert.equal(forcedRunning.status, 'idle');
  assert.equal(forcedRunning.lastOutcomeUnknown, true, 'an interrupted turn has an unknown outcome');
  assert.equal(store.restoreArchivedAgent(ws.id, running.id).code, 'outcome_unknown_requires_ack');

  const forcedPending = store.archiveAgent(ws.id, pending.id, { keepWorkspace: true, force: true });
  assert.equal(forcedPending.lastOutcomeUnknown, false, 'a queued, never-started turn is not unknown');
  assert.equal(forcedPending.pendingMessageCount, 0);
  const forcedWaiting = store.archiveAgent(ws.id, waiting.id, { keepWorkspace: false, force: true });
  assert.equal(forcedWaiting.waitingOn, null);
  assert.equal(forcedWaiting.archived, 'computer-deleted');
  store.close();
});

test('review P1-2a: writes to an existing doc re-walk its stored path, so a swapped-in link (any casing) is refused; a vanished file edits as not_found', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const space = openSpace(root, store);
  const spaceRoot = join(root, 'workstreams', ws.id, 'space');
  assert.equal((await space.writeDoc({ workstreamId: ws.id, path: 'notes/a.md', content: Buffer.from('safe'), mime: 'text/markdown', actor: 'u' })).ok, true);

  // Out of band, `notes/` is replaced by a link to a directory outside the space.
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'a.md'), 'outside bytes');
  rmSync(join(spaceRoot, 'notes'), { recursive: true, force: true });
  symlinkSync(outside, join(spaceRoot, 'notes'), process.platform === 'win32' ? 'junction' : 'dir');

  for (const path of ['notes/a.md', 'NOTES/a.md', 'Notes/A.md']) {
    const write = await space.writeDoc({ workstreamId: ws.id, path, content: Buffer.from('pwn'), mime: 'text/markdown', actor: 'u', expectedVersion: 1 });
    assert.equal(write.code, 'invalid_path', `writeDoc via ${path}`);
    const edit = await space.editTextDoc({ workstreamId: ws.id, path, oldText: 'outside', newText: 'pwn', actor: 'u', baseVersion: 1 });
    assert.equal(edit.code, 'invalid_path', `editTextDoc via ${path}`);
  }
  assert.equal(readFileSync(join(outside, 'a.md'), 'utf8'), 'outside bytes', 'nothing written through the link');
  assert.deepEqual(readdirSync(outside), ['a.md']);
  assert.equal(space.resolveReadableLocalPath(ws.id, 'notes/a.md'), null);
  assert.equal(await space.getDoc(ws.id, 'notes/a.md'), null);

  // The file under an existing manifest entry vanished: edit reports not_found instead of throwing.
  await space.writeDoc({ workstreamId: ws.id, path: 'gone.md', content: Buffer.from('soon gone'), mime: 'text/markdown', actor: 'u' });
  rmSync(join(spaceRoot, 'gone.md'));
  const missing = await space.editTextDoc({ workstreamId: ws.id, path: 'gone.md', oldText: 'soon', newText: 'x', actor: 'u', baseVersion: 1 });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'not_found');
  space.close();
  store.close();
});

test('review P1-2b: reconcile drops a manifest entry only on ENOENT; EBUSY / EACCES / EPERM keep it', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  let space = openSpace(root, store);
  const spaceRoot = join(root, 'workstreams', ws.id, 'space');
  for (const name of ['busy.md', 'denied.md', 'perm.md', 'missing.md', 'ok.md']) {
    await space.writeDoc({ workstreamId: ws.id, path: name, content: Buffer.from(name), mime: 'text/markdown', actor: 'u' });
  }
  space.close();
  rmSync(join(spaceRoot, 'missing.md'));

  const failing = { 'busy.md': 'EBUSY', 'denied.md': 'EACCES', 'perm.md': 'EPERM' };
  space = new LocalSharedSpaceProvider({
    workstreamsRoot: () => join(root, 'workstreams'),
    readFile: (file) => {
      const code = Object.entries(failing).find(([name]) => file.endsWith(name))?.[1];
      if (code) throw Object.assign(new Error(`${code}: simulated`), { code });
      return readFileSync(file);
    },
  });
  assert.deepEqual((await space.listDocs(ws.id)).map((d) => d.path), ['busy.md', 'denied.md', 'ok.md', 'perm.md']);
  space.close();
  const manifest = JSON.parse(readFileSync(join(spaceRoot, '.space-manifest.json'), 'utf8'));
  assert.deepEqual(manifest.docs.map((d) => d.path).sort(), ['busy.md', 'denied.md', 'ok.md', 'perm.md']);
  assert.ok(manifest.docs.every((d) => d.version === 1), 'unreadable files are not re-versioned either');

  space = openSpace(root, store);
  assert.equal((await space.getDoc(ws.id, 'busy.md')).content.toString('utf8'), 'busy.md', 'once the lock clears the doc is intact');
  space.close();
  store.close();
});

test('review P1-3: the Orchestrator cannot inspect or ackToken-clear its own unknown outcome; only a person can', (t) => {
  const { store, ws } = crashFixture(t);
  const orch = ws.orchestratorAgentId;
  const snap = { worktreeHead: null, dirtyHash: null, timelineSeq: 0 };
  assertCode(() => store.recordOutcomeInspection(ws.id, orch, snap), 'invalid_argument');
  const viaToken = store.acknowledgeUnknownOutcome(ws.id, orch, { via: 'ack-token', ackToken: 'anything', current: snap });
  assert.equal(viaToken.ok, false);
  assert.equal(viaToken.code, 'person_ack_required');
  assert.equal(store.getAgent(ws.id, orch).lastOutcomeUnknown, true);
  assert.equal(store.isWakeSuspended(ws.id), true);
  const gate = store.checkAgentWake(ws.id, orch, 'system');
  assert.equal(gate.allowed, false);
  assert.match(gate.message, /由人/);

  assert.equal(store.acknowledgeUnknownOutcome(ws.id, orch, { via: 'person' }).ok, true);
  assert.equal(store.isWakeSuspended(ws.id), false);
  store.close();
});

test('review P2-4: a clean cold start writes nothing; a crash recovery is durable before its board events', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const agent = store.insertAgent(ws.id, { role: 'task-agent', title: 'Parser', handle: 'parser', cliId: 'claude', cwd: root });
  store.close();
  const file = join(root, 'workstreams', ws.id, WORKSTREAM_STATE_FILENAME);
  const board = join(root, 'workstreams', ws.id, WORKSTREAM_BOARD_FILENAME);
  const cleanBytes = readFileSync(file, 'utf8');
  const cleanMtime = statSync(file).mtimeMs;

  ({ store } = openStore(root));
  assert.equal(readFileSync(file, 'utf8'), cleanBytes);
  assert.equal(statSync(file).mtimeMs, cleanMtime, 'clean load does not touch workstream.json');
  assert.equal(existsSync(board), false, 'clean load logs no board event');

  store.updateAgent(ws.id, agent.id, { status: 'running' });
  assert.equal(JSON.parse(readFileSync(file)).agents.find(a => a.id === agent.id).status, 'running');
  store.close();
  ({ store } = openStore(root));
  // Before any close(): the recovered snapshot is already on disk next to its board event.
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  const persisted = onDisk.agents.find((a) => a.id === agent.id);
  assert.equal(persisted.status, 'idle');
  assert.equal(persisted.lastOutcomeUnknown, true);
  const events = readFileSync(board, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(events.map((e) => e.kind), ['agent-outcome']);
  store.close();
});

test('review P2-5: read-only space calls and refused writes never create the space/ folder', async (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const spaceRoot = join(root, 'workstreams', ws.id, 'space');
  let space = openSpace(root, store);
  assert.deepEqual(await space.listDocs(ws.id), []);
  assert.equal(await space.getDoc(ws.id, 'a.md'), null);
  assert.deepEqual(await space.listComments(ws.id), []);
  assert.equal(space.resolveReadableLocalPath(ws.id, 'a.md'), null);
  assert.equal((await space.writeDoc({ workstreamId: ws.id, path: '../x.md', content: Buffer.from('x'), mime: 'text/plain', actor: 'u' })).code, 'invalid_path');
  assert.equal((await space.writeDoc({ workstreamId: ws.id, path: 'x.exe', content: Buffer.from('x'), mime: 'application/x-msdownload', actor: 'u' })).code, 'unsupported_mime');
  assert.equal((await space.editTextDoc({ workstreamId: ws.id, path: 'x.md', oldText: 'a', newText: 'b', actor: 'u' })).code, 'not_found');
  assert.equal(existsSync(spaceRoot), false);
  space.close();

  // A read-only Workstream refuses the write before any folder is created.
  store.close();
  const file = join(root, 'workstreams', ws.id, WORKSTREAM_STATE_FILENAME);
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(original), version: 99 }));
  ({ store } = openStore(root));
  space = openSpace(root, store);
  assert.equal((await space.writeDoc({ workstreamId: ws.id, path: 'a.md', content: Buffer.from('a'), mime: 'text/markdown', actor: 'u' })).code, 'read_only');
  assert.equal(existsSync(spaceRoot), false);
  space.close();
  store.close();

  // The first accepted write creates it.
  writeFileSync(file, original);
  ({ store } = openStore(root));
  space = openSpace(root, store);
  assert.equal((await space.writeDoc({ workstreamId: ws.id, path: 'a.md', content: Buffer.from('a'), mime: 'text/markdown', actor: 'u' })).ok, true);
  assert.ok(existsSync(join(spaceRoot, 'a.md')));
  space.close();
  store.close();
});

test('review P2-6: createWorkstream({ isDefault: true }) is refused once a default Workstream exists', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const first = store.createWorkstream({ title: '未分类', orchestratorCwd: root, isDefault: true });
  assertCode(() => store.createWorkstream({ title: 'second default', orchestratorCwd: root, isDefault: true }), 'duplicate');
  assert.equal(store.ensureUncategorizedWorkstream({ orchestratorCwd: root }).id, first.id);
  ({ store } = reopen(store, root));
  assertCode(() => store.createWorkstream({ title: 'after reload', orchestratorCwd: root, isDefault: true }), 'duplicate');
  assert.equal(store.createWorkstream({ title: 'normal', orchestratorCwd: root }).isDefault, false);
  assert.equal(store.listWorkstreams().filter((w) => w.isDefault).length, 1);
  store.close();
});

test('crash-sensitive state is durable when the caller returns without closing the store', (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const worker = store.insertAgent(ws.id, { role: 'task-agent', title: 'W', handle: 'worker', cliId: 'claude', cwd: root });
  store.close();
  // Exit in the same JS turn, before pending async writes can run.
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { WorkstreamStore } from './dist-electron/workstream/workstream-store.js';
    import { AskUserQueue } from './dist-electron/workstream/ask-user-queue.js';
    const [root, id, orch, worker] = process.argv.slice(1);
    const store = new WorkstreamStore({ rootDir: () => root });
    store.load();
    const queue = new AskUserQueue(store);
    const questions = JSON.parse(process.argv[5]);
    const enqueue = () => queue.enqueue(id, { askedByAgentId: orch, questions, replacePending: true }).item;
    enqueue();
    const settled = enqueue();
    const answers = Object.fromEntries(questions.map((_, i) => [i, { selectedLabels: [], customText: 'x'.repeat(4000) }]));
    queue.answer(id, settled.id, answers);
    queue.dismiss(id, enqueue().id);
    enqueue();
    store.updateAgent(id, worker, { status: 'running' });
    store.markAgentOutcomeUnknown(id, orch, 'unknown delivery');
    process.exit(0);
  `, join(root, 'workstreams'), ws.id, ws.orchestratorAgentId, worker.id, JSON.stringify(Array.from({ length: 4 }, () => question()))]);
  const recovered = openStore(root).store;
  assert.equal(recovered.checkAgentWake(ws.id, ws.orchestratorAgentId, 'system').allowed, false);
  assert.equal(recovered.checkAgentWake(ws.id, worker.id, 'message').allowed, false);
  const items = recovered.listAskUserItems(ws.id);
  assert.deepEqual(items.map(i => i.status), ['superseded', 'answered', 'dismissed', 'pending']);
  assert.equal(items[1].answers[3].customText.length, 4000);
  assert.ok(recovered.listBoardEvents(ws.id).some(e => e.summary.startsWith('已答复') && e.summary.endsWith('…')));
  recovered.close();
});

test('each AskUser operation is on disk before notifying callers', (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const file = join(store.workstreamDir(ws.id), WORKSTREAM_STATE_FILENAME);
  const states = () => JSON.parse(readFileSync(file)).askUserQueue.map(q => q.status);
  const queue = new AskUserQueue(store);
  const ask = () => queue.enqueue(ws.id, { askedByAgentId: ws.orchestratorAgentId, questions: [question()], replacePending: true }).item;
  ask();
  assert.deepEqual(states(), ['pending']);
  const second = ask();
  assert.deepEqual(states(), ['superseded', 'pending']);
  queue.answer(ws.id, second.id, { 0: { selectedLabels: ['A'] } });
  assert.deepEqual(states(), ['superseded', 'answered']);
  queue.dismiss(ws.id, ask().id);
  assert.deepEqual(states(), ['superseded', 'answered', 'dismissed']);
  store.close();
});

test('repo identity survives rebind and a future task envelope blocks every mutation', (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  let tasks = new WorkstreamTaskStore(store);
  const old = tasks.createTask(ws.id, { title: 'old repo' });
  store.unbindRepo(ws.id, old.repoId);
  ({ store } = reopen(store, root));
  const next = store.bindRepo(ws.id, { rootPath: join(root, 'replacement'), label: ws.repos[0].label });
  tasks = new WorkstreamTaskStore(store);
  assert.notEqual(next.repoId, old.repoId);
  assert.equal(tasks.readTask(ws.id, old.id).repoId, old.repoId);
  const file = tasks.taskFile(ws.id, old.id);
  const future = JSON.stringify({ version: 2, record: { key: old.id } });
  writeFileSync(file, future);
  tasks.invalidate();
  assert.equal(tasks.isTaskReadOnly(ws.id, old.id), true);
  assert.equal(tasks.readTask(ws.id, old.id), null);
  assert.deepEqual(tasks.listTasks(ws.id), []);
  assertCode(() => tasks.updateTask(ws.id, old.id, { title: 'new' }), 'state_read_only');
  assertCode(() => tasks.deleteTask(ws.id, old.id, { purge: true }), 'state_read_only');
  assert.equal(readFileSync(file, 'utf8'), future);
  store.close();
});

test('orchestrator changes preserve capability and cwd constraints, malformed acknowledgements fail closed', (t) => {
  const { root, store, ws, parser } = crashFixture(t);
  const orch = ws.orchestratorAgentId;
  for (const cliId of ['opencode', 'pi', 'unknown-driver', undefined]) {
    assertCode(() => store.updateAgent(ws.id, orch, { cliId }), 'invalid_argument');
  }
  assertCode(() => store.updateAgent(ws.id, orch, { cwd: join(root, 'another') }), 'invalid_argument');
  assert.equal(store.updateAgent(ws.id, orch, { cliId: 'claude', cwd: ws.orchestratorCwd }).cliId, 'claude');
  for (const ack of [undefined, null, {}, { via: 'other' }]) {
    assertCode(() => store.acknowledgeUnknownOutcome(ws.id, parser.id, ack), 'invalid_argument');
    assert.equal(store.checkAgentWake(ws.id, parser.id, 'message').allowed, false);
  }
  const { ackToken } = store.recordOutcomeInspection(ws.id, parser.id, { timelineSeq: 0, dirtyHash: null, worktreeHead: null });
  assert.equal(store.acknowledgeUnknownOutcome(ws.id, parser.id, { via: 'ack-token', ackToken }).ok, false);
  assert.equal(store.getAgent(ws.id, parser.id).outcomeInspection, null);
  store.close();
});

test('space protects unindexed bytes and external edits and refuses overlapping replacements', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const provider = openSpace(root, store);
  const dir = provider.spaceRoot(ws.id);
  mkdirSync(dir);
  const file = join(dir, 'note.md');
  writeFileSync(file, 'saved before manifest');
  const write = (expectedVersion) => provider.writeDoc({ workstreamId: ws.id, path: 'note.md', mime: 'text/markdown', actor: 'a', content: Buffer.from('aaa'), expectedVersion });
  const orphan = await write();
  assert.equal(orphan.code, 'version_conflict');
  assert.equal(readFileSync(file, 'utf8'), 'saved before manifest');
  assert.equal((await provider.getDoc(ws.id, 'note.md')).doc.version, 1);
  writeFileSync(file, 'saved by editor');
  const stale = await write(1);
  assert.equal(stale.code, 'version_conflict');
  assert.equal(stale.currentVersion, 2);
  assert.equal(readFileSync(file, 'utf8'), 'saved by editor');
  assert.equal(readFileSync(join(dir, stale.conflictCopyPath), 'utf8'), 'aaa');
  assert.ok((await write(2)).ok);
  assert.equal((await provider.editTextDoc({ workstreamId: ws.id, path: 'note.md', actor: 'a', oldText: 'aa', newText: 'b' })).code, 'edit_no_match');
  assert.equal(readFileSync(file, 'utf8'), 'aaa');
  provider.close();
  store.close();
});

test('parent read-only mode views the backup manifest without repair, reconciliation or backup rotation', async (t) => {
  const root = tmpRoot(t);
  let { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  let provider = openSpace(root, store);
  const dir = provider.spaceRoot(ws.id);
  await provider.writeDoc({ workstreamId: ws.id, path: 'a.md', content: Buffer.from('old'), mime: 'text/plain', actor: 'user' });
  provider.close();
  store.close();
  writeFileSync(join(dir, 'a.md'), 'external edit');
  const file = join(dir, '.space-manifest.json');
  writeFileSync(file, '{');
  const wsFile = join(store.workstreamDir(ws.id), WORKSTREAM_STATE_FILENAME);
  writeFileSync(wsFile, JSON.stringify({ ...JSON.parse(readFileSync(wsFile)), version: WORKSTREAM_STATE_VERSION + 1 }));
  const before = readdirSync(dir).sort();
  ({ store } = openStore(root));
  provider = openSpace(root, store);
  assert.equal((await provider.listDocs(ws.id))[0].version, 1);
  assert.equal((await provider.getDoc(ws.id, 'a.md')).content.toString(), 'external edit');
  provider.close();
  assert.deepEqual(readdirSync(dir).sort(), before);
  assert.equal(readFileSync(file, 'utf8'), '{');
  store.close();
});

test('shared space validates the storage root before cold and cached access', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const cached = openSpace(root, store);
  await cached.listDocs(ws.id);
  const fixture = join(root, 'fixture');
  mkdirSync(fixture);
  symlinkSync(fixture, cached.spaceRoot(ws.id), process.platform === 'win32' ? 'junction' : 'dir');
  for (const provider of [cached, openSpace(root, store)]) {
    await assert.rejects(provider.listDocs(ws.id), { code: 'invalid_argument' });
    provider.close();
  }
  assert.deepEqual(readdirSync(fixture), []);
  store.close();
});

test('an interrupted first publication is discoverable exactly when its body was published', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const child = `
    import fs from 'node:fs';
    import { basename } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const [dir, id, point] = process.argv.slice(1);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (basename(to) !== 'first.md') return rename(from, to);
      if (point === 'after') rename(from, to);
      process.exit(0);
    };
    syncBuiltinESMExports();
    const { LocalSharedSpaceProvider } = await import('./dist-electron/workstream/local-shared-space.js');
    const space = new LocalSharedSpaceProvider({ workstreamsRoot: () => dir });
    await space.writeDoc({ workstreamId: id, path: 'first.md', content: Buffer.from('published'), mime: 'text/markdown', actor: 'author' });
    throw Error('did not reach the publication fault point');
  `;
  for (const point of ['before', 'after']) {
    execFileSync(process.execPath, ['--input-type=module', '-e', child, join(root, 'workstreams'), ws.id, point]);
    const recovered = openSpace(root, store);
    const docs = await recovered.listDocs(ws.id);
    if (point === 'before') assert.deepEqual(docs, []);
    else {
      assert.deepEqual(docs.map(d => [d.path, d.createdByAgentId, d.version]), [['first.md', 'author', 1]]);
      assert.equal((await recovered.getDoc(ws.id, 'first.md')).content.toString(), 'published');
    }
    recovered.close();
  }
  store.close();
});

test('editTextDoc judges baseVersion against the bytes on disk: an external edit becomes its own version first', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const space = openSpace(root, store);
  const file = join(root, 'workstreams', ws.id, 'space', 'plan.md');
  await space.writeDoc({ workstreamId: ws.id, path: 'plan.md', content: Buffer.from('one\ntwo\n'), mime: 'text/markdown', actor: 'author' });

  // Unrelated external line: v2 is recorded as host-recovery, the v1-based edit replays onto it as v3.
  writeFileSync(file, 'one\ntwo\nEXTERNAL\n');
  const replay = await space.editTextDoc({ workstreamId: ws.id, path: 'plan.md', oldText: 'two', newText: 'TWO', actor: 'a', baseVersion: 1 });
  assert.equal(replay.ok, true);
  assert.equal(replay.doc.version, 3);
  assert.equal(replay.doc.updatedByAgentId, 'a');
  assert.equal(readFileSync(file, 'utf8'), 'one\nTWO\nEXTERNAL\n');

  // The external edit removed the caller's original text: stale base -> conflict, external bytes kept.
  writeFileSync(file, 'rewritten outside\n');
  const stale = await space.editTextDoc({ workstreamId: ws.id, path: 'plan.md', oldText: 'TWO', newText: 'X', actor: 'a', baseVersion: 3 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'version_conflict');
  assert.equal(stale.currentVersion, 4);
  assert.equal(readFileSync(file, 'utf8'), 'rewritten outside\n');
  const doc = (await space.getDoc(ws.id, 'plan.md')).doc;
  assert.equal(doc.version, 4);
  assert.equal(doc.updatedByAgentId, 'host-recovery');
  space.close();
  store.close();
});

test('a busy file (EBUSY / EACCES / EPERM) makes writeDoc and editTextDoc return busy without throwing or writing', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  let space = openSpace(root, store);
  await space.writeDoc({ workstreamId: ws.id, path: 'locked.md', content: Buffer.from('original'), mime: 'text/markdown', actor: 'u' });
  space.close();
  const file = join(root, 'workstreams', ws.id, 'space', 'locked.md');

  for (const code of ['EBUSY', 'EACCES', 'EPERM']) {
    let locked = false;
    space = new LocalSharedSpaceProvider({
      workstreamsRoot: () => join(root, 'workstreams'),
      assertWritable: (id) => store.assertWritable(id),
      readFile: (path) => {
        if (locked && path.endsWith('locked.md')) throw Object.assign(new Error(`${code}: simulated`), { code });
        return readFileSync(path);
      },
    });
    await space.listDocs(ws.id);
    locked = true;
    const write = await space.writeDoc({ workstreamId: ws.id, path: 'locked.md', content: Buffer.from('new'), mime: 'text/markdown', actor: 'u', expectedVersion: 1 });
    assert.equal(write.ok, false);
    assert.equal(write.code, 'busy', `writeDoc ${code}`);
    const edit = await space.editTextDoc({ workstreamId: ws.id, path: 'locked.md', oldText: 'original', newText: 'x', actor: 'u', baseVersion: 1 });
    assert.equal(edit.code, 'busy', `editTextDoc ${code}`);
    assert.match(write.message, new RegExp(code));
    space.close();
    assert.equal(readFileSync(file, 'utf8'), 'original');
  }
  space = openSpace(root, store);
  assert.equal((await space.getDoc(ws.id, 'locked.md')).doc.version, 1, 'no version was minted by a refused write');
  space.close();
  store.close();
});

test('W2b §5.2.2 helpers: summarizeTaskNotes, listTasksPage pagination and formatSpaceDocTextRead edge cases', (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const tasks = new WorkstreamTaskStore(store);

  const short = summarizeTaskNotes('短备注');
  assert.deepEqual(short, { notesPreview: '短备注', notesTruncated: false });
  const chineseLong = '汉'.repeat(300);
  const clipped = summarizeTaskNotes(chineseLong);
  assert.equal(clipped.notesTruncated, true);
  assert.equal([...clipped.notesPreview].length, 240);
  assert.ok(clipped.notesPreview.endsWith('…'));

  for (let i = 0; i < 60; i += 1) {
    tasks.createTask(ws.id, { title: `Task ${i + 1}`, notes: `note ${i + 1}`, status: 'todo' });
  }
  const p1 = tasks.listTasksPage(ws.id);
  assert.equal(p1.tasks.length, 50, 'default limit is 50');
  assert.equal(p1.total, 60);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.nextCursor, 'offset:50');
  const p2 = tasks.listTasksPage(ws.id, { cursor: p1.nextCursor });
  assert.equal(p2.tasks.length, 10);
  assert.equal(p2.hasMore, false);
  assert.equal(p2.nextCursor, null);
  assert.throws(() => tasks.listTasksPage(ws.id, { cursor: 'bad-cursor' }), { code: 'invalid_argument' });
  assert.throws(() => tasks.listTasksPage(ws.id, { limit: 0 }), { code: 'invalid_argument' });

  // formatSpaceDocTextRead edge cases: empty doc, giant single line > 24 KiB, segmented read capped at 24 KiB.
  const empty = formatSpaceDocTextRead('');
  assert.deepEqual({ content: empty.content, truncated: empty.truncated, totalLines: empty.totalLines }, { content: '', truncated: false, totalLines: 0 });
  const giantLine = '中'.repeat(12_000); // 36,000 UTF-8 bytes on 1 line
  const giantPreview = formatSpaceDocTextRead(giantLine, { path: 'one-line.json' });
  assert.equal(giantPreview.truncated, true);
  assert.equal(giantPreview.totalLines, 1);
  assert.ok(Buffer.byteLength(giantPreview.content, 'utf8') <= DEFAULT_SPACE_DOC_READ_MAX_BYTES);
  const giantSeg = formatSpaceDocTextRead(giantLine, { offsetLine: 1, limitLines: 1, path: 'one-line.json' });
  assert.equal(giantSeg.truncated, true);
  assert.equal(giantSeg.hasMore, true, 'P2-04: oversized single line must report hasMore=true');
  assert.equal(giantSeg.nextOffsetLine, 1);
  assert.ok(typeof giantSeg.nextOffsetByte === 'number' && giantSeg.nextOffsetByte > 0);
  assert.ok(Buffer.byteLength(giantSeg.content, 'utf8') <= DEFAULT_SPACE_DOC_READ_MAX_BYTES);

  // P2-04: paginate through both 30,010B ASCII and 36,000B multi-byte UTF-8 single lines losslessly.
  for (const oversized of ['A'.repeat(30_010), giantLine]) {
    let rebuilt = '';
    let nextLine = 1;
    let nextByte = 0;
    let pages = 0;
    while (nextLine !== null) {
      pages += 1;
      assert.ok(pages <= 5, 'bounded pagination pages');
      const page = formatSpaceDocTextRead(oversized, {
        offsetLine: nextLine,
        offsetByte: nextByte,
        limitLines: 1,
        path: 'one-line.json',
      });
      assert.ok(Buffer.byteLength(page.content, 'utf8') <= DEFAULT_SPACE_DOC_READ_MAX_BYTES);
      rebuilt += page.content;
      if (!page.hasMore) break;
      nextLine = page.nextOffsetLine;
      nextByte = page.nextOffsetByte ?? 0;
    }
    assert.equal(rebuilt, oversized, 'P2-04: byte-offset continuation reconstructs exact giant single line');
    assert.equal(pages, 2);
  }
  assert.throws(() => formatSpaceDocTextRead('a\nb', { offsetLine: 0 }), { code: 'invalid_argument' });
  assert.throws(() => formatSpaceDocTextRead('a\nb', { offsetByte: -1 }), { code: 'invalid_argument' });
  assert.throws(() => formatSpaceDocTextRead('a\nb', { limitLines: -2 }), { code: 'invalid_argument' });

  store.close();
});

test('W2b shared space: .versions/ is reserved and text overwrites/edits record prior versions for diffing', async (t) => {
  const root = tmpRoot(t);
  const { store } = openStore(root);
  const ws = makeWorkstream(store, root);
  const space = openSpace(root, store);

  assert.equal(checkSharedSpacePath('.versions/secret.txt').ok, false);
  assert.equal((await space.writeDoc({ workstreamId: ws.id, path: '.versions/v1.txt', content: Buffer.from('x'), mime: 'text/plain', actor: 'u' })).code, 'invalid_path');

  await space.writeDoc({ workstreamId: ws.id, path: 'design.md', content: Buffer.from('v1 line\n'), mime: 'text/markdown', actor: 'orch' });
  assert.deepEqual(await space.listDocVersions(ws.id, 'design.md'), []);

  await space.writeDoc({ workstreamId: ws.id, path: 'design.md', content: Buffer.from('v2 line\n'), mime: 'text/markdown', actor: 'orch', expectedVersion: 1 });
  await space.editTextDoc({ workstreamId: ws.id, path: 'design.md', oldText: 'v2 line', newText: 'v3 line', actor: 'dev', baseVersion: 2 });

  const versions = await space.listDocVersions(ws.id, 'design.md');
  assert.deepEqual(
    versions,
    [
      { version: 1, text: 'v1 line\n' },
      { version: 2, text: 'v2 line\n' },
    ],
  );

  space.close();
  store.close();
});
