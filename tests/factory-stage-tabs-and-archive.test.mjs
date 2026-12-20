// Factory-style center stage: sub-agents open as center-stage tabs beside the pinned Orchestrator tab
// (never as right-panel detail tabs), tab memory is scoped per Workstream / standalone window, and
// Workstreams plus standalone conversations / terminals can be archived, restored and deleted.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import electron from 'electron';
import ts from 'typescript';

import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { workspaceStateSetSchema } from '../dist-electron/ipc/shell-pty.js';
import { git, makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { RuntimeSwarms } from '../dist-electron/workstream/runtime-swarms.js';

/** A Swarm member that idles every turn and confirms its OS exit when closed. */
class IdleMemberDriver {
  constructor(spec) {
    this.spec = spec;
    this.provider = spec.cliId;
    this.capabilities = { resume: true, steer: false, policies: ['read-only', 'workspace-write', 'full-auto'] };
    this.alive = true;
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.latestTurnKey = null;
    this.exitConfirmed = new Promise((resolve) => { this.confirmExit = resolve; });
  }
  async open(input) {
    this.sessionId = input.resumeSessionId ?? `fake-${this.spec.memberName}`;
    return this.sessionId;
  }
  async startTurn({ turnKey }) {
    this.latestTurnKey = turnKey;
    setImmediate(() => this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText: 'idle', diff: null, usage: null, error: null }));
    return { status: 'accepted' };
  }
  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() {
    this.alive = false;
    this.processExited = true;
    this.confirmExit();
  }
}
const dir = mkdtempSync(join(tmpdir(), 'aha-stage-tabs-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, output, 'utf8');
  return pathToFileURL(file).href;
}

const tabs = await import(emit('workstream-stage-tabs-model'));
const ui = await import(emit('workstream-ui-model'));
const src = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

const member = (memberId, swarmId = 'sw_1') => ({ kind: 'swarm-member', swarmId, memberId, workstreamId: 'ws_a' });
const agent = (agentId, workstreamId = 'ws_a') => ({ kind: 'workstream-agent', workstreamId, agentId });

// Stage tab memory model -------------------------------------------------------------------------

test('stage tabs: contexts are keyed per Workstream / window and parse back', () => {
  assert.equal(tabs.workstreamContextKey('ws_a'), 'ws:ws_a');
  assert.equal(tabs.windowContextKey('w1'), 'win:w1');
  assert.deepEqual(tabs.parseStageContext('ws:ws_a'), { kind: 'workstream', key: 'ws:ws_a', workstreamId: 'ws_a' });
  assert.deepEqual(tabs.parseStageContext('win:w1'), { kind: 'window', key: 'win:w1', windowId: 'w1' });
  for (const bad of [null, undefined, '', 'ws:', 'win:', 'x:y']) assert.equal(tabs.parseStageContext(bad), null);
  assert.equal(tabs.agentTabKey(member('m1')), 'swm:m1');
  assert.equal(tabs.agentTabKey(agent('wsa_1')), 'wsa:ws_a:wsa_1');
  assert.equal(tabs.previewTabKey('w9'), 'pv:w9');
});

test('stage tabs: opening is idempotent, focuses the tab, and each Workstream keeps its own tabs', () => {
  const A = 'ws:ws_a';
  const B = 'ws:ws_b';
  let s = tabs.EMPTY_STAGE_TABS;
  s = tabs.openAgentTab(s, A, member('m1'));
  s = tabs.openAgentTab(s, A, agent('wsa_2'));
  s = tabs.openAgentTab(s, A, member('m1'));
  assert.deepEqual(tabs.contextTabs(s, A).tabs.map((t) => t.key), ['swm:m1', 'wsa:ws_a:wsa_2']);
  assert.equal(tabs.contextTabs(s, A).activeKey, 'swm:m1');
  s = tabs.openAgentTab(s, B, agent('wsa_9', 'ws_b'));
  s = tabs.activateStageTab(s, A, null);
  assert.equal(tabs.contextTabs(s, A).activeKey, null, 'null focuses the pinned Orchestrator tab');
  assert.equal(tabs.contextTabs(s, B).activeKey, 'wsa:ws_b:wsa_9', 'switching Workstreams keeps the other one’s focus');
  assert.equal(tabs.activateStageTab(s, A, 'nope'), s, 'an unknown key is ignored');
  // A tab lives in exactly one context: opening it elsewhere moves it.
  s = tabs.openAgentTab(s, B, member('m1'));
  assert.deepEqual(tabs.contextTabs(s, A).tabs.map((t) => t.key), ['wsa:ws_a:wsa_2']);
  assert.deepEqual(tabs.contextTabs(s, B).tabs.map((t) => t.key), ['wsa:ws_b:wsa_9', 'swm:m1']);
  assert.deepEqual(tabs.contextTabs(s, 'ws:missing'), { tabs: [], activeKey: null });
});

test('stage tabs: closing focuses the right neighbour, else the left, else the Orchestrator', () => {
  const A = 'ws:ws_a';
  let s = tabs.EMPTY_STAGE_TABS;
  for (const id of ['m1', 'm2', 'm3']) s = tabs.openAgentTab(s, A, member(id));
  s = tabs.activateStageTab(s, A, 'swm:m2');
  let r = tabs.closeStageTab(s, A, 'swm:m2');
  assert.equal(r.activeKey, 'swm:m3');
  r = tabs.closeStageTab(r.state, A, 'swm:m3');
  assert.equal(r.activeKey, 'swm:m1');
  r = tabs.closeStageTab(r.state, A, 'swm:m1');
  assert.equal(r.activeKey, null);
  assert.equal(A in r.state, false, 'an empty context is dropped');
  // Closing an unfocused tab keeps focus where it is.
  s = tabs.openAgentTab(tabs.openAgentTab(tabs.EMPTY_STAGE_TABS, A, member('a')), A, member('b'));
  r = tabs.closeStageTab(s, A, 'swm:a');
  assert.equal(r.activeKey, 'swm:b');
  assert.equal(tabs.closeStageTab(s, A, 'swm:zzz').state, s);
});

test('stage tabs: previews belong to the context that opened them and are forgotten with their window', () => {
  const A = 'ws:ws_a';
  let s = tabs.openPreviewTab(tabs.EMPTY_STAGE_TABS, A, 'pw1');
  s = tabs.openAgentTab(s, A, member('m1'));
  assert.equal(tabs.previewOwnerContext(s, 'pw1'), A);
  assert.equal(tabs.previewOwnerContext(s, 'pw2'), null);
  const orchOf = (id) => (id === 'orch-win' ? 'ws_a' : null);
  assert.deepEqual(tabs.resolveStageContext({ activeWindowId: 'orch-win', orchestratorWorkstreamOf: orchOf, state: s }), { kind: 'workstream', key: A, workstreamId: 'ws_a' });
  assert.deepEqual(tabs.resolveStageContext({ activeWindowId: 'pw1', orchestratorWorkstreamOf: orchOf, state: s }).key, A, 'a preview opened from the Workstream stays in Workstream mode');
  assert.deepEqual(tabs.resolveStageContext({ activeWindowId: 'conv-1', orchestratorWorkstreamOf: orchOf, state: s }), { kind: 'window', key: 'win:conv-1', windowId: 'conv-1' }, 'a standalone conversation leaves Workstream mode');
  assert.equal(tabs.resolveStageContext({ activeWindowId: null, orchestratorWorkstreamOf: orchOf, state: s }), null);
  // Focus: a preview counts only while its window is active; otherwise the active agent tab or primary.
  const entry = tabs.contextTabs(s, A);
  assert.equal(tabs.resolveStageFocus(entry, 'pw1').kind, 'preview');
  assert.equal(tabs.resolveStageFocus(entry, 'orch-win').kind, 'agent');
  assert.equal(tabs.resolveStageFocus(tabs.activateStageTab(s, A, null)[A], 'orch-win').kind, 'primary');
  s = tabs.forgetPreviewWindow(s, 'pw1');
  assert.deepEqual(tabs.contextTabs(s, A).tabs.map((t) => t.key), ['swm:m1']);
  assert.equal(tabs.forgetStageContext(s, A)[A], undefined);
  assert.equal(tabs.forgetStageContext(s, 'ws:none'), s);
});

test('stage tabs: prune drops dead targets, upgrade re-keys an agent tab in place, watch lists every live target', () => {
  const A = 'ws:ws_a';
  let s = tabs.openAgentTab(tabs.EMPTY_STAGE_TABS, A, agent('wsa_1'));
  s = tabs.openAgentTab(s, A, agent('wsa_2'));
  s = tabs.openAgentTab(s, 'win:conv', member('m7', 'sw_9'));
  const up = tabs.upgradeAgentTab(s, 'wsa:ws_a:wsa_1', member('m1'));
  assert.deepEqual(tabs.contextTabs(up, A).tabs.map((t) => t.key), ['swm:m1', 'wsa:ws_a:wsa_2']);
  assert.deepEqual(tabs.watchedStageTargets(up), { swarmIds: ['sw_1', 'sw_9'], workstreamIds: ['ws_a'] });
  const pruned = tabs.pruneStageTabs(up, (tab) => tab.key !== 'wsa:ws_a:wsa_2');
  assert.deepEqual(tabs.contextTabs(pruned, A).tabs.map((t) => t.key), ['swm:m1']);
  assert.equal(tabs.contextTabs(pruned, A).activeKey, null, 'a pruned focused tab falls back to the Orchestrator');
  assert.equal(tabs.pruneStageTabs(up, () => true), up);
});

// Right panel and center-stage wiring -------------------------------------------------------------

test('right panel: detail tabs are task-only; sub-agents open in the center stage', () => {
  const panel = src('components/WorkspaceRightPanel.tsx');
  assert.match(panel, /type RightDetailTab = \{ kind: 'task'; key: string; workstreamId: string; taskId: string \};/);
  assert.doesNotMatch(panel, /kind: 'swarm-member'; key/);
  assert.doesNotMatch(panel, /kind: 'workstream-agent'; key/);
  assert.match(panel, /onOpenAgentInStage\?: \(target: StageAgentTarget\) => void;/);
  const workspace = src('components/LocalTerminalWorkspace.tsx');
  assert.match(workspace, /onOpenAgentInStage=/);
  assert.match(workspace, /WorkstreamStageStrip/);
  assert.match(workspace, /WorkstreamLifecycleDialogs/);
});

// Lifecycle UI models -------------------------------------------------------------------------------

test('lifecycle UI: default / read-only refuse archive and delete; archived rows sort newest first', () => {
  assert.deepEqual(ui.workstreamLifecycleActions({ isDefault: false, status: 'active' }, { readOnly: false }), { canRename: true, canArchive: true, canDelete: true, reason: null });
  assert.deepEqual(ui.workstreamLifecycleActions({ isDefault: true, status: 'active' }, { readOnly: false }).canDelete, false);
  assert.equal(ui.workstreamLifecycleActions({ isDefault: true, status: 'active' }, { readOnly: false }).canArchive, false);
  const ro = ui.workstreamLifecycleActions({ isDefault: false, status: 'active' }, { readOnly: true });
  assert.equal(ro.canRename || ro.canArchive || ro.canDelete, false);
  assert.equal(ui.workstreamLifecycleActions({ isDefault: false, status: 'archived' }, { readOnly: false }).canArchive, false);
  const base = { repos: [], updatedAt: '2026-12-01T00:00:00.000Z' };
  const rows = ui.archivedWorkstreamRows([
    { ...base, id: 'a', title: 'Alpha', status: 'archived', archivedAt: '2026-12-02T00:00:00.000Z' },
    { ...base, id: 'b', title: 'Beta', status: 'active', archivedAt: null },
    { ...base, id: 'c', title: 'Gamma', status: 'archived', archivedAt: '2026-12-05T00:00:00.000Z', repos: [{}] },
  ], { now: Date.parse('2026-12-06T00:00:00.000Z') });
  assert.deepEqual(rows.map((r) => r.id), ['c', 'a']);
  assert.match(rows[0].tooltip, /已归档 · 1 个仓库/);
  assert.deepEqual(ui.archivedWorkstreamRows([{ ...base, id: 'a', title: 'Alpha', status: 'archived', archivedAt: null }], { query: 'zz' }), []);
  assert.deepEqual(ui.dirtyWorktreeRefusal({ ok: false, data: { reason: 'dirty_worktrees', count: 2, paths: ['/a', 3, '/b'] } }), { count: 2, paths: ['/a', '/b'] });
  assert.equal(ui.dirtyWorktreeRefusal({ ok: false, data: { reason: 'default_workstream' } }), null);
  assert.equal(ui.dirtyWorktreeRefusal({ ok: true }), null);
  const { live, archived } = ui.partitionArchivedWindows([{ id: 1 }, { id: 2, archived: true }, { id: 3, archived: false }]);
  assert.deepEqual([live.map((w) => w.id), archived.map((w) => w.id)], [[1, 3], [2]]);
});

// Standalone conversation / terminal archive persistence -------------------------------------------

test('standalone archive: persisted windows accept archived / archivedAt and stay compatible without them', () => {
  const activity = { id: 'activity-default', type: 'activity', title: '工作区' };
  const legacy = { id: 'win-1', type: 'agent-session', title: '对话', workerId: 'agent-session-1' };
  assert.equal(workspaceStateSetSchema.safeParse({ version: 1, windows: [activity, legacy], activeWindowId: legacy.id }).success, true, 'pre-archive state still loads');
  const archived = { ...legacy, archived: true, archivedAt: '2026-12-11T00:00:00.000Z' };
  const parsed = workspaceStateSetSchema.safeParse({ version: 1, windows: [activity, archived], activeWindowId: activity.id });
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  assert.equal(parsed.data.windows[1].archived, true);
  assert.equal(parsed.data.windows[1].archivedAt, '2026-12-11T00:00:00.000Z');
  const terminal = { id: 'win-2', type: 'terminal', title: '终端', cwd: 'C:\\repo', archived: true };
  assert.equal(workspaceStateSetSchema.safeParse({ version: 1, windows: [activity, terminal], activeWindowId: activity.id }).success, true, 'an archived terminal persists too');
  assert.equal(workspaceStateSetSchema.safeParse({ version: 1, windows: [activity, { ...legacy, archived: 'yes' }], activeWindowId: activity.id }).success, false);
  const store = src('lib/stage-window-store.ts');
  assert.match(store, /\.\.\.\(w\.archived \? \{ archived: true/, 'the persisted mapping writes archived only when set');
  assert.match(store, /setWindowArchived\(id: string, archived: boolean\): void/);
  const types = src('types.ts');
  assert.match(types, /archived\?: boolean;/);
});

// Workstream lifecycle backend over IPC ------------------------------------------------------------

const MAIN_WINDOW_ID = 7;

function captureIpc(t) {
  const handlers = new Map();
  const original = electron.ipcMain.handle;
  const originalRemove = electron.ipcMain.removeHandler;
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  electron.ipcMain.removeHandler = (channel) => handlers.delete(channel);
  t.after(() => {
    electron.ipcMain.handle = original;
    electron.ipcMain.removeHandler = originalRemove;
  });
  const win = { isDestroyed: () => false, webContents: { id: MAIN_WINDOW_ID, isDestroyed: () => false, send: () => {} } };
  const invoke = (channel, payload) => handlers.get(`workstream:${channel}`)({ sender: { id: MAIN_WINDOW_ID } }, payload);
  return { ctx: { liveWindow: () => win, getCurrentCwd: () => undefined }, invoke, handlers };
}

async function setup(t, behaviors = {}) {
  const root = tmpDir(t, 'aha-ws-lifecycle-');
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo, behaviors });
  const ipc = captureIpc(t);
  const closed = [];
  const registration = registerWorkstreamIpc(ipc.ctx, {
    service: rt.service,
    orchestratorSessionId: (id) => (id === rt.ws.id ? 'agent-session-orch' : null),
    ensureOrchestratorSession: async () => 'agent-session-orch',
    closeOrchestratorSession: async (sessionId) => { closed.push(sessionId); },
    sendToOrchestrator: async () => ({ accepted: true, queued: false }),
    onAgentTimeline: () => () => {},
    resolveRepo: async (path) => ({ rootPath: path, defaultBranch: 'main' }),
  });
  t.after(() => registration.dispose());
  return { ...rt, ...ipc, root, repo, closed };
}

test('lifecycle: rename, archive (switches active, blocks new work) and restore over IPC', async (t) => {
  const rt = await setup(t);
  const { invoke, ws, store, root } = rt;
  const other = store.createWorkstream({ title: 'Other', orchestratorCwd: root });
  assert.equal(store.getActiveWorkstreamId(), ws.id);
  assert.equal((await invoke('rename', { workstreamId: ws.id, title: '  新名字 ' })).workstream.title, '新名字');
  assert.deepEqual(await invoke('rename', { workstreamId: ws.id, title: '   ' }), { ok: false, error: 'Invalid IPC payload' });

  const archived = await invoke('archive', { workstreamId: ws.id });
  assert.equal(archived.ok, true);
  assert.equal(archived.workstream.status, 'archived');
  assert.equal(archived.activeWorkstreamId, other.id, 'the active slot moves to the next active Workstream');
  assert.equal(store.getWorkstream(ws.id).status, 'archived');

  const orch = startMcp(rt.service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();
  await assert.rejects(orch.call('SpawnAgent', { handle: 'late', cli: 'codex', brief: 'x' }), (error) => error.data?.reason === 'workstream_archived');

  const restored = await invoke('restore', { workstreamId: ws.id });
  assert.equal(restored.workstream.status, 'active');
  assert.equal(restored.activeWorkstreamId, ws.id);
});

test('lifecycle: the default and read-only Workstreams refuse archive / delete', async (t) => {
  const rt = await setup(t);
  const { invoke, store, ws, root } = rt;
  const def = store.ensureUncategorizedWorkstream({ orchestratorCwd: root });
  for (const channel of ['archive', 'delete']) {
    const res = await invoke(channel, { workstreamId: def.id });
    assert.equal(res.ok, false, channel);
    assert.match(res.error, /默认 Workstream/);
  }
  assert.equal((await invoke('delete', { workstreamId: def.id })).data?.reason, 'default_workstream');
  assert.ok(store.getWorkstream(def.id));

  const realReadOnly = store.isWorkstreamReadOnly.bind(store);
  store.isWorkstreamReadOnly = (id) => id === ws.id || realReadOnly(id);
  t.after(() => { store.isWorkstreamReadOnly = realReadOnly; });
  for (const [channel, payload] of [['rename', { title: 'x' }], ['archive', {}], ['restore', {}], ['delete', { force: true }]]) {
    const res = await invoke(channel, { workstreamId: ws.id, ...payload });
    assert.equal(res.ok, false, channel);
    assert.match(res.error, /只能查看/, channel);
  }
  assert.equal(store.getWorkstream(ws.id).status, 'active');
  assert.equal(store.getWorkstream(ws.id).title, 'Core Dev');
});

test('lifecycle: delete refuses dirty worktrees, force keeps them on disk, removes clean ones, never touches the repo', async (t) => {
  const rt = await setup(t, {
    writer: async ({ cwd }) => { writeFileSync(join(cwd, 'wip.md'), 'work in progress\n'); return 'edited'; },
    reader: async () => 'looked',
  });
  const { invoke, ws, store, service, repo, root, closed } = rt;
  const other = store.createWorkstream({ title: 'Other', orchestratorCwd: root });
  const headBefore = git(repo, 'rev-parse', 'HEAD');
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();
  await orch.call('CreateTask', { title: 'Write', repoId: ws.primaryRepoId });
  await orch.call('CreateTask', { title: 'Read', repoId: ws.primaryRepoId });
  const writer = await orch.call('SpawnAgent', { handle: 'writer', cli: 'codex', taskId: 'TASK-1', brief: 'edit' });
  const reader = await orch.call('SpawnAgent', { handle: 'reader', cli: 'codex', taskId: 'TASK-2', brief: 'look' });
  assert.equal(writer.workspaceMode, 'worktree');
  assert.equal(reader.workspaceMode, 'worktree');
  for (const handle of ['writer', 'reader']) {
    await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === handle)?.turnCount === 1
      && store.listAgents(ws.id).find((a) => a.handle === handle).status === 'idle', { label: `${handle} idle` });
  }
  // SpawnAgent returns before the worktree exists; the paths are recorded once it is created.
  writer.worktreePath = store.getAgent(ws.id, writer.agentId).worktreePath;
  reader.worktreePath = store.getAgent(ws.id, reader.agentId).worktreePath;
  assert.ok(git(writer.worktreePath, 'status', '--porcelain').length > 0);

  const refused = await invoke('delete', { workstreamId: ws.id });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'operation_rejected');
  assert.equal(refused.data.reason, 'dirty_worktrees');
  assert.equal(refused.data.count, 1);
  assert.deepEqual(refused.data.paths, [writer.worktreePath]);
  assert.equal(store.getWorkstream(ws.id).status, 'active', 'a refused delete changes nothing');
  assert.deepEqual(closed, []);

  const wsDir = join(root, 'shared-space', ws.id);
  await invoke('write-doc', { workstreamId: ws.id, path: 'notes.md', text: 'kept until delete' });
  assert.ok(existsSync(wsDir));
  const res = await invoke('delete', { workstreamId: ws.id, force: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.deleted, true);
  assert.equal(res.activeWorkstreamId, other.id);
  assert.ok(res.keptWorktrees.includes(writer.worktreePath));
  assert.ok(existsSync(join(writer.worktreePath, 'wip.md')), 'force never deletes uncommitted work');
  assert.equal(existsSync(reader.worktreePath), false, 'a clean worktree is removed');
  assert.deepEqual(closed, ['agent-session-orch'], 'the Orchestrator conversation is closed');
  assert.equal(store.getWorkstream(ws.id), undefined);
  assert.equal(existsSync(wsDir), false, 'the Workstream folder is gone');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore, 'the bound repository is untouched');
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), '# app\n');
  assert.ok(rt.drivers.every((d) => d.processExited), 'every sub-agent process exited before removal');
});

// Review follow-ups: an archived Workstream never starts or revives a writer ---------------------

test('archived: HandoffAgent, grant, outcome ack and queued runner turns are refused; restore resumes delivery', async (t) => {
  const rt = await setup(t, { dev: async () => 'done' });
  const { invoke, ws, store, service, drivers } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();
  await orch.call('CreateTask', { title: 'Dev', repoId: ws.primaryRepoId });
  await orch.call('SpawnAgent', { handle: 'dev', cli: 'codex', taskId: 'TASK-1', brief: 'work' });
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'dev')?.status === 'idle', { label: 'dev idle' });
  const dev = store.listAgents(ws.id).find((a) => a.handle === 'dev');
  const launched = drivers.length;

  assert.equal((await invoke('archive', { workstreamId: ws.id })).ok, true);
  assert.ok(drivers.every((d) => d.processExited), 'archive stops every writer behind the exit fence');
  assert.ok(store.listBoardEvents(ws.id).some((e) => /Workstream 已归档/.test(e.summary)), 'the board records the archive');

  await assert.rejects(orch.call('HandoffAgent', { sessionId: 'dev', targetCli: 'claude' }), (error) => error.data?.reason === 'workstream_archived');
  await assert.rejects(orch.call('SendMessage', { sessionId: 'dev', message: 'wake up' }), (error) => error.data?.reason === 'workstream_archived');
  assert.throws(() => service.grantAgentPermission(ws.id, dev.id, 'nope', { via: 'ui' }), /没有编号/);
  store.markAgentOutcomeUnknown(ws.id, dev.id, 'crash');
  assert.throws(() => service.acknowledgeUnknownOutcomeByPerson(ws.id, dev.id), (error) => error.data?.reason === 'workstream_archived');
  store.acknowledgeUnknownOutcome(ws.id, dev.id, { via: 'person' });

  // The runner is the last chokepoint: a turn queued behind the service's back never starts.
  service.runner.enqueueMessage(ws.id, dev.id, 'sneaky turn');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(drivers.length, launched, 'no writer is spawned for an archived Workstream');

  assert.equal((await invoke('restore', { workstreamId: ws.id })).ok, true);
  await waitFor(() => drivers.length > launched, { label: 'queued turn delivered after restore' });
});

test('delete: a writer that has not confirmed exit refuses delete and leaves the status unchanged', async (t) => {
  const rt = await setup(t);
  const { invoke, store, service, root } = rt;
  const other = store.createWorkstream({ title: 'Other', orchestratorCwd: root });
  store.insertAgent(other.id, { role: 'task-agent', title: 'stuck', handle: 'stuck', cliId: 'codex', cwd: root, readOnly: true });
  const realLive = service.runner.hasLiveWriter.bind(service.runner);
  service.runner.hasLiveWriter = () => true;
  t.after(() => { service.runner.hasLiveWriter = realLive; });
  const res = await invoke('delete', { workstreamId: other.id });
  assert.equal(res.ok, false);
  assert.equal(res.data?.reason, 'writer_still_running');
  const after = store.getWorkstream(other.id);
  assert.equal(after.status, 'active', 'the refused delete rolls the status back');
  assert.equal(after.archivedAt, null);
});

test('delete: nested Swarm sessions are removed from swarm-state once every member is retired', async (t) => {
  const root = tmpDir(t, 'aha-ws-lifecycle-swarm-');
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  const swarmStore = new RuntimeSwarms({ store: rt.store, ownerFor: () => rt.ws.id });
  await swarmStore.hydrate();
  let swarmHttp;
  const swarm = new SwarmService({
    store: swarmStore,
    launchDriver: (spec) => new IdleMemberDriver(spec),
    endpointUrl: () => swarmHttp.url,
    availableClis: () => ['codex', 'claude'],
    ...rt.service.swarmHooks(),
  });
  swarmHttp = new SwarmHttpServer(swarm);
  await swarmHttp.listen();
  rt.service.attachSwarm(swarm);
  t.after(async () => {
    await swarm.dispose();
    await swarmHttp.close();
    swarmStore.close();
  });
  const { service, store, ws } = rt;
  store.createWorkstream({ title: 'Other', orchestratorCwd: root });
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();
  await orch.call('CreateTask', { title: 'Swarm', repoId: ws.primaryRepoId });
  const { swarmId } = await orch.call('StartTaskSwarm', { taskId: 'TASK-1', objective: 'Look around', mode: 'swarm' });
  const added = await orch.call('swarm', { action: 'add', name: 'helper', cli: 'codex', brief: 'look' });
  assert.ok(swarmStore.getSession(swarmId));
  assert.equal(await swarm.removeSession(swarmId), false, 'a Swarm with a live member is never dropped');

  const ipc = captureIpc(t);
  const registration = registerWorkstreamIpc(ipc.ctx, {
    service,
    orchestratorSessionId: () => null,
    ensureOrchestratorSession: async () => 'agent-session-orch',
    sendToOrchestrator: async () => ({ accepted: true, queued: false }),
    onAgentTimeline: () => () => {},
    resolveRepo: async (path) => ({ rootPath: path, defaultBranch: 'main' }),
  });
  t.after(() => registration.dispose());
  const res = await ipc.invoke('delete', { workstreamId: ws.id, force: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(swarmStore.getSession(swarmId), undefined, 'no orphan nested Swarm session survives');
  assert.deepEqual(swarmStore.listMembers(swarmId), []);
  assert.equal(added.worktreePath && existsSync(added.worktreePath), false, 'the clean member worktree is removed');
});
