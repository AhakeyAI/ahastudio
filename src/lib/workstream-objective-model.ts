// Pure view model of a Workstream's objective: status wording, used budget and the edit form.
import type { WorkstreamObjectiveLimits, WorkstreamObjectiveView, WorkstreamTask } from '../types';

type Objective = NonNullable<WorkstreamObjectiveView['objective']>;
export type ObjectiveTone = 'neutral' | 'info' | 'success' | 'warning';

/** Same bounds as the host (`electron/workstream/workstream-objective.ts`), which has the final say. */
export const OBJECTIVE_FORM_LIMITS = { goal: 4_000, criteria: 12, criterion: 500, note: 1_000 } as const;
const DEFAULT_LIMITS: WorkstreamObjectiveLimits = { maxFollowUps: 10, maxHours: 8, maxAgentTurns: null };

const PAUSE_REASONS: Record<NonNullable<Objective['pauseReason']>, string> = {
  person: '你暂停了目标',
  interrupted: '协调者的上一轮被中断',
  budget: '预算已用完',
  'no-progress': '连续几次检查都没有新进展',
  blocked: '协调者说无法继续',
  stuck: '子 Agent 收不到消息',
  restart: '应用重启后等你确认',
};

/** Pauses the person did not choose: something needs a look before going on. */
export function pauseNeedsAttention(objective: Objective): boolean {
  return objective.status === 'paused' && !['person', 'restart', null].includes(objective.pauseReason);
}

const PAUSE_ADVICE: Partial<Record<NonNullable<Objective['pauseReason']>, string>> = {
  interrupted: '先看看对话里最后一轮停在哪里，再决定是否继续。',
  budget: '可以直接再给一份同样的预算，也可以先提高上限。',
  'no-progress': '写明下一步该做什么，再让协调者继续。',
  blocked: '处理好这个问题，或写明该怎么办，再让协调者继续。',
  stuck: '先到 Agents 里查看这个子 Agent，再让协调者继续。',
};

/** What helps before resuming, when a plain resume is likely to stop again. */
export function pauseAdvice(objective: Objective): string | null {
  return PAUSE_ADVICE[objective.pauseReason ?? 'person'] ?? null;
}

/** The time of day, with the date when it was not today. */
export function stoppedAtText(at: number | null, now = Date.now()): string {
  if (at === null) return '';
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

export function objectiveStatus(view: WorkstreamObjectiveView): { label: string; tone: ObjectiveTone } | null {
  switch (view.objective?.status) {
    case 'draft': return { label: '等你同意', tone: 'warning' };
    case 'active': return { label: view.waiting === 'person' ? '等你处理' : '推进中', tone: view.waiting === 'person' ? 'warning' : 'info' };
    case 'proposed': return { label: '等你确认', tone: 'warning' };
    case 'achieved': return { label: '已达成', tone: 'success' };
    case 'paused': return { label: '已暂停', tone: pauseNeedsAttention(view.objective) ? 'warning' : 'neutral' };
    default: return null;
  }
}

/** Why a paused objective stopped; the note adds the details. */
export function pauseText(objective: Objective): string {
  return PAUSE_REASONS[objective.pauseReason ?? 'person'];
}

const hoursText = (hours: number) => (hours < 0.05 ? '0' : hours.toFixed(1).replace(/\.0$/, ''));

export interface UsageItem { label: string; used: string; limit: string; spent: boolean }

export function usageItems(view: WorkstreamObjectiveView): UsageItem[] {
  const { objective, usage } = view;
  if (!objective || !usage) return [];
  const { limits } = objective;
  const item = (label: string, unit: string, used: number, limit: number | null, text = String(used)): UsageItem => (objective.status === 'draft'
    ? { label, used: limit === null ? '不限' : String(limit), limit: limit === null ? '' : ` ${unit}`, spent: false }
    : { label, used: text, limit: limit === null ? ` ${unit}` : ` / ${limit} ${unit}`, spent: limit !== null && used >= limit });
  return [
    item('自动推进', '次', usage.followUps, limits.maxFollowUps),
    item('用时', '小时', usage.hours, limits.maxHours, hoursText(usage.hours)),
    item('子 Agent', '轮', usage.agentTurns, limits.maxAgentTurns),
  ];
}

/** What going on does to the budget: the host starts a spent one over and keeps the rest of any other. */
export function resumeBudgetHint(view: WorkstreamObjectiveView): string {
  return usageItems(view).some((item) => item.spent) ? '预算已用完，继续后重新计算' : '从停下的地方继续，接着用剩下的预算';
}

export interface ObjectiveProgress { done: number; total: number; now: WorkstreamTask[]; next: WorkstreamTask[] }

/** The Workstream's tasks since the objective started: finished, under way, still to do. Null when there are none. */
export function objectiveProgress(objective: Objective, tasks: readonly WorkstreamTask[]): ObjectiveProgress | null {
  const mine = tasks.filter((task) => !task.deletedAt && task.status !== 'canceled'
    && (task.status !== 'done' || Date.parse(task.completedAt ?? task.updatedAt) >= objective.createdAt));
  if (mine.length === 0) return null;
  return {
    done: mine.filter((task) => task.status === 'done').length, total: mine.length,
    now: mine.filter((task) => task.status === 'in_progress' || task.status === 'in_review'), next: mine.filter((task) => task.status === 'todo'),
  };
}

/** One line for the conversation: where the objective stands and, when it matters, what it needs. */
export function objectiveLineText(view: WorkstreamObjectiveView): string | null {
  const { objective } = view;
  switch (objective?.status) {
    case 'draft': return '协调者提议了一个目标，等你同意';
    case 'active':
      return view.waiting === 'person' ? '目标在等你处理待决定的事项'
        : `目标推进中 · 自动推进 ${objective.followUps}/${objective.limits.maxFollowUps} 次`;
    case 'proposed': return '协调者报告目标已达成，请核对证据';
    case 'paused': return objective.pauseReason === 'person' ? '目标已暂停' : `目标已暂停：${pauseText(objective)}`;
    default: return null;
  }
}

export interface ObjectiveDraft { goal: string; criteria: string; maxFollowUps: string; maxHours: string; maxAgentTurns: string; resumeOnRestart: boolean }

export function draftFromObjective(view: WorkstreamObjectiveView): ObjectiveDraft {
  const limits = view.objective?.limits ?? DEFAULT_LIMITS;
  const text = (value: number | null) => (value === null ? '' : String(value));
  return {
    goal: view.goal, criteria: view.objective?.criteria.join('\n') ?? '',
    maxFollowUps: String(limits.maxFollowUps), maxHours: text(limits.maxHours), maxAgentTurns: text(limits.maxAgentTurns),
    resumeOnRestart: view.objective?.resumeOnRestart ?? view.resumeByDefault ?? false,
  };
}

export type ParsedObjectiveDraft =
  | { ok: true; value: { goal: string; criteria: string[]; limits: WorkstreamObjectiveLimits; resumeOnRestart: boolean } }
  | { ok: false; error: string };

/** One criterion per line; an empty optional limit means no limit. */
export function parseObjectiveDraft(draft: ObjectiveDraft): ParsedObjectiveDraft {
  const fail = (error: string): ParsedObjectiveDraft => ({ ok: false, error });
  const goal = draft.goal.trim();
  if (!goal) return fail('请写明目标。');
  if (goal.length > OBJECTIVE_FORM_LIMITS.goal) return fail(`目标不超过 ${OBJECTIVE_FORM_LIMITS.goal} 字。`);
  const criteria = draft.criteria.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (criteria.length === 0) return fail('至少写一条验收标准。');
  if (criteria.length > OBJECTIVE_FORM_LIMITS.criteria) return fail(`验收标准最多 ${OBJECTIVE_FORM_LIMITS.criteria} 条，现在有 ${criteria.length} 条。`);
  if (criteria.some((line) => line.length > OBJECTIVE_FORM_LIMITS.criterion)) return fail(`每条验收标准不超过 ${OBJECTIVE_FORM_LIMITS.criterion} 字。`);
  const number = (text: string) => (text.trim() ? Number(text.trim()) : null);
  const maxFollowUps = number(draft.maxFollowUps);
  const maxHours = number(draft.maxHours);
  const maxAgentTurns = number(draft.maxAgentTurns);
  if (maxFollowUps === null || !Number.isInteger(maxFollowUps) || maxFollowUps < 1 || maxFollowUps > 200) return fail('自动推进次数是 1 到 200 之间的整数。');
  if (maxHours !== null && !(maxHours > 0 && maxHours <= 720)) return fail('最长时间要大于 0，且不超过 720 小时；留空表示不限。');
  if (maxAgentTurns !== null && !(Number.isInteger(maxAgentTurns) && maxAgentTurns >= 1 && maxAgentTurns <= 10_000)) {
    return fail('子 Agent 轮次是 1 到 10000 之间的整数；留空表示不限。');
  }
  return { ok: true, value: { goal, criteria, limits: { maxFollowUps, maxHours, maxAgentTurns }, resumeOnRestart: draft.resumeOnRestart } };
}
