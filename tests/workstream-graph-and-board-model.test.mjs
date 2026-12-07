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
    landingGate: null,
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

function makeGate(extra = {}) {
  return {
    status: 'idle',
    headCommit: null,
    verificationId: null,
    blindReviewRequired: true,
    blindReviewMemberId: null,
    blindReviewStatus: 'none',
    blindReviewCliId: null,
    blindReviewSingleCli: false,
    blindReviewFindings: [],
    blindReviewSummary: null,
    skipBlindReviewReason: null,
    publishSummary: null,
    publishedCommit: null,
    publishedAt: null,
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
    integrationBranch: 'aha/run/sw_1',
    integrationWorktreePath: '/wt/sw_1',
    integrationBaseCommit: '1111111111111111111111111111111111111111',
    channels: [{ name: 'main' }],
    authorCliHistory: [],
    landingGate: makeGate(),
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
      ['done', ['TASK-6'], true, 5],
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

test('SwarmMembers: 4-tier grouping (Waiting on you -> Working -> Idle -> Archived collapsed) and capability flags', () => {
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
      ['archived', true, ['eps', 'zeta']],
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
      ['setup-notes', 'setup-notes/', null, [['conventions.md', 0, 0]]],
      ['task', 'tasks/TASK-2/', 'in_review', [['spec.md', 1, 2]]],
      ['overflow', 'system/overflow/（宿主溢出附件）', null, [['2026-dev.md', 0, 0]]],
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
    makeAgent('a_blind', 'blind-1', { role: 'blind-reviewer', swarmSessionId: 'sw_1' }),
  ];
  const entries = [
    {
      id: 'ws-1', source: 'workstream', seq: 1, kind: 'agent-message', taskId: 'TASK-1', swarmSessionId: null,
      channel: 'workstream', from: 'writer', to: ['coordinator'], text: 'done', refs: [], blindScopeMemberId: null, isDone: true, createdAt: at,
    },
    {
      id: 'sw-1', source: 'swarm', seq: 2, swarmSeq: 1, kind: 'swarm-post', taskId: 'TASK-2', swarmSessionId: 'sw_1',
      channel: 'main', from: 'api', to: ['ui'], text: '@ui ready', refs: [], blindScopeMemberId: null, isDone: false, createdAt: at,
    },
  ];

  const full = m.buildWorkstreamGraphProjection({ tasks, agents, entries });
  assert.equal(full.centerName, 'orchestrator');
  assert.ok(!full.allNames.includes('blind-1'), 'blind reviewers excluded from topology graph');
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

test('SwarmLandingGate conditional visibility (§7.5): local-main only, hides none/pr-only/no-changes, supports standalone task & nested Swarm', () => {
  const ws = makeWorkstream();
  const readyGate = makeGate({ status: 'awaiting_confirmation', headCommit: 'abcdef1234567890', blindReviewStatus: 'passed' });
  const swarmDetailReady = {
    session: makeSwarmSession({ landingGate: readyGate }),
    verifications: [],
    posts: [],
    readOnly: false,
  };
  const swarmDetailEmpty = {
    session: makeSwarmSession({ integrationBranch: null, landingGate: makeGate() }),
    verifications: [],
    posts: [],
    readOnly: false,
  };

  // 1. S2 rollback mode (`workstreamMode: false`): always visible when a Swarm is loaded, even with idle gate.
  const s2 = m.resolveVisibleLandingGate({ workstreamMode: false, readOnly: false, workstream: null, tasks: [], swarmDetail: swarmDetailEmpty });
  assert.equal(s2?.targetType, 'swarm');
  assert.equal(m.summarizeLandingGate(s2).canConfirm, false);

  // 2. Workstream mode: `none` and `pr-only` tasks are strictly HIDDEN.
  const noneTask = makeTask('TASK-1', { deliveryTarget: 'none', landingGate: readyGate });
  const prTask = makeTask('TASK-2', { deliveryTarget: 'pr-only', landingGate: readyGate });
  assert.equal(
    m.resolveVisibleLandingGate({ workstreamMode: true, readOnly: false, workstream: ws, tasks: [noneTask, prTask] }),
    null,
  );
  // Explicitly selecting a `pr-only` task hides the gate even if another Swarm exists.
  assert.equal(
    m.resolveVisibleLandingGate({
      workstreamMode: true, readOnly: false, workstream: ws, tasks: [prTask], selectedTaskId: 'TASK-2', swarmDetail: swarmDetailReady,
    }),
    null,
  );

  // 3. Workstream mode: `local-main` task WITHOUT integration changes is HIDDEN.
  const noChangesTask = makeTask('TASK-3', { deliveryTarget: 'local-main', landingGate: makeGate() });
  assert.equal(
    m.resolveVisibleLandingGate({ workstreamMode: true, readOnly: false, workstream: ws, tasks: [noChangesTask], selectedTaskId: 'TASK-3' }),
    null,
  );

  // 4. Workstream mode: standalone `local-main` task WITH changes shows `targetType: 'task'` and real agent branch.
  const standaloneReady = makeTask('TASK-4', { deliveryTarget: 'local-main', assigneeAgentId: 'a_dev', repoId: 'repo_docs', landingGate: readyGate });
  const devAgent = makeAgent('a_dev', 'dev', { taskId: 'TASK-4', branch: 'aha/task-4-docs' });
  const resolvedTask = m.resolveVisibleLandingGate({
    workstreamMode: true, readOnly: false, workstream: ws, tasks: [standaloneReady], agents: [devAgent], selectedTaskId: 'TASK-4',
  });
  assert.equal(resolvedTask?.targetType, 'task');
  assert.equal(resolvedTask?.targetId, 'TASK-4');
  assert.equal(resolvedTask?.targetBranch, 'trunk');
  assert.equal(resolvedTask?.integrationBranch, 'aha/task-4-docs');
  const taskSummary = m.summarizeLandingGate(resolvedTask);
  assert.equal(taskSummary.canConfirm, true);
  assert.equal(taskSummary.stage, '等待确认合入');

  // 5. Workstream mode: nested Swarm task with `local-main` and changes shows `targetType: 'swarm'`.
  const swarmTask = makeTask('TASK-5', { deliveryTarget: 'local-main', executionMode: 'swarm', swarmSessionId: 'sw_1' });
  const resolvedSwarm = m.resolveVisibleLandingGate({
    workstreamMode: true, readOnly: false, workstream: ws, tasks: [swarmTask], swarmDetail: swarmDetailReady,
  });
  assert.equal(resolvedSwarm?.targetType, 'swarm');
  assert.equal(resolvedSwarm?.targetId, 'sw_1');
  assert.equal(m.summarizeLandingGate(resolvedSwarm).canConfirm, true);

  // Nested Swarm whose owning task has `deliveryTarget: 'pr-only'` is hidden!
  const prSwarmTask = makeTask('TASK-6', { deliveryTarget: 'pr-only', executionMode: 'swarm', swarmSessionId: 'sw_1' });
  assert.equal(
    m.resolveVisibleLandingGate({
      workstreamMode: true, readOnly: false, workstream: ws, tasks: [prSwarmTask], swarmDetail: swarmDetailReady,
    }),
    null,
  );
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

test('W2b review regressions (round 2): requestedDoc consume-once, Swarm channel reset, detached-HEAD canVerify & standalone verification status', () => {
  // 1. requestedDoc consumes once and never replays on Docs tab remount or Workstream switch.
  const req1 = { workstreamId: 'ws_1', path: 'setup-notes/env.md', heading: 'ports', nonce: 1 };
  assert.equal(m.matchRequestedDocForWorkstream(req1, 'ws_2'), null, 'foreign Workstream must not consume ws_1 doc request');
  assert.deepEqual(m.matchRequestedDocForWorkstream(req1, 'ws_1'), req1);
  const afterConsume = m.consumeRequestedDoc(req1, 1);
  assert.equal(afterConsume, null, 'consumed request is cleared immediately');
  // A newer nonce must not be clobbered by a stale consume callback.
  const req2 = { workstreamId: 'ws_1', path: 'README.md', heading: null, nonce: 2 };
  assert.deepEqual(m.consumeRequestedDoc(req2, 1), req2);
  // After consuming req1 and selecting another doc, remounting Docs tab stays on the user-selected doc.
  const docs = [{ path: 'README.md' }, { path: 'setup-notes/env.md' }, { path: 'tasks/TASK-1/spec.md' }];
  assert.equal(
    m.resolveInitialDocPath({ requestedPath: afterConsume?.path ?? null, rememberedPath: 'tasks/TASK-1/spec.md', docs }),
    'tasks/TASK-1/spec.md',
  );
  assert.equal(
    m.resolveInitialDocPath({ requestedPath: null, rememberedPath: 'deleted.md', docs }),
    'README.md',
  );

  // 2. Switching nested Swarms resets composer channel when the new Swarm lacks the previous channel.
  assert.equal(m.resolveComposerChannel('frontend', ['main', 'backend']), 'main');
  assert.equal(m.resolveComposerChannel('frontend', ['ops', 'qa']), 'ops');
  assert.equal(m.resolveComposerChannel('frontend', ['main', 'frontend']), 'frontend');
  assert.equal(m.resolveComposerChannel('frontend', []), 'main');

  // 3. Standalone task on detached HEAD (worktreePath without branch) keeps Verify button enabled (`canVerify: true`).
  const ws = makeWorkstream();
  const head = 'abcdef1234567890abcdef1234567890abcdef12';
  const detachedAgent = makeAgent('a_det', 'det', {
    taskId: 'TASK-8',
    workspaceMode: 'worktree',
    worktreePath: '/wt/detached',
    branch: null,
  });
  const detachedTask = makeTask('TASK-8', {
    deliveryTarget: 'local-main',
    assigneeAgentId: null, // resolved via taskId fallback too!
    landingGate: makeGate({ status: 'awaiting_confirmation', headCommit: head, verificationId: 'wsver_1' }),
  });

  // 3a. Live `scope: 'worker'` verification record from WorkstreamSnapshot is matched and displayed.
  const workerPassed = {
    id: 'wsver_1',
    scope: 'worker',
    runId: 'ws_1',
    dispatchId: 'a_det',
    snapshotOid: head,
    repoRootPath: '/repo/app',
    status: 'passed',
    results: [{ name: 'test', command: 'npm test', required: true, exitCode: 0, timedOut: false, durationMs: 1200, outputTail: '' }],
    createdAt: '2026-12-06T10:00:00.000Z',
    startedAt: '2026-12-06T10:00:01.000Z',
    endedAt: '2026-12-06T10:00:02.000Z',
    announcedAt: '2026-12-06T10:00:02.000Z',
    hostId: 'local',
  };
  const resolvedDetached = m.resolveVisibleLandingGate({
    workstreamMode: true,
    readOnly: false,
    workstream: ws,
    tasks: [detachedTask],
    agents: [detachedAgent],
    verifications: [workerPassed],
    selectedTaskId: 'TASK-8',
  });
  assert.equal(resolvedDetached?.targetType, 'task');
  assert.equal(resolvedDetached?.integrationBranch, null);
  assert.equal(resolvedDetached?.canVerify, true, 'detached HEAD worktree stays verifiable');
  const summaryWithRecord = m.summarizeLandingGate(resolvedDetached);
  assert.equal(summaryWithRecord.verification.status, 'passed');
  assert.equal(summaryWithRecord.verification.record?.id, 'wsver_1');

  // 3b. A newer rerun record for the same agent & head supersedes an older gate.verificationId.
  const workerRerunRunning = {
    ...workerPassed,
    id: 'wsver_2',
    status: 'running',
    results: [],
    createdAt: '2026-12-06T10:05:00.000Z',
  };
  const resolvedRerun = m.resolveVisibleLandingGate({
    workstreamMode: true,
    readOnly: false,
    workstream: ws,
    tasks: [detachedTask],
    agents: [detachedAgent],
    verifications: [workerPassed, workerRerunRunning],
    selectedTaskId: 'TASK-8',
  });
  const summaryRerun = m.summarizeLandingGate(resolvedRerun);
  assert.equal(summaryRerun.verification.status, 'running');
  assert.equal(summaryRerun.verification.record?.id, 'wsver_2');

  // 3c. P1-03 / I6: with empty verifications[], a bare gate.verificationId MUST NEVER infer 'passed' — it reports 'none'.
  const resolvedRestarted = m.resolveVisibleLandingGate({
    workstreamMode: true,
    readOnly: false,
    workstream: ws,
    tasks: [detachedTask],
    agents: [detachedAgent],
    verifications: [],
    selectedTaskId: 'TASK-8',
  });
  const summaryRestarted = m.summarizeLandingGate(resolvedRestarted);
  assert.equal(summaryRestarted.verification.status, 'none');
  assert.equal(summaryRestarted.verification.record, null);

  // 3d. Deleted or read-only agent cannot be verified.
  const deletedAgent = makeAgent('a_gone', 'gone', { taskId: 'TASK-8', archived: 'computer-deleted', branch: null });
  const resolvedDeleted = m.resolveVisibleLandingGate({
    workstreamMode: true,
    readOnly: false,
    workstream: ws,
    tasks: [detachedTask],
    agents: [deletedAgent],
    selectedTaskId: 'TASK-8',
  });
  assert.equal(resolvedDeleted?.canVerify, false);
});

test('W2b review regressions (round 3): summarizeLandingGate blocks confirm on failed/running verify or rejected blind review, and archived agent filter matches', () => {
  const ws = makeWorkstream();
  const head = 'abcdef1234567890abcdef1234567890abcdef12';
  const agent = makeAgent('a_1', 'dev', { taskId: 'TASK-9', branch: 'aha/dev', worktreePath: '/wt/dev' });
  const task = makeTask('TASK-9', {
    deliveryTarget: 'local-main',
    assigneeAgentId: 'a_1',
    landingGate: makeGate({ status: 'awaiting_confirmation', headCommit: head, verificationId: 'wsver_pass' }),
  });

  const makeVer = (id, status, createdAt) => ({
    id, scope: 'worker', runId: 'ws_1', dispatchId: 'a_1', snapshotOid: head, repoRootPath: '/repo/app',
    status, results: [], createdAt, startedAt: createdAt, endedAt: createdAt, announcedAt: createdAt, hostId: 'local',
  });

  // Running or failed verification blocks canConfirm even while gate.status === 'awaiting_confirmation'.
  for (const badStatus of ['queued', 'running', 'failed', 'error', 'interrupted']) {
    const resolved = m.resolveVisibleLandingGate({
      workstreamMode: true, readOnly: false, workstream: ws, tasks: [task], agents: [agent],
      verifications: [makeVer('wsver_pass', 'passed', '2026-12-06T10:00:00.000Z'), makeVer('wsver_bad', badStatus, '2026-12-06T10:05:00.000Z')],
      selectedTaskId: 'TASK-9',
    });
    const summary = m.summarizeLandingGate(resolved);
    assert.equal(summary.verification.status, badStatus);
    assert.equal(summary.canConfirm, false, `canConfirm must be false when verification is ${badStatus}`);
  }

  // Demoted idle gate after restart (verifications empty) must NEVER infer passed.
  const demotedTask = makeTask('TASK-9', {
    deliveryTarget: 'local-main',
    assigneeAgentId: 'a_1',
    landingGate: makeGate({ status: 'idle', headCommit: head, verificationId: 'wsver_bad' }),
  });
  const afterRestartDemoted = m.summarizeLandingGate(m.resolveVisibleLandingGate({
    workstreamMode: true, readOnly: false, workstream: ws, tasks: [demotedTask], agents: [agent],
    verifications: [], selectedTaskId: 'TASK-9',
  }));
  assert.equal(afterRestartDemoted.verification.status, 'none');
  assert.equal(afterRestartDemoted.canConfirm, false);

  // Rejected or running blind review blocks canConfirm.
  for (const blindStatus of ['rejected', 'running']) {
    const blindTask = makeTask('TASK-9', {
      deliveryTarget: 'local-main',
      assigneeAgentId: 'a_1',
      landingGate: makeGate({ status: 'awaiting_confirmation', headCommit: head, verificationId: 'wsver_pass', blindReviewStatus: blindStatus }),
    });
    const summary = m.summarizeLandingGate(m.resolveVisibleLandingGate({
      workstreamMode: true, readOnly: false, workstream: ws, tasks: [blindTask], agents: [agent],
      verifications: [makeVer('wsver_pass', 'passed', '2026-12-06T10:00:00.000Z')],
      selectedTaskId: 'TASK-9',
    }));
    assert.equal(summary.canConfirm, false, `canConfirm must be false when blind review is ${blindStatus}`);
  }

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

test('P1-06 & P2-06: SwarmPanel scopes board events strictly by activeWorkstreamId and SwarmLandingGate includes workstreamId in armed reset key', () => {
  const swarmPanelSrc = readFileSync(new URL('../src/components/swarm/SwarmPanel.tsx', import.meta.url), 'utf8');
  assert.match(swarmPanelSrc, /boardState\.workstreamId === activeWorkstreamId \? boardState\.events : \[\]/, 'P1-06: rendered board events are strictly gated by activeWorkstreamId');
  assert.match(swarmPanelSrc, /setBoardState\(\{\s*workstreamId:\s*activeWorkstreamId,\s*events:\s*\[\]\s*\}\)/, 'P1-06: switching Workstreams clears boardState synchronously before async load');

  const landingGateSrc = readFileSync(new URL('../src/components/swarm/SwarmLandingGate.tsx', import.meta.url), 'utf8');
  assert.match(landingGateSrc, /workstreamContext\?\.workstreamId.*\$\{resolved\.targetType\}:\$\{resolved\.targetId\}/, 'P2-06: gateTargetKey includes workstreamId so cross-space TASK-N switch disarms');
});
