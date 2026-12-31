// Global activity center model (transpiled from src/lib directly): aggregation across desktop
// conversations, terminal agent panes and Workstream sub-agents, grouping and filters, and the
// selection rules that keep the person's place while rows move.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-activity-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, output.replace(/from '(\.\/[\w-]+)'/g, "from '$1.mjs'"), 'utf8');
  return pathToFileURL(file).href;
}
emit('git-panel-model');
emit('agent-status-view');
emit('agent-permissions');
emit('git-delivery-ui-model');
const m = await import(emit('activity-center-model'));

const NOW = Date.UTC(2026, 11, 16, 10, 30);
const session = (extra = {}) => ({
  id: 'agent-session-1', provider: 'codex', title: '安装依赖', cwd: 'C:\\repo\\app', model: null, effort: null,
  policy: 'workspace-write', network: false, orchestration: false, providerSessionId: 'p1', status: 'idle', error: null,
  pendingQuestions: [], createdAt: NOW - 3_600_000, ...extra,
});
const turn = (extra = {}) => ({
  key: 't1', dispatchId: 'd', turnId: null, generation: 1, prompt: '请安装依赖', startedAt: NOW - 600_000,
  completedAt: null, status: 'running', stopReason: null, usage: null, error: null, items: [], ...extra,
});
const timeline = (turns) => ({ workerHandle: 'agent-session-1', providerSessionId: null, cliId: 'codex', model: null, readOnly: false, alive: true, seq: 1, turns });
const approval = (extra = {}) => ({
  id: 'a1', kind: 'approval', approvalId: 'req-1', method: 'exec', tool: 'shell', input: 'npm ci', reason: null,
  status: 'pending', resolution: null, startedAt: NOW - 60_000, completedAt: null, ...extra,
});
const paneStatus = (extra = {}) => ({
  ptyId: 'local-leaf1', agentId: 'claude', state: 'working', source: 'hook', subagents: [], unread: false,
  stateStartedAt: NOW - 120_000, updatedAt: NOW, ...extra,
});
const build = (extra = {}) => m.buildActivityItems({ sessions: [], timeline: () => null, terminals: [], workstreams: [], index: null, now: NOW, ...extra });

test('a pending approval puts the conversation under 需要你处理 with the request inline', () => {
  const tl = timeline([turn({ items: [approval(), approval({ id: 'a2', approvalId: 'req-2' })] })]);
  const { items } = build({ sessions: [session({ status: 'running' })], timeline: () => tl });
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.group, 'needs');
  assert.equal(item.statusLabel, '等待授权');
  assert.equal(item.detail.kind, 'approval');
  assert.equal(item.detail.approval.approvalId, 'req-1');
  assert.equal(item.detail.more, 1);
  assert.equal(item.projectLabel, 'app');
  assert.equal(item.agentLabel, 'Codex');
  assert.equal(item.signature, 'approval:req-1');
});

test('session states map to groups in priority order', () => {
  const states = [
    [session({ pendingQuestions: [{ requestId: 'q', questions: [] }] }), null, 'needs', '等待回答'],
    [session({ autoReviewDenial: { id: 'd', summary: 's', rationale: null, threadId: 't', approvable: true } }), null, 'needs', '代审拒绝'],
    [session({ queuePaused: true, queued: [{ id: 'q1', text: 'x', attachments: [], queuedAt: 1 }] }), null, 'needs', '队列已暂停'],
    [session({ status: 'failed', error: 'spawn ENOENT' }), null, 'error', '运行失败'],
    [session({ status: 'running' }), timeline([turn()]), 'running', '运行中'],
    [session(), timeline([turn({ status: 'failed', completedAt: NOW - 1000, error: 'boom' })]), 'error', '本轮失败'],
    [session(), timeline([turn({ status: 'completed', completedAt: NOW - 1000 })]), 'done', '已完成'],
  ];
  for (const [info, tl, group, label] of states) {
    const { items } = build({ sessions: [info], timeline: () => tl });
    assert.equal(items[0]?.group, group, label);
    assert.equal(items[0]?.statusLabel, label);
  }
  // Nothing to report: an idle conversation that never ran, a closed one, one handed to a terminal.
  assert.equal(build({ sessions: [session()] }).items.length, 0);
  assert.equal(build({ sessions: [session({ status: 'closed', pendingQuestions: [{ requestId: 'q', questions: [] }] })] }).items.length, 0);
  assert.equal(build({ sessions: [session({ status: 'running', handoff: { ptyId: 'p', at: 1 } })] }).items.length, 0);
});

test('a running conversation reports what it does now and when the turn began', () => {
  const tl = timeline([turn({ items: [{ id: 'c', kind: 'command', status: 'running', command: 'npm test', cwd: null, output: '', outputTruncated: false, exitCode: null, durationMs: null, startedAt: NOW - 5000, completedAt: null }] })]);
  const [item] = build({ sessions: [session({ status: 'running' })], timeline: () => tl }).items;
  assert.equal(item.detail.current, '执行命令 npm test');
  assert.equal(item.at, NOW - 600_000);
});

test('an Orchestrator row belongs to its Workstream, finished rows age out', () => {
  const index = { workstreams: [{ id: 'ws1', title: '登录重构', status: 'active', repos: [] }], summaries: {}, agents: [], askUserQueue: [] };
  const [item] = build({
    sessions: [session({ status: 'running', sessionRole: 'orchestrator', workstreamId: 'ws1' })],
    index,
  }).items;
  assert.equal(item.projectKey, 'ws:ws1');
  assert.equal(item.projectLabel, '登录重构');
  assert.equal(item.title, 'Orchestrator');
  assert.equal(item.target.orchestrator, true);
  const old = timeline([turn({ status: 'completed', startedAt: NOW - m.DONE_MAX_AGE_MS - 10, completedAt: NOW - m.DONE_MAX_AGE_MS - 1 })]);
  assert.equal(build({ sessions: [session()], timeline: () => old }).items.length, 0);
});

test('terminal agent panes join by lifecycle state; worktrees resolve to their project', () => {
  const terminals = [
    { ptyId: 'local-a', title: 'Claude', cliId: 'claude', cwd: 'C:\\repo\\web\\.wt\\x', status: paneStatus({ ptyId: 'local-a', state: 'waiting', waitKind: 'permission' }) },
    { ptyId: 'local-b', title: 'Codex', cliId: 'codex', cwd: 'C:\\repo\\web', status: paneStatus({ ptyId: 'local-b', state: 'error', message: 'crashed' }) },
    { ptyId: 'local-c', title: 'Idle', cliId: 'codex', cwd: 'C:\\repo\\web', status: paneStatus({ ptyId: 'local-c', state: 'idle' }) },
  ];
  const { items } = build({ terminals, projectOf: (cwd) => (cwd.startsWith('C:\\repo\\web') ? 'C:\\repo\\web' : cwd) });
  assert.deepEqual(items.map((item) => [item.id, item.group, item.statusLabel]), [
    ['pane:local-a', 'needs', '等待确认'],
    ['pane:local-b', 'error', '出错'],
  ]);
  assert.ok(items.every((item) => item.projectKey === 'c:/repo/web'));
  assert.equal(items[0].target.kind, 'pane');
});

test('Workstream sub-agents and asks come from loaded snapshots; unloaded ones count by summary', () => {
  const ws = { id: 'ws1', title: '登录重构', status: 'active', repos: [{ repoId: 'r1', rootPath: 'C:\\repo\\api', label: 'api' }] };
  const agent = (extra) => ({
    id: 'wsa', workstreamId: 'ws1', role: 'task-agent', title: '修复登录回调', handle: 'fix', status: 'idle', waitingOn: null,
    cliId: 'claude', model: null, readOnly: false, repoId: 'r1', workspaceMode: 'worktree', cwd: 'C:\\wt', worktreePath: 'C:\\wt',
    branch: 'feature/login', taskId: null, swarmSessionId: null, swarmMemberId: null, lastOutcomeUnknown: false, hasOutcomeInspection: false,
    lastError: null, lastTurnText: null, turnCount: 1, pendingMessageCount: 0, pendingPermissions: [], createdAt: '2026-12-16T09:00:00Z',
    updatedAt: '2026-12-16T10:00:00Z', ...extra,
  });
  const snapshot = {
    workstreams: [ws, { id: 'ws2', title: '其他', status: 'active', repos: [] }], activeWorkstreamId: 'ws1', readOnly: false,
    summaries: { ws2: { waitingOnYou: 2, pendingAsks: 1, inProgress: 0, inReview: 0, readOnly: false } },
    agents: [
      agent({ id: 'a1', pendingPermissions: [{ id: 'p1', summary: 'npm ci', reason: 'install', at: '2026-12-16T10:20:00Z' }] }),
      agent({ id: 'a2', status: 'running' }),
      agent({ id: 'a3', lastError: 'exit 1' }),
      agent({ id: 'orch', role: 'orchestrator', status: 'running' }),
      agent({ id: 'gone', archived: 'computer-kept', status: 'running' }),
    ],
    askUserQueue: [{ id: 'ask1', workstreamId: 'ws1', askedByAgentId: 'a2', taskId: null, status: 'pending', questions: [{ header: '登录策略', question: '要保留旧 token 吗？', context: '', multiSelect: false, options: [] }], createdAt: '2026-12-16T10:25:00Z', answeredAt: null }],
  };
  const { items, unloadedNeeds } = build({ workstreams: [snapshot], index: snapshot });
  assert.deepEqual(items.map((item) => [item.id, item.group]), [
    ['ws-agent:ws1:a1', 'needs'], ['ws-agent:ws1:a2', 'running'], ['ws-agent:ws1:a3', 'error'], ['ws-ask:ws1:ask1', 'needs'],
  ]);
  assert.equal(items[0].detail.kind, 'agent-permission');
  assert.equal(items[0].branch, 'feature/login');
  assert.equal(items[0].projectLabel, 'api');
  assert.equal(items[3].title, '登录策略');
  assert.equal(items[3].target.kind, 'orchestrator');
  assert.equal(unloadedNeeds, 3);
});

const item = (id, group, at, project = 'p') => ({ id, group, at, projectKey: project, projectLabel: project, signature: `${group}:${at}` });

test('filters, project scope, counts and the badge', () => {
  const items = [item('a', 'needs', 5), item('b', 'error', 4), item('c', 'running', 3), item('d', 'done', 2, 'q'), item('e', 'needs', 9)];
  const all = m.groupActivity(items, { filter: 'all', project: m.ALL_PROJECTS });
  assert.deepEqual(all.map((s) => [s.group, s.items.map((i) => i.id)]), [['needs', ['e', 'a']], ['error', ['b']], ['running', ['c']], ['done', ['d']]]);
  assert.deepEqual(m.groupActivity(items, { filter: 'pending', project: m.ALL_PROJECTS }).map((s) => s.group), ['needs', 'error']);
  assert.deepEqual(m.groupActivity(items, { filter: 'all', project: 'q' }).flatMap((s) => s.items.map((i) => i.id)), ['d']);
  const counts = m.activityCounts(items);
  assert.deepEqual(counts, { all: 5, pending: 3, needs: 2, error: 1, running: 1, done: 1 });
});

test('dismissal hides only settled rows and only the state it saw', () => {
  const failed = item('b', 'error', 4);
  const waiting = item('a', 'needs', 5);
  const dismissed = new Set([m.dismissKey(failed), m.dismissKey(waiting)]);
  assert.deepEqual(m.visibleItems([failed, waiting], dismissed).map((i) => i.id), ['a']);
  assert.deepEqual(m.visibleItems([{ ...failed, signature: 'error:99' }], dismissed).map((i) => i.id), ['b']);
});

test('selection keeps its place as rows move or leave', () => {
  assert.equal(m.moveSelection(['a', 'b', 'c'], 'b', 1), 'c');
  assert.equal(m.moveSelection(['a', 'b', 'c'], 'c', 1), 'c');
  assert.equal(m.moveSelection(['a', 'b', 'c'], null, -1), 'c');
  assert.equal(m.reconcileSelection(['a', 'b', 'c'], ['c', 'a', 'b'], 'b'), 'b');
  assert.equal(m.reconcileSelection(['a', 'b', 'c'], ['a', 'c'], 'b'), 'c');
  assert.equal(m.reconcileSelection(['a', 'b', 'c'], ['a'], 'c'), 'a');
  assert.equal(m.reconcileSelection(['a'], [], 'a'), null);
  const collapsed = m.displayOrder([{ group: 'needs', items: [{ id: 'a' }] }, { group: 'done', items: [{ id: 'd' }] }], new Set(['done']));
  assert.deepEqual(collapsed, ['a']);
});

test('after answering a request the selection waits, stays on another request, or advances', () => {
  const order = ['a', 'b', 'c'];
  const waiting = [item('a', 'needs', 3), item('b', 'running', 2), item('c', 'needs', 1)];
  assert.deepEqual(m.selectionAfterResolve(waiting, order, { id: 'a', signature: 'needs:3' }), { id: 'a', settled: false });
  const another = [{ ...waiting[0], signature: 'approval:2' }, waiting[1], waiting[2]];
  assert.deepEqual(m.selectionAfterResolve(another, order, { id: 'a', signature: 'needs:3' }), { id: 'a', settled: true });
  const moved = [{ ...waiting[0], group: 'running', signature: 'running:' }, waiting[1], waiting[2]];
  assert.deepEqual(m.selectionAfterResolve(moved, order, { id: 'a', signature: 'needs:3' }), { id: 'c', settled: true });
  const last = [{ ...waiting[0], group: 'running', signature: 'x' }, waiting[1]];
  assert.deepEqual(m.selectionAfterResolve(last, ['a', 'b'], { id: 'a', signature: 'needs:3' }), { id: 'a', settled: true });
});

test('activity log and time labels', () => {
  const tl = timeline([turn({
    status: 'completed', completedAt: NOW - 1000,
    items: [approval({ status: 'approved', completedAt: NOW - 50_000 }), { id: 'f', kind: 'file_change', status: 'completed', files: [{}, {}], startedAt: NOW - 40_000, completedAt: NOW - 30_000 }],
  })]);
  assert.deepEqual(m.timelineEvents(tl).map((e) => [e.text, e.tone]), [
    ['本轮已完成', 'ok'], ['修改 2 个文件', 'info'], ['授权已允许：npm ci', 'ok'], ['开始处理：请安装依赖', 'info'],
  ]);
  let history = [];
  history = m.recordTerminalState(history, paneStatus({ state: 'working', stateStartedAt: 1 }));
  history = m.recordTerminalState(history, paneStatus({ state: 'working', stateStartedAt: 2 }));
  history = m.recordTerminalState(history, paneStatus({ state: 'waiting', waitKind: 'question', stateStartedAt: 3 }));
  assert.deepEqual(m.terminalEvents(history).map((e) => e.text), ['等待回答', '运行中']);
  assert.equal(m.formatRelativeTime(NOW - 10_000, NOW), '刚刚');
  assert.equal(m.formatRelativeTime(NOW - 3 * 60_000, NOW), '3 分钟前');
  assert.equal(m.formatRelativeTime(NOW - 5 * 3_600_000, NOW), '5 小时前');
  assert.equal(m.formatDuration(384_000), '6 分 24 秒');
});

test('a Workstream filter lists its sub-agents in their repos; a repo filter does not list the Workstream asks', () => {
  const row = (id, projectKey, workstreamId, extra = {}) => ({ id, projectKey, projectLabel: projectKey, workstreamId, workstreamTitle: workstreamId ? '登录重构' : null, group: 'needs', at: NOW, ...extra });
  const rows = [
    row('ask', 'ws:ws1', 'ws1', { projectLabel: '登录重构' }),
    row('sub', 'c:/repo/api', 'ws1'),
    row('plain', 'c:/repo/api', null),
    row('other', 'c:/repo/web', null),
  ];
  const options = m.projectOptions(rows);
  assert.deepEqual(options.map((o) => [o.key, o.count]).sort(), [['c:/repo/api', 2], ['c:/repo/web', 1], ['ws:ws1', 2]]);
  const shown = (project) => m.groupActivity(rows, { filter: 'all', project }).flatMap((s) => s.items.map((i) => i.id)).sort();
  assert.deepEqual(shown('ws:ws1'), ['ask', 'sub']);
  assert.deepEqual(shown('c:/repo/api'), ['plain', 'sub']);
  assert.deepEqual(shown(m.ALL_PROJECTS), ['ask', 'other', 'plain', 'sub']);
  assert.equal(m.matchesProject(rows[3], 'ws:ws1'), false);
});

test('questions answer one request at a time; approval queues carry every request for deny-all', () => {
  const q1 = { id: 'q-a', header: '范围', prompt: '要改哪些文件？', allowOther: true, options: [{ label: '全部', description: '' }] };
  const [asked] = build({ sessions: [session({ pendingQuestions: [{ requestId: 'r1', questions: [q1] }, { requestId: 'r2', questions: [q1] }] })] }).items;
  assert.equal(asked.detail.kind, 'question');
  assert.equal(asked.detail.requestId, 'r1');
  assert.equal(asked.detail.sessionId, 'agent-session-1');
  assert.equal(asked.detail.more, 1);
  assert.equal(asked.signature, 'question:r1,r2');
  const tl = timeline([turn({ items: [approval(), approval({ id: 'a2', approvalId: 'req-2' })] })]);
  const [approving] = build({ sessions: [session({ status: 'running' })], timeline: () => tl }).items;
  assert.deepEqual(approving.detail.queue.map((a) => a.approvalId), ['req-1', 'req-2']);
});

test('the badge counts only what waits on the person; failures are a dot', () => {
  const counts = { all: 5, pending: 3, needs: 2, error: 1, running: 1, done: 1 };
  assert.deepEqual(m.activityBadge(counts, 0), { count: 2, tone: 'needs', errors: 1 });
  assert.deepEqual(m.activityBadge(counts, 3), { count: 5, tone: 'needs', errors: 1 });
  assert.deepEqual(m.activityBadge({ ...counts, needs: 0, pending: 1 }, 0), { count: 0, tone: 'error', errors: 1 });
  assert.deepEqual(m.activityBadge({ ...counts, needs: 0, error: 0, pending: 0 }, 0), { count: 0, tone: 'running', errors: 0 });
  assert.deepEqual(m.activityBadge({ all: 0, pending: 0, needs: 0, error: 0, running: 0, done: 0 }, 0), { count: 0, tone: 'idle', errors: 0 });
});

test('search, new markers, filter membership and risky approvals', () => {
  const row = { ...item('a', 'needs', 5, 'c:/repo/web'), title: '修复登录回调', projectLabel: 'web', agentLabel: 'Claude Code', statusLabel: '等待授权', branch: 'feature/login', workstreamTitle: null, cwd: null };
  assert.equal(m.matchesQuery(row, ''), true);
  assert.equal(m.matchesQuery(row, '登录'), true);
  assert.equal(m.matchesQuery(row, 'CLAUDE web'), true);
  assert.equal(m.matchesQuery(row, 'login'), true);
  assert.equal(m.matchesQuery(row, 'codex'), false);
  assert.equal(m.isNewSince({ group: 'needs', at: 10 }, 5), true);
  assert.equal(m.isNewSince({ group: 'needs', at: 4 }, 5), false);
  assert.equal(m.isNewSince({ group: 'running', at: 10 }, 5), false);
  assert.equal(m.filterShows('pending', 'error'), true);
  assert.equal(m.filterShows('running', 'done'), false);
  const plain = { detail: { kind: 'approval', approval: approval() } };
  const bypass = { detail: { kind: 'approval', approval: approval({ presentation: { dangerouslyDisableSandbox: true } }) } };
  const personOnly = { detail: { kind: 'approval', approval: approval({ presentation: { personOnly: true } }) } };
  assert.equal(m.isHighRiskApproval(plain), false);
  assert.equal(m.isHighRiskApproval(bypass), true);
  assert.equal(m.isHighRiskApproval(personOnly), true);
  assert.equal(m.isDecidable(plain), true);
  assert.equal(m.isDecidable({ detail: { kind: 'agent-permission', readOnly: true } }), false);
  assert.equal(m.isDecidable({ detail: { kind: 'question' } }), false);
});

test('notifications cover new actionable requests only, one notice per batch', () => {
  const row = (id, group, kind, extra = {}) => ({ id, group, signature: `${kind}:${id}`, title: id, agentLabel: 'Codex', statusLabel: '等待授权', projectLabel: 'app', detail: { kind }, ...extra });
  const keys = m.attentionKeys([row('a', 'needs', 'approval'), row('b', 'needs', 'terminal'), row('c', 'error', 'error'), row('d', 'needs', 'ask-user')]);
  assert.deepEqual([...keys.keys()], ['a|approval:a', 'd|ask-user:d']);
  assert.deepEqual(m.attentionNotice([row('a', 'needs', 'approval')]), { title: 'Codex 等待授权', body: 'a · app', itemId: 'a' });
  const many = m.attentionNotice(['w', 'x', 'y', 'z'].map((id) => row(id, 'needs', 'approval')));
  assert.equal(many.title, '4 项新的待处理');
  assert.equal(many.body, 'w、x、y 等');
  assert.equal(many.itemId, 'w');
  assert.equal(m.attentionNotice([]), null);
});

test('building and grouping hundreds of rows stays fast', () => {
  const sessions = [];
  const timelines = new Map();
  for (let i = 0; i < 300; i++) {
    const id = `s${i}`;
    sessions.push(session({ id, title: `任务 ${i}`, cwd: `C:\\repo\\p${i % 12}`, status: i % 3 === 0 ? 'running' : 'idle' }));
    const items = i % 5 === 0 ? [approval({ id: `a${i}`, approvalId: `r${i}` })] : [];
    timelines.set(id, timeline([turn({ status: i % 3 === 0 ? 'running' : 'completed', completedAt: i % 3 === 0 ? null : NOW - i * 1000, items })]));
  }
  const terminals = Array.from({ length: 60 }, (_, i) => ({
    ptyId: `local-${i}`, title: `T${i}`, cliId: 'claude', cwd: `C:\\repo\\p${i % 12}`,
    status: paneStatus({ ptyId: `local-${i}`, state: ['working', 'waiting', 'error', 'done'][i % 4], waitKind: 'permission' }),
  }));
  const start = performance.now();
  let built;
  for (let round = 0; round < 20; round++) {
    built = build({ sessions, timeline: (id) => timelines.get(id), terminals });
    const visible = m.visibleItems(built.items, new Set());
    m.activityCounts(visible);
    m.projectOptions(visible);
    m.groupActivity(visible.filter((row) => m.matchesQuery(row, '任务')), { filter: 'all', project: m.ALL_PROJECTS });
    m.attentionKeys(visible);
  }
  const perRound = (performance.now() - start) / 20;
  assert.ok(built.items.length >= 300, `rows: ${built.items.length}`);
  assert.ok(perRound < 25, `one rebuild took ${perRound.toFixed(1)} ms`);
});

const NOW_FOR_ATTENTION = Date.parse('2026-01-01T00:00:00Z');
test('workstream decisions show from the index summary, one row each; only an unwanted merge can be cleared', () => {
  const attention = [
    { kind: 'objective-review', id: 'objective-review:1', text: '迁移设置页', note: null, at: new Date(NOW_FOR_ATTENTION).toISOString() },
    { kind: 'deliver', id: 'deliver:abc', text: '登录重构', note: null, at: new Date(NOW_FOR_ATTENTION).toISOString() },
  ];
  const index = {
    workstreams: [{ id: 'ws1', title: '登录重构', status: 'active', repos: [] }, { id: 'ws2', title: '旧的', status: 'archived', repos: [] }],
    summaries: { ws1: { inProgress: 0, inReview: 0, pendingAsks: 0, waitingOnYou: 0, attention, readOnly: false }, ws2: { attention } },
    activeWorkstreamId: null, agents: [], askUserQueue: [],
  };
  const { items, unloadedNeeds } = m.buildActivityItems({ sessions: [], timeline: () => null, terminals: [], workstreams: [], index, now: NOW_FOR_ATTENTION });
  assert.deepEqual(items.map((item) => [item.group, item.statusLabel, item.workstreamId]), [['needs', '等你验收', 'ws1'], ['needs', '可以合入', 'ws1']]);
  assert.equal(unloadedNeeds, 0, 'not counted twice');
  assert.deepEqual(items.map((item) => m.isDismissible(item)), [false, true]);
  assert.deepEqual(m.visibleItems(items, new Set(items.map(m.dismissKey))).map((item) => item.statusLabel), ['等你验收']);
});
