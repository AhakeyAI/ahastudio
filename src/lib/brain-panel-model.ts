// Pure logic for the right-panel project memory tool. Every write is a /brain command string that
// goes through the same IPC and identity checks as a command the person types in a conversation.
import type { BrainAction, BrainChangeCard, BrainOverview, BrainOverviewChange, BrainOverviewItem } from '../types';
import type { DiffLine } from './git-panel-model';

export type BrainFilter = 'active' | 'pending' | 'review' | 'idle' | 'all';

export const BRAIN_FILTERS: ReadonlyArray<{ id: BrainFilter; label: string; hint: string }> = [
  { id: 'active', label: '生效', hint: '当前会话会附带给模型的记忆' },
  { id: 'pending', label: '待审', hint: '需要你批准或驳回的候选' },
  { id: 'review', label: '需复核', hint: '依据的代码已变化，需要你复核' },
  { id: 'idle', label: '久未使用', hint: '生效中，但 60 天内没有提供给任何模型，可以考虑撤销或改写标题' },
  { id: 'all', label: '全部', hint: '包括已驳回和已撤销的条目' },
];

/** Opens on the queue that needs the person: review first, then pending, else what is in effect. */
export function defaultBrainFilter(overview: BrainOverview | null): BrainFilter {
  if (!overview) return 'active';
  if (overview.counts.review > 0) return 'review';
  if (overview.counts.pending > 0) return 'pending';
  return 'active';
}

export function matchesBrainFilter(item: BrainOverviewItem, filter: BrainFilter): boolean {
  if (filter === 'active') return item.active;
  if (filter === 'pending') return item.card.status === 'pending';
  if (filter === 'review') return item.review;
  if (filter === 'idle') return item.idle === true;
  return true;
}

export function filterBrainItems(items: readonly BrainOverviewItem[], filter: BrainFilter, query: string): BrainOverviewItem[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((item) => {
    if (!matchesBrainFilter(item, filter)) return false;
    if (!terms.length) return true;
    const { card } = item;
    const haystack = [card.title, card.body ?? '', card.short, card.scope, card.kind, ...card.tags].join('\n').toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

/**
 * Change proposals belong to the pending queue: they wait on the person like new candidates do. A search
 * shows matching ones under any filter, so looking an entry up never hides a change waiting on it.
 */
export function filterBrainChanges(changes: readonly BrainOverviewChange[] | undefined, filter: BrainFilter, query: string): BrainOverviewChange[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!changes?.length || (filter !== 'pending' && !terms.length)) return [];
  return changes.filter(({ change }) => {
    if (!terms.length) return true;
    const haystack = [change.target.title, change.short, change.target.short, change.reason ?? '',
      change.before?.title ?? '', change.before?.body ?? '', change.after?.title ?? '', change.after?.body ?? '',
      CHANGE_LABELS[change.action].heading, change.replacement?.title ?? '', change.scope?.before ?? '', change.scope?.after ?? '',
      ...(change.added ?? [])].join('\n').toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

/** The proposing model's name, without the "模型提议 · " prefix the host puts on every change card. */
export function changeProposer(change: BrainChangeCard): string {
  return change.source.replace(/^模型提议 · /, '');
}

/** "提供 3 次 · 读取 1 次 · 最近 5 天前": how models have used one entry; null when never. */
export function brainUsageText(item: BrainOverviewItem, now: number): string | null {
  const used = item.usage;
  if (!used) return item.idle ? '确认后还没有提供给过模型' : null;
  const days = Math.max(0, Math.floor((now - used.lastAt) / 86_400_000));
  return [
    used.shown ? `提供 ${used.shown} 次` : '',
    used.read ? `模型读取正文 ${used.read} 次` : '',
    used.quoted ? `本人引用 ${used.quoted} 次` : '',
    used.dismissed ? `你标记不相关 ${used.dismissed} 次` : '',
    days === 0 ? '最近今天' : `最近 ${days} 天前`,
  ].filter(Boolean).join(' · ');
}

/** List rows under their layer: the person's cross-project preferences first, then this project. One group gets no heading. */
export function groupBrainItems(items: readonly BrainOverviewItem[]): { heading: string | null; items: BrainOverviewItem[] }[] {
  const everywhere = items.filter((item) => item.global);
  const local = items.filter((item) => !item.global);
  if (!everywhere.length || !local.length) return items.length ? [{ heading: everywhere.length ? '全局偏好 · 所有项目' : null, items: [...items] }] : [];
  return [{ heading: '全局偏好 · 所有项目', items: everywhere }, { heading: '本项目', items: local }];
}

/** Tab badge: entries waiting on the person (pending plus needs-review). */
export function brainBadge(overview: BrainOverview | null): { count: number; warn: boolean } | null {
  if (!overview) return null;
  const waiting = overview.counts.pending + overview.counts.review;
  return waiting > 0 ? { count: waiting, warn: true } : null;
}

export function brainBadgeTitle(overview: BrainOverview | null): string {
  if (!overview) return 'Memory · 项目记忆';
  const { active, pending, review } = overview.counts;
  return ['Memory · 项目记忆', `${active} 条生效`, pending ? `${pending} 条待审` : '', review ? `${review} 条需复核` : '']
    .filter(Boolean).join(' · ');
}

/** A nudge above the composer: new model candidates to review, or active memory whose code moved. */
export interface BrainNotice {
  kind: 'proposals' | 'changes' | 'review';
  /** Entries this notice covers; dismissing hides it until an entry outside this set appears. */
  keys: string[];
  title: string;
  detail: string;
  action: string;
  filter: BrainFilter;
  entryId?: string;
  /** A single candidate can be settled in place with the same commands its card offers. */
  quick?: { approve: string; reject: string };
}

const quoted = (titles: string[], total: number) =>
  titles.map((title) => `「${title.length > 24 ? title.slice(0, 23) + '…' : title}」`).join('、') + (total > titles.length ? ` 等 ${total} 条` : '');

export function brainNotices(overview: BrainOverview | null, dismissed: ReadonlySet<string>): BrainNotice[] {
  if (!overview || overview.status === 'new') return [];
  const notices: BrainNotice[] = [];
  const proposals = overview.items.filter((item) => item.card.status === 'pending' && item.proposedBy);
  if (proposals.some((item) => !dismissed.has(item.card.id))) {
    const by = [...new Set(proposals.map((item) => item.proposedBy!))];
    const quick = proposals.length === 1 ? quickActions(proposals[0]!) : undefined;
    notices.push({
      kind: 'proposals', keys: proposals.map((item) => item.card.id),
      title: `${by.length === 1 ? by[0] + ' ' : '模型'}提议了 ${proposals.length} 条项目记忆候选`,
      detail: `${quoted(proposals.slice(0, 2).map((item) => item.card.title), proposals.length)} · 你批准前不会提供给任何模型`,
      filter: 'pending',
      ...(proposals.length === 1 ? { entryId: proposals[0]!.card.id } : {}),
      ...(quick ? { quick, action: '查看全文' } : { action: '去审核' }),
    });
  }
  // Changes to confirmed memory are only announced: the person decides after seeing the before and after.
  const changes = (overview.changes ?? []).filter((row) => row.change.status === 'pending').map((row) => row.change);
  const changeKey = (change: BrainChangeCard) => `${change.id}@r${change.revision}`;
  if (changes.some((change) => !dismissed.has(changeKey(change)))) {
    const by = [...new Set(changes.map(changeProposer))];
    notices.push({
      kind: 'changes', keys: changes.map(changeKey),
      title: `${by.length === 1 ? by[0] + ' ' : '模型'}建议${changes.some(isMaintenanceChange) ? '维护' : '修改'} ${changes.length} 条已确认记忆`,
      detail: `${quoted(changes.slice(0, 2).map((change) => change.target.title), changes.length)} · 你采纳前原条目保持不变`,
      action: '查看变更', filter: 'pending',
      ...(changes.length === 1 ? { entryId: changes[0]!.id } : {}),
    });
  }
  const review = overview.items.filter((item) => item.review);
  if (review.some((item) => !dismissed.has(`${item.card.id}@${item.card.revision}`))) {
    notices.push({
      kind: 'review', keys: review.map((item) => `${item.card.id}@${item.card.revision}`),
      title: `${review.length} 条已确认记忆的依据已变化`,
      detail: `${quoted(review.slice(0, 2).map((item) => item.card.title), review.length)} · 复核前暂不提供给模型`,
      action: '去复核', filter: 'review',
      ...(review.length === 1 ? { entryId: review[0]!.card.id } : {}),
    });
  }
  return notices;
}

function quickActions(item: BrainOverviewItem): BrainNotice['quick'] {
  const find = (word: string) => item.actions.find((action) => new RegExp(`^/brain (?:me )?${word} `).test(action.command))?.command;
  const approve = find('approve');
  const reject = find('reject');
  return approve && reject ? { approve, reject } : undefined;
}

type Built = { ok: true; command: string } | { ok: false; error: string };
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export function proposeCommand(title: string, body: string, everywhere = false): Built {
  const head = oneLine(title);
  const reason = body.trim();
  if (!head) return { ok: false, error: '请填写标题。' };
  if (head.includes('|')) return { ok: false, error: '标题不能包含 | 符号。' };
  if (head.length > 200) return { ok: false, error: '标题限 200 字。' };
  if (reason.length > 8192) return { ok: false, error: '正文限 8192 字。' };
  // A preference for every project goes to the person's own layer.
  const base = everywhere ? '/brain me propose' : '/brain propose';
  return { ok: true, command: reason ? `${base} ${head} | ${reason}` : `${base} ${head}` };
}

/** Approves a candidate, carrying only the wording the person changed; `prefix` is `/brain` or `/brain me`. */
export function approveCommand(prefix: string, ref: string, original: { title: string; body: string }, title: string, body: string): Built {
  return wordingCommand(`${prefix} approve ${ref}`, original, title, body, true);
}

/** One revision for whatever the person changed in a confirmed entry's title and body. */
export function rewriteCommand(prefix: string, ref: string, original: { title: string; body: string }, title: string, body: string): Built {
  return wordingCommand(`${prefix} rewrite ${ref}`, original, title, body, false);
}

function wordingCommand(base: string, original: { title: string; body: string }, title: string, body: string, allowUnchanged: boolean): Built {
  const head = oneLine(title);
  const text = body.trim();
  if (!head) return { ok: false, error: '标题不能为空。' };
  if (head.includes('|')) return { ok: false, error: '标题不能包含 | 符号。' };
  if (head.length > 200) return { ok: false, error: '标题限 200 字。' };
  if (!text) return { ok: false, error: '正文不能为空。' };
  if (text.length > 8192) return { ok: false, error: '正文限 8192 字。' };
  const newTitle = head === oneLine(original.title) ? '' : head;
  const newBody = text === original.body.trim() ? '' : text;
  if (!newTitle && !newBody) return allowUnchanged ? { ok: true, command: base } : { ok: false, error: '没有改动。' };
  return { ok: true, command: `${base} ${newTitle} | ${newBody}`.replace(/ {2}/g, ' ').trimEnd() };
}

/** The person's own pending preferences (written or imported, not model proposals): enough of them to approve together. */
export function ownPendingPreferences(items: readonly BrainOverviewItem[]): number {
  return items.filter((item) => item.global && item.card.status === 'pending' && !item.proposedBy && !item.batch).length;
}

/** Imports preferences exported on another machine; the host validates the JSON. */
export function importCommand(text: string): Built {
  const json = text.trim();
  if (!json) return { ok: false, error: '请粘贴导出的 JSON。' };
  if (json.length > 11000) return { ok: false, error: '内容过长，请分批导入（每次约 1 万字以内）。' };
  return { ok: true, command: `/brain me import ${json}` };
}

/** Rejecting with a reason teaches the proposing model; without one it is a plain rejection. */
export function rejectCommand(ref: string, reason: string): Built {
  const why = oneLine(reason);
  if (why.length > 200) return { ok: false, error: '原因限 200 字。' };
  return { ok: true, command: why ? `/brain reject ${ref} ${why}` : `/brain reject ${ref}` };
}

export function retitleCommand(ref: string, title: string): Built {
  const head = oneLine(title);
  if (!head) return { ok: false, error: '标题不能为空。' };
  if (head.length > 200) return { ok: false, error: '标题限 200 字。' };
  return { ok: true, command: `/brain retitle ${ref} ${head}` };
}

export function editCommand(ref: string, body: string): Built {
  const text = body.trim();
  if (!text) return { ok: false, error: '正文不能为空。' };
  if (text.length > 8192) return { ok: false, error: '正文限 8192 字。' };
  return { ok: true, command: `/brain edit ${ref} ${text}` };
}

export interface BrainScopeDraft { branch: string; platform: string; task: string }

export function scopeDraft(scope: { branch?: string; platform?: string; task?: string } | undefined): BrainScopeDraft {
  return { branch: scope?.branch ?? '', platform: scope?.platform ?? '', task: scope?.task ?? '' };
}

export function scopeCommand(ref: string, draft: BrainScopeDraft): Built {
  const tokens: string[] = [];
  for (const key of ['branch', 'platform', 'task'] as const) {
    const value = draft[key].trim();
    if (!value) continue;
    if (/\s/.test(value)) return { ok: false, error: '范围值不能包含空格。' };
    tokens.push(`${key}=${value}`);
  }
  return { ok: true, command: `/brain scope ${ref} ${tokens.join(' ') || 'project'}` };
}

export function rankCommand(ref: string, hardConstraint: boolean, alwaysOn: boolean, priority: number): Built {
  if (!Number.isInteger(priority) || priority < 0 || priority > 100) return { ok: false, error: '优先级为 0–100 的整数。' };
  return { ok: true, command: `/brain rank ${ref} ${hardConstraint ? 1 : 0} ${alwaysOn ? 1 : 0} ${priority}` };
}

type Wording = { title: string; body: string };

/**
 * Before/after rows for one change proposal: a title section and a body section, each a line diff,
 * in the shape the shared diff renderer draws.
 */
export function brainChangeRows(before: Wording, after: Wording): DiffLine[] {
  const rows: DiffLine[] = [];
  const section = (heading: string, old: string[], next: string[]) => {
    rows.push({ kind: 'hunk', text: heading, oldLine: null, newLine: null });
    let oldLine = 0;
    let newLine = 0;
    for (const [kind, text] of lineDiff(old, next)) {
      if (kind !== 'add') oldLine++;
      if (kind !== 'del') newLine++;
      rows.push({ kind, text, oldLine: kind === 'add' ? null : oldLine, newLine: kind === 'del' ? null : newLine });
    }
  };
  section('标题', [before.title], [after.title]);
  const lines = (text: string) => text.replace(/\r\n/g, '\n').split('\n');
  section('正文', lines(before.body), lines(after.body));
  return rows;
}

// Past this many cells the middle is shown as removed then added instead of aligned.
const LCS_LIMIT = 250_000;

function lineDiff(a: readonly string[], b: readonly string[]): Array<['context' | 'del' | 'add', string]> {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const out: Array<['context' | 'del' | 'add', string]> = a.slice(0, start).map((line) => ['context', line]);
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > LCS_LIMIT) {
    midA.forEach((line) => out.push(['del', line]));
    midB.forEach((line) => out.push(['add', line]));
  } else {
    // lengths[i][j]: longest common subsequence of midA[i..] and midB[j..].
    const lengths = Array.from({ length: midA.length + 1 }, () => new Array<number>(midB.length + 1).fill(0));
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        lengths[i]![j] = midA[i] === midB[j] ? lengths[i + 1]![j + 1]! + 1 : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) { out.push(['context', midA[i]!]); i++; j++; }
      else if (j >= midB.length || (i < midA.length && lengths[i + 1]![j]! >= lengths[i]![j + 1]!)) out.push(['del', midA[i++]!]);
      else out.push(['add', midB[j++]!]);
    }
  }
  a.slice(endA).forEach((line) => out.push(['context', line]));
  return out;
}

/** How a change proposal reads in a row and as a card heading. */
export const CHANGE_LABELS: Record<BrainChangeCard['action'], { prefix: string; heading: string }> = {
  update: { prefix: '改：', heading: '修改建议' },
  revoke: { prefix: '撤销：', heading: '撤销建议' },
  rescope: { prefix: '调整范围：', heading: '调整范围建议' },
};

/** True when an update only adds evidence and leaves the wording as it is. */
export function evidenceOnly(change: BrainChangeCard): boolean {
  return change.action === 'update' && Boolean(change.added?.length) &&
    (!change.before || !change.after || (change.before.title === change.after.title && change.before.body === change.after.body));
}

export function changePrefix(change: BrainChangeCard): string {
  return evidenceOnly(change) ? '补充依据：' : CHANGE_LABELS[change.action].prefix;
}

export function changeHeading(change: BrainChangeCard): string {
  return evidenceOnly(change) ? '补充依据建议' : CHANGE_LABELS[change.action].heading;
}

/** Added evidence, revocation and rescoping: what the maintenance switch governs. */
export function isMaintenanceChange(change: BrainChangeCard): boolean {
  return change.action !== 'update' || Boolean(change.added?.length);
}

/** The host offers adoption only while it may be applied now; with maintenance off a maintenance proposal never is. */
export function changeAdoptable(row: BrainOverviewChange): boolean {
  return row.actions.some((action) => action.command.startsWith('/brain approve '));
}

export function adoptLabel(change: BrainChangeCard, edited: boolean): string {
  if (change.preview) return edited ? '按修改预览' : '预览后采纳';
  return edited ? '按修改采纳' : '采纳';
}

export type ChangeTone = 'plain' | 'warn' | 'review';

/** The banner above one change proposal: what adopting does, or why it cannot be adopted now. */
export function changeHint(row: BrainOverviewChange, maintenance: boolean): { text: string; tone: ChangeTone } {
  const { change } = row;
  if (change.status !== 'pending') return { text: change.note ?? '这条建议已不能采纳。', tone: 'review' };
  if (isMaintenanceChange(change) && !maintenance) return { text: '维护功能已关闭：这条建议可以查看或驳回，暂不能采纳。', tone: 'warn' };
  if (change.evidence && change.evidence.state !== 'verified') {
    return { text: '原条目的依据' + (change.evidence.state === 'review' ? '需复核' : '无法核验') + '：请先复核原条目，或驳回这条建议。', tone: 'review' };
  }
  if (change.action === 'revoke') return { text: '撤销建议 · 采纳后这条记忆不再提供给模型；修订历史保留，之后可恢复为待审候选。采纳前需输入预览码。', tone: 'plain' };
  if (change.action === 'rescope') {
    return change.preview
      ? { text: '调整范围建议 · 范围会放宽或改变，采纳前需输入预览码确认。', tone: 'plain' }
      : { text: '调整范围建议 · 只缩小范围，可直接采纳。', tone: 'plain' };
  }
  if (change.added?.length) return { text: changeHeading(change) + ' · 采纳前需输入预览码，确认时会再次核验依据。', tone: 'plain' };
  return { text: '修改建议 · 采纳前原条目保持不变，采纳后从下一轮对话起生效', tone: 'plain' };
}

/** Pending project candidates with evidence that could replace a review entry; the host still checks both sides. */
export function linkCandidates(items: readonly BrainOverviewItem[], review: BrainOverviewItem): BrainOverviewItem[] {
  return items.filter((item) => item.card.status === 'pending' && !item.batch && !item.global &&
    item.card.refs.length > 0 && item.card.id !== review.card.id);
}

/** Replaces a review entry with one pending candidate: `/brain link <entry>@rN <candidate>@rN`. */
export function linkCommand(review: BrainOverviewItem, candidate: BrainOverviewItem | undefined): Built {
  if (!review.review || review.card.status !== 'confirmed' || review.global) return { ok: false, error: '只有需复核的项目记忆可以用候选更新。' };
  if (!candidate) return { ok: false, error: '请先选择一条候选。' };
  return { ok: true, command: `/brain link ${review.card.id}@r${review.card.revision} ${candidate.card.id}@r${candidate.card.revision}` };
}

/** Why adopting `candidate` onto `review` goes through a preview code: a wider reach or an inherited ranking. */
export function linkRisk(review: BrainOverviewItem, candidate: BrainOverviewItem | undefined): string | undefined {
  return candidate ? review.linkRisks?.[candidate.card.id] : undefined;
}

/** The host's restore button on a revoked entry, if maintenance is on. */
export function restoreAction(item: BrainOverviewItem): BrainAction | undefined {
  return item.actions.find((action) => /^\/brain (?:me )?restore /.test(action.command));
}
