// Workstreams Plan A W2b right-panel view models (transpiled directly from src/lib/workstream-panel-model.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-ws-panel-model-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, output, 'utf8');
  return pathToFileURL(file).href;
}

const m = await import(emit('workstream-panel-model'));

const at = '2026-12-06T10:00:00.000Z';

function makeWorkstream(extra = {}) {
  return {
    id: 'ws_1',
    title: 'Core Platform',
    goal: 'Build Workstreams W2b',
    status: 'active',
    isDefault: false,
    repos: [
      { repoId: 'repo_app', label: 'app', rootPath: '/repo/app', defaultBranch: 'main', hostId: 'local' },
      { repoId: 'repo_docs', label: 'docs', rootPath: '/repo/docs', defaultBranch: 'trunk', hostId: 'local' },
    ],
    primaryRepoId: 'repo_app',
    orchestratorAgentId: 'agent_orch',
    orchestratorCwd: '/repo/app',
    swarmSessionIds: ['sw_1'],
    autonomy: { isolateWritableTasks: true, autoTeamForComplexTasks: true, autoCleanupWorktrees: true },
    nextTaskNumber: 10,
    nextBoardSeq: 1,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    hostId: 'local',
    ...extra,
  };
}

function makeTask(id, extra = {}) {
  return {
    id,
    workstreamId: 'ws_1',
    title: `Title ${id}`,
    notes: `Notes for ${id}`,
    status: 'todo',
    repoId: 'repo_app',
    assigneeAgentId: null,
    executionMode: 'standalone',
    deliveryTarget: 'none',
    swarmSessionId: null,
    links: [],
    createdAt: at,
    updatedAt: at,
    completedAt: null,
    deletedAt: null,
    ...extra,
  };
}

function makeAgent(id, handle, extra = {}) {
  return {
    id,
    workstreamId: 'ws_1',
    role: 'task-agent',
    title: `Agent ${handle}`,
    handle,
    status: 'idle',
    waitingOn: null,
    cliId: 'codex',
    model: 'gpt-5',
    readOnly: false,
    repoId: 'repo_app',
    workspaceMode: 'worktree',
    cwd: `/wt/${handle}`,
    worktreePath: `/wt/${handle}`,
    branch: `aha/${handle}`,
    taskId: null,
    swarmSessionId: null,
    swarmMemberId: null,
    lastOutcomeUnknown: false,
    hasOutcomeInspection: false,
    lastError: null,
    lastTurnText: null,
    turnCount: 1,
    pendingMessageCount: 0,
    pendingPermissions: [],
    createdAt: at,
    updatedAt: at,
    ...extra,
  };
}

function makeSwarmSession(extra = {}) {
  return {
    id: 'sw_1',
    mode: 'swarm',
    phase: 'executing',
    title: 'Swarm Feature',
    objective: 'Ship feature',
    repoRootPath: '/repo/app',
    targetBranch: 'main',
    channels: [{ name: 'main' }],
    budget: { maxTurnsWarning: 200, totalTurns: 0, startedAt: at, warnedAt: null },
    nextSeq: 1,
    lastSeq: 0,
    plan: null,
    createdAt: at,
    updatedAt: at,
    ...extra,
  };
}

test('Overview: cross-status Waiting on you grouping, deduplicated badge count, empty groups hidden, and dual in_progress icons', () => {
  const agents = [
    makeAgent('agent_orch', 'orchestrator', { role: 'orchestrator', waitingOn: 'ask-user' }),
    makeAgent('a_perm', 'dev-perm', { taskId: 'TASK-1', status: 'running', waitingOn: 'permission' }),
    makeAgent('a_both', 'dev-both', {
      taskId: 'TASK-2',
      status: 'idle',
      pendingPermissions: [{ id: 'p1', summary: 'run tests', reason: 'shell', at }],
    }),
    makeAgent('a_run', 'dev-run', { taskId: 'TASK-3', status: 'running' }),
    makeAgent('a_idle', 'dev-idle', { taskId: 'TASK-4', status: 'idle' }),
    makeAgent('a_arch', 'dev-arch', { taskId: 'TASK-4', status: 'running', waitingOn: 'permission', archived: 'computer-kept' }),
  ];

  const tasks = [
    makeTask('TASK-1', { status: 'in_progress', assigneeAgentId: 'a_perm' }),
    // TASK-2 is BOTH `in_review` AND Waiting on you — badge must count it once, pinned to Waiting on you!
    makeTask('TASK-2', { status: 'in_review', assigneeAgentId: 'a_both' }),
    makeTask('TASK-3', { status: 'in_progress', assigneeAgentId: 'a_run' }),
    makeTask('TASK-4', { status: 'in_progress', assigneeAgentId: 'a_idle' }),
    makeTask('TASK-5', { status: 'in_review' }),
    makeTask('TASK-6', { status: 'done' }),
  ];

  // Badge counts TASK-1 (waiting), TASK-2 (both -> once!), TASK-5 (in_review) = 3.
  assert.equal(m.overviewAttentionBadgeCount(tasks, agents), 3);

  // Dual-state in_progress icon: TASK-3 has active running agent -> 'running'; TASK-4's only running agent is archived -> 'idle'.
  assert.equal(m.inProgressIconState(tasks[2], agents), 'running');
  assert.equal(m.inProgressIconState(tasks[3], agents), 'idle');

  // Grouping order: waiting_on_you -> in_review -> in_progress -> done (todo & canceled omitted because empty!).
  const groups = m.groupOverviewTasks(tasks, agents);
  assert.deepEqual(
    groups.map((g) => [g.key, g.tasks.map((t) => t.id), g.defaultCollapsed, g.defaultVisibleLimit]),
    [
      ['waiting_on_you', ['TASK-1', 'TASK-2'], false, 5],
      ['in_review', ['TASK-5'], false, 5],
      ['in_progress', ['TASK-3', 'TASK-4'], false, 5],
      ['done', ['TASK-6'], false, 5],
    ],
  );

  // Unknown outcome on associated agent also triggers Waiting on you.
  const crashedAgent = makeAgent('a_crash', 'dev-crash', { taskId: 'TASK-7', lastOutcomeUnknown: true });
  const crashedTask = makeTask('TASK-7', { status: 'todo', assigneeAgentId: 'a_crash' });
  assert.equal(m.isTaskWaitingOnYou(crashedTask, [crashedAgent]), true);
  assert.equal(m.overviewAttentionBadgeCount([crashedTask], [crashedAgent]), 1);
});

test('Overview: search, multi-status & Agent/unassigned filters, sort order, List/Board prefs persistence', () => {
  const agents = [
    makeAgent('a1', 'backend', { taskId: 'TASK-1' }),
    makeAgent('a2', 'frontend', { taskId: 'TASK-2' }),
  ];
  const tasks = [
    makeTask('TASK-1', { title: 'Auth API', notes: 'JWT refresh', status: 'in_progress', assigneeAgentId: 'a1', createdAt: '2026-12-06T01:00:00Z', updatedAt: '2026-12-06T05:00:00Z' }),
    makeTask('TASK-2', { title: 'Login Form', notes: 'SSO button', status: 'in_review', assigneeAgentId: 'a2', createdAt: '2026-12-06T03:00:00Z', updatedAt: '2026-12-06T04:00:00Z' }),
    makeTask('TASK-3', { title: 'Write Docs', notes: 'JWT guide', status: 'todo', assigneeAgentId: null, createdAt: '2026-12-06T02:00:00Z', updatedAt: '2026-12-06T06:00:00Z' }),
  ];

  // Default sort by updatedAt descending: TASK-3, TASK-1, TASK-2.
  assert.deepEqual(
    m.filterAndSortTasks(tasks, agents, m.DEFAULT_OVERVIEW_TASK_PREFS).map((t) => t.id),
    ['TASK-3', 'TASK-1', 'TASK-2'],
  );

  // Sort by createdAt descending: TASK-2, TASK-3, TASK-1.
  assert.deepEqual(
    m.filterAndSortTasks(tasks, agents, { ...m.DEFAULT_OVERVIEW_TASK_PREFS, sortBy: 'createdAt' }).map((t) => t.id),
    ['TASK-2', 'TASK-3', 'TASK-1'],
  );

  // Search matches ID, title, or notes.
  assert.deepEqual(
    m.filterAndSortTasks(tasks, agents, { ...m.DEFAULT_OVERVIEW_TASK_PREFS, query: 'jwt' }).map((t) => t.id),
    ['TASK-3', 'TASK-1'],
  );
  assert.deepEqual(
    m.filterAndSortTasks(tasks, agents, { ...m.DEFAULT_OVERVIEW_TASK_PREFS, query: 'task-2' }).map((t) => t.id),
    ['TASK-2'],
  );

  // Multi-status + Agent / unassigned filters.
  assert.deepEqual(
    m.filterAndSortTasks(tasks, agents, { ...m.DEFAULT_OVERVIEW_TASK_PREFS, statuses: ['in_progress', 'in_review'] }).map((t) => t.id),
    ['TASK-1', 'TASK-2'],
  );
  assert.deepEqual(
    m.filterAndSortTasks(tasks, agents, { ...m.DEFAULT_OVERVIEW_TASK_PREFS, agentFilter: 'unassigned' }).map((t) => t.id),
    ['TASK-3'],
  );
  assert.deepEqual(
    m.filterAndSortTasks(tasks, agents, { ...m.DEFAULT_OVERVIEW_TASK_PREFS, agentFilter: 'a2' }).map((t) => t.id),
    ['TASK-2'],
  );

  // Read-only Board columns keep fixed 5-status order.
  const cols = m.deriveReadOnlyTaskBoardColumns(tasks);
  assert.deepEqual(
    cols.map((c) => [c.status, c.tasks.map((t) => t.id)]),
    [
      ['todo', ['TASK-3']],
      ['in_progress', ['TASK-1']],
      ['in_review', ['TASK-2']],
      ['done', []],
      ['canceled', []],
    ],
  );

  // localStorage persistence round-trip & corrupt fallback.
  const map = new Map();
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
  };
  const custom = { query: 'auth', statuses: ['in_review', 'todo'], agentFilter: 'unassigned', sortBy: 'createdAt', viewMode: 'board' };
  m.saveOverviewTaskPrefs(storage, custom);
  assert.deepEqual(m.loadOverviewTaskPrefs(storage), custom);

  map.set(m.OVERVIEW_PREFS_STORAGE_KEY, '{bad-json');
  assert.deepEqual(m.loadOverviewTaskPrefs(storage), m.DEFAULT_OVERVIEW_TASK_PREFS);
  map.set(m.OVERVIEW_PREFS_STORAGE_KEY, JSON.stringify({ statuses: ['in_review', 'bogus', 'in_review'], sortBy: 'invalid', viewMode: 'board' }));
  assert.deepEqual(m.loadOverviewTaskPrefs(storage), {
    ...m.DEFAULT_OVERVIEW_TASK_PREFS,
    statuses: ['in_review'],
    viewMode: 'board',
  });
});

test('Unified Board: merges WorkstreamBoardEvent + live SwarmPost without duplicates, filters by task, and enforces star-mode gates', () => {
  const events = [
    {
      seq: 1,
      workstreamId: 'ws_1',
      kind: 'task-transition',
      taskId: 'TASK-1',
      swarmSessionId: null,
      channel: 'workstream',
      from: 'orchestrator',
      summary: 'TASK-1 -> in_progress',
      refs: [{ type: 'task', value: 'TASK-1' }],
      createdAt: '2026-12-06T10:00:00.000Z',
    },
    {
      seq: 2,
      workstreamId: 'ws_1',
      kind: 'swarm-post',
      taskId: 'TASK-2',
      swarmSessionId: 'sw_1',
      swarmSeq: 1,
      channel: 'main',
      from: 'api',
      to: ['coordinator'],
      summary: 'truncated projection',
      refs: [{ type: 'task', value: 'TASK-2' }],
      createdAt: '2026-12-06T10:01:00.000Z',
    },
    {
      seq: 3,
      workstreamId: 'ws_1',
      kind: 'doc-published',
      taskId: 'TASK-1',
      swarmSessionId: null,
      channel: 'workstream',
      from: 'dev',
      summary: 'Published design.md v2',
      refs: [{ type: 'doc', value: 'tasks/TASK-1/design.md' }],
      createdAt: '2026-12-06T10:02:00.000Z',
    },
  ];
  const swarmPosts = [
    {
      swarmId: 'sw_1',
      seq: 1,
      channel: 'main',
      from: 'api',
      mentions: ['coordinator'],
      channelMentions: [],
      text: '@coordinator [done] full live text from SwarmPost',
      refs: [],
      isDone: true,
      createdAt: '2026-12-06T10:01:00.000Z',
    },
  ];

  const merged = m.mergeUnifiedBoardEntries({ events, swarmPosts, swarmSessionId: 'sw_1', swarmTaskId: 'TASK-2' });
  assert.equal(merged.length, 3, 'projected swarm-post is replaced rather than duplicated');
  assert.equal(merged[1].source, 'swarm');
  assert.equal(merged[1].text, '@coordinator [done] full live text from SwarmPost');
  assert.equal(merged[1].taskId, 'TASK-2');
  assert.equal(merged[1].isDone, true);

  // Filter by taskId and by #seq query.
  assert.deepEqual(
    m.filterUnifiedBoard(merged, { ...m.EMPTY_UNIFIED_BOARD_FILTER, taskId: 'TASK-1' }).map((e) => e.seq),
    [1, 3],
  );
  assert.deepEqual(
    m.filterUnifiedBoard(merged, { ...m.EMPTY_UNIFIED_BOARD_FILTER, query: '#1' }).map((e) => e.id),
    ['ws-1', 'sw-sw_1-1'],
  );

  // Star-mode Board composer target resolution + read-only / deleted / I4 gates.
  const agents = [
    makeAgent('a_ok', 'dev'),
    makeAgent('a_del', 'gone', { archived: 'computer-deleted' }),
    makeAgent('a_unk', 'crashed', { lastOutcomeUnknown: true }),
    makeAgent('a_sw', 'swarm-api', { role: 'swarm-member', swarmSessionId: 'sw_1' }),
  ];
  const ok = m.resolveStarModeBoardMessage('@dev 请检查单测', agents);
  assert.equal(ok.ok, true);
  assert.equal(ok.agent.id, 'a_ok');
  assert.equal(ok.text, '请检查单测');

  assert.equal(m.resolveStarModeBoardMessage('@dev hi', agents, { readOnly: true }).ok, false);
  assert.equal(m.resolveStarModeBoardMessage('plain text without mention', agents).ok, false);
  assert.equal(m.resolveStarModeBoardMessage('@gone wake up', agents).ok, false);
  assert.equal(m.resolveStarModeBoardMessage('@crashed continue', agents).ok, false);
  assert.equal(m.resolveStarModeBoardMessage('@swarm-api hi', agents).ok, false);
});

test('SwarmMembers: 4-tier grouping (Waiting -> Running -> Idle -> Archived, all expanded) and capability flags', () => {
  const agents = [
    makeAgent('a_orch', 'orchestrator', { role: 'orchestrator', status: 'idle' }),
    makeAgent('a_idle', 'alpha', { status: 'idle' }),
    makeAgent('a_wait', 'beta', { status: 'running', waitingOn: 'permission' }),
    makeAgent('a_work', 'gamma', { status: 'running' }),
    makeAgent('a_sw', 'delta', { role: 'swarm-member', status: 'running', swarmSessionId: 'sw_1', swarmMemberId: 'sm_1' }),
    makeAgent('a_kept', 'eps', { status: 'idle', archived: 'computer-kept' }),
    makeAgent('a_del', 'zeta', { status: 'idle', archived: 'computer-deleted' }),
  ];
  const swarmMembers = [
    { id: 'sm_1', name: 'delta', roleKind: 'member', state: 'working', pendingConflicts: [] },
  ];

  const groups = m.groupUnifiedMembers(agents, swarmMembers);
  assert.deepEqual(
    groups.map((g) => [g.tier, g.defaultCollapsed, g.entries.map((e) => e.agent.handle)]),
    [
      ['waiting_on_you', false, ['beta']],
      ['working', false, ['delta', 'gamma']],
      ['idle', false, ['orchestrator', 'alpha']],
      ['archived', false, ['eps', 'zeta']],
    ],
  );

  const byHandle = new Map(groups.flatMap((g) => g.entries).map((e) => [e.agent.handle, e]));
  assert.equal(byHandle.get('gamma').canInterrupt, true);
  assert.equal(byHandle.get('delta').canInterrupt, false, 'swarm members use Swarm actions instead of standalone interrupt');
  assert.equal(byHandle.get('delta').canSyncLandKill, true);
  assert.equal(byHandle.get('eps').canRevive, true);
  assert.equal(byHandle.get('zeta').canRevive, false);
  assert.equal(byHandle.get('zeta').canRename, false);
  assert.equal(byHandle.get('orchestrator').canRename, true);

  // Search narrows across handle / title / cliId / taskId.
  const filtered = m.groupUnifiedMembers(agents, swarmMembers, 'eps');
  assert.deepEqual(filtered.map((g) => [g.tier, g.entries.map((e) => e.agent.handle)]), [['archived', ['eps']]]);
});

test('WorkstreamDocsTab model: directory tree grouping, CJK/English heading anchor routing, and text line diff', () => {
  const docs = [
    { id: 'd1', workstreamId: 'ws_1', path: 'README.md', mime: 'text/markdown', sizeBytes: 120, sha256: 'a', version: 2, updatedByAgentId: 'orchestrator', createdAt: at, updatedAt: at },
    { id: 'd2', workstreamId: 'ws_1', path: 'setup-notes/conventions.md', mime: 'text/markdown', sizeBytes: 90, sha256: 'b', version: 1, updatedByAgentId: 'orchestrator', createdAt: at, updatedAt: at },
    { id: 'd3', workstreamId: 'ws_1', path: 'tasks/TASK-2/spec.md', mime: 'text/markdown', sizeBytes: 500, sha256: 'c', version: 3, updatedByAgentId: 'dev', createdAt: at, updatedAt: at },
    { id: 'd4', workstreamId: 'ws_1', path: 'system/overflow/2026-dev.md', mime: 'text/markdown', sizeBytes: 8000, sha256: 'd', version: 1, updatedByAgentId: 'host', createdAt: at, updatedAt: at },
  ];
  const comments = [
    { id: 'c1', workstreamId: 'ws_1', docPath: 'tasks/TASK-2/spec.md', author: 'user', body: 'Fix typo', status: 'open', createdAt: at },
    { id: 'c2', workstreamId: 'ws_1', docPath: 'tasks/TASK-2/spec.md', author: 'user', body: 'Done', status: 'resolved', createdAt: at },
  ];
  const tasks = [makeTask('TASK-2', { title: 'API Spec', status: 'in_review' })];

  const tree = m.buildDocTreeGroups(docs, comments, tasks);
  assert.deepEqual(
    tree.map((g) => [g.kind, g.label, g.taskStatus ?? null, g.items.map((i) => [i.name, i.openComments, i.totalComments])]),
    [
      ['root', '根文档', null, [['README.md', 0, 0]]],
      ['setup-notes', 'setup-notes', null, [['conventions.md', 0, 0]]],
      ['task', 'TASK-2', 'in_review', [['spec.md', 1, 2]]],
      ['overflow', '系统转存', null, [['2026-dev.md', 0, 0]]],
    ],
  );

  // Heading slugifier & anchor matching (Chinese + English + partial match).
  assert.equal(m.slugifyHeading('  §5.2.2 上下文 轻量护栏!  '), '522-上下文-轻量护栏');
  const headings = ['Overview & Goals', '架构设计（方案 A）', 'API Contract'];
  assert.equal(m.matchHeadingAnchor(headings, 'overview-goals'), 0);
  assert.equal(m.matchHeadingAnchor(headings, '架构设计方案-a'), 1);
  assert.equal(m.matchHeadingAnchor(headings, 'contract'), 2);
  assert.equal(m.matchHeadingAnchor(headings, 'nonexistent'), -1);

  // Line diff (LCS + large > 600 line fallback).
  const diff = m.computeSimpleLineDiff('a\nb\nc', 'a\nb2\nc\nd');
  assert.deepEqual(
    diff.map((l) => [l.kind, l.text]),
    [['same', 'a'], ['del', 'b'], ['add', 'b2'], ['same', 'c'], ['add', 'd']],
  );
  const bigA = Array.from({ length: 620 }, (_, i) => `line-${i}`).join('\n');
  const bigB = Array.from({ length: 620 }, (_, i) => (i === 300 ? 'CHANGED' : `line-${i}`)).join('\n');
  const bigDiff = m.computeSimpleLineDiff(bigA, bigB);
  assert.equal(bigDiff.filter((l) => l.kind === 'del').length, 1);
  assert.equal(bigDiff.filter((l) => l.kind === 'add').length, 1);
  assert.equal(bigDiff.filter((l) => l.kind === 'same').length, 619);
});

test('WorkstreamDocsTab model: subfolders, host folders, search and recency', () => {
  const doc = (path, updatedAt = at) => ({ id: path, workstreamId: 'ws_1', path, mime: 'text/markdown', sizeBytes: 1, sha256: 'a', version: 1, updatedByAgentId: 'user', createdAt: at, updatedAt });
  const docs = [
    doc('tasks/TASK-3/reviews/round-1/notes.md'), doc('tasks/TASK-3/notes.md'), doc('Research/notes.md'), doc('plan.md', '2026-12-06T11:00:00.000Z'),
    doc('system/attachments/20261206-dev-ab/shot.png', '2026-12-06T12:00:00.000Z'), doc('system/overflow/long.md'),
  ];
  const tasks = [makeTask('TASK-3', { title: '登录页改版' })];
  const tree = m.buildDocTreeGroups(docs, [], tasks);
  assert.deepEqual(tree.map((g) => [g.kind, g.defaultCollapsed, g.items.map((i) => [i.dir, i.name])]), [
    ['root', false, [['', 'plan.md'], ['Research', 'notes.md']]],
    ['task', false, [['', 'notes.md'], ['reviews/round-1', 'notes.md']]],
    ['attachments', true, [['20261206-dev-ab', 'shot.png']]],
    ['overflow', true, [['', 'long.md']]],
  ]);
  const found = (query) => m.buildDocTreeGroups(docs, [], tasks, query).flatMap((g) => g.items.map((i) => i.doc.path));
  assert.deepEqual(found('NOTES research'), ['Research/notes.md']);
  assert.equal(found('登录').length, 2, 'the task title finds its documents');
  assert.deepEqual(found('nothing-like-this'), []);

  assert.equal(m.sortDocsByRecent(docs)[0].path, 'system/attachments/20261206-dev-ab/shot.png');
  assert.equal(m.defaultDocPath(docs), 'plan.md', 'a newer attachment is never opened on its own');
  assert.equal(m.defaultDocPath([]), null);
});

test('WorkstreamDocsTab diff: long documents show only what changed, as numbered hunks', () => {
  const rebuild = (lines, side) => lines.filter((l) => l.kind !== side).map((l) => l.text).join('\n');
  const long = Array.from({ length: 700 }, (_, i) => (i % 5 === 0 ? '' : `line ${i}`));
  const edited = [...long];
  edited[11] = 'first change';
  edited[692] = 'second change';
  const [a, b] = [long.join('\n'), edited.join('\n')];
  const diff = m.computeSimpleLineDiff(a, b);
  assert.deepEqual(diff.filter((l) => l.kind !== 'same').map((l) => [l.kind, l.text]), [
    ['del', 'line 11'], ['add', 'first change'], ['del', 'line 692'], ['add', 'second change'],
  ]);
  assert.equal(rebuild(diff, 'add'), a);
  assert.equal(rebuild(diff, 'del'), b);

  const rows = m.docDiffRows(a, b);
  assert.deepEqual(rows.filter((r) => r.kind === 'hunk').map((r) => r.text), ['@@ -9,7 +9,7 @@', '@@ -690,7 +690,7 @@']);
  assert.equal(rows.length, 18);
  assert.deepEqual(rows.find((r) => r.kind === 'add'), { kind: 'add', text: 'first change', oldLine: null, newLine: 12 });
  assert.deepEqual(m.docDiffRows(a, a), []);
  assert.equal(m.docDiffRows('a\nb\nc\nd\ne\nf\ng\nh', 'A\nb\nc\nd\ne\nf\ng\nH').filter((r) => r.kind === 'hunk').length, 1, 'touching contexts share a hunk');
  assert.equal(m.docDiffRows('', 'new').at(0).text, '@@ -0,0 +1,1 @@');

  // Moved blocks, no shared unique line at all, and random edits must still rebuild both sides.
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const cases = [
    [[...long.slice(350), ...long.slice(0, 350)].join('\n'), a],
    [Array(700).fill('x').join('\n'), Array(650).fill('y').join('\n')],
    ...Array.from({ length: 20 }, () => [a, long.flatMap((l) => (random(6) === 0 ? [] : random(6) === 0 ? [l, `new ${random(40)}`] : [l])).join('\n')]),
  ];
  for (const [from, to] of cases) {
    const lines = m.computeSimpleLineDiff(from, to);
    assert.equal(rebuild(lines, 'add'), from);
    assert.equal(rebuild(lines, 'del'), to);
    assert.deepEqual(lines.filter((l) => l.oldLine).map((l) => l.oldLine), from.split('\n').map((_, i) => i + 1));
    assert.deepEqual(lines.filter((l) => l.newLine).map((l) => l.newLine), to.split('\n').map((_, i) => i + 1));
  }
});

test('SwarmGraph projection: star task-agents + nested Swarm sub-hive + taskFilter + hideArchived', () => {
  const tasks = [
    makeTask('TASK-1', { title: 'Docs', executionMode: 'standalone', status: 'done', assigneeAgentId: 'a_doc' }),
    makeTask('TASK-2', { title: 'Core', executionMode: 'swarm', status: 'in_progress', swarmSessionId: 'sw_1' }),
  ];
  const agents = [
    makeAgent('a_orch', 'orchestrator', { role: 'orchestrator' }),
    makeAgent('a_doc', 'writer', { taskId: 'TASK-1', archived: 'computer-kept' }),
    makeAgent('a_api', 'api', { role: 'swarm-member', swarmSessionId: 'sw_1', taskId: 'TASK-2', status: 'running' }),
    makeAgent('a_ui', 'ui', { role: 'swarm-member', swarmSessionId: 'sw_1', taskId: 'TASK-2', status: 'idle' }),
  ];
  const entries = [
    {
      id: 'ws-1', source: 'workstream', seq: 1, kind: 'agent-message', taskId: 'TASK-1', swarmSessionId: null,
      channel: 'workstream', from: 'writer', to: ['coordinator'], text: 'done', refs: [], isDone: true, createdAt: at,
    },
    {
      id: 'sw-1', source: 'swarm', seq: 2, swarmSeq: 1, kind: 'swarm-post', taskId: 'TASK-2', swarmSessionId: 'sw_1',
      channel: 'main', from: 'api', to: ['ui'], text: '@ui ready', refs: [], isDone: false, createdAt: at,
    },
  ];

  const full = m.buildWorkstreamGraphProjection({ tasks, agents, entries });
  assert.equal(full.centerName, 'orchestrator');
  assert.deepEqual(
    full.groups.map((g) => [g.key, g.isSubHive, g.names]),
    [
      ['TASK-1', false, ['writer']],
      ['TASK-2', true, ['api', 'ui']],
    ],
  );
  assert.deepEqual(full.events[0].to, ['orchestrator'], 'coordinator mentions remap to orchestrator center');
  assert.equal(full.done.has('writer'), true);
  assert.equal(full.working.has('api'), true);
  assert.equal(full.archived.has('writer'), true);

  // Task filter + hideArchived.
  const onlyTask2 = m.buildWorkstreamGraphProjection({ tasks, agents, entries, taskFilter: 'TASK-2', hideArchived: true });
  assert.deepEqual(onlyTask2.groups.map((g) => g.key), ['TASK-2']);
  assert.equal(onlyTask2.events.length, 1);
  assert.equal(onlyTask2.events[0].from, 'api');

  const hideArch = m.buildWorkstreamGraphProjection({ tasks, agents, entries, hideArchived: true });
  assert.deepEqual(hideArch.groups.map((g) => g.key), ['TASK-2']);
});

test('D7: task worktree shortcuts list isolated worktrees and the host landing-gate view models are gone', () => {
  assert.equal(m.resolveVisibleLandingGate, undefined);
  assert.equal(m.summarizeLandingGate, undefined);

  const task = makeTask('TASK-4', { assigneeAgentId: 'a_dev', deliveryTarget: 'local-main' });
  const agents = [
    makeAgent('a_dev', 'dev', { taskId: 'TASK-4' }),
    makeAgent('a_det', 'detached', { taskId: 'TASK-4', worktreePath: '/wt/detached', branch: null }),
    makeAgent('a_gone', 'gone', { taskId: 'TASK-4', archived: 'computer-deleted', worktreePath: '/wt/gone' }),
    makeAgent('a_kept', 'kept', { taskId: 'TASK-4', archived: 'computer-kept', worktreePath: '/wt/kept', branch: 'aha/kept' }),
    makeAgent('a_inherit', 'inherit', { taskId: 'TASK-4', workspaceMode: 'inherit', worktreePath: null, branch: null }),
    makeAgent('a_other', 'other', { taskId: 'TASK-5' }),
  ];
  const refs = m.taskWorktreeRefs(task, agents);
  assert.deepEqual(
    refs.map((r) => [r.handle, r.branch, r.worktreePath, r.archived]),
    [['dev', 'aha/dev', '/wt/dev', false], ['detached', null, '/wt/detached', false], ['kept', 'aha/kept', '/wt/kept', true]],
    'deleted worktrees, non-worktree agents and other tasks never get a shortcut',
  );
  assert.deepEqual(m.taskWorktreeRefs(makeTask('TASK-6'), agents), []);
});

test('Persistence banners: surfaces Workstream + Orchestration higher-version read-only downgrade and backup recovery', () => {
  const banners = m.resolvePersistenceBanners({
    workstream: {
      status: 'read_only',
      readOnlyReason: 'newer_snapshot',
      snapshotVersion: 9,
      supportedVersion: 1,
      historyAvailable: true,
      detail: 'workstreams/index.json',
    },
    orchestration: {
      status: 'recovered_from_backup',
      readOnlyReason: null,
      snapshotVersion: 1,
      supportedVersion: 1,
      historyAvailable: true,
      detail: 'backup-1',
    },
  });

  assert.equal(banners.length, 2);
  assert.equal(banners[0].source, 'workstream');
  assert.equal(banners[0].dismissible, false);
  assert.match(banners[0].message, /Workstream 快照.*v9.*只读模式/);
  assert.equal(banners[1].source, 'orchestration');
  assert.equal(banners[1].dismissible, true);
  assert.match(banners[1].message, /编排状态.*备份恢复/);

  assert.deepEqual(
    m.resolvePersistenceBanners({
      workstream: { status: 'ok', readOnlyReason: null, snapshotVersion: 1, supportedVersion: 1, historyAvailable: true, detail: null },
      orchestration: null,
    }),
    [],
  );
});

test('W2b review regressions: incremental board pagination >200 & >500 tail, cross-Workstream agentFilter, star-mode chip replace, actor labels', async () => {
  // 1. Board pagination > 250 and > 600 events: never freezes at event #200, always shows newest tail and appends incrementally.
  const allEvents = Array.from({ length: 650 }, (_, i) => ({
    seq: i + 1,
    workstreamId: 'ws_1',
    kind: 'agent-message',
    taskId: null,
    swarmSessionId: null,
    channel: 'workstream',
    from: 'dev',
    summary: `event #${i + 1}`,
    refs: [],
    createdAt: at,
  }));
  const calls = [];
  const fetchPage = async ({ since, limit }) => {
    calls.push({ since, limit });
    const slice = allEvents.filter((e) => e.seq > since).slice(0, limit);
    return { ok: true, headSeq: allEvents.at(-1).seq, events: slice };
  };
  const initial = await m.loadWorkstreamBoardEvents(fetchPage, 'ws_1', [], 0, { pageLimit: 200, maxWindow: 300 });
  assert.equal(initial.ok, true);
  assert.equal(initial.lastSeq, 650, 'jumped straight to tail window instead of stopping at #200');
  assert.equal(initial.events.at(-1).seq, 650);
  assert.equal(initial.events[0].seq, 451);

  // Incremental append fetches only events > 650.
  allEvents.push({ ...allEvents[0], seq: 651, summary: 'newest #651' });
  const inc = await m.loadWorkstreamBoardEvents(fetchPage, 'ws_1', initial.events, initial.lastSeq, { pageLimit: 200, maxWindow: 300 });
  assert.equal(inc.ok, true);
  assert.equal(inc.lastSeq, 651);
  assert.equal(inc.events.at(-1).summary, 'newest #651');
  assert.equal(calls.at(-1).since, 650, 'incremental refresh uses lastSeq cursor');

  // Lower headSeq resets cleanly.
  const reset = m.mergeWorkstreamBoardPages(inc.events, [{ ...allEvents[0], seq: 1, summary: 'fresh #1' }], 1, 300);
  assert.deepEqual(reset.events.map((e) => e.seq), [1]);
  assert.equal(reset.lastSeq, 1);

  // 2. Cross-Workstream agentFilter: foreign agentId from another Workstream is normalized to '' instead of hiding all tasks.
  const wsBAgents = [makeAgent('wsa_b1', 'bob')];
  assert.equal(m.resolveEffectiveAgentFilter('wsa_a1', wsBAgents), '');
  assert.equal(m.resolveEffectiveAgentFilter('wsa_b1', wsBAgents), 'wsa_b1');
  assert.equal(m.resolveEffectiveAgentFilter('unassigned', wsBAgents), 'unassigned');

  // 3. Star-mode mention chip switches leading @handle cleanly instead of no-oping.
  assert.equal(m.applyStarModeMentionChip('', 'dev'), '@dev ');
  assert.equal(m.applyStarModeMentionChip('check logs', 'dev'), '@dev check logs');
  assert.equal(m.applyStarModeMentionChip('@alice check logs', 'bob'), '@bob check logs');

  // 4. Shared File Space actor labels resolve raw IDs to human/handle labels.
  assert.equal(m.formatSpaceActorLabel('user', wsBAgents), '你');
  assert.equal(m.formatSpaceActorLabel('host', wsBAgents), '宿主');
  assert.equal(m.formatSpaceActorLabel('host-recovery', wsBAgents), '宿主恢复');
  assert.equal(m.formatSpaceActorLabel('wsa_b1', wsBAgents), '@bob');
  assert.equal(m.formatSpaceActorLabel('wsa_unknown', wsBAgents), 'wsa_unknown');
});

test('W2b review regressions (round 2): requestedDoc consume-once and Swarm channel reset', () => {
  // 1. requestedDoc consumes once and never replays on Docs tab remount or Workstream switch.
  const req1 = { workstreamId: 'ws_1', path: 'setup-notes/env.md', heading: 'ports', nonce: 1 };
  assert.equal(m.matchRequestedDocForWorkstream(req1, 'ws_2'), null, 'foreign Workstream must not consume ws_1 doc request');
  assert.deepEqual(m.matchRequestedDocForWorkstream(req1, 'ws_1'), req1);
  const afterConsume = m.consumeRequestedDoc(req1, 1);
  assert.equal(afterConsume, null, 'consumed request is cleared immediately');
  // A newer nonce must not be clobbered by a stale consume callback.
  const req2 = { workstreamId: 'ws_1', path: 'README.md', heading: null, nonce: 2 };
  assert.deepEqual(m.consumeRequestedDoc(req2, 1), req2);

  // 2. Switching nested Swarms resets composer channel when the new Swarm lacks the previous channel.
  assert.equal(m.resolveComposerChannel('frontend', ['main', 'backend']), 'main');
  assert.equal(m.resolveComposerChannel('frontend', ['ops', 'qa']), 'ops');
  assert.equal(m.resolveComposerChannel('frontend', ['main', 'frontend']), 'frontend');
  assert.equal(m.resolveComposerChannel('frontend', []), 'main');

});

test('W2b review regressions (round 3): archived agent filter matches tasks linked by taskId or session link', () => {
  // Explicitly filtering Overview tasks by an archived agent returns tasks linked via taskId/session link.
  const archivedAgent = makeAgent('a_old', 'old-dev', { archived: 'computer-kept', taskId: 'TASK-10' });
  const tLinked = makeTask('TASK-10', { assigneeAgentId: null, links: [{ kind: 'session', sessionId: 'a_old' }] });
  const tOther = makeTask('TASK-11', { assigneeAgentId: null });
  const filteredArchived = m.filterAndSortTasks([tLinked, tOther], [archivedAgent], {
    ...m.DEFAULT_OVERVIEW_TASK_PREFS,
    agentFilter: 'a_old',
  });
  assert.deepEqual(filteredArchived.map((t) => t.id), ['TASK-10']);
});

test('P1-06 & D7: SwarmPanel scopes board events strictly by activeWorkstreamId and the fused Workstream view mounts no SwarmLandingGate', () => {
  const swarmPanelSrc = readFileSync(new URL('../src/components/swarm/SwarmPanel.tsx', import.meta.url), 'utf8');
  assert.match(swarmPanelSrc, /boardState\.workstreamId === activeWorkstreamId \? boardState\.events : \[\]/, 'P1-06: rendered board events are strictly gated by activeWorkstreamId');
  assert.match(swarmPanelSrc, /setBoardState\(\{\s*workstreamId:\s*activeWorkstreamId,\s*events:\s*\[\]\s*\}\)/, 'P1-06: switching Workstreams clears boardState synchronously before async load');

  const fusedSrc = swarmPanelSrc.slice(0, swarmPanelSrc.indexOf('function ConversationSwarmPanel'));
  assert.doesNotMatch(fusedSrc, /<SwarmLandingGate/, 'D7: the Workstream fused view has no bottom landing gate');
});

test('Factory list atoms: group labels, Done 5-cap, short dates, compact ages, Idle range, task link chips', () => {
  assert.deepEqual(Object.values(m.TASK_GROUP_LABELS), ['等你处理', '待审核', '进行中', '待办', '已完成', '已取消']);
  assert.deepEqual(Object.values(m.MEMBER_TIER_LABELS), ['等你处理', '运行中', '已暂停', '空闲', '已归档']);

  // Done is expanded by default but caps at 5 rows; the rest sit behind "Show N more".
  const doneTasks = Array.from({ length: 8 }, (_, i) => makeTask(`TASK-${i + 1}`, { status: 'done' }));
  const [done] = m.groupOverviewTasks(doneTasks, []);
  assert.equal(done.key, 'done');
  assert.equal(done.defaultCollapsed, false);
  assert.equal(done.tasks.length - done.tasks.slice(0, done.defaultVisibleLimit).length, 3);

  const now = new Date(2026, 11, 20, 12, 0, 0).getTime();
  assert.equal(m.formatShortMonthDay(new Date(2026, 11, 9, 8).toISOString(), now), 'Dec 9');
  assert.equal(m.formatShortMonthDay(new Date(2025, 0, 3, 8).toISOString(), now), 'Jan 3, 2025');
  assert.equal(m.formatShortMonthDay('not a date', now), '');
  assert.equal(m.formatShortMonthDay(null, now), '');

  const ago = (ms) => new Date(now - ms).toISOString();
  const MIN = 60_000;
  assert.equal(m.formatCompactRelativeTime(ago(10_000), now), 'now');
  assert.equal(m.formatCompactRelativeTime(new Date(now + 5 * MIN).toISOString(), now), 'now');
  assert.equal(m.formatCompactRelativeTime(ago(MIN), now), '1m');
  assert.equal(m.formatCompactRelativeTime(ago(27 * MIN), now), '27m');
  assert.equal(m.formatCompactRelativeTime(ago(3 * 60 * MIN), now), '3h');
  assert.equal(m.formatCompactRelativeTime(ago(3 * 24 * 60 * MIN), now), '3d');
  assert.equal(m.formatCompactRelativeTime(ago(65 * 24 * 60 * MIN), now), '2mo');
  assert.equal(m.formatCompactRelativeTime(ago(800 * 24 * 60 * MIN), now), '2y');
  for (const d of [330, 360, 362, 364]) assert.equal(m.formatCompactRelativeTime(ago(d * 24 * 60 * MIN), now), '11mo', `${d}d`);
  assert.equal(m.formatCompactRelativeTime(ago(365 * 24 * 60 * MIN), now), '1y');
  assert.equal(m.formatCompactRelativeTime('', now), '');

  assert.deepEqual(m.AGENT_TIME_RANGES, ['all', '24h', '7d', '30d']);
  const entries = [
    { agent: { updatedAt: ago(2 * 60 * MIN) } },
    { agent: { updatedAt: ago(3 * 24 * 60 * MIN) } },
    { agent: { updatedAt: ago(20 * 24 * 60 * MIN) } },
    { agent: { updatedAt: ago(90 * 24 * 60 * MIN) } },
  ];
  assert.equal(m.filterEntriesByTimeRange(entries, 'all', now).length, 4);
  assert.equal(m.filterEntriesByTimeRange(entries, '24h', now).length, 1);
  assert.equal(m.filterEntriesByTimeRange(entries, '7d', now).length, 2);
  assert.equal(m.filterEntriesByTimeRange(entries, '30d', now).length, 3);

  // Chips: agents first, then docs (deduped case-insensitively), PRs, worktrees, URLs; max 3 + overflow.
  const agents = [
    makeAgent('a1', 'api', { taskId: 'TASK-1' }),
    makeAgent('a2', 'ui', { taskId: 'TASK-1', workspaceMode: 'direct', worktreePath: null }),
  ];
  const task = makeTask('TASK-1', {
    links: [
      { kind: 'url', url: 'https://example.com/spec' },
      { kind: 'document', path: 'plans/a.md' },
      { kind: 'document', path: 'PLANS/A.md' },
      { kind: 'pr', prUrl: 'https://github.com/o/r/pull/7', title: 'PR 7' },
    ],
  });
  const all = m.projectTaskLinkChips(task, agents, [], 99);
  assert.deepEqual(all.chips.map((c) => c.kind), ['agent', 'agent', 'doc', 'pr', 'worktree', 'url']);
  assert.equal(all.overflow, 0);
  const capped = m.projectTaskLinkChips(task, agents);
  assert.equal(m.TASK_LINK_CHIP_LIMIT, 3);
  assert.deepEqual(capped.chips.map((c) => c.key), ['agent:a1', 'agent:a2', 'doc:plans/a.md']);
  assert.equal(capped.overflow, 3);
  assert.equal(capped.total, 6);
  assert.deepEqual(m.projectTaskLinkChips(makeTask('TASK-9'), agents), { chips: [], overflow: 0, total: 0 });
});

test('Agents list: orchestrator leads Idle, then most recently updated first', () => {
  const groups = m.groupUnifiedMembers([
    makeAgent('a_old', 'old', { updatedAt: '2026-12-01T00:00:00.000Z' }),
    makeAgent('a_new', 'new', { updatedAt: '2026-12-05T00:00:00.000Z' }),
    makeAgent('a_orch', 'orchestrator', { role: 'orchestrator', updatedAt: '2026-11-01T00:00:00.000Z' }),
  ], []);
  assert.deepEqual(groups.map((g) => [g.tier, g.entries.map((e) => e.agent.handle)]), [['idle', ['orchestrator', 'new', 'old']]]);
});

test('W3b handoffChoices: other installed CLIs only, refused with a Chinese reason when not idle or not a standalone agent', () => {
  const agent = { cliId: 'codex', status: 'idle', waitingOn: null, lastOutcomeUnknown: false, archived: null, role: 'task-agent' };
  assert.deepEqual(m.handoffChoices(agent, ['codex', 'claude', 'grok'], false), { targets: ['claude', 'grok'], disabledReason: null });
  assert.match(m.handoffChoices(agent, ['codex'], false).disabledReason, /没有其他可用/);
  assert.match(m.handoffChoices(agent, ['codex', 'claude'], true).disabledReason, /只读/);
  assert.match(m.handoffChoices({ ...agent, status: 'running' }, ['codex', 'claude'], false).disabledReason, /先中断/);
  assert.match(m.handoffChoices({ ...agent, lastOutcomeUnknown: true }, ['codex', 'claude'], false).disabledReason, /结果未知/);
  assert.match(m.handoffChoices({ ...agent, role: 'swarm-member' }, ['codex', 'claude'], false).disabledReason, /独立子 Agent/);
  assert.match(m.handoffChoices({ ...agent, archived: 'computer-kept' }, ['codex', 'claude'], false).disabledReason, /归档/);
});

test('paused sub-agents: tier, actions, and what pausing the objective covers', () => {
  const pause = (by) => ({ pausedByPerson: true, ...(by === 'objective' ? { pausedWithObjective: true } : {}) });
  const agents = [
    makeAgent('orch', 'orchestrator', { role: 'orchestrator', status: 'running' }),
    makeAgent('run', 'run', { status: 'running' }),
    makeAgent('mine', 'mine', { status: 'pending', ...pause('person') }),
    makeAgent('with', 'with', { status: 'idle', ...pause('objective') }),
    makeAgent('member', 'member', { role: 'swarm-member', status: 'running' }),
    makeAgent('unknown', 'unknown', { status: 'pending', lastOutcomeUnknown: true }),
  ];
  assert.equal(m.classifyMemberTier(agents[2]), 'paused', 'its queue does not make it look like it is running');
  assert.equal(m.classifyMemberTier({ ...agents[2], lastOutcomeUnknown: true }), 'waiting_on_you');
  const scope = m.objectivePauseScope(agents);
  const ids = (list) => list.map((agent) => agent.id);
  assert.deepEqual([ids(scope.running), scope.swarmRunning, ids(scope.withObjective), ids(scope.byPerson)], [['run'], 1, ['with'], ['mine']]);
  const entries = m.groupUnifiedMembers(agents, []).flatMap((group) => group.entries);
  const actions = (id) => { const e = entries.find((entry) => entry.agent.id === id); return [e.canPause, e.canResume, e.canInterrupt]; };
  assert.deepEqual(actions('run'), [true, false, true]);
  assert.deepEqual(actions('mine'), [false, true, false]);
  assert.deepEqual(actions('orch'), [false, false, false]);
  assert.equal(m.groupUnifiedMembers([{ ...agents[2], lastOutcomeUnknown: true }], [])[0].entries[0].canResume, false, 'confirmed first');
  assert.match(m.agentPauseNotice('a', { interrupted: true, lastOutcomeUnknown: true }), /确认并继续/);
  assert.equal(m.agentPauseNotice('a', { interrupted: true, lastOutcomeUnknown: false }), '已暂停 @a，当前回合已停下；可以切换模型后再继续');
});