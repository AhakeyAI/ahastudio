// Phase 1 tests for refactored sidebar models: status priority & recession, unread completion,
// layout persistence (pins, project order, scope, dynamic width), list partitioning, project
// folder grouping/pagination, inline search ranking, undo store, and keyboard tree navigation.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-sidebar-model-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, output.replace(/from '(\.\/[\w-]+)'/g, "from '$1.mjs'"), 'utf8');
  return pathToFileURL(file).href;
}

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
  };
}

emit('search-ranking');
const layout = await import(emit('sidebar-layout'));
const status = await import(emit('sidebar-status'));
const visits = await import(emit('sidebar-visits'));
const undo = await import(emit('sidebar-undo'));
const listModel = await import(emit('sidebar-list-model'));

test('sidebar status: prioritizes input > approval > error > running > unread_done > idle', () => {
  const base = { status: 'idle', pendingQuestions: [], autoReviewDenial: null, queuePaused: false, storageError: null };
  assert.equal(status.resolveSessionRowStatus({ ...base, pendingQuestions: [{ requestId: 'q1', questions: [] }] }), 'input');
  assert.equal(status.resolveSessionRowStatus({ ...base, autoReviewDenial: { id: 'd1', summary: '', rationale: null, threadId: 't1', approvable: true } }), 'approval');
  assert.equal(status.resolveSessionRowStatus({ ...base, queuePaused: true }), 'approval');
  assert.equal(status.resolveSessionRowStatus({ ...base, status: 'failed' }), 'error');
  assert.equal(status.resolveSessionRowStatus({ ...base, status: 'running' }), 'running');
  assert.equal(status.resolveSessionRowStatus(base, { lastCompletedAt: 200, lastVisitedAt: 100 }), 'unread_done');
  assert.equal(status.resolveSessionRowStatus(base, { lastCompletedAt: 100, lastVisitedAt: 200 }), 'idle');

  assert.equal(status.resolveMostUrgentStatus(['idle', 'unread_done', 'running']), 'running');
  assert.equal(status.resolveMostUrgentStatus(['running', 'error', 'approval']), 'approval');
  assert.equal(status.resolveMostUrgentStatus(['approval', 'input']), 'input');
  assert.equal(status.resolveMostUrgentStatus(['idle', 'idle']), null);
});

test('sidebar status: visual recession keeps actionable and unread rows prominent while receding idle/running', () => {
  assert.equal(status.shouldRecedeSidebarRow({ status: 'input', active: false }), false);
  assert.equal(status.shouldRecedeSidebarRow({ status: 'approval', active: false }), false);
  assert.equal(status.shouldRecedeSidebarRow({ status: 'error', active: false }), false);
  assert.equal(status.shouldRecedeSidebarRow({ status: 'unread_done', active: false }), false);
  assert.equal(status.shouldRecedeSidebarRow({ status: 'running', active: false }), true);
  assert.equal(status.shouldRecedeSidebarRow({ status: 'idle', active: false }), true);
  assert.equal(status.shouldRecedeSidebarRow({ status: 'idle', active: true }), false);
  assert.equal(status.projectMonogram('ahastation-local-cli'), 'A');
  assert.equal(status.projectMonogram('支付重构'), '支');
});

test('sidebar visits: stamps unread completion on running -> idle only for non-active sessions', () => {
  visits.sidebarVisitsStore.resetForTest();
  visits.sidebarVisitsStore.syncSessions([{ id: 's1', status: 'running' }, { id: 's2', status: 'running' }], 's1', 1000);
  visits.sidebarVisitsStore.syncSessions([{ id: 's1', status: 'idle' }, { id: 's2', status: 'idle' }], 's1', 2000);
  const snap = visits.sidebarVisitsStore.getSnapshot();
  assert.equal(status.hasUnreadCompletion(snap.s1?.completedAt, snap.s1?.visitedAt), false, 'active session is already read');
  assert.equal(status.hasUnreadCompletion(snap.s2?.completedAt, snap.s2?.visitedAt), true, 'background session is unread');
  visits.sidebarVisitsStore.markVisited('s2', 3000);
  const after = visits.sidebarVisitsStore.getSnapshot();
  assert.equal(status.hasUnreadCompletion(after.s2?.completedAt, after.s2?.visitedAt), false);
});

test('sidebar layout: dynamic width bounds, drag-collapse threshold, pins, project order, and scope', () => {
  assert.equal(layout.resolveSidebarMaxWidth(800), 320);
  assert.equal(layout.resolveSidebarMaxWidth(600), 220);
  assert.equal(layout.clampSidebarWidthForViewport(400, 800), 320);
  assert.equal(layout.shouldCollapseSidebarOnDrag(150), true);
  assert.equal(layout.shouldCollapseSidebarOnDrag(180), false);

  const storage = memoryStorage();
  const pinned = layout.togglePinnedWindow(layout.readPinnedWindows(storage), 'w1');
  layout.writePinnedWindows(storage, pinned);
  assert.deepEqual(layout.readPinnedWindows(storage), ['w1']);

  const pinnedProj = layout.togglePinnedProject(layout.readPinnedProjects(storage), 'C:\\Code\\Beta');
  layout.writePinnedProjects(storage, pinnedProj);
  const ordered = layout.orderProjectFolders(['C:\\Code\\Alpha', 'C:\\Code\\Beta', 'C:\\Code\\Gamma'], pinnedProj, []);
  assert.deepEqual(ordered, ['C:\\Code\\Beta', 'C:\\Code\\Alpha', 'C:\\Code\\Gamma']);

  assert.equal(
    layout.reorderProjectFolders(ordered, 'C:\\Code\\Beta', 'C:\\Code\\Alpha', pinnedProj, []),
    null,
    'cannot drag across pinned and unpinned sections',
  );
  const reordered = layout.reorderProjectFolders(ordered, 'C:\\Code\\Gamma', 'C:\\Code\\Alpha', pinnedProj, []);
  assert.deepEqual(reordered, ['c:/code/beta', 'c:/code/gamma', 'c:/code/alpha']);

  const scope = layout.toggleProjectScopeKey([], 'C:\\Code\\Alpha\\');
  assert.deepEqual(scope, ['c:/code/alpha']);
  assert.deepEqual(layout.toggleProjectScopeKey(scope, 'c:/code/alpha'), []);
});

test('sidebar list model: scope filter, inline search ranking, partitioning, and project folder pagination', () => {
  const items = [
    { id: 'w1', title: 'Fix login refresh', folderPath: 'C:\\Code\\App', folderName: 'App', branch: 'feat/auth', status: 'input', sortAt: 300 },
    { id: 'w2', title: 'Refactor sidebar', folderPath: 'C:\\Code\\App', folderName: 'App', branch: 'feat/sidebar', status: 'idle', sortAt: 500 },
    { id: 'w3', title: 'Billing worker', folderPath: 'C:\\Code\\Pay', folderName: 'Pay', branch: 'main', status: 'running', sortAt: 400 },
  ];

  const scoped = listModel.filterAndRankSidebarItems(items, { projectScopeKeys: ['c:/code/app'] });
  assert.deepEqual(scoped.map((i) => i.id), ['w1', 'w2']);

  const searched = listModel.filterAndRankSidebarItems(items, { query: 'auth' });
  assert.deepEqual(searched.map((i) => i.id), ['w1']);

  const parted = listModel.partitionSidebarItems(items, ['w1']);
  assert.deepEqual(parted.pinned.map((i) => i.id), ['w1']);
  assert.deepEqual(parted.active.map((i) => i.id), ['w2', 'w3']);

  const many = Array.from({ length: 8 }, (_, idx) => ({
    id: `m${idx}`,
    title: `Task ${idx}`,
    folderPath: 'C:\\Code\\App',
    folderName: 'App',
    status: idx === 7 ? 'error' : 'idle',
    sortAt: 1000 - idx,
  }));
  const collapsedGroups = listModel.buildProjectFolderGroups({
    folders: ['C:\\Code\\App'],
    items: many,
    pinnedProjects: new Set(),
    customOrder: [],
    collapsedProjects: new Set(['c:/code/app']),
    expandedFolders: new Set(),
  });
  assert.equal(collapsedGroups[0].visibleItems.length, 0);
  assert.equal(collapsedGroups[0].hiddenCount, 8);
  assert.equal(collapsedGroups[0].statusDot, 'error');

  const openGroups = listModel.buildProjectFolderGroups({
    folders: ['C:\\Code\\App'],
    items: many,
    pinnedProjects: new Set(),
    customOrder: [],
    collapsedProjects: new Set(),
    expandedFolders: new Set(),
    activeItemId: 'm7',
    limit: 6,
  });
  assert.equal(openGroups[0].visibleItems.length, 6);
  assert.equal(openGroups[0].visibleItems.some((item) => item.id === 'm7'), true, 'active row stays visible');
  assert.equal(openGroups[0].hiddenCount, 2);
});

test('sidebar undo store: pushes, invokes undo callback, and clears', () => {
  let undone = 0;
  undo.sidebarUndoStore.push({ label: '已归档', detail: '已归档「A」', undo: () => { undone += 1; } }, 0);
  assert.equal(undo.sidebarUndoStore.getSnapshot()?.label, '已归档');
  assert.equal(undo.sidebarUndoStore.undoLatest(), true);
  assert.equal(undone, 1);
  assert.equal(undo.sidebarUndoStore.getSnapshot(), null);
  assert.equal(undo.sidebarUndoStore.undoLatest(), false);
});

test('sidebar keyboard tree navigation: arrows move, expand/collapse folders, and return to parent', () => {
  const nodes = [
    { id: 'section:workstreams', kind: 'section', expanded: false, hasChildren: true },
    { id: 'folder:a', kind: 'folder', expanded: false, hasChildren: true },
    { id: 'folder:b', kind: 'folder', expanded: true, hasChildren: true },
    { id: 'win:1', kind: 'item', parentId: 'folder:b' },
  ];
  assert.deepEqual(listModel.resolveSidebarTreeKey(nodes, 'section:workstreams', 'ArrowRight'), { type: 'toggle', id: 'section:workstreams', expand: true });
  assert.deepEqual(listModel.resolveSidebarTreeKey(nodes, 'folder:a', 'ArrowRight'), { type: 'toggle', id: 'folder:a', expand: true });
  assert.deepEqual(listModel.resolveSidebarTreeKey(nodes, 'folder:b', 'ArrowRight'), { type: 'focus', id: 'win:1' });
  assert.deepEqual(listModel.resolveSidebarTreeKey(nodes, 'win:1', 'ArrowLeft'), { type: 'focus', id: 'folder:b' });
  assert.deepEqual(listModel.resolveSidebarTreeKey(nodes, 'folder:b', 'ArrowLeft'), { type: 'toggle', id: 'folder:b', expand: false });
  assert.deepEqual(listModel.resolveSidebarTreeKey(nodes, 'folder:a', 'ArrowDown'), { type: 'focus', id: 'folder:b' });
  assert.deepEqual(listModel.resolveSidebarTreeKey(nodes, 'win:1', 'Home'), { type: 'focus', id: 'section:workstreams' });
  assert.deepEqual(listModel.resolveSidebarTreeKey(nodes, 'folder:a', 'End'), { type: 'focus', id: 'win:1' });
});

test('sidebar regressions F1/F3: forceExpand exposes matches in collapsed folders and allStatusDot ignores collapse state', () => {
  const many = Array.from({ length: 8 }, (_, idx) => ({
    id: `m${idx}`,
    title: `Match ${idx}`,
    folderPath: 'C:\\Code\\App',
    folderName: 'App',
    status: idx === 0 ? 'input' : 'idle',
    sortAt: 1000 - idx,
  }));
  const searching = listModel.buildProjectFolderGroups({
    folders: ['C:\\Code\\App'],
    items: many,
    pinnedProjects: new Set(),
    customOrder: [],
    collapsedProjects: new Set(['c:/code/app']),
    expandedFolders: new Set(),
    forceExpand: true,
    limit: 6,
  });
  assert.equal(searching[0].collapsed, false);
  assert.equal(searching[0].visibleItems.length, 8);
  assert.equal(searching[0].hiddenCount, 0);
  assert.equal(searching[0].canShowLess, false);
  assert.equal(searching[0].statusDot, null);
  assert.equal(searching[0].allStatusDot, 'input');
});

test('sidebar regression F6: terminals and previews sort by real timestamp instead of crowding newer sessions', () => {
  assert.equal(listModel.parseStageWindowTimestamp('sw-1700000000000-4'), 1700000000000);
  assert.equal(listModel.parseStageWindowTimestamp('activity-default'), null);
  const oldTerminalSort = listModel.resolveSidebarSortAt({ windowId: 'sw-1700000001000-1' });
  const newSessionSort = listModel.resolveSidebarSortAt({ windowId: 'sw-1700000005000-2', sessionCreatedAt: 1700000005000 });
  const activeTerminalSort = listModel.resolveSidebarSortAt({ windowId: 'sw-1700000001000-1', terminalUpdatedAt: 1700000009000 });
  assert.ok(newSessionSort > oldTerminalSort, 'newer agent session ranks ahead of older terminal');
  assert.ok(activeTerminalSort > newSessionSort, 'recently active terminal ranks ahead of older session');
});

test('sidebar regression F10: write* persistence helpers swallow storage quota errors safely', () => {
  const throwingStorage = {
    getItem: () => null,
    setItem: () => { throw new Error('QuotaExceededError'); },
  };
  assert.doesNotThrow(() => layout.writeSidebarWidth(throwingStorage, 300));
  assert.doesNotThrow(() => layout.writeSidebarCollapsed(throwingStorage, true));
  assert.doesNotThrow(() => layout.writePinnedWindows(throwingStorage, ['w1']));
  assert.doesNotThrow(() => layout.writePinnedProjects(throwingStorage, new Set(['a'])));
  assert.doesNotThrow(() => layout.writeProjectOrder(throwingStorage, ['a']));
  assert.doesNotThrow(() => layout.writeProjectScope(throwingStorage, ['a']));
  assert.doesNotThrow(() => layout.writeWorkstreamsCollapsed(throwingStorage, true));
  assert.doesNotThrow(() => layout.writeSidebarGrouping(throwingStorage, 'project'));
});

test('sidebar E2E DOM & ARIA contracts: no nested buttons in role=button and required selectors present', () => {
  const folderHeader = readFileSync(new URL('../src/components/sidebar/SidebarProjectFolderHeader.tsx', import.meta.url), 'utf8');
  const rowSource = readFileSync(new URL('../src/components/sidebar/SidebarRow.tsx', import.meta.url), 'utf8');

  // Interactive child buttons must stay siblings of the main row button (never nested inside role="button")
  // so Playwright getByRole('button', { name: '在 X 新建对话' }) matches exactly one element.
  assert.doesNotMatch(folderHeader, /role="button"/);
  assert.match(folderHeader, /className=\{`sb-folder-head terminal-directory-row/);
  assert.match(folderHeader, /className="sb-folder-name terminal-directory-open"/);
  assert.match(folderHeader, /<button[\s\S]*?className="sb-folder-main"/);

  // Forge & keep-alive E2E specs locate conversation rows via .terminal-session-wrap and
  // .terminal-directory-session (.is-two-line / .is-active).
  assert.doesNotMatch(rowSource, /role="button"/);
  assert.match(rowSource, /className=\{`sb-row-surface terminal-session-wrap/);
  assert.match(rowSource, /sb-row-main terminal-directory-session/);
  assert.match(rowSource, /is-card is-two-line/);
});
