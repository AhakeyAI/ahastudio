import type { ForgeActivity, ForgeCheck, ForgeFileChange, ForgeIssueItem, ForgeIssueSection, ForgeReviewer, ForgeReviewSection } from '../types';

export interface PullRequestRef { repo: string; number: number }

export const REVIEW_SECTIONS: readonly { id: ForgeReviewSection; label: string }[] = [
  { id: 'mine', label: '我创建的' },
  { id: 'requested', label: '待我审查' },
  { id: 'team', label: '需要我的团队审查' },
];

export const ISSUE_SECTIONS: readonly { id: ForgeIssueSection; label: string }[] = [
  { id: 'assigned', label: '指派给我' },
  { id: 'repos', label: '本机仓库' },
  { id: 'mine', label: '我创建的' },
];

export const ISSUE_STATES: Record<ForgeIssueItem['state'], { label: string; tone: string }> = {
  open: { label: '未关闭', tone: 'success' }, completed: { label: '已完成', tone: 'accent' }, not_planned: { label: '不处理', tone: 'neutral' },
};

export const refKey = (ref: PullRequestRef) => `${ref.repo.toLowerCase()}#${ref.number}`;

/** A pasted link of a pull request or an issue, or `owner/repo#12`, which may be either; null for anything else, which is searched for. */
export function parseReviewRef(text: string): { kind: 'pulls' | 'issues' | null; ref: PullRequestRef } | null {
  const input = text.trim();
  const match = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w-]+\/[\w.-]+)\/(pull|issues)\/(\d{1,9})(?:[/?#].*)?$/i.exec(input)
    ?? /^([\w-]+\/[\w.-]+)(#)(\d{1,9})$/.exec(input);
  const number = Number(match?.[3]);
  if (!match || !(number > 0)) return null;
  return { kind: match[2] === '#' ? null : match[2].toLowerCase() === 'pull' ? 'pulls' : 'issues', ref: { repo: match[1], number } };
}

export function timeAgo(iso: string, now: number = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`;
  const days = Math.floor(minutes / (24 * 60));
  if (days < 30) return `${days} 天前`;
  return days < 365 ? `${Math.floor(days / 30)} 个月前` : `${Math.floor(days / 365)} 年前`;
}

export const REVIEWER_LABELS: Record<ForgeReviewer['state'], string> = {
  requested: '等待评审', approved: '已批准', changes_requested: '要求修改', commented: '已评论', dismissed: '评审已撤销',
};

export const CHECK_LABELS: Record<ForgeCheck['state'], string> = {
  failed: '失败', cancelled: '已取消', pending: '运行中', passed: '通过', skipped: '已跳过',
};

const CHECK_ORDER: readonly ForgeCheck['state'][] = ['failed', 'cancelled', 'pending', 'passed', 'skipped'];

/** What needs attention first; otherwise in the order GitHub reported them. */
export function sortChecks(checks: readonly ForgeCheck[]): ForgeCheck[] {
  return [...checks].sort((a, b) => CHECK_ORDER.indexOf(a.state) - CHECK_ORDER.indexOf(b.state));
}

export function checkCounts(checks: readonly ForgeCheck[]): { state: ForgeCheck['state']; count: number }[] {
  return CHECK_ORDER.flatMap((state) => {
    const count = checks.filter((check) => check.state === state).length;
    return count ? [{ state, count }] : [];
  });
}

export type ActivityRow = ForgeActivity | { kind: 'commits'; id: string; at: string; author: string; commits: Extract<ForgeActivity, { kind: 'commit' }>[] };

/** Commits pushed one after another by the same person become one row. */
export function groupActivity(activity: readonly ForgeActivity[]): ActivityRow[] {
  const rows: ActivityRow[] = [];
  for (const item of activity) {
    const last = rows.at(-1);
    if (item.kind === 'commit' && last && (last.kind === 'commit' || last.kind === 'commits') && last.author === item.author) {
      const commits = last.kind === 'commits' ? last.commits : [last];
      rows[rows.length - 1] = { kind: 'commits', id: commits[0].id, at: item.at, author: item.author, commits: [...commits, item] };
    } else rows.push(item);
  }
  return rows;
}

export const EVENT_LABELS: Record<Extract<ForgeActivity, { kind: 'event' }>['event'], string> = {
  opened: '创建了这个 PR', merged: '合并了这个 PR', closed: '关闭了这个 PR', reopened: '重新打开了这个 PR',
  ready: '标记为可以评审', drafted: '转为草稿', force_pushed: '强制推送了分支',
};

/** Why a file has nothing to show; null when it has a patch. */
export function missingPatchReason(file: ForgeFileChange): string | null {
  if (file.patch) return null;
  if (file.status === 'renamed' && !file.additions && !file.deletions) return '只改了文件名，内容没有变化。';
  return 'GitHub 没有提供这个文件的差异，它可能是二进制文件、空文件或内容过大。';
}
