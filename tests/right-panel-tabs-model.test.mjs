// Right-panel single-row tab strip + [+] launcher model (transpiled from src/lib/right-panel-tabs-model.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-rp-tabs-model-'));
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

const m = await import(emit('right-panel-tabs-model'));

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, v), data };
}

test('defaults: Agents / Tasks / Graph are pinned and lead the strip in that order', () => {
  assert.deepEqual(m.DEFAULT_WORKSTREAM_TOOLS, ['agents', 'tasks', 'graph']);
  assert.deepEqual(m.normalizeOpenTools(undefined), ['agents', 'tasks', 'graph']);
  assert.deepEqual(m.normalizeOpenTools(['docs', 'tasks', 'bogus', 'docs', 'changes']), ['agents', 'tasks', 'graph', 'docs', 'changes']);
  assert.equal(m.isPinnedTool('graph'), true);
  assert.equal(m.isPinnedTool('board'), false);
  assert.equal(m.isRightPanelToolId('files'), true);
  assert.equal(m.isRightPanelToolId('swarm'), false);
  for (const id of m.RIGHT_PANEL_TOOL_ORDER) {
    assert.ok(m.RIGHT_PANEL_TOOL_META[id].label && m.RIGHT_PANEL_TOOL_META[id].description, id);
  }
});

test('views <-> tools round-trip and keep the existing tab / sub-tab contracts', () => {
  assert.equal(m.toolForView('swarm', 'members'), 'agents');
  assert.equal(m.toolForView('swarm', 'overview'), 'tasks');
  assert.equal(m.toolForView('swarm', 'graph'), 'graph');
  assert.equal(m.toolForView('swarm', 'board'), 'board');
  assert.equal(m.toolForView('swarm', 'docs'), 'docs');
  assert.equal(m.toolForView('changes', 'overview'), 'changes');
  assert.equal(m.toolForView('files', 'members'), 'files');
  assert.equal(m.toolForView('worktrees', 'graph'), 'worktrees');
  for (const id of m.RIGHT_PANEL_TOOL_ORDER) {
    const { view, sub } = m.viewForTool(id);
    assert.equal(m.toolForView(view, sub ?? 'overview'), id, id);
  }
  assert.deepEqual(m.viewForTool('changes'), { view: 'changes', sub: null });
});

test('open / close: opening is idempotent, pinned tabs never close, closing the active tab activates its left neighbour', () => {
  let open = m.openTool(m.DEFAULT_WORKSTREAM_TOOLS, 'docs');
  open = m.openTool(open, 'changes');
  assert.deepEqual(m.openTool(open, 'docs'), open);
  assert.deepEqual(open, ['agents', 'tasks', 'graph', 'docs', 'changes']);

  assert.deepEqual(m.closeTool(open, 'tasks', 'tasks'), { open, active: null });
  assert.deepEqual(m.closeTool(open, 'changes', 'changes'), { open: ['agents', 'tasks', 'graph', 'docs'], active: 'docs' });
  assert.deepEqual(m.closeTool(open, 'docs', 'docs'), { open: ['agents', 'tasks', 'graph', 'changes'], active: 'graph' });
  assert.deepEqual(m.closeTool(open, 'docs', 'agents'), { open: ['agents', 'tasks', 'graph', 'changes'], active: null });
  assert.deepEqual(m.closeTool(open, 'board', 'docs'), { open, active: null });
  // With a detail tab in front, the caller passes the underlying tool so the fallback still moves.
  assert.deepEqual(m.closeTool(['agents', 'tasks', 'graph', 'board'], 'board', m.toolForView('swarm', 'board')), { open: ['agents', 'tasks', 'graph'], active: 'graph' });
});

test('[+] launcher lists every tool with OPEN state and disables Git tools outside a repo', () => {
  const open = ['agents', 'tasks', 'graph', 'docs'];
  const items = m.launcherItems(open, { gitAvailable: false });
  assert.deepEqual(items.map((i) => i.id), ['agents', 'tasks', 'graph', 'board', 'docs', 'memory', 'changes', 'files', 'worktrees']);
  assert.deepEqual(items.filter((i) => i.open).map((i) => i.id), ['agents', 'tasks', 'graph', 'docs']);
  assert.deepEqual(items.filter((i) => i.disabled).map((i) => i.id), ['changes', 'worktrees']);
  assert.equal(m.launcherItems(open, { gitAvailable: true }).some((i) => i.disabled), false);
  assert.equal(items.find((i) => i.id === 'board').label, 'Board');
});

test('persistence stores only closable tools and survives bad storage', () => {
  const storage = memoryStorage();
  m.saveOpenTools(storage, ['agents', 'tasks', 'graph', 'board', 'files']);
  assert.equal(storage.data.get(m.OPEN_TOOLS_STORAGE_KEY), JSON.stringify(['board', 'files']));
  assert.deepEqual(m.loadOpenTools(storage), ['agents', 'tasks', 'graph', 'board', 'files']);
  assert.deepEqual(m.loadOpenTools(memoryStorage({ [m.OPEN_TOOLS_STORAGE_KEY]: '{not json' })), ['agents', 'tasks', 'graph']);
  assert.deepEqual(m.loadOpenTools(null), ['agents', 'tasks', 'graph']);
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('full'); } };
  assert.deepEqual(m.loadOpenTools(throwing), ['agents', 'tasks', 'graph']);
  assert.doesNotThrow(() => m.saveOpenTools(throwing, ['docs']));
});

test('WorkspaceRightPanel renders one tab row with the [+] launcher and keeps the nav contracts', () => {
  const src = readFileSync(new URL('../src/components/WorkspaceRightPanel.tsx', import.meta.url), 'utf8');
  assert.match(src, /className="wrp-add-tab"/);
  assert.match(src, /wrp-launcher/);
  assert.match(src, /launcherItems\(openTools, \{ gitAvailable: isRepo \|\| Boolean\(gitTarget\) \}\)/);
  assert.match(src, /PanelRightClose/);
  assert.match(src, /Maximize2/);
  for (const contract of ['openGitTarget', 'openDocInPanel', 'onTabChange(view)']) assert.ok(src.includes(contract), contract);
  assert.match(src, /closeTool\(openTools, id, toolForView\(tab, swarmSubTab\)\)/);
  const panel = readFileSync(new URL('../src/components/swarm/SwarmPanel.tsx', import.meta.url), 'utf8');
  const fused = panel.slice(panel.indexOf('ws-fused-panel'), panel.indexOf('function ConversationSwarmPanel'));
  assert.ok(fused.length > 0);
  assert.equal(fused.includes('<PanelSubbar'), false, 'the fused Workstream view has no nested sub-tab bar');
});

test('right panel keeps task detail tabs only; sub-agents never open as right-panel tabs', () => {
  const panel = readFileSync(new URL('../src/components/WorkspaceRightPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /type RightDetailTab = \{ kind: 'task';/);
  assert.doesNotMatch(panel, /kind: 'swarm-member'; key:/);
  assert.doesNotMatch(panel, /kind: 'workstream-agent'; key:/);
  assert.match(panel, /onOpenAgentInStageRef\.current\?\.\(\{ kind: 'swarm-member'/);
});
