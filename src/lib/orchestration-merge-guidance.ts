import type { OrchestrationReviewPolicySetting } from '../types';

/**
 * Board merge guidance (PR U2): which action the host would actually accept for a Worker under the
 * repository's effective review policy, and plain Chinese explanations of the gates that refuse a
 * merge or a Run finish. Pure so the panel and tests share one source.
 */
export type EffectiveReviewPolicy = 'strict' | 'coordinator';

/** Same resolution as the host (`review-policy.ts`): `auto` is coordinator only with verification. */
export function resolveEffectiveReviewPolicy(
  setting: OrchestrationReviewPolicySetting,
  verificationConfigured: boolean,
): EffectiveReviewPolicy {
  if (setting === 'strict' || setting === 'coordinator') return setting;
  return verificationConfigured ? 'coordinator' : 'strict';
}

export function describeEffectiveReviewPolicy(setting: OrchestrationReviewPolicySetting, effective: EffectiveReviewPolicy): string {
  const label = effective === 'strict' ? '强制评审' : '协调者决定';
  if (setting !== 'auto') return label;
  return effective === 'strict' ? `${label}（自动：该仓库未配置必需验证命令）` : `${label}（自动：该仓库已配置宿主验证）`;
}

export type MergeGuidanceKind =
  | 'merged' | 'wait-review' | 'sync-base' | 'rework' | 'review-first' | 'skip-with-reason' | 'integrate';

export interface MergeGuidanceInput {
  policySetting: OrchestrationReviewPolicySetting;
  verificationConfigured: boolean;
  /** `required` gates every merge on a passed host verification of the exact snapshot. */
  verificationRequired?: boolean;
  reviewStatus: 'none' | 'pending' | 'passed' | 'rejected' | 'escalated';
  reviewRound: number;
  reviewTier: 'L0' | 'L1' | 'L2' | null;
  integrationStatus: 'none' | 'checked' | 'merged' | 'conflict' | 'skipped';
  integratedTargetBranch?: string | null;
  verificationStatus?: string | null;
  /** The Run branch single-Worker merges land on; null before the first merge creates it. */
  runIntegrationBranch: string | null;
  runId: string;
  /** The Worker's snapshot moved onto a newer base since its last review or verification. */
  baseSynced?: boolean;
}

export interface MemberMergeGuidance {
  kind: MergeGuidanceKind;
  /** What the main button does: merge, start a review, or nothing (waiting). */
  primary: 'integrate' | 'review' | 'none';
  primaryLabel: string;
  /** Whether a skip reason field is shown (coordinator policy, unreviewed L1/L2 or unknown tier). */
  needsSkipReason: boolean;
  /** A person may override the review gate; the host records it as a manual decision. */
  allowForce: boolean;
  /** Target of a single-Worker merge: always the isolated Run branch. */
  targetLabel: string;
  hint: string;
  tone: 'ok' | 'warn' | 'error' | 'accent' | 'muted';
}

export function runIntegrationBranchName(runId: string, live: string | null): string {
  return live || `aha/run/${runId}`;
}

function verificationNote(input: MergeGuidanceInput): string {
  if (!input.verificationRequired) return '';
  switch (input.verificationStatus) {
    case 'passed': return '宿主验证已通过。';
    case 'queued': case 'running': return '宿主验证进行中，通过后才能合入。';
    case 'failed': case 'error': return '宿主验证未通过，修复后重新验证才能合入。';
    case 'stale': return '快照已变化，旧的宿主验证已失效，合入时会自动重新验证。';
    default: return '合入前需要该快照的宿主验证通过（会自动排队）。';
  }
}

export function deriveMemberMergeGuidance(input: MergeGuidanceInput): MemberMergeGuidance {
  const branch = runIntegrationBranchName(input.runId, input.runIntegrationBranch);
  const targetLabel = `集成分支 ${branch}`;
  const policy = resolveEffectiveReviewPolicy(input.policySetting, input.verificationConfigured);
  const policyLabel = describeEffectiveReviewPolicy(input.policySetting, policy);
  const verify = verificationNote(input);
  const synced = input.baseSynced ? '已同步最新基线，快照已前进。' : '';
  const base = { targetLabel, needsSkipReason: false, allowForce: false };
  if (input.integrationStatus === 'merged') {
    const where = input.integratedTargetBranch || branch;
    return {
      ...base, kind: 'merged', primary: 'none', primaryLabel: `已合入 ${where}`, tone: 'ok',
      hint: where.startsWith('aha/run/')
        ? `已合入隔离集成分支 ${where}；整轮完成后用「合并到主分支」一次发布。`
        : `已直接合入 ${where}。`,
    };
  }
  if (input.reviewStatus === 'pending') {
    return { ...base, kind: 'wait-review', primary: 'none', primaryLabel: '评审中', tone: 'accent', hint: '对抗评审进行中：等待本批全部评审者给出结论后再合入。' };
  }
  if (input.integrationStatus === 'conflict') {
    return {
      ...base, kind: 'sync-base', primary: 'integrate', primaryLabel: '重新检查合入', tone: 'error', allowForce: false,
      hint: `与 ${branch} 存在合入冲突：由协调者执行 manage_worker(action="sync_base") 同步基线；冲突时工作区保持原样，冲突文件清单会交回原 Worker 返工，之后再同步一次即可合入。`,
    };
  }
  if (input.reviewStatus === 'rejected' || input.reviewStatus === 'escalated') {
    return {
      ...base, kind: 'rework', primary: 'review', primaryLabel: '重新审查', tone: 'warn', allowForce: true,
      hint: `评审${input.reviewStatus === 'rejected' ? '已打回' : '已升级'}：请让原 Worker 修复阻断问题后重新审查；确需放行时可用「人工放行合入」（留审计记录）。`,
    };
  }
  if (input.reviewStatus === 'passed') {
    return { ...base, kind: 'integrate', primary: 'integrate', primaryLabel: '合入集成分支', tone: 'ok', hint: `评审已通过，可合入 ${branch}。${verify}` };
  }
  if (input.reviewRound > 0) {
    return {
      ...base, kind: 'review-first', primary: 'review', primaryLabel: '需先评审', tone: 'warn', allowForce: true,
      hint: `${synced}本波次已发起过评审（第 ${input.reviewRound} 轮），结论具约束力：需重新发起异构审查并通过后才能合入，不能跳过。`,
    };
  }
  if (input.reviewTier === 'L0') {
    return { ...base, kind: 'integrate', primary: 'integrate', primaryLabel: '合入集成分支', tone: 'ok', hint: `${synced}L0 小改动免评审，可直接合入 ${branch}。${verify}` };
  }
  const tier = input.reviewTier ?? 'L1/L2';
  if (policy === 'coordinator') {
    return {
      ...base, kind: 'skip-with-reason', primary: 'integrate', primaryLabel: '合入集成分支', tone: 'accent', needsSkipReason: true,
      hint: `${synced}当前策略：${policyLabel}。${tier} 改动可先发起「异构审查」，或填写跳审理由后合入；跳审要求该快照的宿主验证已通过（红线 15）。`,
    };
  }
  return {
    ...base, kind: 'review-first', primary: 'review', primaryLabel: '需先评审', tone: 'warn', allowForce: true,
    hint: `${synced}当前策略：${policyLabel}。${input.reviewTier ? `${tier} 改动` : '尚未取得风险分级，按 L1/L2 处理，'}需先通过异构审查才能合入；人工放行会留审计记录。`,
  };
}

export interface RunPublishGuidance {
  canPublish: boolean;
  label: string;
  hint: string;
  tone: 'ok' | 'warn' | 'error' | 'accent' | 'muted';
}

const RUN_VERIFICATION_TEXT: Record<string, string> = {
  none: '未运行', queued: '排队中', running: '运行中', passed: '已通过', failed: '未通过', error: '无法执行', interrupted: '被中断', stale: '已过期',
};
const RUN_REVIEW_TEXT: Record<string, string> = {
  none: '未发起', pending: '进行中', passed: '已通过', rejected: '已打回', escalated: '已升级',
};

/** The Run-level "publish to main" summary: target, Run verification and review, auto-publish. */
export function deriveRunPublishGuidance(input: {
  integrationStatus: string | null;
  integrationBranch: string | null;
  targetBranch: string | null;
  runReviewStatus: string | null;
  runVerificationStatus: string | null;
  verificationRequired: boolean;
  autoPublish: boolean;
  finalizedCommit?: string | null;
}): RunPublishGuidance {
  const target = input.targetBranch || 'main';
  if (input.integrationStatus === 'finalized') {
    return { canPublish: false, label: `已发布到 ${target}`, tone: 'ok', hint: `整轮集成结果已合并到 ${target}${input.finalizedCommit ? `（${input.finalizedCommit.slice(0, 8)}）` : ''}。` };
  }
  const live = input.integrationStatus === 'active' || input.integrationStatus === 'conflict';
  if (!live || !input.integrationBranch) {
    return { canPublish: false, label: '尚无集成结果', tone: 'muted', hint: '还没有 Worker 合入集成分支；单个 Worker 先合入 aha/run/<runId>，整轮完成后再一次发布到主分支。' };
  }
  const verification = input.runVerificationStatus ?? 'none';
  const review = input.runReviewStatus ?? 'none';
  const parts = [
    `${input.integrationBranch} → ${target}`,
    `Run 验证：${RUN_VERIFICATION_TEXT[verification] ?? verification}${input.verificationRequired ? '（必需）' : ''}`,
    `整体验收：${RUN_REVIEW_TEXT[review] ?? review}`,
    `本地自动发布：${input.autoPublish ? '已开启（门禁全部满足时由协调者自动合入本地目标分支，不推送远端）' : '未开启（需你在此确认）'}`,
  ];
  const blockedByVerification = input.verificationRequired && verification !== 'passed';
  const tone = input.integrationStatus === 'conflict' || review === 'rejected' || review === 'escalated' || verification === 'failed'
    ? 'error' : blockedByVerification || review === 'pending' ? 'warn' : 'accent';
  return { canPublish: review !== 'pending', label: `合并到主分支 ${target}`, tone, hint: parts.join(' · ') };
}

export interface BlockExplanation {
  title: string;
  detail: string;
}

const RULES: Array<{ test: RegExp; explain: (m: RegExpMatchArray, raw: string) => BlockExplanation }> = [
  // Run-level rules first: their messages also contain the per-Worker review wording.
  { test: /Run-level adversarial review for \S+ is still pending/i, explain: () => ({ title: '整体验收进行中', detail: '整轮对抗评审仍在进行，等待结论后再合并到主分支。' }) },
  { test: /Run-level adversarial review for \S+ is (rejected|escalated)/i, explain: () => ({
    title: '整体验收未通过', detail: '整轮评审未通过：修复问题并通过新一轮整体验收后再合并到主分支；确需放行请使用「人工放行合回」。',
  }) },
  { test: /adversarial review for \S+ is still pending/i, explain: () => ({ title: '评审进行中', detail: '对抗评审仍在进行：等待本批全部评审者给出通过结论后再合入。' }) },
  { test: /adversarial review for \S+ is (rejected|escalated)/i, explain: (m) => ({
    title: m[1] === 'rejected' ? '评审已打回' : '评审已升级',
    detail: '评审未通过：请让原 Worker 修复阻断问题并通过新一轮评审后再合入；确需放行请使用「人工放行合入」（留审计记录）。',
  }) },
  { test: /review was already started on \S+ \(round (\d+)\) and remains binding/i, explain: (m) => ({
    title: '已发起的评审具约束力', detail: `本波次已发起过评审（第 ${m[1]} 轮），不能再跳过：需重新发起异构审查并通过后才能合入。`,
  }) },
  { test: /(L[012]) change \((.*)\) requires a passing adversarial review/i, explain: (m) => ({
    title: '缺少评审', detail: `${m[1]} 改动（${m[2]}）需要先通过异构审查才能合入；当前评审策略不允许跳过。`,
  }) },
  { test: /未评审的 L1\/L2 合入需要 skipReviewReason/, explain: () => ({
    title: '缺少跳审理由', detail: '协调者决定策略下跳过评审合入 L1/L2 改动，需要填写跳审理由并基于刚查看的快照；请在输入框填写理由后重试，或先发起异构审查。',
  }) },
  { test: /宿主验证|验证命令/, explain: (_m, raw) => ({ title: '宿主验证门禁', detail: raw }) },
  { test: /snapshot changed since (?:inspection|review)|does not match server-approved review snapshot|快照或评审状态已变化|moved since its approved snapshot/i, explain: () => ({
    title: '快照已变化', detail: '评审或检查之后工作区又有改动（或已同步基线），旧的评审与验证已失效：请重新检查快照，必要时重新评审与验证。',
  }) },
  { test: /Target workspace has (\d+) uncommitted file/i, explain: (m) => ({
    title: '目标分支有未提交改动', detail: `主工作区有 ${m[1]} 个未提交文件，不能直接合入；请先清理或提交，或合入隔离集成分支 aha/run/<runId>。`,
  }) },
  { test: /Target repository branch changed|Target branch, HEAD, or workspace changed|目标分支或 HEAD 已变化|集成目标已变化|base branch "([^"]+)", but the main repository is currently checked out/i, explain: () => ({
    title: '目标分支已移动或切换', detail: '检查之后目标分支、HEAD 或工作区发生了变化；请确认主工作区停在 Run 的目标分支上，然后重新检查。',
  }) },
  { test: /在集成分支创建后已移动/, explain: (_m, raw) => ({ title: '目标分支已移动', detail: raw }) },
  { test: /Merge conflicts detected in (\d+) file\(s\): (.*)$/im, explain: (m) => ({
    title: '合入冲突', detail: `与目标存在冲突（${m[1]} 个文件：${m[2]}）。由协调者执行 manage_worker(action="sync_base") 同步基线；冲突文件会交回原 Worker 返工，工作区不会被改动。`,
  }) },
  { test: /would overwrite (\d+) ignored local file\(s\)[^:]*: (.*)$/im, explain: (m) => ({
    title: '会覆盖被忽略的本地文件', detail: `合入会覆盖 ${m[1]} 个被 .gitignore 忽略的本地文件（${m[2]}）；请先移走这些文件。`,
  }) },
  { test: /is still active \((\w+)\)/i, explain: () => ({ title: 'Worker 仍在执行', detail: 'Worker 仍在执行当前回合，等它完成并汇报后再合入。' }) },
  { test: /read-only/i, explain: () => ({ title: '只读降级', detail: '编排状态处于只读模式（来自更新版本或状态文件异常），合入、收尾等变更操作已禁用；历史记录仍可查看。' }) },
  { test: /still has (\d+) active dispatch/i, explain: (m) => ({ title: '仍有 Worker 在执行', detail: `本轮还有 ${m[1]} 个 Worker 在执行，全部结束后才能合并到主分支。` }) },
  { test: /does not have an active integration branch/i, explain: () => ({ title: '没有可发布的集成分支', detail: '本轮还没有活跃的集成分支，先把 Worker 合入 aha/run/<runId>。' }) },
  { test: /Run integration worktree has (\d+) uncommitted file/i, explain: (m) => ({ title: '集成工作树不干净', detail: `集成分支工作树有 ${m[1]} 个未提交文件，请先处理再发布。` }) },
  { test: /needs the person's approval|The person declined|需要人工确认/i, explain: () => ({ title: '需要人工确认', detail: '该操作需要你的确认；已拒绝或当前权限档位无法弹出确认。' }) },
  { test: /自动发布被拦截/, explain: (_m, raw) => ({ title: '自动发布被拦截', detail: raw }) },
  { test: /上一次 Git 交付尚待核对/, explain: () => ({ title: '上一次交付待核对', detail: '上一次 Git 交付结果尚待核对：请先点击「核对 Git 交付位置」。' }) },
  { test: /Another operation is updating this worker/i, explain: () => ({ title: '操作冲突', detail: '另一个操作正在更新该 Worker，请稍后重试。' }) },
];

/** A complete Chinese explanation for a merge or Run-finish refusal; unknown messages are kept in full. */
export function explainOrchestrationBlock(error: string, data?: Record<string, unknown> | null): BlockExplanation {
  const raw = (error ?? '').trim();
  if (data?.reason === 'verification_required' || data?.reason === 'verification_unconfigured') {
    return { title: '宿主验证门禁', detail: raw };
  }
  for (const rule of RULES) {
    const match = raw.match(rule.test);
    if (match) return rule.explain(match, raw);
  }
  return { title: '操作被拦截', detail: raw || '未知原因' };
}
