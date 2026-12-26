import type { SessionBrainContext } from '../types';

export interface BrainContextRow { id: string; title: string; note: string; lines: string[] }
export interface BrainContextView {
  label: string;
  tooltip: string;
  included: BrainContextRow[];
  /** How often the model itself read and wrote memory in the loaded turns; '' when never. */
  use: string;
}

/** The composer chip for the memory files this thread loaded at start; null when none. */
export function brainContextView(
  context: SessionBrainContext | null | undefined, used?: { reads: number; writes: number } | null,
): BrainContextView | null {
  const use = used && used.reads + used.writes > 0 ? `模型查阅记忆 ${used.reads} 次，写入 ${used.writes} 次` : '';
  if (!context?.included.length && !use) return null;
  const included = (context?.included ?? []).map((item) => ({
    id: item.id,
    title: item.title,
    note: item.note ?? '',
    lines: item.lines ?? [],
  }));
  const summary = included.map((item) => (item.note ? `${item.title}（${item.note}）` : item.title)).join('、');
  return {
    label: '记忆',
    tooltip: [summary && `本会话已加载：${summary}`, use].filter(Boolean).join('；') + '（仅本地可见）',
    included,
    use,
  };
}
