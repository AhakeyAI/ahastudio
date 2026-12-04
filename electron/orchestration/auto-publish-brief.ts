/**
 * The four-section retrospective the host posts when it auto-publishes a Run (decision 25):
 * requirements against what was delivered, skipped reviews and why, the checks that ran, and the
 * one or two remaining risks. Built only from host records, never from agent claims about them.
 */
export interface AutoPublishBriefWorker {
  role: string;
  title: string;
  reviewStatus: string;
  reviewTier: string | null;
  skipReason: string | null;
  uncertainties: readonly string[];
}

export interface AutoPublishBriefInput {
  objective: string;
  targetBranch: string;
  commit: string;
  integrationBranch: string;
  changedFileCount: number;
  workers: readonly AutoPublishBriefWorker[];
  runReview: { status: string; skipReason: string | null };
  verification: { id: string; commands: readonly string[]; snapshotOid: string; configHash: string };
  advisoryFindings: readonly string[];
}

const MAX_BRIEF_CHARS = 3_000;

function line(text: string, max = 160): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1).trimEnd()}…`;
}

export function formatAutoPublishBrief(input: AutoPublishBriefInput): string {
  const skipped = [
    ...input.workers.filter((w) => w.skipReason).map((w) => `- @${w.role}：${line(w.skipReason!, 200)}`),
    ...input.workers.filter((w) => !w.skipReason && w.reviewTier === 'L0' && w.reviewStatus !== 'passed')
      .map((w) => `- @${w.role}：L0 改动，无需评审`),
    ...(input.runReview.skipReason ? [`- Run 级评审：${line(input.runReview.skipReason, 200)}`] : []),
  ];
  const risks = [
    ...input.workers.flatMap((w) => w.uncertainties.map((u) => `@${w.role} 自述不确定：${line(u, 140)}`)),
    ...input.advisoryFindings.map((f) => `评审建议项：${line(f, 140)}`),
  ].slice(0, 2);
  const text = [
    `自动发布：已将 ${input.integrationBranch} 本地合入 ${input.targetBranch}（提交 ${input.commit.slice(0, 10)}，${input.changedFileCount} 个文件）。未推送远端。`,
    '',
    '① 需求与完成情况',
    `- 目标：${line(input.objective, 240)}`,
    ...input.workers.map((w) => `- @${w.role}：${line(w.title, 120)}（评审 ${w.reviewStatus}${w.reviewTier ? `，${w.reviewTier}` : ''}）`),
    '',
    '② 跳过的评审及理由',
    ...(skipped.length ? skipped : ['- 无：所有改动均经评审通过']),
    `- Run 级评审状态：${input.runReview.status}`,
    '',
    '③ 已运行的检查',
    `- 宿主验证 ${input.verification.id} 通过：${input.verification.commands.map((c) => line(c, 60)).join('、') || '（无命令名）'}`,
    `- 验证快照 ${input.verification.snapshotOid.slice(0, 12)}，配置 ${input.verification.configHash.slice(0, 12)}；目标分支未漂移，主工作区干净`,
    '',
    '④ 风险',
    ...(risks.length ? risks.map((r) => `- ${r}`) : ['- 未发现已知风险；本次仅本地合入，推送前请自行复核。']),
  ].join('\n');
  return text.length <= MAX_BRIEF_CHARS ? text : `${text.slice(0, MAX_BRIEF_CHARS - 1)}…`;
}
