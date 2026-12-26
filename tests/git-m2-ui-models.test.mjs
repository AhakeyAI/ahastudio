// Git Workflow 2.0 M2-3 renderer models (transpiled from src/lib directly): managed delivery settings,
// the Worktrees outcome view, integration takeover controls, Activity Center Git rows, stage diff
// targets for branch outcomes, plus the read-only `git:compare` / `git:range-diff` helpers on a real repo.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-git-m2-ui-'));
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
const ui = await import(emit('git-delivery-ui-model'));
const outcome = await import(emit('git-worktrees-outcome-model'));
const activity = await import(emit('activity-center-model'));
const stage = await import(emit('stage-preview'));

const NOW = Date.UTC(2026, 4, 2, 9, 0);
const iso = (ms) => new Date(ms).toISOString();
const OID = (c) => c.repeat(40);

const record = (extra = {}) => ({
  id: 'int-1', repoIdentity: 'repo', repoRootPath: 'C:\\repo', integrationBranch: 'aha/integration/int-1',
  worktreePath: 'C:\\repo-wt\\integration', targetRef: 'refs/heads/main', targetOid: OID('a'), remoteIdentity: null,
  sources: [
    { agentId: 'a1', label: 'dev', branch: 'aha/dev', expectedCommitOid: OID('b'), status: 'merged_target', updatedAt: iso(NOW - 60_000) },
    { agentId: 'a2', label: 'qa', branch: 'aha/qa', expectedCommitOid: OID('c'), status: 'in_integration', updatedAt: iso(NOW - 60_000) },
    { agentId: 'a3', label: 'docs', branch: 'aha/docs', expectedCommitOid: OID('d'), status: 'pending', updatedAt: iso(NOW - 60_000) },
  ],
  ceilingSnapshot: 'deliver-target', headOid: OID('e'), conflictFiles: [], verifiedIntegrationOid: null, finalizedOid: null,
  paused: false, takenOverByPerson: false, pauseReason: null, pendingAction: null,
  createdAt: iso(NOW - 3_600_000), updatedAt: iso(NOW - 10_000), ...extra,
});
const snapshot = (extra = {}) => ({
  readOnly: false, legacy: false,
  config: { ceiling: 'deliver-target', allowedRepos: [], allowedRemotes: ['origin'], allowedTargetBranches: ['main'], protectedBranches: ['main'] },
  goal: null, integration: record(), integrationWritersLive: false, workstreamId: 'ws1', agents: [], ...extra,
});
const pending = (extra = {}) => ({
  operationId: 'op-1', kind: 'merge', expectedSourceOid: OID('c'), expectedTargetOid: null, headOid: null, mergeHeadOid: null,
  startedAt: iso(NOW - 5 * 60_000), branch: 'aha/qa', ...extra,
});

// ---- Delivery settings model ----

test('settings copy, legacy keep-changes and read-only lock', () => {
  assert.equal(ui.MANAGED_DELIVERY_LABEL, '受管交付上限（仅约束 Workstream / Swarm 交付工具，不限制原生终端）');
  const legacy = snapshot({ legacy: true, config: null, integration: null });
  assert.equal(ui.effectiveCeiling(legacy), 'keep-changes');
  const view = ui.deliverySettingsView(legacy);
  assert.equal(view.disabled, false);
  assert.ok(view.notices.some((n) => n.text === ui.LEGACY_HINT));
  assert.ok(view.notices.some((n) => n.text === ui.ISOLATION_HINT && /推送/.test(n.text)));
  assert.equal(view.summary, '受管交付 · 仅保留修改');

  const locked = ui.deliverySettingsView(snapshot({ readOnly: true }));
  assert.equal(locked.disabled, true);
  assert.equal(locked.notices[0].text, ui.READ_ONLY_HINT);
  assert.equal(ui.deliverySettingsView(snapshot({ ownedByWorkstream: true })).disabled, true);
  assert.equal(ui.deliverySettingsView(null).disabled, true);
});

test('goal never exceeds the ceiling; summary shows both when they differ', () => {
  const s = snapshot({ config: { ...snapshot().config, ceiling: 'push-branch' }, goal: 'local-commit' });
  assert.equal(ui.effectiveGoal(s), 'local-commit');
  assert.equal(ui.deliverySettingsView(s).summary, '受管交付 · 本地提交（上限 推送开发分支）');
  // A stored goal above the ceiling falls back to the ceiling.
  assert.equal(ui.effectiveGoal(snapshot({ config: { ...snapshot().config, ceiling: 'local-commit' }, goal: 'deliver-target' })), 'local-commit');
  const options = ui.deliverySettingsView(s, { ceiling: 'local-commit' }).goalOptions;
  assert.deepEqual(options.filter((o) => o.disabled).map((o) => o.value), ['push-branch', 'deliver-target']);
});

test('draft lists parse, validate and become the updateGitDelivery payload', () => {
  assert.deepEqual(ui.parseListInput(' origin, upstream；origin\nfork '), ['origin', 'upstream', 'fork']);
  const draft = ui.draftFromSnapshot(snapshot());
  assert.equal(draft.allowedRemotes, 'origin');
  const ok = ui.checkDeliveryDraft({ ...draft, allowedTargetBranches: 'main, release/1.2' });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.update, {
    config: { ceiling: 'deliver-target', allowedRepos: [], allowedRemotes: ['origin'], allowedTargetBranches: ['main', 'release/1.2'], protectedBranches: ['main'], pushApproval: 'sub-agents' },
    goal: 'local-commit',
  });
  // "Follow the ceiling" is saved as that level: the host reads a missing goal as local commits only.
  assert.equal(ui.checkDeliveryDraft({ ...draft, goal: null }).update.goal, 'deliver-target');
  assert.equal(ui.draftFromSnapshot(snapshot({ goal: 'deliver-target' })).goal, null);
  assert.equal(ui.deliverySettingsView(snapshot()).summary, '受管交付 · 本地提交（上限 交付最终目标）');
  assert.ok(ok.warnings.some((w) => w.includes('main') && w.includes('受保护')));

  const bad = ui.checkDeliveryDraft({ ...draft, ceiling: 'local-commit', goal: 'push-branch', allowedRemotes: 'https://example.com/x.git', allowedTargetBranches: 'feat..x' });
  assert.equal(bad.update, null);
  assert.ok(bad.errors.some((e) => e.includes('不能高于')));
  assert.ok(bad.errors.some((e) => e.includes('不要填写 URL')));
  assert.ok(bad.errors.some((e) => e.includes('feat..x')));

  const noRemote = ui.checkDeliveryDraft({ ...draft, ceiling: 'push-branch', goal: null, allowedRemotes: '' });
  assert.ok(noRemote.warnings.some((w) => w.includes('推送会被拒绝')));
});

// ---- Takeover controls ----

test('takeover shows 正在停止 until the host confirms; 已人工接管 only without live writers', () => {
  const running = ui.integrationControls(snapshot());
  assert.equal(running.state, 'running');
  assert.equal(running.canTakeover, true);
  assert.equal(running.canResume, false);

  const inFlight = ui.integrationControls(snapshot(), { takeoverInFlight: true });
  assert.equal(inFlight.state, 'stopping');
  assert.equal(inFlight.label, '正在停止…');
  assert.equal(inFlight.canTakeover, false);

  const stopping = ui.integrationControls(snapshot({ integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'stopping' }) }));
  assert.equal(stopping.state, 'stop_unconfirmed');
  assert.equal(stopping.label, '正在停止（有写入者尚未退出）');
  assert.equal(stopping.canRetryStop, true);
  assert.equal(stopping.canResume, false);

  // A takeover with a writer still live is not 已人工接管: the person can retry the stop.
  const liveWriter = ui.integrationControls(snapshot({ integrationWritersLive: true, integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'taken_over' }) }));
  assert.equal(liveWriter.state, 'stop_unconfirmed');
  assert.equal(liveWriter.canRetryStop, true);
  assert.equal(liveWriter.canResume, false);
  assert.equal(liveWriter.canTakeover, false);
  assert.equal(liveWriter.resumeBlocked, '仍有写入者未退出');

  const unknownLive = ui.integrationControls(snapshot({ integrationWritersLive: true, integration: record({ paused: true, pauseReason: 'unknown_outcome' }) }));
  assert.equal(unknownLive.state, 'unknown_outcome');
  assert.equal(unknownLive.canResume, false);
  assert.equal(unknownLive.resumeBlocked, '仍有写入者未退出');

  const taken = ui.integrationControls(snapshot({ integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'taken_over' }) }));
  assert.equal(taken.state, 'taken_over');
  assert.equal(taken.label, '已人工接管');
  assert.equal(taken.canResume, true);
  assert.equal(taken.canTakeover, false);

  const conflict = ui.integrationControls(snapshot({ integration: record({ conflictFiles: ['src/a.ts'] }) }));
  assert.equal(conflict.state, 'conflict');
  assert.equal(ui.integrationControls(snapshot({ readOnly: true, integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'taken_over' }) })).canResume, false);
  assert.equal(ui.integrationControls(snapshot({ integration: null })), null);
});

test('stuck write-ahead steps: age, discard rules and settle outcome labels', () => {
  const s = snapshot({
    integration: record({ pendingAction: pending() }),
    agents: [{ agentId: 'a1', handle: 'dev', pendingAction: pending({ operationId: 'op-2', kind: 'push', startedAt: iso(NOW - 30_000) }), integrationId: null }],
  });
  const steps = ui.pendingSteps(s, NOW);
  assert.equal(steps.length, 2);
  const [integration, agent] = steps;
  assert.equal(integration.stuck, true);
  assert.equal(integration.canDiscard, false, 'integration step needs a pause first');
  assert.equal(integration.discardBlocked, '先暂停或接管整合');
  assert.equal(agent.stuck, false);
  assert.equal(agent.actorLabel, '@dev');
  const paused = ui.pendingSteps(snapshot({ integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'taken_over', pendingAction: pending({ startedAt: iso(NOW) }) }) }), NOW);
  assert.equal(paused[0].stuck, true);
  assert.equal(paused[0].canDiscard, true);
  assert.equal(ui.settleOutcomeLabel('completed'), '已核实完成，记录已更新');
  assert.equal(ui.settleOutcomeLabel('weird'), '结果：weird');
  assert.equal(ui.pendingKindLabel('finalize'), '更新最终目标');
});

test('an unpaused conflict being resolved is never stuck; agent commit / push wait 4 minutes', () => {
  const conflictStep = pending({ startedAt: iso(NOW - 3 * 60_000), mergeHeadOid: OID('f') });
  const [resolving] = ui.pendingSteps(snapshot({ integration: record({ conflictFiles: ['src/a.ts'], pendingAction: conflictStep }) }), NOW);
  assert.equal(resolving.resolvingConflict, true);
  assert.equal(resolving.stuck, false);
  const conflictRows = activity.gitDeliveryItems({ scope: { kind: 'workstream', workstreamId: 'ws1', title: 'Checkout' }, snapshot: snapshot({ integration: record({ conflictFiles: ['src/a.ts'], pendingAction: conflictStep }) }), repoRootPath: 'C:\\repo' }, NOW);
  assert.deepEqual(conflictRows.map((r) => [r.group, r.detail.issue]), [['running', 'conflict']]);
  // A merge without MERGE_HEAD past the threshold is still stuck.
  assert.equal(ui.pendingSteps(snapshot({ integration: record({ pendingAction: pending({ startedAt: iso(NOW - 3 * 60_000) }) }) }), NOW)[0].stuck, true);
  // Paused, the same conflict step is no longer being resolved.
  const [paused] = ui.pendingSteps(snapshot({ integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'taken_over', conflictFiles: ['src/a.ts'], pendingAction: conflictStep }) }), NOW);
  assert.equal(paused.resolvingConflict, false);
  assert.equal(paused.stuck, true);

  const agentAt = (min, kind) => ui.pendingSteps(snapshot({ agents: [{ agentId: 'a1', handle: 'dev', pendingAction: pending({ operationId: 'op-p', kind, startedAt: iso(NOW - min * 60_000) }), integrationId: null }] }), NOW)[0];
  assert.equal(ui.AGENT_STUCK_PENDING_MS, 4 * 60_000);
  assert.equal(agentAt(3, 'push').stuck, false);
  assert.equal(agentAt(5, 'push').stuck, true);
  assert.equal(agentAt(3, 'commit').stuck, false);
  assert.equal(agentAt(5, 'commit').stuck, true);
  const member = ui.pendingSteps(snapshot({ members: [{ memberId: 'm1', name: 'ui', pendingAction: pending({ kind: 'push', startedAt: iso(NOW - 3 * 60_000) }) }] }), NOW)[0];
  assert.equal(member.stuck, false);
});

// ---- Worktrees outcome view ----

const wt = (path, branch, extra = {}) => ({
  path, head: OID('1'), branch, detached: false, isBare: false, isMainWorktree: false, locked: false, lockReason: null,
  prunable: false, prunableReason: null, ...extra,
});

test('outcome view: progress, deduplicated agents, surviving branches and integration conflicts', () => {
  const s = snapshot({ integration: record({ conflictFiles: ['src/x.ts'] }) });
  const view = outcome.buildOutcomeView({
    worktrees: [
      wt('C:\\repo', 'main', { isMainWorktree: true }),
      wt('C:\\repo-wt\\dev', 'aha/dev'),
      wt('C:\\repo-wt\\integration', 'aha/integration/int-1'),
      wt('C:\\repo-wt\\qa', 'aha/qa', { prunable: true }),
    ],
    localBranches: ['main', 'aha/dev', 'aha/qa', 'aha/docs', 'aha/old', 'aha/integration/int-1'],
    snapshot: s,
    agents: [
      { id: 'a1', label: '@dev', worktreePath: 'C:\\repo-wt\\dev', cwd: 'C:\\repo-wt\\dev', branch: 'aha/dev' },
      { id: 'a1b', label: '@dev', worktreePath: null, cwd: 'C:\\repo-wt\\dev\\pkg', branch: 'aha/dev' },
      { id: 'a4', label: '@old', worktreePath: null, cwd: 'C:\\repo', branch: 'aha/old' },
      { id: 'a5', label: '@gone', worktreePath: null, cwd: 'C:\\repo', branch: 'aha/gone' },
    ],
    compare: { 'aha/dev': { uniqueCommits: 3 }, 'aha/qa': { uniqueCommits: 0 }, 'aha/docs': { uniqueCommits: 1, truncated: true } },
    dirty: { [outcome.outcomePathKey('C:\\repo-wt\\dev')]: true, [outcome.outcomePathKey('C:\\repo')]: false },
    targetBranch: 'main',
  });

  assert.equal(view.progress.label, '已核实合入 2 / 3 个源分支');
  assert.equal(view.progress.targetBranch, 'main');
  assert.equal(view.progress.integrationBranch, 'aha/integration/int-1');
  assert.equal(view.progress.controls.state, 'conflict');
  assert.deepEqual(view.progress.conflictFiles, ['src/x.ts']);

  const byKey = Object.fromEntries(view.rows.map((r) => [r.branch, r]));
  const main = byKey.main;
  assert.equal(main.isMain, true);
  assert.equal(main.hasOutcome, false);
  assert.equal(main.uniqueCommits, null);
  assert.deepEqual(main.agents, ['@old', '@gone']);
  assert.equal(outcome.dirtyLabel(main), '工作区干净');

  const dev = byKey['aha/dev'];
  assert.deepEqual(dev.agents, ['@dev'], 'two records for @dev collapse into one label');
  assert.equal(dev.statusLabel, '已合入最终目标');
  assert.equal(outcome.uniqueCommitsLabel(dev), '3 个独有提交');
  assert.equal(outcome.dirtyLabel(dev), '有未提交修改');

  const integration = byKey['aha/integration/int-1'];
  assert.equal(integration.isIntegration, true);
  assert.equal(integration.statusLabel, '整合树 · 冲突中');
  assert.deepEqual(integration.conflictFiles, ['src/x.ts']);

  const qa = byKey['aha/qa'];
  assert.equal(qa.kind, 'branch', 'a prunable worktree keeps its branch row');
  assert.equal(qa.removedNote, '工作树已移除 · 保留分支');
  assert.equal(qa.statusLabel, '已进入整合树');
  assert.equal(outcome.uniqueCommitsLabel(qa), '无独有提交');
  assert.equal(outcome.dirtyLabel(qa), null);

  const docs = byKey['aha/docs'];
  assert.equal(docs.kind, 'branch');
  assert.equal(docs.statusLabel, '待整合');
  assert.deepEqual(docs.agents, ['@docs']);
  assert.equal(outcome.uniqueCommitsLabel(docs), '1+ 个独有提交');

  assert.equal(byKey['aha/old'].removedNote, outcome.REMOVED_WORKTREE_NOTE, "an agent's surviving branch is listed");
  assert.equal(byKey['aha/gone'], undefined, 'a deleted branch is not invented');
  assert.equal(view.rows.filter((r) => r.branch === 'aha/qa').length, 1);
});

test('outcome view without an integration lists worktrees only, and a takeover in flight shows stopping', () => {
  const plain = outcome.buildOutcomeView({
    worktrees: [wt('/repo', 'main', { isMainWorktree: true })], localBranches: null, snapshot: null, agents: [], compare: {}, dirty: {}, targetBranch: 'main',
  });
  assert.equal(plain.progress, null);
  assert.equal(plain.rows.length, 1);
  assert.equal(plain.rows[0].dirty, null);
  const inFlight = outcome.integrationProgress(snapshot(), { takeoverInFlight: true });
  assert.equal(inFlight.controls.label, '正在停止…');
});

test('delivery scope: activity focus, active Workstream, else the coordinated Swarm', () => {
  const base = {
    coordinatedSwarmId: null,
    workstreams: [{ id: 'ws1', title: 'Checkout' }, { id: 'ws2', title: 'Search' }],
    activeWorkstreamId: 'ws1',
    agents: [
      { id: 'o', workstreamId: 'ws1', role: 'orchestrator', handle: 'orchestrator', cwd: '/r', worktreePath: null, branch: null },
      { id: 'a', workstreamId: 'ws1', role: 'worker', handle: 'dev', cwd: '/w/dev', worktreePath: '/w/dev', branch: 'aha/dev' },
      { id: 'b', workstreamId: 'ws1', role: 'worker', handle: 'old', cwd: '/w/old', worktreePath: '/w/old', branch: 'aha/old', archived: 'computer-kept' },
      { id: 'c', workstreamId: 'ws2', role: 'worker', handle: 'qa', cwd: '/w/qa', worktreePath: '/w/qa', branch: 'aha/qa' },
    ],
    swarms: [{ id: 'sw1', title: 'Team', coordinatorSessionId: 'sess-1', phase: 'executing' }],
    swarmMembers: { sw1: [{ id: 'm1', name: 'ui', cwd: '/w/ui', worktreePath: '/w/ui', branch: 'aha/ui', state: 'working' }, { id: 'm2', name: 'x', cwd: '/w/x', worktreePath: null, branch: null, state: 'killed' }] },
    focus: null,
  };
  const ws = outcome.deliveryScopeFor(base);
  assert.deepEqual(ws.scope, { kind: 'workstream', id: 'ws1' });
  assert.deepEqual(ws.agents.map((a) => a.label), ['@dev']);
  assert.deepEqual(outcome.deliveryScopeFor({ ...base, focus: { kind: 'workstream', id: 'ws2' } }).agents.map((a) => a.label), ['@qa']);
  const swarm = outcome.deliveryScopeFor({ ...base, coordinatedSwarmId: 'sw1' });
  assert.deepEqual(swarm.scope, { kind: 'swarm', id: 'sw1' });
  assert.deepEqual(swarm.agents.map((a) => a.label), ['@ui']);
  assert.equal(outcome.deliveryScopeFor({ ...base, coordinatedSwarmId: 'other' }), null);
  assert.equal(outcome.deliveryScopeFor({ ...base, activeWorkstreamId: null }), null);
});

// ---- Activity Center mapping ----

const wsScope = { kind: 'workstream', workstreamId: 'ws1', title: 'Checkout' };
const items = (snap, extra = {}) => activity.gitDeliveryItems({ scope: wsScope, snapshot: snap, repoRootPath: 'C:\\repo', ...extra }, NOW);

test('normal commits, pushes and quiet integrations produce no activity rows', () => {
  assert.deepEqual(items(snapshot()), []);
  assert.deepEqual(items(snapshot({ integration: null })), []);
  assert.deepEqual(items(snapshot({ agents: [{ agentId: 'a1', handle: 'dev', pendingAction: pending({ kind: 'commit', startedAt: iso(NOW - 5_000) }), integrationId: null }] })), []);
});

test('conflict / live integration writer run; stop, unknown outcome and stuck steps need the person', () => {
  const [conflict] = items(snapshot({ integration: record({ conflictFiles: ['a.ts', 'b.ts'] }) }));
  assert.equal(conflict.group, 'running');
  assert.equal(conflict.statusLabel, '解决冲突中');
  assert.deepEqual(conflict.detail.conflictFiles, ['a.ts', 'b.ts']);
  assert.deepEqual(conflict.target, { kind: 'git-delivery', workstreamId: 'ws1', swarmId: null, repoRootPath: 'C:\\repo' });

  const [writer] = items(snapshot({ integrationWritersLive: true }));
  assert.equal(writer.group, 'running');
  assert.equal(writer.statusLabel, '整合进行中');

  const fresh = items(snapshot({ integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'stopping', updatedAt: iso(NOW - 5_000) }) }));
  assert.equal(fresh[0].group, 'running');
  assert.equal(fresh[0].statusLabel, '正在停止');
  const stale = items(snapshot({ integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'stopping', updatedAt: iso(NOW - 60_000) }) }));
  assert.equal(stale[0].group, 'needs');
  assert.equal(stale[0].statusLabel, '停止未确认');
  assert.equal(stale[0].id, fresh[0].id, 'the same row escalates instead of duplicating');

  const unknown = items(snapshot({ integration: record({ paused: true, pauseReason: 'unknown_outcome', pendingAction: pending() }) }));
  assert.equal(unknown.length, 1, 'unknown outcome and its pending step share one row by operation ID');
  assert.equal(unknown[0].id, 'git-op:op-1');
  assert.equal(unknown[0].group, 'needs');

  const stuck = items(snapshot({ agents: [{ agentId: 'a1', handle: 'dev', pendingAction: pending({ operationId: 'op-9', kind: 'push' }), integrationId: null }] }));
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0].id, 'git-op:op-9');
  assert.equal(stuck[0].group, 'needs');
  assert.match(stuck[0].title, /@dev 的推送未完成/);

  const [taken] = [items(snapshot({ integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'taken_over' }) }))];
  assert.deepEqual(taken, [], 'a confirmed takeover is quiet');
});

test('host issues: auth, setup trust and recovery failures all need the person; unknown kinds are errors', () => {
  const rows = items(snapshot({
    issues: [
      { kind: 'auth_failed', message: 'origin 认证失败', operationId: 'op-a', agentId: 'a1', at: iso(NOW - 1_000) },
      { kind: 'setup_trust', message: '初始化命令待信任', operationId: 'op-s', at: iso(NOW - 1_000) },
      { kind: 'recovery_failed', message: 'WAL 恢复失败', operationId: 'op-r', at: iso(NOW - 1_000) },
      { kind: 'auth_failed', message: 'dup', operationId: 'op-a' },
      { kind: 'disk_full', message: '磁盘已满' },
    ],
  }));
  assert.deepEqual(rows.map((r) => [r.statusLabel, r.group]), [['认证失效', 'needs'], ['缺少初始化信任', 'needs'], ['恢复失败', 'needs'], ['Git 交付异常', 'error']]);
  assert.equal(rows[0].detail.message, 'origin 认证失败');
  assert.equal(rows[0].id, 'git-op:op-a');
  assert.equal(activity.isDismissible(rows[0]), false);
});

test('a host issue and the stuck step of the same operation share one row', () => {
  const rows = items(snapshot({
    agents: [{ agentId: 'a1', handle: 'dev', pendingAction: pending({ operationId: 'op-9', kind: 'push', startedAt: iso(NOW - 10 * 60_000) }), integrationId: null }],
    issues: [{ kind: 'auth_failed', message: 'origin 认证失败', operationId: 'op-9', agentId: 'a1', at: iso(NOW - 1_000) }],
  }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'git-op:op-9');
  assert.equal(rows[0].statusLabel, '认证失效');
  assert.equal(rows[0].group, 'needs');

  const recovery = items(snapshot({
    integration: record({ paused: true, pauseReason: 'unknown_outcome', pendingAction: pending() }),
    issues: [{ kind: 'recovery_failed', message: 'WAL 恢复失败', operationId: 'op-1', at: iso(NOW - 1_000) }],
  }));
  assert.deepEqual(recovery.map((r) => [r.id, r.statusLabel]), [['git-op:op-1', '恢复失败']]);
});

test('recentActivity: finished commits and pushes are quiet done rows', () => {
  const rows = items(snapshot({
    recentActivity: [
      { kind: 'push', label: 'dev', branch: 'aha/dev', oid: OID('b'), destinationRef: 'refs/heads/aha/dev', at: iso(NOW - 2_000), agentId: 'a1' },
      { kind: 'commit', label: 'dev', branch: 'aha/dev', oid: OID('b'), at: iso(NOW - 5_000), agentId: 'a1' },
    ],
  }));
  assert.deepEqual(rows.map((r) => [r.group, r.statusLabel]), [['done', '已推送'], ['done', '已提交']]);
  assert.equal(rows[0].id, `git-done:ws:ws1:push:a1:${OID('b')}`);
  assert.match(rows[0].title, /@dev 已推送 bbbbbbb/);
  assert.match(rows[0].detail.message, /aha\/dev/);
  assert.ok(rows.every((r) => activity.isDismissible(r)));
});

test('pendingSnapshotForRepo keeps only steps of this repository', () => {
  const s = snapshot({
    agents: [
      { agentId: 'a1', handle: 'dev', pendingAction: pending({ operationId: 'op-1', kind: 'commit', worktreePath: 'C:\\Repo-WT\\dev\\' }), integrationId: null },
      { agentId: 'a2', handle: 'other', pendingAction: pending({ operationId: 'op-2', kind: 'commit', worktreePath: 'D:\\elsewhere\\x' }), integrationId: null },
      { agentId: 'a3', handle: 'pusher', pendingAction: pending({ operationId: 'op-3', kind: 'push', branch: 'aha/qa' }), integrationId: null },
      { agentId: 'a4', handle: 'far', pendingAction: pending({ operationId: 'op-4', kind: 'push', branch: 'aha/not-here' }), integrationId: null },
      { agentId: 'a5', handle: 'idle', pendingAction: null, integrationId: null },
    ],
    members: [
      { memberId: 'm1', name: 'ui', pendingAction: pending({ operationId: 'op-5', worktreePath: 'C:\\repo-wt-sibling\\ui' }) },
    ],
  });
  const narrowed = outcome.pendingSnapshotForRepo(s, { worktreePaths: ['C:\\repo', 'C:\\repo-wt\\dev'], localBranches: ['main', 'aha/qa'] });
  assert.deepEqual(narrowed.agents.map((a) => a.agentId), ['a1', 'a3']);
  assert.deepEqual(narrowed.members, [], 'a sibling folder with a shared prefix is not inside the repo');
  assert.equal(narrowed.integration, s.integration);
  assert.deepEqual(outcome.pendingSnapshotForRepo(s, { worktreePaths: ['C:\\repo'], localBranches: null }).agents, []);
});

test('buildActivityItems dedupes a nested Swarm sharing the Workstream record and clears resolved rows', () => {
  const stuckSnap = snapshot({ integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'taken_over', pendingAction: pending() }) });
  const build = (gitDelivery) => activity.buildActivityItems({ sessions: [], timeline: () => null, terminals: [], workstreams: [], index: null, now: NOW, gitDelivery });
  const both = build([
    { scope: wsScope, snapshot: stuckSnap, repoRootPath: 'C:\\repo' },
    { scope: { kind: 'swarm', swarmId: 'sw1', title: 'Team', workstreamId: 'ws1' }, snapshot: stuckSnap, repoRootPath: 'C:\\repo' },
  ]);
  assert.equal(both.items.filter((i) => i.detail.kind === 'git-delivery').length, 1);
  const cleared = build([{ scope: wsScope, snapshot: snapshot(), repoRootPath: 'C:\\repo' }]);
  assert.equal(cleared.items.length, 0);
});

// ---- ASK approvals: Activity Center rows and display model ----

const approvalView = (extra = {}) => ({
  cause: 'hooks', hooks: [],
  id: 'gap_0123456789abcdef', tool: 'GitCommit', actorId: 'wsa_dev', actorLabel: 'dev', role: 'task-agent', plane: 'workstream', swarmId: null,
  worktreePath: 'C:\\repo-wt\\dev', branch: 'aha/dev', headOid: OID('a'), paths: ['src/a.ts', 'src/b.ts'], message: 'feat: a',
  sourceOid: null, remote: null, remoteUrl: null, targetRef: null, payloadHash: 'f'.repeat(64), requiredLevel: 'local-commit',
  driver: { cliId: 'codex', platform: 'win32', mode: 'autonomous' }, reason: 'isolation', requestedAt: iso(NOW - 30_000), ...extra,
});
const pushView = approvalView({
  id: 'gap_fedcba9876543210', tool: 'GitPush', headOid: null, paths: [], message: null, sourceOid: OID('b'), remote: 'origin',
  remoteUrl: 'https://example.com/r.git', targetRef: 'refs/heads/aha/dev', requiredLevel: 'push-branch', requestedAt: iso(NOW - 10_000),
});

test('ASK approvals become needs rows, deduped by approval id across a Workstream and its nested Swarm', () => {
  const build = (gitDelivery) => activity.buildActivityItems({ sessions: [], timeline: () => null, terminals: [], workstreams: [], index: null, now: NOW, gitDelivery });
  const snap = snapshot({ integration: null, approvals: [approvalView(), pushView], sessionTrusted: false, sessionTrustedAt: null });
  const both = build([
    { scope: wsScope, snapshot: snap, repoRootPath: 'C:\\repo' },
    { scope: { kind: 'swarm', swarmId: 'sw1', title: 'Team', workstreamId: 'ws1' }, snapshot: snap, repoRootPath: 'C:\\repo' },
  ]);
  const rows = both.items.filter((i) => i.detail.kind === 'git-approval');
  assert.equal(rows.length, 2, 'one row per approval id');
  const commit = rows.find((r) => r.detail.approval.tool === 'GitCommit');
  const push = rows.find((r) => r.detail.approval.tool === 'GitPush');
  assert.equal(commit.id, 'git-approval:gap_0123456789abcdef');
  assert.equal(commit.group, 'needs');
  assert.equal(commit.statusLabel, '等待 Git 审批');
  assert.equal(commit.title, '提交 aha/dev · 2 个文件');
  assert.equal(push.title, '推送 origin → aha/dev');
  assert.equal(commit.agentLabel, '@dev · GitCommit');
  assert.equal(commit.cwd, 'C:\\repo-wt\\dev');
  assert.equal(commit.branch, 'aha/dev');
  assert.equal(commit.at, NOW - 30_000);
  assert.deepEqual(commit.detail.scope, { kind: 'workstream', id: 'ws1' }, 'the first scope listing it answers');
  assert.equal(commit.target.kind, 'git-delivery');
  assert.equal(activity.isDecidable(commit), true, 'Y / N work on it');
  assert.equal(activity.isDismissible(commit), false, 'a waiting request never hides itself');
  assert.equal(activity.isHighRiskApproval(commit), false);
  assert.ok(activity.attentionKeys(both.items).has(activity.dismissKey(commit)), 'it notifies');
  assert.equal(activity.activityCounts(both.items).needs, 2);

  const ro = build([{ scope: wsScope, snapshot: { ...snap, readOnly: true }, repoRootPath: 'C:\\repo' }]);
  assert.equal(activity.isDecidable(ro.items.find((i) => i.detail.kind === 'git-approval')), false);
  const answered = build([{ scope: wsScope, snapshot: { ...snap, approvals: [] }, repoRootPath: 'C:\\repo' }]);
  assert.equal(answered.items.filter((i) => i.detail.kind === 'git-approval').length, 0);
  const viaSwarm = build([{ scope: { kind: 'swarm', swarmId: 'sw1', title: 'Team', workstreamId: 'ws1' }, snapshot: snap, repoRootPath: null }]);
  assert.deepEqual(viaSwarm.items[0].detail.scope, { kind: 'swarm', id: 'sw1' });
});

test('approval display model: exact facts, decision labels, outcome text', () => {
  assert.deepEqual(ui.GIT_APPROVAL_DECISION_LABELS, { 'allow-once': '允许本次', 'allow-session': '本次会话信任', deny: '拒绝' });
  assert.equal(ui.SESSION_TRUST_LABEL, '当前会话已信任受控 Git 推送');
  const commitFacts = Object.fromEntries(ui.gitApprovalFacts(approvalView()).map((f) => [f.label, f.value]));
  assert.equal(commitFacts['请求者'], '@dev');
  assert.equal(commitFacts.CLI, 'codex · win32 · autonomous');
  assert.equal(commitFacts['分支'], 'aha/dev');
  assert.equal(commitFacts.HEAD, OID('a').slice(0, 7));
  assert.equal(commitFacts['提交说明'], 'feat: a');
  assert.equal(commitFacts['指纹'], 'f'.repeat(12));
  const pushFacts = Object.fromEntries(ui.gitApprovalFacts({ ...pushView, plane: 'swarm', swarmId: 'sw1' }).map((f) => [f.label, f.value]));
  assert.equal(pushFacts['请求者'], '@dev（Swarm 成员）');
  assert.equal(pushFacts['远端'], 'origin（https://example.com/r.git）');
  assert.equal(pushFacts['目标'], 'aha/dev');
  assert.equal(pushFacts['提交'], OID('b').slice(0, 7));
  assert.equal(ui.gitApprovalOutcomeText({ approvalId: 'x', decision: 'deny', result: null }), '已拒绝，Agent 会收到通知');
  assert.equal(ui.gitApprovalOutcomeText({ approvalId: 'x', decision: 'allow-once', result: { ok: true, commitOid: OID('c') } }), `已执行 ${OID('c').slice(0, 7)}`);
  assert.equal(ui.gitApprovalOutcomeText({ approvalId: 'x', decision: 'allow-session', result: { ok: true, sourceOid: OID('d') } }), `已执行 ${OID('d').slice(0, 7)}，并记住了信任`);
  assert.equal(ui.gitApprovalOutcomeText({ approvalId: 'x', decision: 'allow-once', result: { ok: false, code: 'content_changed', error: '内容变了' } }), '未执行（content_changed）：内容变了');
});

// ---- Stage diff targets for branch outcomes ----

test('branch outcome diffs round-trip through stage tabs and stay distinct from working-tree diffs', () => {
  const range = { base: OID('a'), head: OID('b') };
  const preview = { rootPath: 'C:\\repo', target: { kind: 'diff', cwd: 'C:\\repo', path: 'src/a.ts', staged: false, group: 'changes', range } };
  const encoded = stage.encodeStagePreview(preview);
  assert.deepEqual(stage.decodeStagePreview(encoded), preview);
  const plain = { rootPath: 'C:\\repo', target: { kind: 'diff', cwd: 'C:\\repo', path: 'src/a.ts', staged: false, group: 'changes' } };
  assert.deepEqual(stage.decodeStagePreview(stage.encodeStagePreview(plain)), plain);
  assert.notEqual(stage.stagePreviewIdentity(preview), stage.stagePreviewIdentity(plain));
  assert.equal(stage.stagePreviewTitle(preview), 'a.ts · 分支成果');
  // A damaged range is dropped rather than trusted.
  const damaged = encoded.replace(OID('b'), 'HEAD');
  assert.equal(stage.decodeStagePreview(damaged).target.range, undefined);
});

// ---- Git delivery client: reads after person actions, pins ----

test('client: a read started before a person action never overwrites the fresh read', async () => {
  const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
  const reads = [];
  const previousWindow = globalThis.window;
  globalThis.window = {
    vibeMeet: {
      workstream: {
        gitDeliverySnapshot: () => { const d = deferred(); reads.push(d); return d.promise; },
        resumeIntegration: async () => ({ ok: true, integration: record() }),
      },
    },
  };
  try {
    const { gitDeliveryClient: client } = await import(`${emit('git-delivery-client')}?t=${Date.now()}`);
    const scope = { kind: 'workstream', id: 'ws1' };
    const poll = client.refresh(scope);
    assert.equal(client.refresh(scope), poll, 'two reads with no action in between join');
    assert.equal(reads.length, 1);

    const acting = client.resume(scope);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(reads.length, 2, 'the action starts a second read instead of joining the stale one');

    const fresh = snapshot({ integration: record({ paused: false }) });
    const stale = snapshot({ integration: record({ paused: true, takenOverByPerson: true, pauseReason: 'taken_over' }) });
    reads[1].resolve({ ok: true, git: fresh });
    const res = await acting;
    assert.equal(res.ok, true);
    reads[0].resolve({ ok: true, git: stale });
    await poll;
    assert.equal(client.entry(scope).snapshot, fresh, 'the stale read is dropped');

    // Stale read resolving first is overwritten by the fresh one.
    const p2 = client.refresh(scope);
    const a2 = client.resume(scope);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(reads.length, 4);
    reads[2].resolve({ ok: true, git: stale });
    await p2;
    reads[3].resolve({ ok: true, git: fresh });
    await a2;
    assert.equal(client.entry(scope).snapshot, fresh);

    // retain drops unlisted scopes unless something on screen pins them.
    const release = client.pin(scope);
    client.retain(new Set());
    assert.ok(client.entry(scope), 'a pinned scope survives retain');
    release();
    release();
    client.retain(new Set(['ws:ws1']));
    assert.ok(client.entry(scope), 'a listed scope survives');
    client.retain(new Set());
    assert.equal(client.entry(scope), null);
  } finally {
    globalThis.window = previousWindow;
  }
});
// ---- git:compare / git:range-diff helpers on a real repository ----

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('compareBranches and branchOutcomeDiff read a branch outcome against its merge base', async () => {
  const { compareBranches, branchOutcomeDiff } = await import(pathToFileURL(join(process.cwd(), 'dist-electron', 'git', 'git-compare.js')).href);
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'checkout', '-q', '-b', 'aha/dev');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(repo, 'b.txt'), 'new\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'dev work');
  git(repo, 'checkout', '-q', 'main');
  writeFileSync(join(repo, 'c.txt'), 'main only\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'main moves');

  const cmp = await compareBranches({ cwd: repo, sourceRef: 'aha/dev', targetRef: 'main' });
  assert.equal(cmp.ok, true);
  assert.equal(cmp.uniqueCommits.length, 1);
  assert.equal(cmp.uniqueCommits[0].subject, 'dev work');
  assert.deepEqual(cmp.outcomeFiles.map((f) => `${f.status} ${f.path}`).sort(), ['A b.txt', 'M a.txt']);
  assert.equal(cmp.outcomeFiles.some((f) => f.path === 'c.txt'), false, 'target-only changes are not the branch outcome');

  const diff = await branchOutcomeDiff({ cwd: repo, base: cmp.mergeBase, head: cmp.sourceOid, path: 'a.txt' });
  assert.equal(diff.ok, true);
  assert.match(diff.diff, /\+two/);
  // A repository-configured textconv driver is a command; the outcome diff must not run it.
  writeFileSync(join(repo, '.git', 'info', 'attributes'), 'a.txt diff=conv\n');
  git(repo, 'config', 'diff.conv.textconv', 'sed s/^/TEXTCONV:/');
  assert.match(git(repo, 'diff', cmp.mergeBase, cmp.sourceOid, '--', 'a.txt'), /TEXTCONV/, 'the driver is active for plain git diff');
  const raw = await branchOutcomeDiff({ cwd: repo, base: cmp.mergeBase, head: cmp.sourceOid, path: 'a.txt' });
  assert.equal(raw.ok, true);
  assert.doesNotMatch(raw.diff, /TEXTCONV/);
  assert.match(raw.diff, /\+two/);
  const refused = await branchOutcomeDiff({ cwd: repo, base: 'main', head: cmp.sourceOid, path: 'a.txt' });
  assert.equal(refused.ok, false, 'symbolic refs are refused: the range must be pinned');
  const escape = await branchOutcomeDiff({ cwd: repo, base: cmp.mergeBase, head: cmp.sourceOid, path: '../x' });
  assert.equal(escape.ok, false);
  const missing = await compareBranches({ cwd: repo, sourceRef: 'aha/none', targetRef: 'main' });
  assert.equal(missing.ok, false);
});
