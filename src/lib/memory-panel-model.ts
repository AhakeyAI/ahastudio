// Ported from stablyai/orca (9632b2a32d1) src/shared/bots/bot-memory-history-copy.ts,
// bot-memory-updated-note.ts and the tidy-up summary copy in BotTidyUpReview.tsx — MIT.
// See THIRD_PARTY_NOTICES.md. How the memory panel words facts, History rows, receipts and tidy-ups.
import type { MemoryHistoryRow, MemoryLineChange, MemorySalvageAnswer, MemoryTidyUpSummary } from '../types';

export type MemoryHistoryKind = 'tidy-up' | 'undo' | 'edit' | 'forget' | 'add' | 'import';

const DATED = /^\s*[-*]\s+(?:\d{4}-\d{2}-\d{2}(?:\s*[:\u2013\u2014-]\s*|\s+))?/;
const SOURCE = ' · from: ';

/** A line's words without its bullet, date or source mark. */
export function memoryLineText(line: string): string {
  const body = line.replace(DATED, '').trim();
  const at = body.lastIndexOf(SOURCE);
  return at > 0 ? body.slice(0, at).trim() : body;
}

/** The line without its bullet, for an opened change. */
export function memoryHistoryLine({ line }: MemoryLineChange): string {
  return line.replace(/^\s*[-*]\s+/, '').trim();
}

export function memoryHistoryKind({ by, change }: Pick<MemoryHistoryRow, 'by' | 'change'>): MemoryHistoryKind {
  if (by.kind === 'tidy-up') return 'tidy-up';
  if (by.kind === 'import') return 'import';
  if (by.kind === 'undo' || by.kind === 'kept') return 'undo';
  if (change.added.length > 0 && change.removed.length > 0) return 'edit';
  return change.removed.length > 0 ? 'forget' : 'add';
}

export function memoryHistorySummary({ by, change }: Pick<MemoryHistoryRow, 'by' | 'change'>): string {
  const { added, removed } = change;
  if (by.kind === 'tidy-up') return `整理了 ${added.length + removed.length} 行`;
  if (by.kind === 'import') return `从旧项目记忆导入 ${added.length} 条`;
  if (by.kind === 'kept') return added.length === 1 ? '保留了被另一会话覆盖的一行' : `保留了被其他会话覆盖的 ${added.length} 行`;
  if (by.kind === 'undo') return `撤回了 ${added.length + removed.length} 处修改`;
  if (added.length === 1 && removed.length <= 1) {
    return `${removed.length === 0 ? '新增' : '编辑'}：${memoryLineText(added[0]!.line)}`;
  }
  if (added.length === 0 && removed.length === 1) return `忘记：${memoryLineText(removed[0]!.line)}`;
  if (removed.length === 0) return `新增 ${added.length} 行`;
  return added.length === 0 ? `忘记 ${removed.length} 行` : `修改 ${added.length + removed.length} 行`;
}

/** Who made it, and whether it can be undone. */
export function memoryHistoryAuthor(row: Pick<MemoryHistoryRow, 'by' | 'chat' | 'undoable'>): string {
  const named = row.chat ? `会话「${row.chat}」` : '一个会话';
  const author = (() => {
    switch (row.by.kind) {
      case 'chat': return row.by.source ? `${named} · 来自 ${row.by.source}` : named;
      case 'kept': return `AhaStudio · ${named}覆盖了它`;
      case 'person': return '你';
      case 'agent': return `模型，在${named}`;
      case 'undo': return '撤回';
      case 'tidy-up': return '定期整理 · 撤回会还原它对 MEMORY.md 的全部修改';
      case 'import': return '旧项目记忆（brain.json）';
    }
  })();
  return row.undoable ? author : `${author} · 含敏感值，不能撤回`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function memoryDayLabel(at: number, now: Date): string {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (at >= today) return '今天';
  if (at >= today - DAY_MS) return '昨天';
  const date = new Date(at);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

export function groupByDay<T extends { at: number }>(rows: readonly T[], now: Date): { day: string; rows: T[] }[] {
  const groups: { day: string; rows: T[] }[] = [];
  for (const row of rows) {
    const day = memoryDayLabel(row.at, now);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.rows.push(row);
    else groups.push({ day, rows: [row] });
  }
  return groups;
}

export function memoryShortDate(date: string): string {
  const [, month, day] = date.split('-').map(Number);
  return `${month}月${day}日`;
}

export function tidyUpChangeCount(summary: Pick<MemoryTidyUpSummary, 'learned' | 'replaced' | 'filed' | 'moved' | 'merged'>): number {
  return summary.learned.length + summary.replaced.length + summary.filed.reduce((sum, { count }) => sum + count, 0) + summary.moved + summary.merged;
}

/** Each tidying change, as one line. */
export function tidiedLines(run: MemoryTidyUpSummary): string[] {
  return [
    ...(run.merged > 0 ? [`合并了 ${run.merged} 条重复`] : []),
    ...run.replaced.map((fact) => `标为已替代：${fact}`),
    ...run.filed.map(({ topic, count }) => `${count} 行移入 memory/${topic}.md`),
    ...(run.moved > 0 ? [`${run.moved} 行旧内容移入 memory/archive.md`] : []),
  ];
}

export function memoryClock(at: number, now = new Date()): string {
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return `${memoryDayLabel(at, now)} ${time}`;
}

/** "今天 03:12 · 读了 4 个会话 · 用时 2 分钟". */
export function tidyUpRunMeta(run: MemoryTidyUpSummary, withChats = true): string {
  const minutes = Math.max(1, Math.round(run.tookMs / 60_000));
  return [memoryClock(run.at), ...(withChats ? [`读了 ${run.chats} 个会话`] : []), `用时 ${minutes} 分钟`].join(' · ');
}

export const TIDY_UP_HALF_HOURS: readonly string[] = Array.from({ length: 48 }, (_, slot) =>
  `${String(Math.floor(slot / 2)).padStart(2, '0')}:${slot % 2 ? '30' : '00'}`);

/** A receipt row's text: the whole value hidden where it looks secret or was redacted. */
export function memoryReceiptValue(value: string): string {
  return /\[redacted[^\]]*\]|<redacted>/i.test(value) ? '内容已隐藏' : value;
}

type MemoryUpdatedNote = { added: string[]; removed: string[]; topics: string[]; restored?: string[]; keptOut?: string[] };

export function memoryUpdatedRows(note: MemoryUpdatedNote) {
  const rows = (change: 'added' | 'removed' | 'noteChanged' | 'restored' | 'keptOut', lines: string[]) =>
    lines.map((line, index) => ({ change, key: `${change}:${index}`, text: change === 'noteChanged' ? line : memoryReceiptValue(memoryLineText(line)) }));
  return [...rows('added', note.added), ...rows('removed', note.removed), ...rows('noteChanged', note.topics),
    ...rows('restored', note.restored ?? []), ...rows('keptOut', note.keptOut ?? [])];
}

export function memoryUpdatedSummary(note: MemoryUpdatedNote): string {
  const parts = [note.added.length && `新增 ${note.added.length} 条`, note.removed.length && `移出 ${note.removed.length} 条`,
    note.topics.length && `${note.topics.length} 个主题文件`, note.restored?.length && `放回 ${note.restored.length} 条`,
    note.keptOut?.length && `拦下 ${note.keptOut.length} 条`].filter(Boolean);
  return `记忆已更新${parts.length ? ` · ${parts.join('，')}` : ''}`;
}

/** Whether a Quick add has a fact's words (not only a bullet or separator). */
export function memoryFactHasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text.replace(/^\s*[-*]\s+/, ''));
}

export const MEMORY_KIND_LABELS: Record<string, string> = {
  rule: '规则', preference: '偏好', decision: '决策', lesson: '经验', fact: '事实',
};

/** The toast after the person answered a salvage proposal. */
export function salvageAnswerSummary(answered: MemorySalvageAnswer): string {
  const parts = [answered.kept > 0 ? `已放回 ${answered.kept} 条` : '没有放回任何一条'];
  if (answered.already > 0) parts.push(`${answered.already} 条已在记忆中`);
  if (answered.unrestorable > 0) parts.push(`${answered.unrestorable} 条太长或含敏感信息，没有放回`);
  if (answered.declined > 0) parts.push(`${answered.declined} 条不再提起`);
  return parts.join('，');
}

/** How long a salvage proposal stays open. */
export function salvageDueLabel(expiresAt: number, now = Date.now()): string {
  const days = Math.ceil((expiresAt - now) / (24 * 60 * 60 * 1000));
  return days <= 0 ? '今天过期' : days === 1 ? '明天过期' : `${days} 天后过期`;
}
