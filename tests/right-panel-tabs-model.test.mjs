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

test('defaults: Agents / Tasks / Graph / Settings are pinned and lead the strip in that order', () => {
  assert.deepEqual(m.DEFAULT_WORKSTREAM_TOOLS, ['agents', 'tasks', 'graph', 'settings']);
  assert.deepEqual(m.normalizeOpenTools(undefined), ['agents', 'tasks', 'graph', 'settings']);
  assert.deepEqual(m.normalizeOpenTools(['docs', 'tasks', 'bogus', 'docs', 'changes']), ['agents', 'tasks', 'graph', 'settings', 'docs', 'changes']);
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
  assert.equal(m.toolForView('swarm', 'settings'), 'settings');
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
  assert.deepEqual(open, ['agents', 'tasks', 'graph', 'settings', 'docs', 'changes']);

  assert.deepEqual(m.closeTool(open, 'tasks', 'tasks'), { open, active: null });
  assert.deepEqual(m.closeTool(open, 'changes', 'changes'), { open: ['agents', 'tasks', 'graph', 'settings', 'docs'], active: 'docs' });
  assert.deepEqual(m.closeTool(open, 'docs', 'docs'), { open: ['agents', 'tasks', 'graph', 'settings', 'changes'], active: 'settings' });
  assert.deepEqual(m.closeTool(open, 'docs', 'agents'), { open: ['agents', 'tasks', 'graph', 'settings', 'changes'], active: null });
  assert.deepEqual(m.closeTool(open, 'board', 'docs'), { open, active: null });
  // With a detail tab in front, the caller passes the underlying tool so the fallback still moves.
  assert.deepEqual(m.closeTool(['agents', 'tasks', 'graph', 'settings', 'board'], 'board', m.toolForView('swarm', 'board')), { open: ['agents', 'tasks', 'graph', 'settings'], active: 'settings' });
});

test('[+] launcher lists every tool with OPEN state and disables Git tools outside a repo', () => {
  const open = ['agents', 'tasks', 'graph', 'settings', 'docs'];
  const items = m.launcherItems(open, { gitAvailable: false });
  assert.deepEqual(items.map((i) => i.id), ['agents', 'tasks', 'graph', 'settings', 'board', 'docs', 'memory', 'changes', 'files', 'worktrees']);
  assert.deepEqual(items.filter((i) => i.open).map((i) => i.id), ['agents', 'tasks', 'graph', 'settings', 'docs']);
  assert.deepEqual(items.filter((i) => i.disabled).map((i) => i.id), ['changes', 'worktrees']);
  assert.equal(m.launcherItems(open, { gitAvailable: true }).some((i) => i.disabled), false);
  assert.equal(items.find((i) => i.id === 'board').label, '公告板');
});

test('persistence stores only closable tools and survives bad storage', () => {
  const storage = memoryStorage();
  m.saveOpenTools(storage, ['agents', 'tasks', 'graph', 'settings', 'board', 'files']);
  assert.equal(storage.data.get(m.OPEN_TOOLS_STORAGE_KEY), JSON.stringify(['board', 'files']));
  assert.deepEqual(m.loadOpenTools(storage), ['agents', 'tasks', 'graph', 'settings', 'board', 'files']);
  assert.deepEqual(m.loadOpenTools(memoryStorage({ [m.OPEN_TOOLS_STORAGE_KEY]: '{not json' })), ['agents', 'tasks', 'graph', 'settings']);
  assert.deepEqual(m.loadOpenTools(null), ['agents', 'tasks', 'graph', 'settings']);
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('full'); } };
  assert.deepEqual(m.loadOpenTools(throwing), ['agents', 'tasks', 'graph', 'settings']);
  assert.doesNotThrow(() => m.saveOpenTools(throwing, ['docs']));
});

test('project mode pins Changes / Files / Memory, hides Workstream-only tools, and follows standalone Swarm only when present', () => {
  assert.deepEqual(m.DEFAULT_PROJECT_TOOLS, ['changes', 'files', 'memory']);
  assert.deepEqual(m.normalizeOpenTools(undefined, 'project'), ['changes', 'files', 'memory']);
  assert.deepEqual(
    m.normalizeOpenTools(['tasks', 'graph', 'board', 'docs', 'agents', 'worktrees'], 'project'),
    ['changes', 'files', 'memory', 'worktrees'],
  );
  assert.deepEqual(
    m.normalizeOpenTools(['tasks', 'agents', 'worktrees'], 'project', { hasSwarm: true }),
    ['changes', 'files', 'memory', 'agents', 'worktrees'],
  );
  assert.equal(m.isPinnedTool('changes', 'project'), true);
  assert.equal(m.isPinnedTool('agents', 'project'), false);
  assert.equal(m.toolForView('swarm', 'overview', 'project'), 'agents');
  assert.equal(m.toolMetaForMode('agents', 'project').label, 'Swarm');
  const remote = m.launcherItems([], { gitAvailable: true, mode: 'project', hasSwarm: true, projectRemote: true });
  assert.equal(remote.find(item => item.id === 'agents').label, '远端成员');
  assert.equal(m.toolMetaForMode('agents', 'workstream').label, '代理');

  const noSwarmItems = m.launcherItems(['changes', 'files', 'memory'], { gitAvailable: true, mode: 'project', hasSwarm: false });
  assert.deepEqual(noSwarmItems.map((i) => i.id), ['changes', 'files', 'memory', 'worktrees']);

  const withSwarmItems = m.launcherItems(['changes', 'files', 'memory'], { gitAvailable: true, mode: 'project', hasSwarm: true });
  assert.deepEqual(withSwarmItems.map((i) => i.id), ['changes', 'files', 'memory', 'worktrees', 'agents']);
  assert.equal(withSwarmItems.find((i) => i.id === 'agents').label, 'Swarm');

  // Closing a non-pinned project tool activates its left neighbour; pinned tools stay open.
  assert.deepEqual(
    m.closeTool(['changes', 'files', 'memory', 'worktrees'], 'worktrees', 'worktrees', 'project'),
    { open: ['changes', 'files', 'memory'], active: 'memory' },
  );
  assert.deepEqual(
    m.closeTool(['changes', 'files', 'memory'], 'changes', 'changes', 'project'),
    { open: ['changes', 'files', 'memory'], active: null },
  );
});

test('per-mode tab persistence keeps Workstream and standalone project tabs independent', () => {
  const storage = memoryStorage();
  assert.equal(m.readRightPanelTabForMode(storage, 'workstream'), 'swarm');
  assert.equal(m.readRightPanelTabForMode(storage, 'project'), 'changes');

  m.writeRightPanelTabForMode(storage, 'workstream', 'swarm');
  m.writeRightPanelTabForMode(storage, 'project', 'files');
  assert.equal(m.readRightPanelTabForMode(storage, 'workstream'), 'swarm');
  assert.equal(m.readRightPanelTabForMode(storage, 'project'), 'files');

  // Legacy 'swarm' stored under aha.rightPanel.tab never traps project mode on Workstream tools.
  const legacySwarm = memoryStorage({ [m.RIGHT_PANEL_TAB_STORAGE_KEY]: 'swarm' });
  assert.equal(m.readRightPanelTabForMode(legacySwarm, 'workstream'), 'swarm');
  assert.equal(m.readRightPanelTabForMode(legacySwarm, 'project'), 'changes');

  // Legacy non-Swarm tab migrates cleanly into project mode once.
  const legacyFiles = memoryStorage({ [m.RIGHT_PANEL_TAB_STORAGE_KEY]: 'files' });
  assert.equal(m.readRightPanelTabForMode(legacyFiles, 'project'), 'files');

  // Switching from a standalone Swarm conversation to a plain conversation falls back off 'swarm'.
  assert.equal(m.sanitizeViewForMode('swarm', 'project', { hasSwarm: true }), 'swarm');
  assert.equal(m.sanitizeViewForMode('swarm', 'project', { hasSwarm: false }), 'changes');
  assert.equal(m.sanitizeViewForMode('swarm', 'workstream', { hasSwarm: false }), 'swarm');
});

test('WorkspaceRightPanel renders one tab row with the [+] launcher and keeps the nav contracts', () => {
  const src = readFileSync(new URL('../src/components/WorkspaceRightPanel.tsx', import.meta.url), 'utf8');
  assert.match(src, /className="wrp-add-tab"/);
  assert.match(src, /wrp-launcher/);
  assert.match(src, /launcherItems\(openTools, \{ gitAvailable: isRepo \|\| Boolean\(gitTarget\), mode, hasSwarm: hasProjectAgents, projectRemote: hasProjectTasks \}\)/);
  assert.match(src, /PanelRightClose/);
  assert.match(src, /Maximize2/);
  for (const contract of ['openGitTarget', 'openDocInPanel', 'onTabChange(view)']) assert.ok(src.includes(contract), contract);
  assert.match(src, /closeTool\(openTools, id, toolForView\(tab, swarmSubTab, mode\), mode, \{ hasSwarm: hasProjectAgents \}\)/);
  const panel = readFileSync(new URL('../src/components/swarm/SwarmPanel.tsx', import.meta.url), 'utf8');
  const fused = panel.slice(panel.indexOf('ws-fused-panel'), panel.indexOf('function ConversationSwarmPanel'));
  assert.ok(fused.length > 0);
  assert.equal(fused.includes('<PanelSubbar'), false, 'the fused Workstream view has no nested sub-tab bar');
  assert.match(panel, /if \(mode === 'project'\)/, 'SwarmPanel never falls through to WorkstreamFusedPanel in project mode');
});

test('right panel keeps task detail tabs only; sub-agents never open as right-panel tabs', () => {
  const panel = readFileSync(new URL('../src/components/WorkspaceRightPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /type RightDetailTab = \{ kind: 'task';/);
  assert.doesNotMatch(panel, /kind: 'swarm-member'; key:/);
  assert.doesNotMatch(panel, /kind: 'workstream-agent'; key:/);
  assert.match(panel, /onOpenAgentInStageRef\.current\?\.\(\{ kind: 'swarm-member'/);
});
