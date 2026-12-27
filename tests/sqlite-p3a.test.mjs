// SQLite P3A: orchestration data in runtime.db (Workstreams, repos, Swarms, agents, tasks, board,
// AskUser, Shared Space metadata and file intents, receipts and domain revisions) behind typed
// worker commands. Run under system Node and Electron's built-in Node (see docs/sqlite-storage.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { sqliteSharedSpace } from '../dist-electron/persistence/sqlite-shared-space.js';
import * as schema from '../dist-electron/persistence/sqlite/runtime-orchestration.js';
import { createRuntimeTables } from '../dist-electron/persistence/sqlite/runtime-sessions.js';
import { GIT_DELIVERY_CEILINGS } from '../dist-electron/agent-runtime/git-delivery-policy.js';
import { AGENT_PERMISSION_MODES } from '../dist-electron/orchestration/agent-permissions.js';

const cwd = process.cwd();
const AT = 1_700_000_000_000;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const TABLES = ['workstreams', 'workstream_repos', 'workstream_agents', 'swarms', 'tasks', 'board_events', 'ask_user_items',
  'shared_space_docs', 'shared_space_comments', 'file_operations', 'mutation_receipts', 'domain_revisions'];

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-p3a-'));
  const dir = join(root, 'profile');
  let profile = await openProfile(dir);
  t.after(async () => {
    await profile?.close().catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    root, dir, space: join(dir, 'shared-space'),
    get o() { return profile.orchestration; },
    get history() { return profile.history; },
    async close() { await profile.close(); profile = undefined; },
    async reopen() {
      await profile?.close();
      profile = await openProfile(dir);
      return profile.orchestration;
    },
    inspect(fn) {
      const db = new DatabaseSync(join(dir, 'runtime.db'), { readOnly: true });
      try { return fn(db); } finally { db.close(); }
    },
    counts() {
      return this.inspect(db => Object.fromEntries(TABLES.map(name => [name, db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n])));
    },
  };
}

const orchestratorOf = (ws) => ({
  id: `${ws}_orch`, role: 'orchestrator', title: 'Orchestrator', handle: 'orchestrator', cliId: 'codex', readOnly: false,
  workspaceMode: 'inherit', cwd: `/work/${ws}`,
});
const agentOf = (ws, name, extra = {}) => ({
  id: `${ws}_${name}`, role: 'task-agent', title: name, handle: name, cliId: 'claude', readOnly: false, workspaceMode: 'worktree',
  cwd: `/work/${ws}/${name}`, ...extra,
});
const swarmOf = (ws, id, extra = {}) => ({
  id, workstreamId: ws, mode: 'swarm', phase: 'executing', title: 'Swarm', objective: 'Build', repoRootPath: `/repos/${ws}`,
  targetBranch: 'main', budget: { maxTurnsWarning: 40, startedAt: AT }, memberCeiling: { policy: 'workspace-write', network: false }, ...extra,
});
async function makeWorkstream(o, id, extra = {}) {
  const { workstream } = await o.createWorkstream({
    id, title: `WS ${id}`, goal: 'ship', orchestratorCwd: `/work/${id}`,
    repos: [{ repoId: `repo_${id}`, label: id, rootPath: `/repos/${id}`, defaultBranch: 'main', addedAt: AT }],
    orchestrator: orchestratorOf(id), gitDeliveryConfig: { ceiling: 'local-commit', allowedRepos: [], allowedRemotes: [] }, at: AT, ...extra,
  });
  return workstream;
}
const code = (expected, label) => (error) => {
  assert.equal(error.code, expected, `${label}: ${error.message}`);
  return true;
};

test('P3A schema: a fixed default Workstream, provisional session owners, pre-P3A layouts refused, enum mirrors equal domain types', async (t) => {
  const f = await fixture(t);
  const meta = await f.o.appMeta();
  assert.equal(meta.defaultWorkstreamId, 'ws_default');
  assert.deepEqual(meta.workstreamIds, ['ws_default']);
  await assert.rejects(f.o.deleteWorkstream({ id: 'ws_default', expectedRevision: 1, at: AT }), code('CONSTRAINT', 'delete default'));
  await assert.rejects(f.o.createWorkstream({ id: 'ws_other', title: 'x', isDefault: true, orchestratorCwd: '/x', at: AT }), code('CONSTRAINT', 'second default'));

  // A P2 session can name a Workstream that has no row yet; it gets a provisional owner row.
  await f.history.writeHistory({ sessions: [{ id: 'workstream:wsa_1', kind: 'workstream-agent', workstreamId: 'ws_live', agentId: 'wsa_1',
    swarmId: null, cliId: 'codex', providerThreadId: null, createdAt: AT, updatedAt: AT, payload: null }] });
  assert.deepEqual((await f.o.listWorkstreams()).map(w => w.id), ['ws_default']);
  assert.deepEqual((await f.o.listWorkstreams({ includeProvisional: true })).map(w => [w.id, w.provisional]), [['ws_default', false], ['ws_live', true]]);
  await assert.rejects(f.o.createTask({ workstreamId: 'ws_live', title: 'early', at: AT }), code('CONFLICT', 'task on provisional'));
  await assert.rejects(f.o.setActiveWorkstream({ workstreamId: 'ws_live', at: AT }), code('CONFLICT', 'activate provisional'));
  const live = await makeWorkstream(f.o, 'ws_live');
  assert.equal(live.provisional, false);
  assert.equal(live.orchestratorAgentId, 'ws_live_orch');
  assert.equal(live.primaryRepoId, 'repo_ws_live');
  assert.equal(live.autonomy.memberCeiling.policy, 'workspace-write');
  assert.equal(f.inspect(db => db.prepare("SELECT workstream_id FROM agent_sessions WHERE id='workstream:wsa_1'").get().workstream_id), 'ws_live');
  const active = await f.o.setActiveWorkstream({ workstreamId: 'ws_live', expectedRevision: 1, at: AT });
  assert.equal(active.activeWorkstreamId, 'ws_live');
  await assert.rejects(f.o.setActiveWorkstream({ workstreamId: null, expectedRevision: 1, at: AT }), code('CONFLICT', 'stale index revision'));

  // Deleting a used Workstream: an open conversation blocks it; once closed, its history moves to the
  // default Workstream and sub-agent / member timelines go with the Workstream.
  const session = (id, kind, extra = {}) => ({ id, kind, workstreamId: 'ws_live', agentId: kind === 'direct' ? null : id, swarmId: null,
    cliId: 'codex', providerThreadId: null, createdAt: AT, updatedAt: AT, payload: null, ...extra });
  await f.history.writeHistory({ sessions: [session('agent-session-orch', 'direct'), session('swarm:m1', 'swarm-member', { swarmId: 'sw_x' })] });
  await assert.rejects(f.o.deleteWorkstream({ id: 'ws_live', expectedRevision: live.revision, at: AT }), code('CONFLICT', 'delete with an open conversation'));
  assert.equal(f.counts().workstreams, 2, 'refusal leaves the Workstream');
  await f.history.writeHistory({ sessions: [session('agent-session-orch', 'direct', { updatedAt: AT + 1, closedAt: AT + 1 })] });
  const removed = await f.o.deleteWorkstream({ id: 'ws_live', expectedRevision: live.revision, at: AT + 2 });
  assert.deepEqual([removed.deleted, removed.movedConversations, removed.removedTimelines], [true, 1, 2]);
  assert.deepEqual(f.inspect(db => db.prepare('SELECT id, workstream_id, owner_workstream FROM agent_sessions ORDER BY id').all().map(r => ({ ...r }))),
    [{ id: 'agent-session-orch', workstream_id: 'ws_default', owner_workstream: null }]);
  assert.equal((await f.o.appMeta()).activeWorkstreamId, null);
  assert.deepEqual(f.counts().workstream_agents, 0);

  // Domain unions (persistence may not import them, so the worker keeps mirrors).
  const ws = readFileSync(join(cwd, 'electron/workstream/workstream-types.ts'), 'utf8');
  const sw = readFileSync(join(cwd, 'electron/swarm/swarm-types.ts'), 'utf8');
  const quoted = (text) => [...text.matchAll(/'([^']+)'/g)].map(m => m[1]);
  const union = (src, name) => quoted(src.match(new RegExp(`export type ${name} =([^;]+);`))[1]);
  const field = (src, iface, name) => {
    const body = src.slice(src.indexOf(`export interface ${iface} `));
    return quoted(body.match(new RegExp(`\\n\\s+${name}\\??: ([^;]+);`))[1]);
  };
  const mirrors = [
    [schema.WORKSTREAM_STATUSES, field(ws, 'Workstream', 'status')],
    [schema.AGENT_ROLES, union(ws, 'WorkstreamAgentRole')],
    [schema.AGENT_STATUSES, union(ws, 'WorkstreamAgentStatus')],
    [schema.AGENT_WAITING_ON, union(ws, 'WorkstreamWaitingOn')],
    [schema.AGENT_ARCHIVE_STATES, union(ws, 'WorkstreamArchiveState')],
    [schema.AGENT_WORKSPACE_MODES, union(ws, 'AgentWorkspaceMode')],
    [schema.TASK_STATUSES, union(ws, 'WorkstreamTaskStatus')],
    [schema.TASK_EXECUTION_MODES, field(ws, 'WorkstreamTask', 'executionMode')],
    [schema.TASK_DELIVERY_TARGETS, union(ws, 'WorkstreamTaskDeliveryTarget')],
    [schema.TASK_LINK_KINDS, [...ws.slice(ws.indexOf('export type WorkstreamTaskLink ='), ws.indexOf('export type WorkstreamTaskFieldValue'))
      .matchAll(/kind: '([^']+)'/g)].map(m => m[1])],
    [schema.BOARD_EVENT_KINDS, union(ws, 'WorkstreamBoardEventKind')],
    [schema.BOARD_REF_TYPES, quoted(ws.match(/refs: Array<\{ type: ([^;]+);/)[1])],
    [schema.ASK_USER_STATUSES, field(ws, 'AskUserQueueItem', 'status')],
    [schema.SHARED_DOC_MIMES, union(ws, 'SharedDocMime')],
    [schema.COMMENT_STATUSES, field(ws, 'SharedDocComment', 'status')],
    [schema.SWARM_MODES, union(sw, 'SwarmMode')],
    [schema.SWARM_PHASES, union(sw, 'SwarmPhase')],
    [schema.SWARM_MEMBER_STATES, union(sw, 'SwarmMemberState')],
    [schema.SWARM_MEMBER_ROLE_KINDS, union(sw, 'SwarmMemberRoleKind')],
    [schema.GIT_DELIVERY_CEILINGS, [...GIT_DELIVERY_CEILINGS]],
    [schema.POLICY_CAPS, [...schema.LEGACY_POLICIES, ...AGENT_PERMISSION_MODES]],
  ];
  for (const [mirror, domain] of mirrors) assert.deepEqual([...mirror], domain);

  // A test profile created before P3A (placeholder workstreams table) is refused, never altered.
  await f.close();
  const db = new DatabaseSync(join(f.dir, 'runtime.db'));
  db.exec('ALTER TABLE workstreams DROP COLUMN goal; PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  await assert.rejects(openProfile(f.dir), code('INCOMPATIBLE', 'pre-P3A layout'));
});

test('task numbers and board seqs are allocated in the write transaction, also across contending connections', async (t) => {
  const f = await fixture(t);
  await makeWorkstream(f.o, 'ws_a');
  await makeWorkstream(f.o, 'ws_b');
  const ops = [];
  for (let i = 0; i < 40; i++) {
    for (const ws of ['ws_a', 'ws_b']) {
      ops.push(f.o.createTask({ workstreamId: ws, title: `t${i}`, at: AT + i, board: { kind: 'task-transition', from: 'host', summary: `created t${i}` } }));
      ops.push(f.o.appendBoardEvent({ workstreamId: ws, event: { kind: 'agent-message', from: 'orchestrator', summary: `m${i}` }, at: AT + i }));
    }
  }
  await Promise.all(ops);
  for (const ws of ['ws_a', 'ws_b']) {
    const { tasks } = await f.o.listTasks({ workstreamId: ws, limit: 200 });
    assert.deepEqual(tasks.map(task => task.number), range(1, 40));
    const seqs = f.inspect(db => db.prepare('SELECT seq FROM board_events WHERE workstream_id=? ORDER BY seq').all(ws).map(r => r.seq));
    assert.deepEqual(seqs, range(1, 80));
    const record = await f.o.getWorkstream({ id: ws });
    assert.equal(record.nextTaskNumber, 41);
    assert.equal(record.nextBoardSeq, 81);
  }

  // Four threads with their own connections to one WAL database race for the same counters.
  const path = join(f.root, 'contended.db');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; BEGIN');
  schema.createOrchestrationTables(db, AT);
  createRuntimeTables(db);
  db.exec('COMMIT');
  schema.orchestrationRepository(db).createWorkstream({ id: 'ws_c', title: 'Contended', orchestratorCwd: '/c', at: AT });
  db.close();
  const script = join(f.root, 'writer.mjs');
  writeFileSync(script, `
    import { workerData, parentPort } from 'node:worker_threads';
    import { DatabaseSync } from 'node:sqlite';
    const { orchestrationRepository } = await import(workerData.module);
    const db = new DatabaseSync(workerData.path);
    db.exec('PRAGMA busy_timeout=30000; PRAGMA foreign_keys=ON');
    const repo = orchestrationRepository(db);
    const numbers = [];
    for (let i = 0; i < workerData.count; i++) {
      numbers.push(repo.createTask({ workstreamId: 'ws_c', title: 'w' + workerData.worker + '-' + i, at: ${AT},
        board: { kind: 'task-transition', from: 'host', summary: 'created' } }).task.number);
    }
    db.close();
    parentPort.postMessage(numbers);
  `);
  const module = pathToFileURL(join(cwd, 'dist-electron/persistence/sqlite/runtime-orchestration.js')).href;
  const perWorker = await Promise.all(range(1, 4).map(worker => new Promise((resolve, reject) => {
    const w = new Worker(script, { workerData: { path, module, worker, count: 50 } });
    w.once('message', resolve);
    w.once('error', reject);
    w.once('exit', exit => { if (exit !== 0) reject(new Error(`writer exited ${exit}`)); });
  })));
  assert.deepEqual(perWorker.flat().sort((a, b) => a - b), range(1, 200));
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(check.prepare("SELECT number FROM tasks WHERE workstream_id='ws_c' ORDER BY number").all().map(r => r.number), range(1, 200));
    assert.deepEqual(check.prepare("SELECT seq FROM board_events WHERE workstream_id='ws_c' ORDER BY seq").all().map(r => r.seq), range(1, 200));
    assert.equal(check.prepare("SELECT count(*) AS n FROM board_events b JOIN tasks t ON t.workstream_id=b.workstream_id AND t.task_id=b.task_id").get().n, 200);
    assert.equal(check.prepare("SELECT next_task_number AS n FROM workstreams WHERE id='ws_c'").get().n, 201);
  } finally { check.close(); }
});

test('illegal enums and cross-Workstream references are refused with no row, counter or revision change', async (t) => {
  const f = await fixture(t);
  const wsA = await makeWorkstream(f.o, 'ws_a');
  await makeWorkstream(f.o, 'ws_b');
  await f.o.createAgent({ workstreamId: 'ws_b', agent: agentOf('ws_b', 'bob'), at: AT });
  await f.o.createSwarm({ swarm: swarmOf('ws_b', 'sw_b'), at: AT });
  await f.o.createTask({ workstreamId: 'ws_b', title: 'only in b', at: AT });
  await f.o.createSwarm({ swarm: swarmOf('ws_a', 'sw_a'), at: AT });
  const revisions = await f.o.orchestrationRevisions({ workstreamIds: ['ws_a', 'ws_b'] });
  const before = f.counts();
  const counters = () => f.inspect(db => db.prepare('SELECT id,next_task_number,next_board_seq,revision FROM workstreams ORDER BY id').all());
  const counters0 = counters();
  const task = (extra) => () => f.o.createTask({ workstreamId: 'ws_a', title: 'x', at: AT, ...extra });
  const agent = (extra, ws = 'ws_a') => () => f.o.createAgent({ workstreamId: ws, agent: agentOf(ws, 'zed', extra), at: AT });
  const board = (event) => () => f.o.appendBoardEvent({ workstreamId: 'ws_a', event: { from: 'host', summary: 'x', ...event }, at: AT });
  const cases = [
    ['task status', task({ status: 'blocked' })],
    ['task execution mode', task({ executionMode: 'parallel' })],
    ['task delivery target', task({ deliveryTarget: 'main' })],
    ['task link kind', task({ links: [{ kind: 'ftp', url: 'x' }] })],
    ['task field value', task({ fields: { nested: { a: 1 } } })],
    ['agent role', agent({ role: 'boss' })],
    ['agent status', agent({ status: 'sleeping' })],
    ['agent waiting on', agent({ waitingOn: 'network' })],
    ['agent workspace mode', agent({ workspaceMode: 'tmp' })],
    ['agent policy cap', agent({ policyCap: 'yolo' })],
    ['agent handle', agent({ handle: 'Bad_Handle' })],
    ['second orchestrator handle', agent({ handle: 'orchestrator' })],
    ['mesh on a task agent', agent({ mesh: { state: 'working', roleKind: 'member' } })],
    ['mesh state', agent({ role: 'swarm-member', swarmSessionId: 'sw_a', mesh: { state: 'dancing', roleKind: 'member' } })],
    ['swarm member without swarm', agent({ role: 'swarm-member' })],
    ['workstream status', () => f.o.updateWorkstream({ id: 'ws_a', expectedRevision: wsA.revision, patch: { status: 'deleted' }, at: AT })],
    ['git ceiling', () => f.o.updateWorkstream({ id: 'ws_a', expectedRevision: wsA.revision, patch: { gitDeliveryConfig: { ceiling: 'force-push' } }, at: AT })],
    ['member ceiling', () => f.o.updateWorkstream({ id: 'ws_a', expectedRevision: wsA.revision, patch: { autonomy: { memberCeiling: { policy: 'root', network: false } } }, at: AT })],
    ['board kind', board({ kind: 'chat' })],
    ['board ref type', board({ kind: 'agent-message', refs: [{ type: 'file', value: 'x' }] })],
    ['swarm mode', () => f.o.createSwarm({ swarm: swarmOf('ws_a', 'sw_bad', { mode: 'mob' }), at: AT })],
    ['swarm plan approved by an agent', () => f.o.createSwarm({ swarm: swarmOf('ws_a', 'sw_bad', { plan: { approvedBy: 'agent', approvedAt: AT } }), at: AT })],
    ['ask user without questions', () => f.o.enqueueAskUser({ workstreamId: 'ws_a', id: 'ask_1', askedByAgentId: 'ws_a_orch', questions: [], at: AT })],
    ['shared doc mime', () => f.o.beginSharedWrite({ id: 'op1', workstreamId: 'ws_a', path: 'a.html', mime: 'text/html', sizeBytes: 1,
      sha256: sha('x'), actor: 'user', newDocId: 'doc_1', at: AT })],
    ['task assignee from another Workstream', task({ assigneeAgentId: 'ws_b_bob' })],
    ['task repo from another Workstream', task({ repoId: 'repo_ws_b' })],
    ['task swarm from another Workstream', task({ swarmSessionId: 'sw_b' })],
    ['agent swarm from another Workstream', agent({ role: 'swarm-member', swarmSessionId: 'sw_b' })],
    ['agent repo from another Workstream', agent({ repoId: 'repo_ws_b' })],
    ['agent task from another Workstream (deferred, fails at COMMIT)', agent({ taskId: 'TASK-1' })],
    ['orchestrator from another Workstream', () => f.o.updateWorkstream({ id: 'ws_a', expectedRevision: wsA.revision, patch: { orchestratorAgentId: 'ws_b_orch' }, at: AT })],
    ['primary repo from another Workstream', () => f.o.updateWorkstream({ id: 'ws_a', expectedRevision: wsA.revision, patch: { primaryRepoId: 'repo_ws_b' }, at: AT })],
    ['swarm post into another Workstream', board({ kind: 'swarm-post', swarmSessionId: 'sw_b' })],
    ['board task from another Workstream', board({ kind: 'task-transition', taskId: 'TASK-1' })],
    ['question asked by another Workstream agent', () => f.o.enqueueAskUser({ workstreamId: 'ws_a', id: 'ask_2', askedByAgentId: 'ws_b_bob',
      questions: [{ header: 'h', question: 'q', context: 'c', multiSelect: false, options: [] }], at: AT })],
  ];
  for (const [label, run] of cases) await assert.rejects(run(), code('CONSTRAINT', label));
  assert.deepEqual(f.counts(), before);
  assert.deepEqual(counters(), counters0);
  assert.deepEqual(await f.o.orchestrationRevisions({ workstreamIds: ['ws_a', 'ws_b'] }), revisions);

  // Every legal value is accepted.
  for (const status of schema.TASK_STATUSES) {
    for (const deliveryTarget of schema.TASK_DELIVERY_TARGETS) {
      const { task: created } = await f.o.createTask({ workstreamId: 'ws_a', title: `${status}/${deliveryTarget}`, status, deliveryTarget, at: AT });
      assert.equal(created.completedAt, status === 'done' || status === 'canceled' ? AT : null);
    }
  }
  let n = 0;
  for (const status of schema.AGENT_STATUSES) {
    for (const waitingOn of [null, ...schema.AGENT_WAITING_ON]) {
      for (const workspaceMode of schema.AGENT_WORKSPACE_MODES) {
        const policyCap = schema.POLICY_CAPS[n % schema.POLICY_CAPS.length];
        await f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', `a${n++}`, { status, waitingOn, workspaceMode, policyCap }), at: AT });
      }
    }
  }
  for (const state of schema.SWARM_MEMBER_STATES) {
    await f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', `m-${state}`, { role: 'swarm-member', swarmSessionId: 'sw_a',
      mesh: { name: state, roleKind: 'member', state } }), at: AT });
  }
  await f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', 'ears', { role: 'listener', workspaceMode: 'none', readOnly: true }), at: AT });
  for (const kind of schema.BOARD_EVENT_KINDS) {
    const { event } = await f.o.appendBoardEvent({ workstreamId: 'ws_a', event: { kind, from: 'host', summary: kind,
      ...(kind === 'swarm-post' ? { swarmSessionId: 'sw_a', channel: 'main', post: { text: 'hi', mentions: [], channelMentions: [], refs: [], isDone: false } } : {}),
      refs: schema.BOARD_REF_TYPES.map(type => ({ type, value: '1' })) }, at: AT });
    assert.equal(event.swarmSeq, kind === 'swarm-post' ? 1 : null);
  }
  for (const phase of schema.SWARM_PHASES) {
    for (const mode of schema.SWARM_MODES) await f.o.createSwarm({ swarm: swarmOf('ws_a', `sw_${mode}_${phase}`, { mode, phase }), at: AT });
  }
  for (const status of schema.WORKSTREAM_STATUSES) {
    const current = await f.o.getWorkstream({ id: 'ws_a' });
    const { workstream } = await f.o.updateWorkstream({ id: 'ws_a', expectedRevision: current.revision, patch: { status }, at: AT + 1 });
    assert.equal(workstream.archivedAt, status === 'archived' ? AT + 1 : null);
  }
});

test('task version CAS, soft delete without number reuse, and mutation receipts', async (t) => {
  const f = await fixture(t);
  await makeWorkstream(f.o, 'ws_a');
  const { task } = await f.o.createTask({ workstreamId: 'ws_a', title: 'Write docs', at: AT });
  assert.deepEqual([task.id, task.number, task.version, task.status], ['TASK-1', 1, 1, 'todo']);
  const first = await f.o.updateTask({ workstreamId: 'ws_a', taskId: 'TASK-1', expectedVersion: 1, patch: { status: 'in_progress', notes: 'A' }, at: AT + 1 });
  assert.equal(first.task.version, 2);
  await assert.rejects(f.o.updateTask({ workstreamId: 'ws_a', taskId: 'TASK-1', expectedVersion: 1, patch: { notes: 'B' }, at: AT + 2 }), code('CONFLICT', 'stale version'));
  assert.deepEqual(await f.o.getTask({ workstreamId: 'ws_a', taskId: 'TASK-1' }).then(x => [x.notes, x.version]), ['A', 2]);
  await assert.rejects(f.o.updateTask({ workstreamId: 'ws_a', taskId: 'TASK-1', expectedVersion: 2, patch: { number: 9 }, at: AT }), code('CONSTRAINT', 'unknown field'));
  const done = await f.o.updateTask({ workstreamId: 'ws_a', taskId: 'TASK-1', expectedVersion: 2, patch: { status: 'done' }, at: AT + 3,
    board: { kind: 'task-transition', from: 'orchestrator', summary: 'done' } });
  assert.equal(done.task.completedAt, AT + 3);
  assert.equal(done.board.taskId, 'TASK-1');
  const reopened = await f.o.updateTask({ workstreamId: 'ws_a', taskId: 'TASK-1', expectedVersion: 3, patch: { status: 'todo' }, at: AT + 4 });
  assert.equal(reopened.task.completedAt, null);

  await assert.rejects(f.o.deleteTask({ workstreamId: 'ws_a', taskId: 'TASK-1', expectedVersion: 1, at: AT + 5 }), code('CONFLICT', 'stale delete'));
  const removed = await f.o.deleteTask({ workstreamId: 'ws_a', taskId: 'TASK-1', expectedVersion: 4, at: AT + 5 });
  assert.equal(removed.deleted, true);
  const again = await f.o.deleteTask({ workstreamId: 'ws_a', taskId: 'TASK-1', at: AT + 6 });
  assert.equal(again.deleted, false);
  assert.equal(again.revision, removed.revision, 'a no-op does not bump the revision');
  assert.equal(await f.o.getTask({ workstreamId: 'ws_a', taskId: 'TASK-1' }), null);
  assert.equal((await f.o.getTask({ workstreamId: 'ws_a', taskId: 'TASK-1', includeDeleted: true })).deletedAt, AT + 5);
  assert.equal((await f.o.listTasks({ workstreamId: 'ws_a' })).tasks.length, 0);
  await assert.rejects(f.o.updateTask({ workstreamId: 'ws_a', taskId: 'TASK-1', expectedVersion: 5, patch: { notes: 'C' }, at: AT }), code('MISSING', 'deleted task'));
  assert.equal((await f.o.createTask({ workstreamId: 'ws_a', title: 'Next', at: AT })).task.id, 'TASK-2');

  const mutation = { scope: 'mcp:ws_a_orch', id: 'mutation-1' };
  const once = await f.o.createTask({ workstreamId: 'ws_a', title: 'Once', at: AT + 7, mutation });
  const retry = await f.o.createTask({ workstreamId: 'ws_a', title: 'Once', at: AT + 99, mutation });
  assert.equal(retry.replayed, true);
  assert.equal(retry.task.id, once.task.id);
  assert.equal(retry.revision, once.revision);
  assert.equal(f.inspect(db => db.prepare("SELECT count(*) AS n FROM tasks WHERE title='Once'").get().n), 1);
  await assert.rejects(f.o.createTask({ workstreamId: 'ws_a', title: 'Different', at: AT, mutation }), code('CONFLICT', 'reused mutation id'));
  await assert.rejects(f.o.appendBoardEvent({ workstreamId: 'ws_a', event: { kind: 'agent-message', from: 'x', summary: 'Once' }, at: AT, mutation }), code('CONFLICT', 'other action'));
  assert.equal((await f.o.receipt(mutation)).action, 'createTask');
  assert.equal((await f.o.createTask({ workstreamId: 'ws_a', title: 'Once', at: AT, mutation: { ...mutation, scope: 'mcp:other' } })).task.id, 'TASK-4');
});

test('a command that fails mid-transaction leaves no partial rows, counters, receipts or revisions', async (t) => {
  const f = await fixture(t);
  await makeWorkstream(f.o, 'ws_a');
  await f.o.enqueueAskUser({ workstreamId: 'ws_a', id: 'ask_old', askedByAgentId: 'ws_a_orch',
    questions: [{ header: 'h', question: 'q', context: 'c', multiSelect: false, options: [] }], at: AT });
  const before = f.counts();
  const revisions = await f.o.orchestrationRevisions({ workstreamIds: ['ws_a', 'ws_half'] });
  const counters = () => f.inspect(db => db.prepare('SELECT next_task_number,next_board_seq,revision FROM workstreams ORDER BY id').all());
  const counters0 = counters();
  const mutation = { scope: 'ipc:person', id: 'half-1' };
  const half = {
    id: 'ws_half', title: 'Half', orchestratorCwd: '/half', orchestrator: orchestratorOf('ws_half'),
    repos: [{ repoId: 'repo_half', label: 'half', rootPath: '/repos/half', defaultBranch: 'main', addedAt: AT }],
    board: { kind: 'agent-message', from: 'host', summary: 'created', refs: [{ type: 'file', value: 'x' }] }, mutation, at: AT,
  };
  // The workstream, repo and orchestrator rows are written before the board event fails.
  await assert.rejects(f.o.createWorkstream(half), code('CONSTRAINT', 'late failure'));
  // A deferred foreign key fails only at COMMIT.
  await assert.rejects(f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', 'late', { taskId: 'TASK-99' }), at: AT }), code('CONSTRAINT', 'commit failure'));
  // The task number is taken and the counter bumped before the board insert fails.
  await assert.rejects(f.o.createTask({ workstreamId: 'ws_a', title: 'x', board: { kind: 'chat', from: 'host', summary: 'x' }, at: AT }), code('CONSTRAINT', 'task board'));
  // The new card goes in and supersedes the old one before the board insert fails.
  await assert.rejects(f.o.enqueueAskUser({ workstreamId: 'ws_a', id: 'ask_new', askedByAgentId: 'ws_a_orch', replacePending: true,
    questions: [{ header: 'h', question: 'q2', context: 'c', multiSelect: false, options: [] }], board: { kind: 'nope', from: 'x', summary: 'x' }, at: AT }), code('CONSTRAINT', 'ask board'));
  assert.deepEqual(f.counts(), before);
  assert.deepEqual(counters(), counters0);
  assert.deepEqual(await f.o.orchestrationRevisions({ workstreamIds: ['ws_a', 'ws_half'] }), revisions);
  assert.equal(await f.o.getWorkstream({ id: 'ws_half' }), null);
  assert.equal(await f.o.receipt(mutation), null);
  assert.equal((await f.o.listAskUser({ workstreamId: 'ws_a', status: 'pending' })).items[0].id, 'ask_old');

  // The same mutation succeeds once the input is fixed: nothing of the failed attempt was kept.
  const created = await f.o.createWorkstream({ ...half, board: { ...half.board, refs: [] }, mutation: { ...mutation, id: 'half-2' } });
  assert.equal(created.board.seq, 1);
  assert.equal((await f.o.createTask({ workstreamId: 'ws_a', title: 'ok', at: AT })).task.id, 'TASK-1');
  const revised = await f.o.orchestrationRevisions({ workstreamIds: ['ws_a', 'ws_half'] });
  assert.equal(revised.workstreams, revisions.workstreams + 1);
  assert.equal(revised.byWorkstream.ws_a, revisions.byWorkstream.ws_a + 1);
});

test('board, task and AskUser pages use keyset cursors on their indexes and keep every row', async (t) => {
  const f = await fixture(t);
  await makeWorkstream(f.o, 'ws_a');
  await makeWorkstream(f.o, 'ws_b');
  for (let i = 1; i <= 300; i++) {
    await f.o.appendBoardEvent({ workstreamId: 'ws_a', event: { kind: 'agent-message', from: 'orchestrator', summary: `a${i}` }, at: AT + i });
    if (i % 6 === 0) await f.o.appendBoardEvent({ workstreamId: 'ws_b', event: { kind: 'agent-message', from: 'orchestrator', summary: `b${i}` }, at: AT + i });
  }
  const seen = [];
  let before;
  for (;;) {
    const page = await f.o.boardPage({ workstreamId: 'ws_a', before, limit: 50 });
    assert.ok(page.events.length <= 50);
    seen.unshift(...page.events.map(e => e.seq));
    if (!page.more) break;
    before = page.cursor;
  }
  assert.deepEqual(seen, range(1, 300));
  const tail = await f.o.boardPage({ workstreamId: 'ws_a', after: 250, limit: 100 });
  assert.deepEqual([tail.events.length, tail.more, tail.cursor, tail.events[0].summary], [50, false, 300, 'a251']);
  assert.equal((await f.o.boardPage({ workstreamId: 'ws_a', limit: 100_000 })).events.length, schema.BOARD_PAGE_LIMIT);
  assert.equal(f.inspect(db => db.prepare("SELECT count(*) AS n FROM board_events WHERE workstream_id='ws_a'").get().n), 300);
  assert.equal(f.inspect(db => db.prepare("SELECT count(*) AS n FROM board_events WHERE workstream_id='ws_b'").get().n), 50);

  for (let i = 1; i <= 120; i++) await f.o.createTask({ workstreamId: 'ws_a', title: `t${i}`, status: i % 2 ? 'todo' : 'done', at: AT });
  const numbers = [];
  let after = 0;
  for (;;) {
    const page = await f.o.listTasks({ workstreamId: 'ws_a', afterNumber: after, limit: 25 });
    numbers.push(...page.tasks.map(x => x.number));
    if (!page.more) break;
    after = page.nextAfter;
  }
  assert.deepEqual(numbers, range(1, 120));
  assert.equal((await f.o.listTasks({ workstreamId: 'ws_a', statuses: ['done'], limit: 200 })).tasks.length, 60);

  for (let i = 1; i <= 30; i++) {
    await f.o.enqueueAskUser({ workstreamId: 'ws_a', id: `ask_${String(i).padStart(2, '0')}`, askedByAgentId: 'ws_a_orch', at: AT + (i % 3),
      questions: [{ header: 'h', question: `q${i}`, context: 'c', multiSelect: false, options: [] }] });
  }
  const asked = [];
  let cursor = null;
  for (;;) {
    const page = await f.o.listAskUser({ workstreamId: 'ws_a', status: 'pending', limit: 7, after: cursor });
    asked.push(...page.items.map(x => x.id));
    if (!page.more) break;
    cursor = page.cursor;
  }
  assert.equal(asked.length, 30);
  assert.equal(new Set(asked).size, 30);

  const plan = (query, ...args) => f.inspect(db => db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args).map(r => r.detail).join('\n'));
  const board = plan('SELECT * FROM board_events WHERE workstream_id=? AND seq<? ORDER BY seq DESC LIMIT ?', 'ws_a', 100, 51);
  assert.match(board, /SEARCH board_events USING PRIMARY KEY \(workstream_id=\? AND seq<\?\)/);
  const forward = plan('SELECT * FROM board_events WHERE workstream_id=? AND seq>? ORDER BY seq LIMIT ?', 'ws_a', 100, 51);
  assert.match(forward, /SEARCH board_events USING PRIMARY KEY \(workstream_id=\? AND seq>\?\)/);
  const tasks = plan('SELECT * FROM tasks WHERE workstream_id=? AND (? OR deleted_at IS NULL) AND number>? ORDER BY number LIMIT ?', 'ws_a', 0, 0, 26);
  assert.match(tasks, /SEARCH tasks USING (INDEX sqlite_autoindex_tasks_1|PRIMARY KEY) \(workstream_id=\? AND number>\?\)/);
  const asks = plan('SELECT * FROM ask_user_items WHERE workstream_id=? AND status=? AND (created_at,id) > (?,?) ORDER BY created_at, id LIMIT ?', 'ws_a', 'pending', 0, '', 8);
  assert.match(asks, /SEARCH ask_user_items USING INDEX ask_user_status \(workstream_id=\? AND status=\?/);
  for (const text of [board, forward, tasks, asks]) assert.doesNotMatch(text, /TEMP B-TREE|^SCAN/m);
});

test('agent records keep outcome-unknown evidence through archive and restore, and handles stay unique among live agents', async (t) => {
  const f = await fixture(t);
  await makeWorkstream(f.o, 'ws_a');
  await f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', 'dev', { status: 'running' }), at: AT });
  await assert.rejects(f.o.archiveAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', state: 'computer-kept', at: AT }), code('CONFLICT', 'busy archive'));
  await assert.rejects(f.o.archiveAgent({ workstreamId: 'ws_a', agentId: 'ws_a_orch', state: 'computer-kept', force: true, at: AT }), code('CONSTRAINT', 'orchestrator'));
  const forced = await f.o.archiveAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', state: 'computer-kept', force: true, error: 'interrupted', at: AT + 1 });
  assert.deepEqual([forced.agent.archived, forced.agent.status, forced.agent.lastOutcomeUnknown, forced.agent.lastOutcomeUnknownAt, forced.agent.lastError],
    ['computer-kept', 'idle', true, AT + 1, 'interrupted']);
  await assert.rejects(f.o.restoreAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', at: AT + 2 }), code('CONFLICT', 'revive while unknown'));
  await assert.rejects(f.o.updateAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', patch: { status: 'running' }, at: AT }), code('CONFLICT', 'run while unknown'));
  await assert.rejects(f.o.updateAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', patch: { status: 'pending' }, at: AT }), code('CONFLICT', 'queue while unknown'));
  await assert.rejects(f.o.clearOutcomeUnknown({ workstreamId: 'ws_a', agentId: 'ws_a_dev', proof: { kind: 'person-message', submittedAt: AT }, at: AT }), code('CONFLICT', 'old message'));
  await assert.rejects(f.o.updateAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', patch: { lastOutcomeUnknown: false }, at: AT }), code('CONSTRAINT', 'gated field'));
  const ack = (token, current) => f.o.clearOutcomeUnknown({ workstreamId: 'ws_a', agentId: 'ws_a_dev', proof: { kind: 'ack-token', token, current }, at: AT + 4 });
  assert.equal((await ack('guess')).code, 'not_inspected');
  const snapshot = { worktreeHead: 'abc', dirtyHash: null, timelineSeq: 3 };
  const inspect = (token) => f.o.issueOutcomeInspection({ workstreamId: 'ws_a', agentId: 'ws_a_dev', inspection: { ackToken: token, ...snapshot }, at: AT + 3 });
  // A failed token attempt commits the burn: the right token no longer works afterwards.
  await inspect('tok-1');
  const wrong = await ack('tok-2', snapshot);
  assert.deepEqual([wrong.cleared, wrong.code, wrong.agent.outcomeInspection, wrong.agent.lastOutcomeUnknown], [false, 'ack_token_mismatch', null, true]);
  assert.equal((await ack('tok-1', snapshot)).code, 'not_inspected');
  await inspect('tok-2');
  assert.equal((await ack('tok-2', { ...snapshot, timelineSeq: 4 })).code, 'outcome_changed');
  assert.equal((await ack('tok-2', snapshot)).code, 'not_inspected');
  await inspect('tok-3');
  const cleared = await ack('tok-3', snapshot);
  assert.deepEqual([cleared.cleared, cleared.agent.lastOutcomeUnknown, cleared.agent.outcomeInspection, cleared.agent.lastError], [true, false, null, null]);
  assert.equal((await ack('tok-3', snapshot)).code, 'not_unknown');
  await assert.rejects(f.o.issueOutcomeInspection({ workstreamId: 'ws_a', agentId: 'ws_a_dev', inspection: { ackToken: 't' }, at: AT }), code('CONFLICT', 'not unknown'));
  const restored = await f.o.restoreAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', at: AT + 5 });
  assert.deepEqual([restored.agent.archived, restored.agent.lastOutcomeUnknown], [null, false]);

  // The orchestrator's own unknown outcome is cleared only by the person.
  const orch = await f.o.markOutcomeUnknown({ workstreamId: 'ws_a', agentId: 'ws_a_orch', error: 'crash', at: AT + 5 });
  assert.equal(orch.agent.status, 'idle');
  await assert.rejects(f.o.issueOutcomeInspection({ workstreamId: 'ws_a', agentId: 'ws_a_orch', inspection: { ackToken: 'o' }, at: AT }), code('CONSTRAINT', 'orchestrator token'));
  assert.equal((await f.o.clearOutcomeUnknown({ workstreamId: 'ws_a', agentId: 'ws_a_orch', proof: { kind: 'ack-token', token: 'o', current: {} }, at: AT })).code, 'person_ack_required');
  assert.equal((await f.o.clearOutcomeUnknown({ workstreamId: 'ws_a', agentId: 'ws_a_orch', proof: { kind: 'person-ui' }, at: AT + 6 })).cleared, true);

  // Marking a running agent unknown stops it; a forced archive without a message keeps the last error.
  await f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', 'ops', { status: 'running', lastError: 'earlier failure' }), at: AT });
  const ops = await f.o.archiveAgent({ workstreamId: 'ws_a', agentId: 'ws_a_ops', state: 'computer-kept', force: true, at: AT + 6 });
  assert.deepEqual([ops.agent.lastOutcomeUnknown, ops.agent.lastError, ops.agent.status], [true, 'earlier failure', 'idle']);

  // A deleted workspace drops the inspection token but keeps the flag; the handle becomes free; no revival.
  await f.o.markOutcomeUnknown({ workstreamId: 'ws_a', agentId: 'ws_a_dev', error: 'crash', at: AT + 5 });
  await inspect('tok-4');
  await assert.rejects(f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', 'dev2', { handle: 'dev' }), at: AT }), code('CONSTRAINT', 'live handle'));
  const deleted = await f.o.archiveAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', state: 'computer-deleted', at: AT + 7 });
  assert.deepEqual([deleted.agent.archived, deleted.agent.lastOutcomeUnknown, deleted.agent.outcomeInspection], ['computer-deleted', true, null]);
  await assert.rejects(f.o.archiveAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', state: 'computer-kept', at: AT }), code('CONFLICT', 'undelete'));
  await assert.rejects(f.o.issueOutcomeInspection({ workstreamId: 'ws_a', agentId: 'ws_a_dev', inspection: { ackToken: 't' }, at: AT }), code('CONFLICT', 'deleted inspection'));
  await f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', 'dev2', { handle: 'dev' }), at: AT });
  const person = await f.o.clearOutcomeUnknown({ workstreamId: 'ws_a', agentId: 'ws_a_dev', proof: { kind: 'person-message', submittedAt: AT + 8 }, at: AT + 8 });
  assert.equal(person.cleared, true);
  await assert.rejects(f.o.restoreAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', at: AT + 9 }), code('CONFLICT', 'revive deleted workspace'));
  await assert.rejects(f.o.updateAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', patch: { status: 'running' }, at: AT }), code('CONFLICT', 'run deleted'));
  assert.deepEqual((await f.o.listAgents({ workstreamId: 'ws_a' })).map(a => a.id).sort(), ['ws_a_dev2', 'ws_a_orch']);
  assert.equal((await f.o.listAgents({ workstreamId: 'ws_a', includeArchived: true })).length, 4);
});

test('AskUser cards supersede, settle once, and only the asker withdraws', async (t) => {
  const f = await fixture(t);
  await makeWorkstream(f.o, 'ws_a');
  await f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', 'dev'), at: AT });
  await f.o.createTask({ workstreamId: 'ws_a', title: 'T', at: AT });
  const q = (text) => [{ header: 'h', question: text, context: 'c', multiSelect: false, options: [{ label: 'A', description: 'a' }] }];
  await f.o.enqueueAskUser({ workstreamId: 'ws_a', id: 'ask_1', askedByAgentId: 'ws_a_dev', taskId: 'TASK-1', questions: q('one'), at: AT });
  await f.o.enqueueAskUser({ workstreamId: 'ws_a', id: 'ask_2', askedByAgentId: 'ws_a_orch', questions: q('other'), at: AT });
  const replaced = await f.o.enqueueAskUser({ workstreamId: 'ws_a', id: 'ask_3', askedByAgentId: 'ws_a_dev', taskId: 'TASK-1', replacePending: true,
    questions: q('two'), at: AT + 1, board: { kind: 'ask-user', from: 'dev', summary: 'asked' } });
  assert.deepEqual(replaced.superseded, ['ask_1']);
  const pending = (await f.o.listAskUser({ workstreamId: 'ws_a', status: 'pending' })).items.map(x => x.id);
  assert.deepEqual(pending, ['ask_2', 'ask_3']);
  const old = (await f.o.listAskUser({ workstreamId: 'ws_a', status: 'superseded' })).items[0];
  assert.deepEqual([old.id, old.supersededById], ['ask_1', 'ask_3']);
  await assert.rejects(f.o.settleAskUser({ workstreamId: 'ws_a', id: 'ask_3', status: 'withdrawn', byAgentId: 'ws_a_orch', at: AT }), code('CONFLICT', 'not asker'));
  await assert.rejects(f.o.settleAskUser({ workstreamId: 'ws_a', id: 'ask_3', status: 'expired', at: AT }), code('CONSTRAINT', 'bad status'));
  const answered = await f.o.settleAskUser({ workstreamId: 'ws_a', id: 'ask_3', status: 'answered', answers: { 0: { selectedLabels: ['A'] } }, at: AT + 2 });
  assert.deepEqual([answered.item.status, answered.item.answers[0].selectedLabels, answered.item.answeredAt], ['answered', ['A'], AT + 2]);
  await assert.rejects(f.o.settleAskUser({ workstreamId: 'ws_a', id: 'ask_3', status: 'dismissed', at: AT }), code('CONFLICT', 'settled twice'));
  await f.o.settleAskUser({ workstreamId: 'ws_a', id: 'ask_2', status: 'withdrawn', byAgentId: 'ws_a_orch', at: AT + 3 });
  await assert.rejects(f.o.enqueueAskUser({ workstreamId: 'ws_a', id: 'ask_4', askedByAgentId: 'ws_a_dev', supersedes: ['ask_2'], questions: q('x'), at: AT }), code('MISSING', 'supersede settled'));
  assert.equal(f.inspect(db => db.prepare('SELECT count(*) AS n FROM ask_user_items').get().n), 3, 'no destructive cap or cleanup');
});

test('Shared Space: intent and hashes before bytes, CAS, outside-edit conflicts keep both sides, restart recovery by hash', async (t) => {
  const f = await fixture(t);
  await makeWorkstream(f.o, 'ws_a');
  let space = sqliteSharedSpace(f.o, f.space, { now: () => AT });
  const file = (path) => join(f.space, 'ws_a', ...path.split('/'));
  const staging = () => (existsSync(join(f.space, 'ws_a', '.staging')) ? readdirSync(join(f.space, 'ws_a', '.staging')) : []);

  const created = await space.write({ workstreamId: 'ws_a', path: 'notes/Plan.md', content: '# v1\n', mime: 'text/markdown', actor: 'ws_a_orch',
    board: { kind: 'doc-published', from: 'orchestrator', summary: 'Plan v1', refs: [{ type: 'doc', value: 'notes/Plan.md' }] } });
  assert.equal(created.ok, true);
  assert.deepEqual([created.doc.version, created.doc.sha256, created.doc.sizeBytes], [1, sha('# v1\n'), 5]);
  assert.equal(readFileSync(file('notes/Plan.md'), 'utf8'), '# v1\n');
  assert.deepEqual(await f.o.pendingSharedWrites(), []);
  assert.deepEqual(staging(), []);
  assert.equal((await f.o.boardPage({ workstreamId: 'ws_a' })).events.at(-1).kind, 'doc-published');

  const stale = await space.write({ workstreamId: 'ws_a', path: 'notes/plan.md', content: 'lost', mime: 'text/markdown', actor: 'x' });
  assert.deepEqual(stale, { ok: false, code: 'version_conflict', currentVersion: 1 });
  const v2 = await space.write({ workstreamId: 'ws_a', path: 'notes/plan.md', content: '# v2\n', mime: 'text/markdown', actor: 'x', expectedVersion: 1 });
  assert.deepEqual([v2.ok, v2.doc.version, v2.doc.path], [true, 2, 'notes/Plan.md']);
  assert.equal(readFileSync(file('notes/Plan.md'), 'utf8'), '# v2\n');
  for (const bad of ['../escape.md', '.staging/x', 'a/../b.md', 'C:/x.md', '.conflicts/x.md', 'x.md.aha-guarded']) {
    await assert.rejects(space.write({ workstreamId: 'ws_a', path: bad, content: 'x', mime: 'text/plain', actor: 'x' }), code('CONSTRAINT', bad));
  }

  // Outside edit before our write: the outside bytes stay, ours go to .conflicts, the doc records the disk version.
  writeFileSync(file('notes/Plan.md'), 'edited in an editor\n');
  assert.equal((await space.read({ workstreamId: 'ws_a', path: 'notes/plan.md' })).matches, false);
  const clash = await space.write({ workstreamId: 'ws_a', path: 'notes/plan.md', content: '# v3\n', mime: 'text/markdown', actor: 'x', expectedVersion: 2 });
  assert.equal(clash.ok, false);
  assert.equal(clash.code, 'conflict');
  assert.equal(clash.currentVersion, 3);
  assert.equal(clash.doc.updatedByAgentId, 'host-recovery');
  assert.equal(clash.doc.sha256, sha('edited in an editor\n'));
  assert.equal(readFileSync(file('notes/Plan.md'), 'utf8'), 'edited in an editor\n');
  assert.match(clash.conflictCopy, /^\.conflicts\/notes\/Plan\.conflict-\d+-[0-9a-f]{8}\.md$/);
  assert.equal(readFileSync(join(f.space, 'ws_a', ...clash.conflictCopy.split('/')), 'utf8'), '# v3\n');
  const conflicts = await f.o.sharedConflicts({ workstreamId: 'ws_a' });
  assert.deepEqual([conflicts.length, conflicts[0].state, conflicts[0].diskSha, conflicts[0].conflictCopy], [1, 'conflict', sha('edited in an editor\n'), clash.conflictCopy]);
  assert.equal((await space.read({ workstreamId: 'ws_a', path: 'notes/plan.md' })).matches, true);

  // One pending intent per target: a second writer is refused until it settles.
  const begin = (id, content, expectedVersion, path = 'notes/plan.md') => f.o.beginSharedWrite({
    id, workstreamId: 'ws_a', path, mime: 'text/markdown', sizeBytes: Buffer.byteLength(content), sha256: sha(content), actor: 'ws_a_orch',
    expectedVersion, newDocId: `doc_${id}`, at: AT, board: { kind: 'doc-published', from: 'orchestrator', summary: id } });
  const stage = (id, content) => {
    mkdirSync(join(f.space, 'ws_a', '.staging'), { recursive: true });
    writeFileSync(join(f.space, 'ws_a', '.staging', id), content);
  };
  assert.equal((await begin('opA', 'published before crash', 3)).ok, true);
  await assert.rejects(space.write({ workstreamId: 'ws_a', path: 'notes/plan.md', content: 'x', mime: 'text/markdown', actor: 'x', expectedVersion: 3 }), code('CONFLICT', 'pending intent'));
  // Crash A: bytes published, finish never committed.
  stage('opA', 'published before crash');
  writeFileSync(file('notes/Plan.md'), 'published before crash');
  // Crash B: intent committed, nothing published (new document).
  assert.equal((await begin('opB', 'never published', undefined, 'drafts/b.md')).ok, true);
  stage('opB', 'never published');
  // Crash C: intent committed, then someone else wrote the target before our publish.
  await space.write({ workstreamId: 'ws_a', path: 'drafts/c.md', content: 'c1', mime: 'text/markdown', actor: 'x' });
  assert.equal((await begin('opC', 'ours', 1, 'drafts/c.md')).ok, true);
  stage('opC', 'ours');
  writeFileSync(file('drafts/c.md'), 'theirs');
  // Crash D: died mid-swap with the old bytes parked beside the target.
  await space.write({ workstreamId: 'ws_a', path: 'drafts/d.md', content: 'd1', mime: 'text/markdown', actor: 'x' });
  assert.equal((await begin('opD', 'd2', 1, 'drafts/d.md')).ok, true);
  stage('opD', 'd2');
  renameSync(file('drafts/d.md'), `${file('drafts/d.md')}.aha-guarded`);
  stage('orphan', 'no intent owns this');
  const boardBefore = (await f.o.getWorkstream({ id: 'ws_a' })).nextBoardSeq;

  const o = await f.reopen();
  space = sqliteSharedSpace(o, f.space, { now: () => AT + 10 });
  const settled = await space.recover();
  assert.deepEqual(settled, { applied: ['ws_a/notes/Plan.md'], unchanged: ['ws_a/drafts/b.md', 'ws_a/drafts/d.md'], conflict: ['ws_a/drafts/c.md'] });
  assert.deepEqual(await o.pendingSharedWrites(), []);
  assert.deepEqual(staging(), []);
  const a = await o.getSharedDoc({ workstreamId: 'ws_a', path: 'notes/plan.md' });
  assert.deepEqual([a.version, a.sha256], [4, sha('published before crash')]);
  assert.equal((await o.getWorkstream({ id: 'ws_a' })).nextBoardSeq, boardBefore + 1, 'the intent board event lands with the finish');
  assert.equal(await o.getSharedDoc({ workstreamId: 'ws_a', path: 'drafts/b.md' }), null);
  assert.equal(existsSync(file('drafts/b.md')), false);
  const c = await o.getSharedDoc({ workstreamId: 'ws_a', path: 'drafts/c.md' });
  assert.deepEqual([c.version, c.sha256, c.updatedByAgentId], [2, sha('theirs'), 'host-recovery']);
  assert.equal(readFileSync(file('drafts/c.md'), 'utf8'), 'theirs');
  const cConflict = (await o.sharedConflicts({ workstreamId: 'ws_a' })).find(x => x.id === 'opC');
  assert.equal(readFileSync(join(f.space, 'ws_a', ...cConflict.conflictCopy.split('/')), 'utf8'), 'ours');
  assert.equal(readFileSync(file('drafts/d.md'), 'utf8'), 'd1');
  assert.equal(existsSync(`${file('drafts/d.md')}.aha-guarded`), false);
  assert.equal((await o.getSharedDoc({ workstreamId: 'ws_a', path: 'drafts/d.md' })).version, 1);

  // Binary bodies and comments.
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255]);
  const image = await space.write({ workstreamId: 'ws_a', path: 'img/shot.png', content: png, mime: 'image/png', actor: 'user' });
  assert.deepEqual([image.ok, image.doc.sha256], [true, sha(png)]);
  assert.deepEqual((await space.read({ workstreamId: 'ws_a', path: 'img/shot.png' })).content, png);
  const comment = await o.addSharedComment({ workstreamId: 'ws_a', id: 'cmt_1', docPath: 'NOTES/plan.md', anchorText: 'v1', author: 'user', body: 'Looks good', at: AT });
  assert.deepEqual([comment.comment.docPath, comment.comment.status], ['notes/Plan.md', 'open']);
  const resolved = await o.resolveSharedComment({ workstreamId: 'ws_a', id: 'cmt_1', at: AT + 1 });
  const again = await o.resolveSharedComment({ workstreamId: 'ws_a', id: 'cmt_1', at: AT + 2 });
  assert.deepEqual([resolved.comment.resolvedAt, again.revision], [AT + 1, resolved.revision]);
  assert.deepEqual((await o.listSharedDocs({ workstreamId: 'ws_a', prefix: 'drafts/' })).map(d => d.path), ['drafts/c.md', 'drafts/d.md']);
  assert.deepEqual((await o.listSharedComments({ workstreamId: 'ws_a', docPath: 'notes/plan.md' })).map(x => x.id), ['cmt_1']);

  // Storage outage after publish: the write fails, the intent and staged bytes stay for recovery to settle.
  const outage = sqliteSharedSpace({ ...o, finishSharedWrite: async () => { throw Object.assign(new Error('worker down'), { code: 'IO' }); } }, f.space, { now: () => AT + 20 });
  await assert.rejects(outage.write({ workstreamId: 'ws_a', path: 'drafts/e.md', content: 'e1', mime: 'text/markdown', actor: 'x' }), /worker down/);
  assert.equal((await o.pendingSharedWrites()).length, 1);
  assert.equal(staging().length, 1);
  assert.equal(readFileSync(file('drafts/e.md'), 'utf8'), 'e1');
  assert.deepEqual(await space.recover(), { applied: ['ws_a/drafts/e.md'], unchanged: [], conflict: [] });
  assert.deepEqual([(await o.getSharedDoc({ workstreamId: 'ws_a', path: 'drafts/e.md' })).version, staging().length], [1, 0]);
});

test('review regressions: unbound repos, placeholder promotion, deleted tasks by status, strict patches, no-op revisions', async (t) => {
  const f = await fixture(t);
  await makeWorkstream(f.o, 'ws_a');
  await f.o.bindRepo({ workstreamId: 'ws_a', repo: { repoId: 'repo_old', label: 'old', rootPath: '/repos/old', defaultBranch: 'main', addedAt: AT }, at: AT });
  await f.o.unbindRepo({ workstreamId: 'ws_a', repoId: 'repo_old', at: AT });
  const { task } = await f.o.createTask({ workstreamId: 'ws_a', title: 'T', at: AT });
  await f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', 'dev'), at: AT });
  const before = f.counts();
  const wsRevision = (await f.o.getWorkstream({ id: 'ws_a' })).revision;
  for (const [label, run] of [
    ['agent on unbound repo', () => f.o.createAgent({ workstreamId: 'ws_a', agent: agentOf('ws_a', 'x', { repoId: 'repo_old' }), at: AT })],
    ['agent moved to unbound repo', () => f.o.updateAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', patch: { repoId: 'repo_old' }, at: AT })],
    ['task on unbound repo', () => f.o.createTask({ workstreamId: 'ws_a', title: 'x', repoId: 'repo_old', at: AT })],
    ['task moved to unbound repo', () => f.o.updateTask({ workstreamId: 'ws_a', taskId: task.id, expectedVersion: 1, patch: { repoId: 'repo_old' }, at: AT })],
    ['unknown workstream field', () => f.o.updateWorkstream({ id: 'ws_a', expectedRevision: wsRevision, patch: { nextTaskNumber: 1 }, at: AT })],
    ['unknown autonomy field', () => f.o.updateWorkstream({ id: 'ws_a', expectedRevision: wsRevision, patch: { autonomy: { superUser: true } }, at: AT })],
  ]) await assert.rejects(run(), code('CONSTRAINT', label));
  assert.deepEqual(f.counts(), before);
  assert.equal((await f.o.getWorkstream({ id: 'ws_a' })).revision, wsRevision);
  assert.equal((await f.o.updateAgent({ workstreamId: 'ws_a', agentId: 'ws_a_dev', patch: { repoId: 'repo_ws_a' }, at: AT })).agent.repoId, 'repo_ws_a');

  // A soft-deleted task stays visible to includeDeleted with or without a status filter.
  await f.o.deleteTask({ workstreamId: 'ws_a', taskId: task.id, at: AT });
  assert.equal((await f.o.listTasks({ workstreamId: 'ws_a', statuses: ['todo'] })).tasks.length, 0);
  assert.deepEqual((await f.o.listTasks({ workstreamId: 'ws_a', statuses: ['todo'], includeDeleted: true })).tasks.map(x => x.id), [task.id]);

  // A placeholder promoted later is ordered after older Workstreams and cannot claim the default.
  await makeWorkstream(f.o, 'ws_b');
  await f.history.writeHistory({ sessions: [{ id: 'workstream:late', kind: 'workstream-agent', workstreamId: 'ws_late', agentId: 'late',
    swarmId: null, cliId: 'codex', providerThreadId: null, createdAt: AT, updatedAt: AT, payload: null }] });
  await assert.rejects(f.o.createWorkstream({ id: 'ws_late', title: 'late', isDefault: true, orchestratorCwd: '/x', at: AT }), code('CONSTRAINT', 'placeholder as default'));
  await f.o.createWorkstream({ id: 'ws_late', title: 'late', orchestratorCwd: '/x', at: AT + 1 });
  assert.deepEqual((await f.o.listWorkstreams()).map(w => w.id), ['ws_default', 'ws_a', 'ws_b', 'ws_late']);

  // Dropping an unpublished intent changes no domain data, so the revision stays.
  const rev = (await f.o.orchestrationRevisions({ workstreamIds: ['ws_a'] })).byWorkstream.ws_a;
  await f.o.beginSharedWrite({ id: 'op1', workstreamId: 'ws_a', path: 'a.md', mime: 'text/markdown', sizeBytes: 1, sha256: sha('a'), actor: 'x', newDocId: 'doc_op1', at: AT });
  const dropped = await f.o.abortSharedWrite({ id: 'op1', outcome: 'unchanged', disk: null, at: AT });
  assert.equal(dropped.revision, rev);
  assert.equal((await f.o.orchestrationRevisions({ workstreamIds: ['ws_a'] })).byWorkstream.ws_a, rev);
});

test('Shared Space review regressions: conflict copy survives a failed abort, identical rewrite after a crash stays unchanged', async (t) => {
  const f = await fixture(t);
  await makeWorkstream(f.o, 'ws_a');
  const file = (path) => join(f.space, 'ws_a', ...path.split('/'));
  const conflictsDir = join(f.space, 'ws_a', '.conflicts', 'notes');
  const space = sqliteSharedSpace(f.o, f.space, { now: () => AT });
  await space.write({ workstreamId: 'ws_a', path: 'notes/spec.md', content: 'v1', mime: 'text/markdown', actor: 'x' });

  // One failed abort: the retry inside the same write still finds the moved copy.
  let failures = 1;
  const flaky = { ...f.o, abortSharedWrite: async (...args) => {
    if (failures-- > 0) throw Object.assign(new Error('transient'), { code: 'BUSY' });
    return f.o.abortSharedWrite(...args);
  } };
  writeFileSync(file('notes/spec.md'), 'outside');
  const once = await sqliteSharedSpace(flaky, f.space, { now: () => AT + 1 }).write({ workstreamId: 'ws_a', path: 'notes/spec.md', content: 'ours-1', mime: 'text/markdown', actor: 'x', expectedVersion: 1 });
  assert.equal(once.code, 'conflict');
  assert.ok(once.conflictCopy, 'conflict copy recorded');
  assert.equal(readFileSync(join(f.space, 'ws_a', ...once.conflictCopy.split('/')), 'utf8'), 'ours-1');
  assert.deepEqual(readdirSync(conflictsDir).length, 1, 'no orphan copy');

  // Both attempts fail: the write throws, the intent stays, and restart recovery links the same copy.
  failures = 2;
  writeFileSync(file('notes/spec.md'), 'outside again');
  await assert.rejects(sqliteSharedSpace(flaky, f.space, { now: () => AT + 2 }).write({ workstreamId: 'ws_a', path: 'notes/spec.md', content: 'ours-2',
    mime: 'text/markdown', actor: 'x', expectedVersion: 2 }), /transient/);
  assert.equal((await f.o.pendingSharedWrites()).length, 1);
  assert.deepEqual(await space.recover(), { applied: [], unchanged: [], conflict: ['ws_a/notes/spec.md'] });
  const second = (await f.o.sharedConflicts({ workstreamId: 'ws_a' })).find(c => c.conflictCopy !== once.conflictCopy);
  assert.ok(second.conflictCopy, 'recovery found the moved copy');
  assert.equal(readFileSync(join(f.space, 'ws_a', ...second.conflictCopy.split('/')), 'utf8'), 'ours-2');
  assert.equal(readdirSync(conflictsDir).length, 2);
  assert.equal(readFileSync(file('notes/spec.md'), 'utf8'), 'outside again');

  // Crash after the intent of an identical rewrite, before staging: the disk cannot prove a publish.
  const doc = await f.o.getSharedDoc({ workstreamId: 'ws_a', path: 'notes/spec.md' });
  const nextSeq = (await f.o.getWorkstream({ id: 'ws_a' })).nextBoardSeq;
  const begun = await f.o.beginSharedWrite({ id: 'same', workstreamId: 'ws_a', path: 'notes/spec.md', mime: 'text/plain', sizeBytes: doc.sizeBytes,
    sha256: doc.sha256, actor: 'y', expectedVersion: doc.version, newDocId: 'doc_same', at: AT + 3, board: { kind: 'doc-published', from: 'y', summary: 'same' } });
  assert.equal(begun.ok, true);
  assert.deepEqual(await space.recover(), { applied: [], unchanged: ['ws_a/notes/spec.md'], conflict: [] });
  const after = await f.o.getSharedDoc({ workstreamId: 'ws_a', path: 'notes/spec.md' });
  assert.deepEqual([after.version, after.mime, after.updatedByAgentId], [doc.version, doc.mime, doc.updatedByAgentId]);
  assert.equal((await f.o.getWorkstream({ id: 'ws_a' })).nextBoardSeq, nextSeq);
});

test('legacy room fields are retained as ordinary task metadata without completion constraints',async t=>{
  const f=await fixture(t);
  await makeWorkstream(f.o,'ws_a');
  const fields={roomMessageId:'msg',requiresSnapshot:true,executionTurn:'turn',postSnapshotId:'version',
    refreshTurn:'previous',refreshVersion:'version'};
  const {task}=await f.o.createTask({workstreamId:'ws_a',title:'room',fields,at:AT});
  const patch=(expectedVersion,patch)=>f.o.updateTask({workstreamId:'ws_a',taskId:task.id,expectedVersion,patch,at:AT+expectedVersion});
  const done = (await patch(1, {status:'done'})).task;
  assert.equal(done.status, 'done');
  assert.deepEqual(done.fields, fields);
  await assert.rejects(patch(1, {status:'todo'}), /version/i);
  assert.deepEqual((await patch(2, {status:'todo'})).task.fields, fields);
  assert.deepEqual((await patch(3, {fields:{note:'kept'}})).task.fields, {note:'kept'});
});
