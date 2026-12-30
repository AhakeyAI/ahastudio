import type { ForgeCredentialSource, ForgeFailure, ForgeLinkedPullRequest, ForgePullRequestSummary } from '../types';

export type ForgeTone = 'neutral' | 'success' | 'warning' | 'danger' | 'accent';

export const FORGE_SOURCE_LABELS: Record<ForgeCredentialSource, string> = {
  app: '应用内保存的 Token',
  GH_TOKEN: '环境变量 GH_TOKEN',
  GITHUB_TOKEN: '环境变量 GITHUB_TOKEN',
  gh: 'gh 登录',
};

export function pullRequestStateLabel(pr: Pick<ForgePullRequestSummary, 'state' | 'draft'>): { label: string; tone: ForgeTone } {
  if (pr.state === 'merged') return { label: '已合并', tone: 'accent' };
  if (pr.state === 'closed') return { label: '已关闭', tone: 'danger' };
  return pr.draft ? { label: '草稿', tone: 'neutral' } : { label: '开放', tone: 'success' };
}

/** What the checks say in a few words; null when the pull request has none. */
export function checksLabel({ checks }: Pick<ForgePullRequestSummary, 'checks'>): { label: string; tone: ForgeTone } | null {
  const { state, total, failed, pending } = checks;
  if (state === 'none') return null;
  if (state === 'unavailable') return { label: '无权读取检查', tone: 'neutral' };
  if (state === 'failing') return { label: failed ? `${failed} 项检查失败` : '检查失败', tone: 'danger' };
  if (state === 'pending') return { label: pending ? `${pending} 项检查运行中` : '检查运行中', tone: 'warning' };
  return { label: total ? `${total} 项检查通过` : '检查通过', tone: 'success' };
}

export function reviewLabel(pr: Pick<ForgePullRequestSummary, 'reviewDecision' | 'unresolvedThreads' | 'unresolvedIncomplete'>): string {
  const decision = pr.reviewDecision && { approved: '已批准', changes_requested: '要求修改', review_required: '等待评审' }[pr.reviewDecision];
  const threads = pr.unresolvedThreads
    ? `${pr.unresolvedThreads}${pr.unresolvedIncomplete ? '+' : ''} 条未解决`
    : pr.unresolvedIncomplete ? '可能还有未解决评论' : '';
  return [decision, threads].filter(Boolean).join(' · ');
}

/** How a linked pull request looks where only its number fits: the most pressing thing gives the colour. */
export function linkedPullRequestLook({ repo, number, pullRequest: pr, failure }: ForgeLinkedPullRequest): { tone: ForgeTone; title: string } {
  const stale = failure ? `${pr ? '状态可能已过时：' : ''}${failureText(failure)}` : '';
  if (!pr) return { tone: 'neutral', title: [`${repo}#${number}`, stale].filter(Boolean).join('\n') };
  const state = pullRequestStateLabel(pr);
  const checks = checksLabel(pr);
  const review = reviewLabel(pr);
  const tone = pr.state !== 'open' ? state.tone
    : checks?.tone === 'danger' ? 'danger' : pr.reviewDecision === 'changes_requested' ? 'warning' : checks?.tone ?? state.tone;
  return { tone, title: [`${repo}#${number} ${pr.title}`, [state.label, checks?.label, review].filter(Boolean).join(' · '), stale].filter(Boolean).join('\n') };
}

/** Links are kept as GitHub spells the name; what was typed or read from a remote may differ in case. */
export function isLinkTo(link: ForgeLinkedPullRequest | undefined, repo: string, number: number): boolean {
  return link?.number === number && link.repo.toLowerCase() === repo.toLowerCase();
}

/** The failure as one sentence, with the time the host will answer again when it named one. */
export function failureText(failure: ForgeFailure): string {
  if (failure.code !== 'rate_limited' || !failure.retryAt) return failure.message;
  const time = new Date(failure.retryAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  return `GitHub 请求过于频繁，${time} 后恢复`;
}

/** Problems the person solves on the settings page rather than by trying again. */
export function solvedInSettings({ code }: ForgeFailure): boolean {
  return ['signed_out', 'unauthorized', 'credential_unreadable', 'invalid_token', 'forbidden'].includes(code);
}
