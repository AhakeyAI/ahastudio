// P1-01: Workstream worktree shortcuts carry an explicit target, and the Git view never falls back to the terminal cwd.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-ws-git-target-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
    .replace("from './workstream-panel-model'", `from '${pathToFileURL(join(dir, 'workstream-panel-model.mjs')).href}'`);
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, output, 'utf8');
  return pathToFileURL(file).href;
}

const panel = await import(emit('workstream-panel-model'));
const view = await import(emit('git-view-target'));

const at = '2026-12-06T10:00:00.000Z';
const agent = (workstreamId, id, handle, repoId, extra = {}) => ({
  id, workstreamId, role: 'task-agent', title: handle, handle, status: 'idle', waitingOn: null, cliId: 'codex', model: null, readOnly: false,
  repoId, workspaceMode: 'worktree', cwd: `/wt/${workstreamId}/${handle}`, worktreePath: `/wt/${workstreamId}/${handle}`,
  branch: `aha/${handle}`, taskId: 'TASK-1', swarmSessionId: null, swarmMemberId: null, lastOutcomeUnknown: false, hasOutcomeInspection: false,
  lastError: null, lastTurnText: null, turnCount: 1, pendingMessageCount: 0, pendingPermissions: [], createdAt: at, updatedAt: at, ...extra,
});
const task = (workstreamId, repoId, extra = {}) => ({
  id: 'TASK-1', workstreamId, title: 'Same number', notes: '', status: 'in_progress', repoId, assigneeAgentId: null, executionMode: 'standalone',
  deliveryTarget: 'none', swarmSessionId: null, landingGate: null, links: [], createdAt: at, updatedAt: at, completedAt: null, deletedAt: null, ...extra,
});

const reposA = [{ repoId: 'repo_a', rootPath: '/repos/A' }];
const reposB = [{ repoId: 'repo_b', rootPath: '/repos/B' }];

test('P1-01: worktree refs of the same TASK-1 in two Workstreams carry their own Workstream, repository and path', () => {
  const refsA = panel.taskWorktreeRefs(task('ws_A', 'repo_a'), [agent('ws_A', 'ag_a', 'alice', 'repo_a')], reposA);
  const refsB = panel.taskWorktreeRefs(task('ws_B', 'repo_b'), [agent('ws_B', 'ag_b', 'bob', 'repo_b')], reposB);
  assert.deepEqual(refsA.map((r) => [r.workstreamId, r.repoRootPath, r.worktreePath]), [['ws_A', '/repos/A', '/wt/ws_A/alice']]);
  assert.deepEqual(refsB.map((r) => [r.workstreamId, r.repoRootPath, r.worktreePath]), [['ws_B', '/repos/B', '/wt/ws_B/bob']]);
  // A repository the Workstream no longer binds leaves the root empty instead of borrowing another one.
  const unbound = panel.taskWorktreeRefs(task('ws_B', 'repo_gone'), [agent('ws_B', 'ag_b', 'bob', 'repo_gone')], reposB);
  assert.equal(unbound[0].repoRootPath, null);
});

test('P1-01: with a target the Git view never resolves to the terminal cwd', () => {
  const ref = panel.taskWorktreeRefs(task('ws_B', 'repo_b'), [agent('ws_B', 'ag_b', 'bob', 'repo_b')], reposB)[0];
  const terminalCwd = '/repos/A';
  const changes = view.gitViewTargetFromRef(ref, 'changes', 'TASK-1');
  const worktrees = view.gitViewTargetFromRef(ref, 'worktrees', 'TASK-1');
  const okStatus = { ok: true, isGitRepo: true, rootPath: ref.worktreePath, entries: [] };

  assert.deepEqual(view.resolveGitView({ tab: 'changes', target: null, terminalCwd, targetStatus: null }), { source: 'terminal', cwd: terminalCwd });
  assert.deepEqual(view.resolveGitView({ tab: 'changes', target: changes, terminalCwd, targetStatus: okStatus }), { source: 'target', state: 'ready', cwd: ref.worktreePath });
  assert.deepEqual(view.resolveGitView({ tab: 'worktrees', target: worktrees, terminalCwd, targetStatus: null }), { source: 'target', state: 'ready', cwd: '/repos/B' });
  assert.deepEqual(view.resolveGitView({ tab: 'changes', target: changes, terminalCwd, targetStatus: null }), { source: 'target', state: 'loading', cwd: ref.worktreePath });

  const unavailable = [
    view.resolveGitView({ tab: 'changes', target: changes, terminalCwd, targetStatus: { ok: false, error: 'ENOENT: no such directory' } }),
    view.resolveGitView({ tab: 'changes', target: changes, terminalCwd, targetStatus: { ok: true, isGitRepo: false } }),
    view.resolveGitView({ tab: 'changes', target: { ...changes, worktreePath: '  ' }, terminalCwd, targetStatus: null }),
    view.resolveGitView({ tab: 'worktrees', target: { ...worktrees, worktreePath: '' }, terminalCwd, targetStatus: null }),
  ];
  for (const result of unavailable) {
    assert.equal(result.source, 'target');
    assert.equal(result.state, 'unavailable');
    assert.ok(result.reason.length > 0);
    assert.ok(!('cwd' in result), 'an unavailable target exposes no directory to fall back to');
  }
  assert.match(unavailable[0].reason, /ENOENT/);
});

async function loadLinks() {
  const outfile = join(dir, 'worktree-links.cjs');
  await build({
    stdin: {
      contents: "export { WorkstreamWorktreeLinks } from './src/components/workstream/WorkstreamWorktreeLinks.tsx';",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'js',
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', logLevel: 'silent',
  });
  const mod = await import(pathToFileURL(outfile).href);
  return (mod.default ?? mod).WorkstreamWorktreeLinks;
}

/** Collects the `<button>` elements of a hook-free React element tree. */
function buttons(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    node.forEach((child) => buttons(child, found));
    return found;
  }
  if (node.type === 'button') found.push(node);
  buttons(node.props?.children, found);
  return found;
}

test('P1-01: every worktree row has its own shortcuts that open exactly that worktree', async () => {
  const Links = await loadLinks();
  const refs = panel.taskWorktreeRefs(
    task('ws_B', 'repo_b'),
    [agent('ws_B', 'ag_1', 'alice', 'repo_b'), agent('ws_B', 'ag_2', 'bob', 'repo_b')],
    reposB,
  );
  assert.equal(refs.length, 2);
  const opened = [];
  const tree = Links({ refs, taskId: 'TASK-1', onOpenGitTarget: (target) => opened.push(target) });
  const all = buttons(tree);
  assert.equal(all.length, 4, 'two rows, two shortcuts each');
  all.forEach((button) => button.props.onClick());
  assert.deepEqual(
    opened.map((t) => [t.tab, t.handle, t.worktreePath, t.repoRootPath, t.workstreamId, t.taskId]),
    [
      ['changes', 'alice', '/wt/ws_B/alice', '/repos/B', 'ws_B', 'TASK-1'],
      ['worktrees', 'alice', '/wt/ws_B/alice', '/repos/B', 'ws_B', 'TASK-1'],
      ['changes', 'bob', '/wt/ws_B/bob', '/repos/B', 'ws_B', 'TASK-1'],
      ['worktrees', 'bob', '/wt/ws_B/bob', '/repos/B', 'ws_B', 'TASK-1'],
    ],
  );
  assert.deepEqual(buttons(Links({ refs, taskId: 'TASK-1' })), [], 'no shortcuts without a handler');
});

test('P1-01: the right panel reads Git state of the target path, shows a way back, and never passes the terminal cwd with a target', () => {
  const panelSource = readFileSync(new URL('../src/components/WorkspaceRightPanel.tsx', import.meta.url), 'utf8');
  assert.match(panelSource, /useGitStatus\(gitTarget\?\.worktreePath \|\| undefined\)/);
  assert.match(panelSource, /resolveGitView\(/);
  assert.match(panelSource, /返回当前目录/);
  assert.match(panelSource, /setGitTarget\(null\)/);
  assert.doesNotMatch(panelSource, /onOpenGitTab/);
  const targetBranch = panelSource.slice(panelSource.indexOf('targetMode && gitTarget && gitView.source'), panelSource.indexOf('} else if (!cwd || !filesRoot)'));
  assert.ok(targetBranch.length > 200);
  assert.doesNotMatch(targetBranch, /\bcwd=\{cwd\}|rootPath=\{gitRoot\}|currentPath=\{cwd\}/, 'the target branch never uses the terminal cwd');
});
