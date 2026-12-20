import type { SessionBrainContext } from '../types';

export interface BrainContextRow { id: string; title: string; note: string; lines: string[] }
export interface BrainContextView {
  label: string;
  tooltip: string;
  included: BrainContextRow[];
}

/** The composer chip for the memory files this thread loaded at start; null when none. */
export function brainContextView(context: SessionBrainContext | null | undefined): BrainContextView | null {
  if (!context?.included.length) return null;
  const included = context.included.map((item) => ({
    id: item.id,
    title: item.title,
    note: item.note ?? '',
    lines: item.lines ?? [],
  }));
  const summary = included.map((item) => (item.note ? `${item.title}（${item.note}）` : item.title)).join('、');
  return {
    label: '记忆',
    tooltip: `本会话已加载：${summary}（仅本地可见）`,
    included,
  };
}
