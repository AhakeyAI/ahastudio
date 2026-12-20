// SQLite P3A bench: one Workstream with 10,000 board events and 1,000 tasks (plus a second Workstream
// of noise), 1,000 AskUser cards and Shared Space writes. Records command latency through the worker
// port and P50/P95 of the first page of each list, plus the EXPLAIN QUERY PLAN of every paged query.
// Run after build:electron:  node --import ./tests/register-electron-stub.mjs scripts/sqlite-p3a-bench.mjs
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { sqliteSharedSpace } from '../dist-electron/persistence/sqlite-shared-space.js';

const BOARD = 10_000;
const TASKS = 1_000;
const ASKS = 1_000;
const READS = 200;
const AT = 1_700_000_000_000;

const pct = (samples, p) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return +sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)].toFixed(2);
};
const summary = (samples) => ({ n: samples.length, p50: pct(samples, 50), p95: pct(samples, 95), max: +Math.max(...samples).toFixed(2) });
async function timed(fn) {
  const t = performance.now();
  const value = await fn();
  return [performance.now() - t, value];
}
async function sample(count, fn) {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push((await timed(() => fn(i)))[0]);
  return summary(out);
}

const root = mkdtempSync(join(tmpdir(), 'aha-p3a-bench-'));
const dir = join(root, 'profile');
const profile = await openProfile(dir);
const o = profile.orchestration;
for (const id of ['ws_bench', 'ws_noise']) {
  await o.createWorkstream({
    id, title: id, goal: 'bench', orchestratorCwd: `/work/${id}`,
    repos: [{ repoId: `repo_${id}`, label: id, rootPath: `/repos/${id}`, defaultBranch: 'main', addedAt: AT }],
    orchestrator: { id: `${id}_orch`, role: 'orchestrator', title: 'Orchestrator', handle: 'orchestrator', cliId: 'codex',
      readOnly: false, workspaceMode: 'inherit', cwd: `/work/${id}` },
    at: AT,
  });
}

const statuses = ['todo', 'in_progress', 'in_review', 'done', 'canceled'];
const createTask = await sample(TASKS, (i) => o.createTask({
  workstreamId: 'ws_bench', title: `Task ${i + 1}`, notes: 'x'.repeat(200), status: statuses[i % 5],
  links: [{ kind: 'url', url: `https://example.com/${i}` }], at: AT + i,
  board: { kind: 'task-transition', from: 'ws_bench_orch', summary: `created TASK-${i + 1}` },
}));
const boardLeft = BOARD - TASKS;
const appendBoard = await sample(boardLeft, (i) => o.appendBoardEvent({
  workstreamId: 'ws_bench', at: AT + i,
  event: i % 4 === 0
    ? { kind: 'task-transition', taskId: `TASK-${(i % TASKS) + 1}`, from: 'ws_bench_orch', summary: `moved ${i}`, refs: [{ type: 'task', value: `TASK-${(i % TASKS) + 1}` }] }
    : { kind: 'agent-message', from: 'ws_bench_orch', to: ['person'], summary: `message ${i} ${'y'.repeat(120)}` },
}));
for (let i = 0; i < 5_000; i += 1) {
  await o.appendBoardEvent({ workstreamId: 'ws_noise', at: AT + i, event: { kind: 'agent-message', from: 'ws_noise_orch', summary: `noise ${i}` } });
}
const enqueueAsk = await sample(ASKS, (i) => o.enqueueAskUser({
  workstreamId: 'ws_bench', id: `ask_${String(i).padStart(5, '0')}`, askedByAgentId: 'ws_bench_orch', at: AT + i,
  questions: [{ question: `Question ${i}?`, options: [{ label: 'Yes' }, { label: 'No' }] }],
}));
for (let i = 0; i < ASKS; i += 4) {
  await o.settleAskUser({ workstreamId: 'ws_bench', id: `ask_${String(i).padStart(5, '0')}`, status: 'answered', answers: { 0: 'Yes' }, at: AT + ASKS + i });
}

const latest = await o.boardPage({ workstreamId: 'ws_bench', limit: 50 });
if (latest.events.length !== 50 || latest.events[49].seq !== BOARD) throw new Error(`unexpected latest page ending at ${latest.events.at(-1)?.seq}`);
const reads = {
  boardLatest50: await sample(READS, () => o.boardPage({ workstreamId: 'ws_bench', limit: 50 })),
  boardBefore5000: await sample(READS, () => o.boardPage({ workstreamId: 'ws_bench', before: 5_000, limit: 50 })),
  boardAfter9000: await sample(READS, () => o.boardPage({ workstreamId: 'ws_bench', after: 9_000, limit: 50 })),
  tasksFirst50: await sample(READS, () => o.listTasks({ workstreamId: 'ws_bench', limit: 50 })),
  tasksOpenFirst50: await sample(READS, () => o.listTasks({ workstreamId: 'ws_bench', statuses: ['todo', 'in_progress'], limit: 50 })),
  askPendingFirst50: await sample(READS, () => o.listAskUser({ workstreamId: 'ws_bench', status: 'pending', limit: 50 })),
};

// Walk the whole board newest to oldest in pages of 50: no gaps, no repeats.
let before;
let seen = 0;
let expected = BOARD;
const [walkMs] = await timed(async () => {
  for (;;) {
    const page = await o.boardPage({ workstreamId: 'ws_bench', before, limit: 50 });
    for (let i = page.events.length - 1; i >= 0; i -= 1) {
      if (page.events[i].seq !== expected) throw new Error(`board gap at ${expected}`);
      expected -= 1;
    }
    seen += page.events.length;
    if (!page.more) break;
    before = page.cursor;
  }
});
if (seen !== BOARD) throw new Error(`walked ${seen} of ${BOARD}`);

const space = sqliteSharedSpace(o, join(dir, 'shared-space'));
const write = async (bytes, count) => {
  const content = Buffer.alloc(bytes, 'a');
  let version = 0;
  return sample(count, async () => {
    const result = await space.write({ workstreamId: 'ws_bench', path: `bench/${bytes}.txt`, content, mime: 'text/plain', actor: 'ws_bench_orch', expectedVersion: version });
    if (!result.ok) throw new Error(`write failed: ${result.code}`);
    version = result.doc.version;
  });
};
const shared = { write1KB: await write(1024, 50), write1MB: await write(1024 * 1024, 20) };
await profile.close();

const db = new DatabaseSync(join(dir, 'runtime.db'), { readOnly: true });
const plan = (query, ...args) => db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args).map(r => r.detail).join(' | ');
const plans = {
  boardLatest: plan('SELECT * FROM board_events WHERE workstream_id=? AND seq<? ORDER BY seq DESC LIMIT ?', 'ws_bench', 1e15, 51),
  boardAfter: plan('SELECT * FROM board_events WHERE workstream_id=? AND seq>? ORDER BY seq LIMIT ?', 'ws_bench', 9000, 51),
  tasks: plan('SELECT * FROM tasks WHERE workstream_id=? AND (? OR deleted_at IS NULL) AND number>? ORDER BY number LIMIT ?', 'ws_bench', 0, 0, 51),
  tasksByStatus: plan(`SELECT * FROM tasks WHERE workstream_id=? AND status IN (SELECT value FROM json_each(?)) AND (? OR deleted_at IS NULL)
    AND number>? ORDER BY number LIMIT ?`, 'ws_bench', '["todo"]', 0, 0, 51),
  askPending: plan('SELECT * FROM ask_user_items WHERE workstream_id=? AND status=? AND (created_at,id) > (?,?) ORDER BY created_at, id LIMIT ?', 'ws_bench', 'pending', -1, '', 51),
};
db.close();
const dbBytes = statSync(join(dir, 'runtime.db')).size;
rmSync(root, { recursive: true, force: true, maxRetries: 5 });

const result = {
  node: process.versions.node, board: BOARD, tasks: TASKS, askUser: ASKS,
  writes: { createTaskWithBoard: createTask, appendBoardEvent: appendBoard, enqueueAskUser: enqueueAsk },
  reads, boardWalk: { pages: Math.ceil(BOARD / 50), ms: Math.round(walkMs) }, shared, plans,
  runtimeDbMiB: +(dbBytes / 1024 / 1024).toFixed(1),
};
console.log(JSON.stringify(result, null, 2));
const slow = Object.entries(reads).filter(([, s]) => s.p95 >= 30);
if (slow.length) {
  console.error(`FAIL: first-page P95 >= 30 ms: ${slow.map(([k]) => k).join(', ')}`);
  process.exitCode = 1;
}
const scans = Object.entries(plans).filter(([, p]) => /TEMP B-TREE|SCAN (board_events|tasks|ask_user_items)\b(?! USING)/.test(p));
if (scans.length) {
  console.error(`FAIL: query plan scans or sorts: ${scans.map(([k]) => k).join(', ')}`);
  process.exitCode = 1;
}
