// PR U2: board merge guidance follows the effective review policy and review round, refusals are
// explained in full Chinese, and single-Worker merges are kept apart from publishing to main.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

import { buildRunOverview } from '../dist-electron/orchestration/run-overview.js';

const dir = mkdtempSync(join(tmpdir(), 'aha-merge-guidance-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, output, 'utf8');
  return pathToFileURL(file).href;
}
const guidance = await import(emit('orchestration-merge-guidance'));
const { deriveMemberMergeGuidance, deriveRunPublishGuidance, explainOrchestrationBlock, resolveEffectiveReviewPolicy } = guidance;

const member = (extra = {}) => deriveMemberMergeGuidance({
  policySetting: 'auto', verificationConfigured: false, reviewStatus: 'none', reviewRound: 0, reviewTier: 'L1',
  integrationStatus: 'none', runIntegrationBranch: null, runId: 'run_1', ...extra,
});

test('the effective policy resolves auto from the repository verification config, like the host', () => {
  assert.equal(resolveEffectiveReviewPolicy('auto', true), 'coordinator');
  assert.equal(resolveEffectiveReviewPolicy('auto', false), 'strict');
  assert.equal(resolveEffectiveReviewPolicy('strict', true), 'strict');
  assert.equal(resolveEffectiveReviewPolicy('coordinator', false), 'coordinator');
});

test('an unreviewed L1/L2 change under strict policy says "需先评审" and leads to the heterogeneous review', () => {
  for (const extra of [{ policySetting: 'auto', verificationConfigured: false }, { policySetting: 'strict', verificationConfigured: true }]) {
    const g = member(extra);
    assert.equal(g.kind, 'review-first');
    assert.equal(g.primary, 'review', 'never routes the person to a merge the host must refuse');
    assert.equal(g.primaryLabel, '需先评审');
    assert.equal(g.needsSkipReason, false);
    assert.equal(g.allowForce, true, 'a person may still override, with an audit record');
    assert.match(g.hint, /强制评审/);
  }
  assert.match(member({ policySetting: 'auto', verificationConfigured: false }).hint, /自动：该仓库未配置必需验证命令/);
  assert.match(member({ reviewTier: null }).hint, /尚未取得风险分级/);
});

test('coordinator policy (pinned, or auto with verification) offers a reasoned skip backed by host verification', () => {
  for (const extra of [{ policySetting: 'auto', verificationConfigured: true }, { policySetting: 'coordinator', verificationConfigured: false }]) {
    const g = member(extra);
    assert.equal(g.kind, 'skip-with-reason');
    assert.equal(g.primary, 'integrate');
    assert.equal(g.needsSkipReason, true);
    assert.match(g.hint, /红线 15/);
  }
});

test('a review already started this wave stays binding under every policy', () => {
  for (const policySetting of ['auto', 'strict', 'coordinator']) {
    const g = member({ policySetting, verificationConfigured: true, reviewRound: 1 });
    assert.equal(g.kind, 'review-first', policySetting);
    assert.equal(g.primaryLabel, '需先评审');
    assert.equal(g.needsSkipReason, false);
    assert.match(g.hint, /第 1 轮.*具约束力/);
  }
  assert.match(member({ reviewRound: 2, baseSynced: true }).hint, /已同步最新基线/);
});

test('L0, passed, pending, rejected, conflict and merged states map to the action the host accepts', () => {
  assert.equal(member({ reviewTier: 'L0' }).kind, 'integrate');
  assert.match(member({ reviewTier: 'L0', verificationRequired: true, verificationStatus: 'failed' }).hint, /宿主验证未通过/);
  assert.match(member({ reviewTier: 'L0', verificationRequired: true, verificationStatus: 'stale' }).hint, /旧的宿主验证已失效/);
  assert.equal(member({ reviewStatus: 'passed', reviewRound: 1 }).primaryLabel, '合入集成分支');
  assert.equal(member({ reviewStatus: 'pending', reviewRound: 1 }).primary, 'none');
  const rejected = member({ reviewStatus: 'rejected', reviewRound: 1 });
  assert.deepEqual([rejected.kind, rejected.primary, rejected.allowForce], ['rework', 'review', true]);
  const conflict = member({ integrationStatus: 'conflict', reviewStatus: 'passed' });
  assert.equal(conflict.kind, 'sync-base');
  assert.match(conflict.hint, /sync_base/);
  assert.match(conflict.hint, /工作区保持原样/);
  const merged = member({ integrationStatus: 'merged', integratedTargetBranch: 'aha/run/run_1' });
  assert.equal(merged.primaryLabel, '已合入 aha/run/run_1');
  assert.match(merged.hint, /隔离集成分支.*合并到主分支/);
  assert.equal(member({ integrationStatus: 'merged', integratedTargetBranch: 'main' }).hint, '已直接合入 main。');
});

test('single-Worker merges always target the isolated Run branch', () => {
  assert.equal(member().targetLabel, '集成分支 aha/run/run_1');
  assert.equal(member({ runIntegrationBranch: 'aha/run/run_1' }).targetLabel, '集成分支 aha/run/run_1');
});

test('the Run-level summary separates publishing to main from single-Worker merges', () => {
  const none = deriveRunPublishGuidance({ integrationStatus: null, integrationBranch: null, targetBranch: 'main', runReviewStatus: null, runVerificationStatus: null, verificationRequired: false, autoPublish: false });
  assert.equal(none.canPublish, false);
  assert.match(none.hint, /aha\/run\/<runId>/);
  const live = { integrationStatus: 'active', integrationBranch: 'aha/run/run_1', targetBranch: 'main', runReviewStatus: 'none', runVerificationStatus: 'none', verificationRequired: true, autoPublish: false };
  const off = deriveRunPublishGuidance(live);
  assert.equal(off.label, '合并到主分支 main');
  assert.match(off.hint, /aha\/run\/run_1 → main/);
  assert.match(off.hint, /Run 验证：未运行（必需）/);
  assert.match(off.hint, /本地自动发布：未开启/);
  assert.equal(off.tone, 'warn');
  const on = deriveRunPublishGuidance({ ...live, runVerificationStatus: 'passed', runReviewStatus: 'passed', autoPublish: true });
  assert.match(on.hint, /本地自动发布：已开启.*不推送远端/);
  assert.equal(on.tone, 'accent');
  assert.equal(deriveRunPublishGuidance({ ...live, runReviewStatus: 'pending' }).canPublish, false);
  assert.match(deriveRunPublishGuidance({ ...live, integrationStatus: 'finalized', finalizedCommit: 'abcdef1234' }).label, /已发布到 main/);
});

test('merge and Run-finish refusals are explained in complete Chinese', () => {
  const cases = [
    ['Integration blocked: adversarial review for ctx_1 is still pending. Wait for all reviewers in batch b1 to report PASS.', '评审进行中'],
    ['Integration blocked: adversarial review for ctx_1 is rejected. Fix blocking findings and pass a new review round before integrating.', '评审已打回'],
    ['Integration blocked: adversarial review was already started on ctx_1 (round 2) and remains binding. Pass a new review round before squash integration.', '已发起的评审具约束力'],
    ['Integration blocked: L2 change (3 files / ~80 changed lines) requires a passing adversarial review before squash integration.', '缺少评审'],
    ['未评审的 L1/L2 合入需要 skipReviewReason 和上次查看的 expectedSnapshotOid。', '缺少跳审理由'],
    ['Worker snapshot changed since inspection. Inspect it again.', '快照已变化'],
    ['快照或评审状态已变化，请重新检查。', '快照已变化'],
    ['Target workspace has 2 uncommitted file(s); clean or commit target workspace before integrating.', '目标分支有未提交改动'],
    ['Target repository branch changed (expected refs/heads/main, actual refs/heads/dev).', '目标分支已移动或切换'],
    ['Merge conflicts detected in 1 file(s): src/a.ts', '合入冲突'],
    ['Integration blocked: incoming changes would overwrite 1 ignored local file(s) in target workspace: .env', '会覆盖被忽略的本地文件'],
    ['Orchestration state is read-only.', '只读降级'],
    ['Finalization blocked: Run-level adversarial review for run_1 is still pending (batch b).', '整体验收进行中'],
    ['Run run_1 still has 2 active dispatch(es) (a, b).', '仍有 Worker 在执行'],
  ];
  for (const [error, title] of cases) {
    const explained = explainOrchestrationBlock(error);
    assert.equal(explained.title, title, error);
    assert.match(explained.detail, /[\u4e00-\u9fff]/, `Chinese detail for: ${error}`);
  }
  assert.match(explainOrchestrationBlock('Merge conflicts detected in 1 file(s): src/a.ts').detail, /src\/a\.ts.*sync_base/);
  const verification = '合入被拦截：宿主验证 ver_1 未通过（快照 abc）：\n- npm test exit 1\n修复后重新 report_done，或用 verify_worker 重跑。';
  assert.deepEqual(explainOrchestrationBlock(verification, { reason: 'verification_required' }), { title: '宿主验证门禁', detail: verification });
  const long = `Unexpected failure ${'x'.repeat(600)}`;
  assert.equal(explainOrchestrationBlock(long).detail, long, 'unknown refusals are kept in full, never truncated');
});

test('host verification from before a sync_base shows as stale on the delivery thread', () => {
  const at = (s) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();
  const dispatch = {
    id: 'ctx_1', taskId: 'task_1', runId: 'run_1', assigneeHandle: 'grok-worker-1', assigneePaneId: null, status: 'completed', stage: 'done',
    reviewStatus: 'none', reviewRound: 1, integrationStatus: 'none', createdAt: at(0), updatedAt: at(5),
    baseSync: { status: 'synced', at: at(5), targetRef: 'aha/run/run_1', targetCommit: 'a'.repeat(40), previousBaseCommit: null, snapshotOid: 'b'.repeat(40), previousSnapshotOid: 'c'.repeat(40), conflictFiles: [], hostId: 'local', actor: 'coordinator' },
  };
  const record = (createdAt, snapshotOid = 'c'.repeat(40), status = 'passed') => ({
    id: `ver_${createdAt}_${status}`, runId: 'run_1', dispatchId: 'ctx_1', scope: 'worker', snapshotOid, configHash: 'h', policy: 'required',
    status, results: [], trigger: 'auto', repoRootPath: '/repo', worktreeName: null, createdAt, startedAt: createdAt, endedAt: createdAt, announcedAt: null, hostId: 'local', actor: 'orchestrator',
  });
  const build = (records, d = dispatch) => buildRunOverview({
    runId: 'run_1',
    snapshot: {
      runs: [{ id: 'run_1', objective: 'o', status: 'active', createdAt: at(0), updatedAt: at(0) }],
      tasks: [{ id: 'task_1', runId: 'run_1', spec: 'x', taskTitle: 'Task', status: 'completed', updatedAt: at(5) }],
      dispatches: [d], questions: [], gates: [],
    },
    posts: [], handoffs: [], facts: [], verifications: records, currentConfigHash: () => 'h',
    roleOf: () => 'builder', isPaneAlive: () => false, now: at(9),
  });
  assert.equal(build([record(at(3))]).threads[0].verification.status, 'stale');
  assert.equal(build([record(at(7))]).threads[0].verification.status, 'passed', 'a verification after the sync counts');
  assert.equal(build([record(at(3))], { ...dispatch, baseSync: undefined }).threads[0].verification.status, 'passed');
  assert.equal(build([record(at(5))]).threads[0].verification.status, 'stale', 'same timestamp as the sync still counts as before it');
  assert.equal(build([record(at(5), 'b'.repeat(40))]).threads[0].verification.status, 'passed', 'a check of the synced snapshot counts');
  assert.equal(build([record(at(4), 'c'.repeat(40), 'queued')]).threads[0].verification.status, 'stale', 'a queued check of a replaced snapshot is stale');
});
