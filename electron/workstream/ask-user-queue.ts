import { workstreamEntityId, type WorkstreamStore } from './workstream-store.js';
import {
  WorkstreamError,
  type AskUserAnswers,
  type AskUserQuestionItem,
  type AskUserQueueItem,
} from './workstream-types.js';

export const ASK_USER_MAX_QUESTIONS = 4;
export const ASK_USER_MIN_OPTIONS = 2;
export const ASK_USER_MAX_OPTIONS = 4;
export const ASK_USER_HEADER_MAX = 12;
export const ASK_USER_DETAILED_CONTEXT_MAX = 16_000;

// Persist the original request beside every projection, including delivery
// receipts. Neither the sender label nor an agent's later assignment is proof.
export function askRefs(item: AskUserQueueItem) {
  return [{ type: 'ask' as const, value: item.id },
    ...(item.taskId ? [{ type: 'task' as const, value: item.taskId }] : [])];
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new WorkstreamError('invalid_argument', `${field} 不能为空。`);
  if (value.trim().length > max) throw new WorkstreamError('invalid_argument', `${field} 过长（上限 ${max} 字符）。`);
  return value.trim();
}

export function validateAskUserQuestions(questions: unknown): AskUserQuestionItem[] {
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > ASK_USER_MAX_QUESTIONS) {
    throw new WorkstreamError('invalid_argument', `每次提问需要 1 到 ${ASK_USER_MAX_QUESTIONS} 个问题。`);
  }
  return questions.map((raw, index) => {
    const q = raw as Partial<AskUserQuestionItem> | null;
    if (!q || typeof q !== 'object') throw new WorkstreamError('invalid_argument', `问题 ${index + 1} 必须是对象。`);
    const header = requireText(q.header, `问题 ${index + 1} 的 header`, ASK_USER_HEADER_MAX);
    const question = requireText(q.question, `问题 ${index + 1} 的 question`, 1_000);
    const context = requireText(q.context, `问题 ${index + 1} 的 context`, 2_000);
    let detailedContext: string | undefined;
    if (q.detailedContext !== undefined && q.detailedContext !== null) {
      if (typeof q.detailedContext !== 'string') throw new WorkstreamError('invalid_argument', `问题 ${index + 1} 的 detailedContext 必须是字符串。`);
      // Markdown keeps its indentation; only trailing blank space is dropped.
      const trimmed = q.detailedContext.replace(/\s+$/u, '');
      if (trimmed.length > ASK_USER_DETAILED_CONTEXT_MAX) {
        throw new WorkstreamError('invalid_argument', `问题 ${index + 1} 的 detailedContext 过长（上限 ${ASK_USER_DETAILED_CONTEXT_MAX} 字符）。`);
      }
      if (trimmed.trim()) detailedContext = trimmed;
    }
    if (!Array.isArray(q.options) || q.options.length < ASK_USER_MIN_OPTIONS || q.options.length > ASK_USER_MAX_OPTIONS) {
      throw new WorkstreamError('invalid_argument', `问题 ${index + 1} 需要 ${ASK_USER_MIN_OPTIONS} 到 ${ASK_USER_MAX_OPTIONS} 个选项。`);
    }
    const labels = new Set<string>();
    const options = q.options.map((opt, oi) => {
      const label = requireText(opt?.label, `问题 ${index + 1} 选项 ${oi + 1} 的 label`, 80);
      const description = requireText(opt?.description, `问题 ${index + 1} 选项 ${oi + 1} 的 description`, 500);
      if (labels.has(label)) throw new WorkstreamError('invalid_argument', `问题 ${index + 1} 的选项重复：${label}`);
      labels.add(label);
      return { label, description };
    });
    return { header, question, context, ...(detailedContext ? { detailedContext } : {}), multiSelect: q.multiSelect === true, options };
  });
}

function validateAnswers(questions: AskUserQuestionItem[], answers: unknown): AskUserAnswers {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    throw new WorkstreamError('invalid_argument', 'answers 必须是按问题序号索引的对象。');
  }
  const out: AskUserAnswers = {};
  for (const key of Object.keys(answers)) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= questions.length) {
      throw new WorkstreamError('invalid_argument', `答复引用了不存在的问题：${key}`);
    }
  }
  questions.forEach((question, index) => {
    const raw = (answers as Record<string, unknown>)[index] as { selectedLabels?: unknown; customText?: unknown } | undefined;
    const selected = Array.isArray(raw?.selectedLabels) ? raw!.selectedLabels.map(String) : [];
    const customText = typeof raw?.customText === 'string' ? raw.customText.trim() : '';
    if (selected.length === 0 && !customText) {
      throw new WorkstreamError('invalid_argument', `问题 ${index + 1}（${question.header}）还没有答复。`);
    }
    if (!question.multiSelect && selected.length > 1) {
      throw new WorkstreamError('invalid_argument', `问题 ${index + 1}（${question.header}）只能单选。`);
    }
    const known = new Set(question.options.map((o) => o.label));
    const unknown = selected.filter((label) => !known.has(label));
    if (unknown.length > 0) {
      throw new WorkstreamError('invalid_argument', `问题 ${index + 1} 不存在选项：${unknown.join(', ')}`);
    }
    if (customText.length > 4_000) throw new WorkstreamError('invalid_argument', `问题 ${index + 1} 的自定义答复过长。`);
    out[index] = { selectedLabels: [...new Set(selected)], ...(customText ? { customText } : {}) };
  });
  return out;
}

export interface EnqueueAskUserInput {
  askedByAgentId: string;
  taskId?: string | null;
  questions: AskUserQuestionItem[];
  /**
   * Supersede the asker's still-pending questions for the same task (context changed), so the person
   * never answers a stale card. Explicit ids in `supersedes` are replaced regardless of group.
   */
  replacePending?: boolean;
  supersedes?: string[];
}

/** Drops settled cards from the in-memory queue: only pending cards stay resident (history pages from SQLite). */
function dropSettled(queue: AskUserQueueItem[], ids: ReadonlySet<string>): void {
  if (ids.size === 0) return;
  let kept = 0;
  for (const item of queue) if (!ids.has(item.id)) queue[kept++] = item;
  queue.length = kept;
}

/**
 * Non-blocking AskUser decision queue (I7). Enqueueing returns at once with the queue state; the
 * asker keeps working on unrelated branches. Persisted in `runtime.db` via `WorkstreamStore`; memory
 * holds only pending cards, answered / skipped / withdrawn / superseded ones are read through
 * `WorkstreamStore.askPage` (SQLite cursor pages).
 */
export class AskUserQueue {
  constructor(private readonly store: WorkstreamStore, private readonly now: () => number = () => Date.now()) {}

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  enqueue(workstreamId: string, input: EnqueueAskUserInput): { item: AskUserQueueItem; pending: AskUserQueueItem[]; superseded: string[] } {
    this.store.assertWritable(workstreamId);
    const questions = validateAskUserQuestions(input.questions);
    const asker = this.store.getAgent(workstreamId, input.askedByAgentId);
    if (!asker) throw new WorkstreamError('not_found', `Agent 不存在：${input.askedByAgentId}`);
    if (input.taskId !== undefined && input.taskId !== null && (typeof input.taskId !== 'string' || !input.taskId.trim())) {
      throw new WorkstreamError('invalid_argument', 'taskId 必须是非空字符串。');
    }
    const taskId = input.taskId ? input.taskId.trim() : null;
    if (taskId !== null && !this.store.hasTask(workstreamId, taskId)) {
      throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    }
    const explicit = new Set(input.supersedes ?? []);
    const item: AskUserQueueItem = {
      id: workstreamEntityId('ask'),
      workstreamId,
      askedByAgentId: asker.id,
      taskId,
      status: 'pending',
      questions,
      createdAt: this.nowIso(),
      answeredAt: null,
    };
    const superseded = this.store.runMutation(workstreamId, (state) => {
      for (const id of explicit) {
        if (!state.askUserQueue.some((q) => q.id === id && q.status === 'pending')) {
          throw new WorkstreamError('not_found', `待决问题不存在或已处理：${id}`);
        }
      }
      const replaced: string[] = [];
      for (const existing of state.askUserQueue) {
        if (existing.status !== 'pending') continue;
        const sameGroup = input.replacePending === true && existing.askedByAgentId === asker.id && existing.taskId === taskId;
        if (sameGroup || explicit.has(existing.id)) {
          existing.status = 'superseded';
          existing.supersededById = item.id;
          existing.answeredAt = item.createdAt;
          replaced.push(existing.id);
        }
      }
      dropSettled(state.askUserQueue, new Set(replaced));
      state.askUserQueue.push(item);
      this.store.stage({ method: 'enqueueAskUser', input: { workstreamId, id: item.id, askedByAgentId: asker.id,
        taskId, questions: questions.map(q => ({ ...q })), supersedes: replaced, at: Date.parse(item.createdAt) } });
      return replaced;
    });
    this.store.appendBoardEvent(workstreamId, {
      kind: 'ask-user',
      from: asker.handle,
      to: ['user'],
      taskId,
      summary: `@${asker.handle} 提出 ${questions.length} 个待拍板问题：${questions.map((q) => q.header).join(' / ')}` +
        (superseded.length ? `（替换 ${superseded.length} 个旧问题）` : ''),
      refs: askRefs(item),
    });
    return { item: clone(item), pending: this.listPending(workstreamId), superseded };
  }

  /** Pending cards in SQLite page order (createdAt, then id). */
  listPending(workstreamId: string): AskUserQueueItem[] {
    return this.store.listAskUserItems(workstreamId)
      .filter((i) => i.status === 'pending')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * The asker takes back still-pending cards (WithdrawAskUser). Checked inside one mutation, so a
   * card the person answered or skipped a moment earlier is never overwritten: it reports `not_found`.
   */
  withdraw(workstreamId: string, askIds: readonly string[], opts: { askedByAgentId?: string } = {}): {
    results: Array<{ askId: string; status: 'withdrawn' | 'not_found' }>;
    pending: AskUserQueueItem[];
  } {
    const ids = [...new Set(askIds.map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return { results: [], pending: this.listPending(workstreamId) };
    this.store.assertWritable(workstreamId);
    const at = this.nowIso();
    const { results, withdrawn } = this.store.runMutation(workstreamId, (state) => {
      const results: Array<{ askId: string; status: 'withdrawn' | 'not_found' }> = [];
      const withdrawn: AskUserQueueItem[] = [];
      for (const askId of ids) {
        const item = state.askUserQueue.find((q) => q.id === askId);
        const owned = !opts.askedByAgentId || item?.askedByAgentId === opts.askedByAgentId;
        if (!item || item.status !== 'pending' || !owned) {
          results.push({ askId, status: 'not_found' });
          continue;
        }
        item.status = 'withdrawn';
        item.answeredAt = at;
        withdrawn.push(clone(item));
        results.push({ askId, status: 'withdrawn' });
      }
      for (const item of withdrawn) this.store.stage({ method: 'settleAskUser', input: { workstreamId, id: item.id,
        byAgentId: item.askedByAgentId, status: 'withdrawn', at: Date.parse(at) } });
      dropSettled(state.askUserQueue, new Set(withdrawn.map((item) => item.id)));
      return { results, withdrawn };
    });
    if (withdrawn.length) {
      const asker = this.store.getAgent(workstreamId, withdrawn[0]!.askedByAgentId);
      this.store.appendBoardEvent(workstreamId, {
        kind: 'ask-user',
        from: asker?.handle ?? 'host',
        to: ['user'],
        taskId: withdrawn.length === 1 ? withdrawn[0]!.taskId : null,
        summary: `撤回 ${withdrawn.length} 个待拍板问题：${withdrawn.map((i) => i.questions.map((q) => q.header).join(' / ')).join('；')}`,
        refs: withdrawn.flatMap(askRefs),
      });
    }
    return { results, pending: this.listPending(workstreamId) };
  }

  /** A pending card (settled cards are no longer resident; see `WorkstreamStore.askPage`). */
  get(workstreamId: string, askId: string): AskUserQueueItem | null {
    return this.store.listAskUserItems(workstreamId).find((i) => i.id === askId) ?? null;
  }

  private settle(
    workstreamId: string,
    askId: string,
    apply: (item: AskUserQueueItem) => void,
  ): AskUserQueueItem {
    this.store.assertWritable(workstreamId);
    return this.store.runMutation(workstreamId, (state) => {
      const item = state.askUserQueue.find((i) => i.id === askId);
      if (!item) throw new WorkstreamError('not_found', `问题不存在或已处理：${askId}`);
      if (item.status !== 'pending') {
        throw new WorkstreamError('invalid_argument', `问题 ${askId} 已是 ${item.status}，不能再处理。`);
      }
      apply(item);
      item.answeredAt = this.nowIso();
      this.store.stage({ method: 'settleAskUser', input: { workstreamId, id: item.id, at: Date.parse(item.answeredAt),
        status: item.status as 'answered' | 'dismissed', answers: item.answers } });
      dropSettled(state.askUserQueue, new Set([item.id]));
      return clone(item);
    });
  }

  /** Records the person's answer; W1b's wake queue delivers it to the asker as a P0 wake. */
  answer(workstreamId: string, askId: string, answers: AskUserAnswers): AskUserQueueItem {
    const current = this.get(workstreamId, askId);
    if (!current) throw new WorkstreamError('not_found', `问题不存在或已处理：${askId}`);
    const validated = validateAnswers(current.questions, answers);
    const summary = `已答复：${current.questions.map((q, i) => `${q.header}=${[...validated[i]!.selectedLabels, validated[i]!.customText].filter(Boolean).join('、')}`).join('；')}`;
    const item = this.settle(workstreamId, askId, (live) => {
      live.status = 'answered';
      live.answers = validated;
    });
    this.store.appendBoardEvent(workstreamId, {
      kind: 'ask-user',
      from: 'user',
      taskId: item.taskId,
      summary: summary.length > 8000 ? `${summary.slice(0, 7999)}…` : summary,
      refs: askRefs(item),
    });
    return item;
  }

  /** The person skipped or cancelled the card; the asker proceeds on its own judgment. */
  dismiss(workstreamId: string, askId: string): AskUserQueueItem {
    const item = this.settle(workstreamId, askId, (live) => {
      live.status = 'dismissed';
    });
    this.store.appendBoardEvent(workstreamId, {
      kind: 'ask-user',
      from: 'user',
      taskId: item.taskId,
      summary: `已跳过问题：${item.questions.map((q) => q.header).join(' / ')}`,
      refs: askRefs(item),
    });
    return item;
  }
}
