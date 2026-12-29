import type { ForgeCreateOutcome, ForgeCreatePlan } from '../types';

/** Why the pull request cannot be created as planned, or null when it can. */
export function planProblem(plan: ForgeCreatePlan): string | null {
  const { head, base } = plan;
  if (head.repo === base.repo && head.branch === base.branch) return '来源分支和目标分支相同，请先新建一个分支，或换一个目标分支。';
  if (plan.push === 'diverged') return 'GitHub 上的分支有本地没有的提交。请先拉取并处理好，再创建 PR。';
  if (plan.push === 'needed' && plan.pushIssue) return `分支还不能推送：${plan.pushIssue}。`;
  if (plan.commits === 0 && !plan.commitsStale) return `目标分支 ${base.branch} 已经包含这些提交，没有可以提交的内容。`;
  return null;
}

/** What will happen, in one sentence. */
export function planSummary(plan: ForgeCreatePlan): string {
  const commits = plan.commits === null
    ? '本地没有目标分支的提交，无法统计改动'
    : `${plan.commits} 个提交${plan.commitsStale ? '（目标分支在本地不是最新，可能偏多）' : ''}`;
  const push = plan.push === 'none' ? '分支已在 GitHub 上' : `会先把分支推送到 ${plan.remote}/${plan.head.branch}`;
  return `${commits} · ${push}`;
}

export function createLabel(plan: ForgeCreatePlan | null, draft: boolean): string {
  return `${plan?.push === 'needed' ? '推送并' : ''}创建${draft ? '草稿 ' : ' '}PR`;
}

/** The description to start from: the only template, else the only commit's own message. */
export function initialBody(plan: ForgeCreatePlan): { body: string; template: string } {
  const [only, ...others] = plan.templates;
  return only && !others.length ? { body: only.body, template: '0' } : { body: plan.body, template: '' };
}

/** What went wrong, saying how far it got; null when there is a pull request. */
export function outcomeProblem(outcome: ForgeCreateOutcome, failureText: string): string | null {
  switch (outcome.kind) {
    case 'push-failed': return `分支没有推送成功，PR 未创建。${outcome.message}`;
    case 'not-created': return `分支已推送，PR 未创建。${failureText}。重试只会创建 PR，不会重复推送。`;
    case 'unknown': return `结果未知：创建请求已经发出，但暂时查不到 PR 是否创建成功（${failureText}）。请先重新核对，不要重复创建。`;
    default: return null;
  }
}
