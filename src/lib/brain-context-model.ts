import type { SessionBrainContext } from '../types';

export interface BrainContextRow { id: string; title: string; note: string }
export interface BrainContextView {
  label: string;
  tooltip: string;
  held: boolean;
  included: BrainContextRow[];
  withheld: BrainContextRow[];
  /** Relevant entries held back beyond the listed rows. */
  moreWithheld: number;
}

const STATE_NOTE = { review: '待复核', unknown: '依据未知' } as const;

/** The composer chip for the project memory the latest memory-loading turn carried; null when none. */
export function brainContextView(context: SessionBrainContext | null | undefined): BrainContextView | null {
  if (!context) return null;
  const included = context.included.map((item) => ({
    id: item.id, title: item.title, note: item.id.slice(0, 8) + (item.quoted ? ' · 本人引用' : ''),
  }));
  const withheld = context.withheld.map((item) => ({
    id: item.id, title: item.title, note: item.id.slice(0, 8) + ' · ' + STATE_NOTE[item.state ?? 'unknown'],
  }));
  const total = Math.max(context.withheldTotal, withheld.length);
  if (!included.length && !total) return null;
  const label = total ? `记忆 ${included.length} · ${total} 未附带` : `记忆 ${included.length}`;
  const tooltip = `最近一次随消息附带 ${included.length} 条项目记忆` +
    (total ? `，另有 ${total} 条相关记忆因依据待复核或未知而未附带` : '') + '（仅本地可见）';
  return { label, tooltip, held: total > 0, included, withheld, moreWithheld: total - withheld.length };
}
