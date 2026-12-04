import { STAGE_LABELS } from './orchestration-crew-model';
import type {
  OrchestrationCleanupKind,
  RunOverviewFact,
  RunOverviewLifecycle,
  RunOverviewMember,
  RunOverviewThread,
  RunOverviewVerification,
} from '../types';

export const LIFECYCLE_LABELS: Record<RunOverviewLifecycle, string> = {
  working: '工作中',
  standby: '待命',
  retired: '已退休',
};

export const CLEANUP_KIND_LABELS: Record<OrchestrationCleanupKind, string> = {
  'worker.release': 'Worker 工作树',
  'worker.stop_worktree': '停止时工作树',
  'review_worktree.cleanup': '评审工作树',
  'run_branch.cleanup': 'Run 集成分支',
  'verify_worktree.cleanup': '验证工作树',
};

const STANDBY_LABELS = {
  dormant: '休眠待命 · 可热唤醒',
  process: '待命 · 进程在线',
  terminal: '待命 · 终端在线',
  offline: '待命 · 已离线',
} as const;

/** One short line describing where a member is in its life and how it can be reached. */
export function memberLifecycleDetail(member: RunOverviewMember): string {
  if (member.lifecycle === 'retired') return '已退休';
  if (member.lifecycle === 'working') return member.stage ? STAGE_LABELS[member.stage] : '工作中';
  const base = STANDBY_LABELS[member.standby ?? 'offline'];
  return `${member.failed ? '失败 · ' : ''}${base}${member.resident ? ' · 常驻（已合入，等待下一波）' : ''}`;
}

const STANDBY_SHORT = { dormant: '休眠待命', process: '进程在线', terminal: '终端在线', offline: '已离线' } as const;

/** Compact standby tag for dense member cards; null when the card already shows the state. */
export function memberStandbyTag(member: RunOverviewMember): string | null {
  if (member.lifecycle !== 'standby') return null;
  return `${member.resident ? '常驻 · ' : ''}${STANDBY_SHORT[member.standby ?? 'offline']}`;
}

export function groupMembersByLifecycle(
  members: readonly RunOverviewMember[],
): Record<RunOverviewLifecycle, RunOverviewMember[]> {
  const groups: Record<RunOverviewLifecycle, RunOverviewMember[]> = { working: [], standby: [], retired: [] };
  for (const member of members) groups[member.lifecycle].push(member);
  return groups;
}

const TASK_STATUS_LABELS: Record<string, string> = {
  pending: '待派发',
  ready: '就绪',
  dispatched: '进行中',
  completed: '已完成',
  failed: '失败',
  blocked: '受阻',
};
const REVIEW_LABELS: Record<string, string> = {
  pending: '对抗审查中',
  passed: '审查通过',
  rejected: '审查打回',
  escalated: '审查升级',
};
const INTEGRATION_LABELS: Record<string, string> = {
  checked: '已预检',
  merged: '已合入',
  conflict: '合入冲突',
  skipped: '无需合入',
};

const VERIFICATION_LABELS: Record<string, { label: string; tone: 'ok' | 'warn' | 'error' | 'accent' | 'muted' }> = {
  queued: { label: '验证排队中', tone: 'accent' },
  running: { label: '验证中', tone: 'accent' },
  passed: { label: '验证通过', tone: 'ok' },
  failed: { label: '验证未通过', tone: 'error' },
  error: { label: '验证无法执行', tone: 'error' },
  interrupted: { label: '验证被中断', tone: 'warn' },
  stale: { label: '验证已过期', tone: 'warn' },
};

/** Host verification chip, shown next to the review chip; null when nothing ran yet. */
export function verificationChip(verification: RunOverviewVerification | undefined, prefix = '')
  : { label: string; tone: 'ok' | 'warn' | 'error' | 'accent' | 'muted' } | null {
  const entry = verification && VERIFICATION_LABELS[verification.status];
  if (!entry) return null;
  const failed = verification.status === 'failed' && verification.failed.length ? `：${verification.failed.join('、')}` : '';
  return { label: `${prefix ? `${prefix} · ` : ''}${entry.label}${failed}`, tone: entry.tone };
}

export function threadBlockerCount(thread: RunOverviewThread): number {
  return thread.blockers.approvals + thread.blockers.questions + thread.blockers.gates;
}

/** Status chips for a delivery thread, in reading order: progress, review gate, integration, blockers. */
export function threadChips(thread: RunOverviewThread): Array<{ label: string; tone: 'ok' | 'warn' | 'error' | 'accent' | 'muted' }> {
  const chips: Array<{ label: string; tone: 'ok' | 'warn' | 'error' | 'accent' | 'muted' }> = [];
  const progress = thread.taskStatus === 'dispatched' && thread.stage ? STAGE_LABELS[thread.stage] : TASK_STATUS_LABELS[thread.taskStatus] ?? thread.taskStatus;
  chips.push({ label: progress, tone: thread.taskStatus === 'completed' ? 'ok' : thread.taskStatus === 'failed' ? 'error' : thread.taskStatus === 'blocked' ? 'warn' : 'accent' });
  if (thread.skipReviewReason) {
    let prefix = '未评审（协调者判断：';
    if (thread.reviewDecisionActor === 'person') prefix = thread.reviewStatus === 'none' ? '未评审（人工确认：' : '人工放行（';
    chips.push({ label: prefix + thread.skipReviewReason + '）', tone: 'warn' });
  }
  const review = REVIEW_LABELS[thread.reviewStatus];
  if (review) {
    const round = thread.reviewStatus === 'rejected' && thread.reviewRound ? ` R${thread.reviewRound}` : '';
    chips.push({ label: review + round, tone: thread.reviewStatus === 'passed' ? 'ok' : thread.reviewStatus === 'pending' ? 'accent' : thread.reviewStatus === 'escalated' ? 'error' : 'warn' });
  }
  const verification = verificationChip(thread.verification);
  if (verification) chips.push(verification);
  const integration = INTEGRATION_LABELS[thread.integrationStatus];
  if (integration) chips.push({ label: thread.integrationStatus === 'merged' && thread.integratedTargetBranch
    ? (thread.integratedTargetBranch.startsWith('aha/run/') ? `已合入集成分支 ${thread.integratedTargetBranch}` : `已合入 ${thread.integratedTargetBranch}`)
    : integration, tone: thread.integrationStatus === 'conflict' ? 'error' : thread.integrationStatus === 'merged' ? 'ok' : 'muted' });
  const parts = [
    thread.blockers.approvals ? `${thread.blockers.approvals} 个待授权` : '',
    thread.blockers.questions ? `${thread.blockers.questions} 个待答问题` : '',
    thread.blockers.gates ? `${thread.blockers.gates} 个决策门` : '',
  ].filter(Boolean);
  if (parts.length) chips.push({ label: parts.join(' · '), tone: 'warn' });
  return chips;
}

const FACT_LABELS: Record<string, string> = {
  turn_started: '开始一轮',
  turn_completed: '完成一轮',
  approval: '权限审批',
  native_question: '提出问题',
  snapshot: '工作区快照',
  dormant: '进入休眠',
  resumed: '热唤醒',
  handoff: '跨 CLI 接力',
  integrated: '已合入',
  wave_started: '开始下一波',
  cleanup_dismissed: '放弃清理',
  verification: '宿主验证',
  review_decision: '评审决定',
  base_sync: '同步基线',
};

export function describeFact(fact: RunOverviewFact): string {
  const label = FACT_LABELS[fact.kind] ?? fact.kind;
  if (fact.kind === 'handoff' && typeof fact.data.fromCli === 'string' && typeof fact.data.toCli === 'string') {
    return `${label} ${fact.data.fromCli} → ${fact.data.toCli}`;
  }
  if (fact.kind === 'base_sync' && typeof fact.data.targetRef === 'string') {
    if (fact.data.status === 'synced') return `${label}：已并入 ${fact.data.targetRef}，旧评审与验证失效`;
    const count = typeof fact.data.conflictCount === 'number' ? `（${fact.data.conflictCount} 个文件）` : '';
    return `${label}：与 ${fact.data.targetRef} 冲突${count}，工作区未改动`;
  }
  return label;
}

/** Labels for a post's screenshots: two read as a before/after pair, more are numbered. */
export function screenshotLabels(count: number): string[] {
  if (count === 2) return ['之前', '之后'];
  return Array.from({ length: count }, (_, i) => (count > 1 ? `${i + 1}/${count}` : ''));
}
