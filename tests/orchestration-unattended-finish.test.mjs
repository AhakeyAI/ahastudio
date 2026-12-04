// U6 unattended finish: review policy resolution, handoff timeline digest, auto-publish brief and
// the settings boundary (auto-publish is writable only through the settings IPC patch).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { buildOrchestrationSettingsUpdate } from '../dist-electron/ipc/settings.js';
import { normalizeOrchestrationSettings, DEFAULT_ORCHESTRATION_SETTINGS } from '../dist-electron/store.js';
import { migrateSettings } from '../dist-electron/settings-migration.js';
import { normalizeReviewPolicySetting, resolveReviewPolicy, describeReviewPolicy } from '../dist-electron/orchestration/review-policy.js';
import { curateHandoffTimeline } from '../dist-electron/orchestration/handoff-timeline-digest.js';
import { formatAutoPublishBrief } from '../dist-electron/orchestration/auto-publish-brief.js';
import {
  MAX_ADVERSARIAL_REVIEW_ROUNDS, atReviewRoundLimit, reviewRoundLimitFor, salvageHandoffUsed,
} from '../dist-electron/orchestration/adversarial-review.js';
import { MCP_TOOL_NAMES, MCP_TOOL_PERMISSIONS } from '../dist-electron/orchestration/mcp-tool-permissions.js';
import { formatCoordinatorSituation, nextCoordinatorAction } from '../dist-electron/orchestration/coordinator-situation.js';

test('review policy: auto is the default, a legacy strict reads as auto, a pinned strict stays strict', () => {
  assert.equal(DEFAULT_ORCHESTRATION_SETTINGS.reviewPolicy, 'auto');
  assert.equal(normalizeOrchestrationSettings().reviewPolicy, 'auto');
  assert.equal(normalizeOrchestrationSettings({ reviewPolicy: 'strict' }).reviewPolicy, 'auto', 'old default reads as auto');
  assert.equal(normalizeOrchestrationSettings({ reviewPolicy: 'coordinator' }).reviewPolicy, 'coordinator');
  assert.deepEqual(
    [normalizeOrchestrationSettings({ reviewPolicy: 'strict', reviewPolicyPinned: true }).reviewPolicy,
      normalizeOrchestrationSettings({ reviewPolicy: 'strict', reviewPolicyPinned: true }).reviewPolicyPinned],
    ['strict', true],
  );
  assert.equal(normalizeReviewPolicySetting('auto'), 'auto');
  assert.equal(normalizeReviewPolicySetting('bogus'), 'auto');

  const pinned = buildOrchestrationSettingsUpdate({ reviewPolicy: 'strict' });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.settings.reviewPolicy, 'strict');
  assert.equal(pinned.settings.reviewPolicyPinned, true);
  // A pinned strict survives a reload and the settings migration unchanged.
  assert.equal(normalizeOrchestrationSettings(JSON.parse(JSON.stringify(pinned.settings))).reviewPolicy, 'strict');
  const migrated = migrateSettings({ schemaVersion: 2, orchestration: pinned.settings });
  assert.equal(normalizeOrchestrationSettings(migrated.settings.orchestration).reviewPolicy, 'strict');
  const back = buildOrchestrationSettingsUpdate({ reviewPolicy: 'auto' }, pinned.settings);
  assert.equal(back.settings.reviewPolicy, 'auto');
  assert.equal(back.settings.reviewPolicyPinned, undefined);
  assert.equal(buildOrchestrationSettingsUpdate({ reviewPolicy: 'coordinator' }, pinned.settings).settings.reviewPolicyPinned, undefined);

  // Resolution: auto follows the repository's verification config; a pin always wins.
  assert.equal(resolveReviewPolicy('auto', true), 'coordinator');
  assert.equal(resolveReviewPolicy('auto', false), 'strict');
  assert.equal(resolveReviewPolicy('strict', true), 'strict');
  assert.equal(resolveReviewPolicy('coordinator', false), 'coordinator');
  assert.equal(resolveReviewPolicy(undefined, false), 'strict');
  assert.equal(describeReviewPolicy('auto', 'coordinator'), 'coordinator (auto)');
  assert.equal(describeReviewPolicy('strict', 'strict'), 'strict');
});

test('auto-publish is off by default and writable only through the settings IPC patch', () => {
  assert.equal(normalizeOrchestrationSettings().autoPublish, undefined);
  assert.equal(normalizeOrchestrationSettings({ autoPublish: 'yes' }).autoPublish, undefined);
  const on = buildOrchestrationSettingsUpdate({ autoPublish: true });
  assert.equal(on.ok, true);
  assert.equal(on.settings.autoPublish, true);
  assert.equal(buildOrchestrationSettingsUpdate({ autoPublish: 'true' }).ok, false);
  assert.equal(buildOrchestrationSettingsUpdate({ autoPublish: false }, on.settings).settings.autoPublish, undefined);
  for (const file of ['electron/orchestration/orchestration-http-router.ts', 'electron/orchestration/aha-mcp-server.cjs',
    'electron/orchestration/aha-orchestration-cli.cjs', 'electron/orchestration/mcp-tool-permissions.ts']) {
    assert.doesNotMatch(readFileSync(resolve(file), 'utf8'), /autoPublish|auto-publish|auto_publish/i, file);
  }
  for (const name of MCP_TOOL_NAMES) assert.doesNotMatch(name, /publish|setting|policy/);
});

test('reconcile_worker is a gated Coordinator management tool declared in the permission table', () => {
  const entry = MCP_TOOL_PERMISSIONS.reconcile_worker;
  assert.ok(entry, 'declared');
  assert.deepEqual([...entry.roles], ['coordinator']);
  assert.equal(entry.group, 'management');
  assert.deepEqual([...entry.actions], ['worker-reconcile']);
  assert.equal(entry.permission, 'gated', 'gated like manage_worker');
});

test('salvage handoff limits: one extra round after the regular two, then the lineage is exhausted', () => {
  assert.equal(MAX_ADVERSARIAL_REVIEW_ROUNDS, 2);
  assert.equal(reviewRoundLimitFor({}), 2);
  assert.equal(reviewRoundLimitFor({ reviewRoundLimit: 3 }), 3);
  assert.equal(reviewRoundLimitFor({ reviewRoundLimit: 99 }), 3, 'a stored limit never buys more than one salvage round');
  assert.equal(salvageHandoffUsed({}), false);
  assert.equal(salvageHandoffUsed({ reviewRoundLimit: 3 }), true);
  assert.equal(atReviewRoundLimit({ reviewStatus: 'escalated' }), true);
  assert.equal(atReviewRoundLimit({ reviewStatus: 'rejected', reviewRound: 1 }), false);
  assert.equal(atReviewRoundLimit({ reviewStatus: 'rejected', reviewRound: 2 }), true);
  assert.equal(atReviewRoundLimit({ reviewStatus: 'rejected', reviewRound: 2, reviewRoundLimit: 3 }), false);
  assert.equal(atReviewRoundLimit({ reviewStatus: 'passed', reviewRound: 2 }), false);
});

const SECRET = 'sk-live-' + 'a'.repeat(32);
const redact = (text) => text.split(SECRET).join('<redacted>');
const item = (kind, extra) => ({ id: `${kind}-${Math.random()}`, kind, status: 'completed', startedAt: 0, completedAt: 1, ...extra });

test('handoff timeline digest keeps changed files, failures and redacted error tails within budget', () => {
  const cwd = 'C:\\work\\tree';
  const turns = [
    {
      key: 'k0', dispatchId: 'other', turnId: null, generation: 0, prompt: '', startedAt: 0, completedAt: 1, status: 'completed',
      stopReason: null, usage: null, error: null,
      items: [item('command', { status: 'failed', command: 'echo foreign', output: 'not ours', exitCode: 1, cwd: null, outputTruncated: false, durationMs: 1 })],
    },
    {
      key: 'k1', dispatchId: 'd1', turnId: null, generation: 0, prompt: 'secret prompt text', startedAt: 0, completedAt: 1,
      status: 'failed', stopReason: null, usage: null, error: `provider crashed with ${SECRET}`,
      items: [
        item('file_change', { files: [{ path: 'C:\\work\\tree\\src\\a.ts', change: 'update', movePath: null, diff: 'BIG DIFF' }] }),
        item('command', { command: 'npm test', output: 'ok', exitCode: 0, cwd: null, outputTruncated: false, durationMs: 1 }),
        item('command', {
          status: 'failed', command: `npm run build --token=${SECRET} ${'x'.repeat(400)}`,
          output: `${'noise\n'.repeat(500)}error TS2322: final failure ${SECRET}`, exitCode: 2, cwd: null, outputTruncated: false, durationMs: 1,
        }),
        item('tool_call', {
          status: 'failed', toolType: 'mcp', server: 'github', tool: 'create_pr', args: `{"body":"${'A'.repeat(5000)}"}`,
          progress: null, output: '', error: `HTTP 401 ${SECRET}`, durationMs: 1,
        }),
        item('tool_call', { toolType: 'mcp', server: 'fs', tool: 'read', args: '{"path":"x"}', progress: null, output: 'fine', error: null, durationMs: 1 }),
        item('notice', { level: 'error', text: 'Rate limited by provider' }),
        item('file_change', { files: [{ path: 'C:/work/tree/src/b.ts', change: 'add', movePath: null, diff: '' },
          { path: 'C:\\work\\tree\\src\\a.ts', change: 'update', movePath: null, diff: '' }] }),
      ],
    },
  ];
  const digest = curateHandoffTimeline({ turns }, { redact, dispatchIds: new Set(['d1']), cwd });
  assert.match(digest, /^Recently changed files: src\/a\.ts, src\/b\.ts$/m, 'newest first, POSIX relative, de-duplicated');
  assert.match(digest, /- Failed: `npm run build --token=<redacted> x+…` \(exit 2\)/);
  assert.match(digest, /error TS2322: final failure <redacted>/, 'the output tail survives');
  assert.ok(digest.split('\n').filter((l) => l.trim() === 'noise').length <= 8, 'bulky output is cut to its last lines');
  assert.match(digest, /- Tool github\.create_pr failed: HTTP 401 <redacted>/);
  assert.match(digest, /- Error: Rate limited by provider/);
  assert.match(digest, /- Turn error: provider crashed with <redacted>/);
  assert.doesNotMatch(digest, /AAAA|BIG DIFF|secret prompt text|foreign|npm test|fs\.read/);
  assert.ok(!digest.includes(SECRET));
  const failedLine = digest.split('\n').find((l) => l.startsWith('- Failed:'));
  assert.ok(failedLine.length < 260, 'the command is capped at its head');

  // Budget: the newest failures win and the rest are counted.
  const many = Array.from({ length: 80 }, (_, i) => item('command', {
    status: 'failed', command: `step-${i}`, output: 'e'.repeat(300), exitCode: 1, cwd: null, outputTruncated: false, durationMs: 1,
  }));
  const tight = curateHandoffTimeline({ turns: [{ ...turns[1], error: null, items: many }] }, { redact, maxChars: 1_500 });
  assert.ok(tight.length <= 1_580, `digest stays in budget (${tight.length})`);
  assert.match(tight, /step-79/);
  assert.doesNotMatch(tight, /step-0`/);
  assert.match(tight, /\(\d+ earlier failures omitted\)/);
  assert.equal(curateHandoffTimeline(null, { redact }), '');
});

test('auto-publish brief has the four sections, local-only wording and at most two risks', () => {
  const brief = formatAutoPublishBrief({
    objective: 'Add the export button', targetBranch: 'main', commit: 'a'.repeat(40), integrationBranch: 'aha/run/r1',
    changedFileCount: 3,
    workers: [
      { role: 'ui', title: 'Button', reviewStatus: 'none', reviewTier: 'L1', skipReason: 'Small mechanical change', uncertainties: ['Safari untested', 'RTL untested'] },
      { role: 'api', title: 'Endpoint', reviewStatus: 'passed', reviewTier: 'L2', skipReason: null, uncertainties: [] },
    ],
    runReview: { status: 'none', skipReason: 'Both parts verified by host checks' },
    verification: { id: 'ver_1', commands: ['unit', 'lint'], snapshotOid: 'b'.repeat(40), configHash: 'c'.repeat(64) },
    advisoryFindings: ['Rename helper'],
  });
  const sections = ['① 需求与完成情况', '② 跳过的评审及理由', '③ 已运行的检查', '④ 风险'];
  let last = -1;
  for (const heading of sections) {
    const at = brief.indexOf(heading);
    assert.ok(at > last, heading);
    last = at;
  }
  assert.match(brief, /未推送远端/);
  assert.match(brief, /@ui：Small mechanical change/);
  assert.match(brief, /Run 级评审：Both parts verified by host checks/);
  assert.match(brief, /宿主验证 ver_1 通过：unit、lint/);
  const risks = brief.slice(brief.indexOf('④ 风险')).split('\n').filter((l) => l.startsWith('- '));
  assert.equal(risks.length, 2);
  assert.ok(brief.length <= 3_000);
});

test('the wake-up situation offers one salvage handoff at the review limit, then the person', () => {
  const base = {
    role: 'builder', cliId: 'grok', model: null, effort: null, stage: 'completed', isReview: false, ownsWorktree: true,
    nativeQuestions: 0, reviewStatus: 'escalated', reviewRound: 2, integrationStatus: 'none', integratedTargetBranch: null,
    reviewTier: 'L1', changedFileCount: 2, reworkRounds: 2, lastOutcome: 'completed', openApprovals: 0, openQuestions: 0,
    limited: null, uncertainties: [],
  };
  const input = { reviewPolicy: 'strict', maxReviewRounds: 2 };
  assert.match(nextCoordinatorAction({ ...base }, input), /handoff/);
  assert.match(nextCoordinatorAction({ ...base, salvageUsed: true, reviewRoundLimit: 3, reviewRound: 3 }, input), /person|user/i);
  // Even if a post-salvage follow-up reset reviewStatus to 'none', round 3 >= limit 3 still escalates to the person.
  assert.match(nextCoordinatorAction({ ...base, reviewStatus: 'none', salvageUsed: true, reviewRoundLimit: 3, reviewRound: 3 },
    { reviewPolicy: 'coordinator', maxReviewRounds: 2 }), /person|user/i);
  // Once a review was started in this wave (reviewRound > 0), coordinator policy cannot suggest skipReviewReason.
  const binding = nextCoordinatorAction({ ...base, reviewStatus: 'none', reviewRound: 1 }, { reviewPolicy: 'coordinator', maxReviewRounds: 2 });
  assert.match(binding, /started review stays binding/);
  assert.doesNotMatch(binding, /skipReviewReason/);
  assert.match(nextCoordinatorAction({ ...base, stage: 'needs_reconciliation', reviewStatus: 'none' }, input),
    /reconcile_worker[\s\S]*inspect[\s\S]*decide/);
  // Reconciled as abandon advises release, never rework via message_worker or handoff.
  const abandoned = nextCoordinatorAction({ ...base, stage: 'stopped', reviewStatus: 'none', reconciledVerdict: 'abandon' }, input);
  assert.match(abandoned, /action="release"/);
  assert.doesNotMatch(abandoned, /message_worker|handoff/);
  assert.match(nextCoordinatorAction({ ...base, stage: 'stopped', reviewStatus: 'none', reconciledVerdict: 'restart' }, input), /restarted/);
  const text = formatCoordinatorSituation({
    headSeq: 1, reviewPolicy: 'coordinator', reviewPolicySetting: 'auto', maxReviewRounds: 2, events: [], workers: [base],
    integrationBranch: null, publicationTarget: null, pendingProposals: 0,
  });
  assert.match(text, /review policy coordinator \(auto\)/);
});
