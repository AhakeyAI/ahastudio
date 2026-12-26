// Mod+K palette: category tabs and the time-range filter in its footer.

export type QuickJumpCategory = 'all' | 'sessions' | 'records' | 'pages' | 'settings' | 'actions';

export const QUICK_JUMP_CATEGORIES: ReadonlyArray<{ id: QuickJumpCategory; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'sessions', label: '会话' },
  { id: 'records', label: '记录' },
  { id: 'pages', label: '页面' },
  { id: 'settings', label: '设置' },
  { id: 'actions', label: '操作' },
];

export function nextQuickJumpCategory(current: QuickJumpCategory, delta: -1 | 1): QuickJumpCategory {
  const index = QUICK_JUMP_CATEGORIES.findIndex((item) => item.id === current);
  const count = QUICK_JUMP_CATEGORIES.length;
  return QUICK_JUMP_CATEGORIES[(Math.max(0, index) + delta + count) % count].id;
}

export function showsQuickJumpCategory(active: QuickJumpCategory, group: Exclude<QuickJumpCategory, 'all'>): boolean {
  return active === 'all' || active === group;
}

export type QuickJumpRange = '7' | '30' | '90' | 'all';

export const QUICK_JUMP_RANGES: ReadonlyArray<{ value: QuickJumpRange; label: string }> = [
  { value: '7', label: '7天' },
  { value: '30', label: '30天' },
  { value: '90', label: '90天' },
  { value: 'all', label: '全部' },
];

export const QUICK_JUMP_RANGE_KEY = 'aha.quickJump.range';

export function readQuickJumpRange(storage: { getItem(key: string): string | null }): QuickJumpRange {
  const raw = storage.getItem(QUICK_JUMP_RANGE_KEY);
  return QUICK_JUMP_RANGES.some((item) => item.value === raw) ? (raw as QuickJumpRange) : '30';
}

/** An entry with no known time always passes: the range narrows history, it never hides live work. */
export function withinQuickJumpRange(at: number | null | undefined, range: QuickJumpRange, now: number): boolean {
  if (range === 'all' || typeof at !== 'number' || !Number.isFinite(at)) return true;
  return now - at <= Number(range) * 86_400_000;
}
