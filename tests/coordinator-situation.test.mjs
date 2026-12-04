import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COORDINATOR_SITUATION_MAX_CHARS,
  formatCoordinatorSituation,
  nextCoordinatorAction,
} from '../dist-electron/orchestration/coordinator-situation.js';
import { buildDispatchPreambleWithBrief } from '../dist-electron/orchestration/worker-dispatch-preamble.js';

const worker = (extra = {}) => ({
  role: 'api', cliId: 'codex', model: null, effort: null, stage: 'done', isReview: false, ownsWorktree: true, nativeQuestions: 0,
  reviewStatus: 'none', reviewRound: 0, integrationStatus: 'none', integratedTargetBranch: 'aha/run/run_1',
  reviewTier: 'L1', changedFileCount: 3, reworkRounds: 0, lastOutcome: 'completed',
  openApprovals: 0, openQuestions: 0, limited: null, uncertainties: [], ...extra,
});
const strict = { publicationTarget: 'main', reviewPolicy: 'strict', maxReviewRounds: 2 };

test('the next step matches what the host would accept for each Worker state', () => {
  assert.match(nextCoordinatorAction(worker(), strict), /needs review first: delegate_task\(reviewOf="@api"\)/);
  assert.match(nextCoordinatorAction(worker(), { ...strict, reviewPolicy: 'coordinator' }), /skipReviewReason \+ expectedSnapshotOid/);
  assert.match(nextCoordinatorAction(worker({ reviewTier: 'L0' }), strict), /^integrate_worker\(role="@api"\) \(L0/);
  assert.equal(nextCoordinatorAction(worker({ reviewStatus: 'passed' }), strict), 'integrate_worker(role="@api")');
  assert.equal(nextCoordinatorAction(worker({ reviewStatus: 'pending' }), strict), 'wait for the review');
  assert.match(nextCoordinatorAction(worker({ reviewStatus: 'rejected', reviewRound: 1 }), strict), /^rework the findings/);
  assert.match(nextCoordinatorAction(worker({ reviewStatus: 'rejected', reviewRound: 2 }), strict), /ask the person/);
  assert.match(nextCoordinatorAction(worker({ stage: 'needs_reconciliation' }), strict), /never resend/);
  assert.match(nextCoordinatorAction(worker({ stage: 'working', openQuestions: 1 }), strict), /questionId/);
  assert.match(nextCoordinatorAction(worker({ stage: 'working', limited: 'usageLimited' }), strict), /action="handoff".*stopIfActive=true/);
  assert.match(nextCoordinatorAction(worker({ lastOutcome: 'blocked' }), strict), /action="handoff"/);
  assert.match(nextCoordinatorAction(worker({ changedFileCount: 0 }), strict), /action="release"/);
});

test('a Worker in merge conflict is pointed at sync_base first (PR 7C)', () => {
  const conflicted = worker({ integrationStatus: 'conflict', reviewStatus: 'passed', reviewRound: 1 });
  for (const policy of [strict, { ...strict, reviewPolicy: 'coordinator' }]) {
    const next = nextCoordinatorAction(conflicted, policy);
    assert.match(next, /^merge conflict with the base: manage_worker\(role="@api", action="sync_base"\)/);
    assert.match(next, /rework=true/);
  }
  const text = formatCoordinatorSituation({ headSeq: 1, ...strict, integrationBranch: 'aha/run/run_1', pendingProposals: 0, events: [], workers: [conflicted] });
  assert.match(text, /@api\(codex\).*action="sync_base"/);
  assert.ok(text.length <= COORDINATOR_SITUATION_MAX_CHARS);
});

test('pending turns and native questions need confirmation, while settled scouts only deliver a report', () => {
  assert.match(nextCoordinatorAction(worker({ stage: 'awaiting_review' }), strict), /report_done is still pending/);
  assert.match(nextCoordinatorAction(worker({ nativeQuestions: 1 }), strict), /CLI question/);
  const scout = worker({ ownsWorktree: false, changedFileCount: null });
  assert.match(nextCoordinatorAction(scout, strict), /read the report.*release/);
  const input = { ...strict, publicationTarget: 'release', integrationBranch: 'aha/run/run_1', events: [], headSeq: 1,
    pendingProposals: 0, workers: [scout, worker({ role: 'writer', integrationStatus: 'merged' })] };
  assert.match(formatCoordinatorSituation(input), /finalize_run_integration into release/);
  assert.doesNotMatch(formatCoordinatorSituation({ ...input, publicationTarget: null }), /finalize_run_integration/);
  assert.doesNotMatch(formatCoordinatorSituation({ ...input, workers: [scout] }), /finalize_run_integration/);
});

test('the situation lists open Workers, collapses integrated ones and points to the main-publication gate', () => {
  const text = formatCoordinatorSituation({
    headSeq: 9, ...strict, integrationBranch: 'aha/run/run_1', pendingProposals: 0,
    events: [{ seq: 9, from: 'api', kind: 'report', text: 'worker_done task_1 (completed)\nmore' }],
    workers: [
      worker({ reworkRounds: 2, model: 'gpt-5.5', effort: 'high', uncertainties: ['retry path untested'] }),
      worker({ role: 'ui', cliId: 'claude', integrationStatus: 'merged' }),
      worker({ role: 'rev', isReview: true, stage: 'done' }),
    ],
  });
  assert.match(text, /^\[Run situation · board head #9 · review policy strict\]/);
  assert.match(text, /New: #9 @api report: worker_done task_1 \(completed\) more/);
  assert.match(text, /- @api\(codex\/gpt-5\.5\/high\) settled · L1 · review none R0\/2 · rework 2 → needs review first/);
  assert.match(text, /  unsure: retry path untested/);
  assert.match(text, /Integrated into aha\/run\/run_1: @ui/);
  assert.doesNotMatch(text, /@rev/, 'finished one-shot reviewers drop out');
  assert.doesNotMatch(text, /finalize_run_integration/, 'not every Worker is integrated yet');

  const done = formatCoordinatorSituation({
    headSeq: 12, ...strict, integrationBranch: 'aha/run/run_1', pendingProposals: 0, events: [],
    workers: [worker({ integrationStatus: 'merged' }), worker({ role: 'ui', integrationStatus: 'merged' })],
  });
  assert.match(done, /All implementation Workers are on aha\/run\/run_1: inspect_run_diff, give the four-section brief, then ask the person to confirm finalize_run_integration into main/);
  assert.doesNotMatch(done, /Workers:/);

  const long = formatCoordinatorSituation({
    headSeq: 1, ...strict, integrationBranch: null, pendingProposals: 0, events: [],
    workers: Array.from({ length: 40 }, (_, i) => worker({ role: `w${i}`, uncertainties: ['x'.repeat(400)] })),
  });
  assert.ok(long.length <= COORDINATOR_SITUATION_MAX_CHARS);
});

test('the Worker preamble scopes sibling territory constraints to parallel writable siblings and uses non-micromanaging rules', () => {
  const base = {
    taskId: 'task_1', dispatchId: 'ctx_1', runId: 'run_1', taskSpec: 'Build the endpoint',
    coordinatorHandle: 'run:run_1', workerHandle: 'w1', mcpEnabled: true, role: 'api',
    sharedContext: {
      activePeers: [
        { role: 'ui', taskTitle: 'Login form', files: ['src/Login.tsx', 'src/login.css'] },
        { role: 'docs', taskTitle: 'Write docs' },
      ],
      latestBoardSeq: 3,
    },
  };
  const { preamble } = buildDispatchPreambleWithBrief(base);
  assert.match(preamble, /Territory Map \(sibling Workers own these files; do not edit them/);
  assert.match(preamble, /  - @ui \(Login form\): src\/Login\.tsx, src\/login\.css/);
  assert.match(preamble, /Active Peers: @docs \(Write docs\)/);
  for (const rule of [
    'Verify key task assumptions against the codebase',
    'share a brief plan via `post_message`',
    'Parallel writable siblings are active',
    'post the contract change on the board first',
    'stuck looping on the same blocker',
    'outcome "blocked"',
    '`uncertainties`',
  ]) assert.ok(preamble.includes(rule), rule);
  assert.doesNotMatch(preamble, /spend ~30 seconds|3-line plan|same error survives 2 attempts/);

  // Solo writable Worker (no parallel writable siblings) gets no sibling file-territory wall.
  const solo = buildDispatchPreambleWithBrief({ ...base, sharedContext: null }).preamble;
  assert.doesNotMatch(solo, /Territory Map|Parallel writable siblings|assigned file boundary/);
  assert.match(solo, /Verify key task assumptions/);
  assert.match(solo, /share a brief plan via `post_message`/);
  assert.match(solo, /`uncertainties`/);

  // Read-only siblings (writable: false) never populate Territory Map or trigger the sibling edit boundary rule.
  const onlyReadOnlyPeers = buildDispatchPreambleWithBrief({
    ...base,
    sharedContext: {
      activePeers: [{ role: 'scout', taskTitle: 'Trace auth', files: ['src/auth.ts'], writable: false }],
      latestBoardSeq: 4,
    },
  }).preamble;
  assert.match(onlyReadOnlyPeers, /Active Peers: @scout \(Trace auth\)/);
  assert.doesNotMatch(onlyReadOnlyPeers, /Territory Map|Parallel writable siblings|assigned file boundary/);

  // Read-only research Workers skip edit-only rules and Territory Map edit locks even when writable siblings exist.
  const readOnlyWorker = buildDispatchPreambleWithBrief({
    ...base,
    readOnly: true,
    readOnlyIntent: true,
    sharedContext: {
      activePeers: [{ role: 'ui', taskTitle: 'Login form', files: ['src/Login.tsx'] }],
      latestBoardSeq: 4,
    },
  }).preamble;
  assert.match(readOnlyWorker, /Active Peers: @ui \(Login form\)/);
  assert.match(readOnlyWorker, /Read-only sandbox: inspect and report findings only; do not modify workspace files\./);
  assert.doesNotMatch(readOnlyWorker, /Territory Map|do not edit them|share a brief plan|Parallel writable siblings|assigned file boundary/);
  assert.match(readOnlyWorker, /Verify key task assumptions/);
  assert.match(readOnlyWorker, /`uncertainties`/);

  // Unsandboxed plain-terminal read-only task explicitly tells the Worker not to edit files and skips edit-planning rules.
  const unsandboxedReadOnly = buildDispatchPreambleWithBrief({
    ...base,
    readOnly: false,
    readOnlyIntent: true,
    sharedContext: {
      activePeers: [{ role: 'ui', taskTitle: 'Login form', files: ['src/Login.tsx'] }],
      latestBoardSeq: 4,
    },
  }).preamble;
  assert.match(unsandboxedReadOnly, /Read-only task \(no sandbox enforcement on this terminal\): inspect and report findings only; do not modify workspace files\./);
  assert.doesNotMatch(unsandboxedReadOnly, /share a brief plan|Parallel writable siblings|assigned file boundary/);

  // A sibling lowered to read-only while holding unmerged edits STILL populates Territory Map and triggers parallel-sibling boundaries.
  const downgradedSibling = buildDispatchPreambleWithBrief({
    ...base,
    sharedContext: {
      activePeers: [{ role: 'api', taskTitle: 'API refactor', files: ['src/api.ts'], writable: false, holdsUnmergedChanges: true }],
      latestBoardSeq: 4,
    },
  }).preamble;
  assert.match(downgradedSibling, /Territory Map[\s\S]*@api \(API refactor\): src\/api\.ts/);
  assert.match(downgradedSibling, /Parallel writable siblings are active/);

  const many = Array.from({ length: 7 }, (_, i) => ({ role: 'owner' + i, taskTitle: 'Task', files: ['src/' + i + '.ts'] }));
  const withOwners = activePeers => buildDispatchPreambleWithBrief({ ...base, headless: true, sharedContext: { activePeers } }).preamble;
  assert.match(withOwners(many), /@owner6 .*src\/6\.ts/);
  assert.match(withOwners(many.map(peer => ({ ...peer, files: ['long-path/'.repeat(45)] }))), /Ask the coordinator for the full file assignments/);
  const review = buildDispatchPreambleWithBrief({
    ...base,
    reviewer: true,
    sharedContext: {
      activePeers: [{ role: 'builder', taskTitle: 'Implement API', files: ['src/api.ts'] }],
      latestBoardSeq: 5,
    },
  }).preamble;
  assert.match(review, /Active Peers: @builder \(Implement API\)/);
  assert.doesNotMatch(review, /Territory Map|do not edit them|share a brief plan|assigned file boundary|uncertainties|outcome "blocked"/);
});
