export const roomTools = {
  files: '文件', snapshots: '快照', memory: '记忆', agents: '助理', graph: '关系图',
  board: '公告', docs: '共享文档', tasks: '清单', settings: '工作流设置', screen: '画面',
  archive: '目录归档', changes: '变更', worktrees: '工作树',
};
export type RoomTool = keyof typeof roomTools;

// 'tasks' is the primary group here and the list panel at the business boundary.
export const entries = { ...roomTools, tasks: '任务', list: roomTools.tasks, version: '版本', collab: '协作' };
export type RoomEntry = keyof typeof entries;
export const defaultSlots = ['files', 'tasks', 'version', 'collab'] as const;
export const projectTools = ['settings', 'archive', 'screen'] as const;
const primary = [...defaultSlots, ...projectTools] as const;
export type Primary = typeof primary[number];
type Slots = readonly Primary[];

export function slotLabel(id: Primary) {
  return id === 'settings' ? '设置' : id === 'archive' ? '归档' : entries[id];
}
const groups = {
  tasks: ['list', 'agents', 'graph'],
  version: ['snapshots', 'changes', 'worktrees'],
  collab: ['board', 'docs', 'memory'],
} satisfies Record<string, RoomEntry[]>;
type Group = keyof typeof groups;
const groupIds = Object.keys(groups) as Group[];
function parent(id: RoomEntry) {
  return groupIds.find(group => group === id || (groups[group] as RoomEntry[]).includes(id));
}
type Context = { gitReady: boolean; offline: boolean };
const available = (id: RoomEntry, ctx: Context) => ctx.offline ? id === 'archive'
  : ctx.gitReady || (id !== 'changes' && id !== 'worktrees');
export function childrenOf(id: RoomEntry, ctx: Context): RoomEntry[] {
  return Object.hasOwn(groups, id) ? groups[id as Group].filter(child => available(child, ctx)) : [];
}

function owner(id: RoomEntry): Primary {
  return parent(id) ?? id as Primary;
}

export const slotsKey = 'aha.discussion.infoSlots.v2';
export function saveSlots(saved: Slots) {
  try { localStorage.setItem(slotsKey, JSON.stringify(saved)); }
  catch { /* The shell keeps the global layout in memory across room changes. */ }
}

export function readSlots(migrate = false): Slots {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(slotsKey) ?? 'null');
    if (Array.isArray(data) && data.length === 4 && new Set(data).size === 4 &&
        data.every(id => typeof id === 'string' && Object.hasOwn(entries, id))) {
      // Legacy pins may include multiple leaves of the same group. Keep its first position.
      const saved = [...new Set([...data.map(owner), ...defaultSlots])].slice(0, 4);
      if (migrate && saved.some((id, i) => id !== data[i])) saveSlots(saved);
      return saved;
    }
  } catch { /* Storage is optional. */ }
  return defaultSlots;
}

export type RoomTabs = {
  selected?: Primary;
  last: Partial<Record<Group, RoomEntry>>;
  saved: Slots;
  undo: Slots[];
  more: boolean;
};
export function initialTabs(saved: Slots = readSlots()): RoomTabs {
  return { saved, last: {}, undo: [], more: false };
}
export function closeCatalog(state: RoomTabs): RoomTabs {
  return { ...state, more: false };
}
export function switchTo(state: RoomTabs, id: RoomEntry): RoomTabs {
  const group = parent(id);
  const last = group && group !== id ? { ...state.last, [group]: id } : state.last;
  return { ...closeCatalog(state), selected: owner(id), last };
}
export function roomTabs(state: RoomTabs, ctx: Context) {
  const slots: Slots = ctx.offline ? ['archive'] : state.saved;
  const active = ctx.offline ? 'archive' : state.selected ?? slots[0];
  const children = childrenOf(active, ctx);
  const remembered = state.last[active as Group];
  const leaf = remembered && children.includes(remembered) ? remembered : children[0] ?? active;
  const visibleTool: RoomTool = leaf === 'list' ? 'tasks' : leaf as RoomTool;
  const catalog = ctx.offline ? [] : [...slots, ...primary.filter(id => !slots.includes(id))];
  const layout = (saved: Slots, undo = [...state.undo, state.saved]): RoomTabs => ({
    ...state, selected: active, saved, undo, more: false,
  });
  const placeSlot = (src: Primary, index: number): RoomTabs => {
    if (!catalog.includes(src) || !slots[index]) return state;
    const from = slots.indexOf(src);
    if (from === index) return closeCatalog(state);
    const saved = slots.slice();
    if (from >= 0) saved[from] = saved[index];
    saved[index] = src;
    return layout(saved);
  };
  const previous = state.undo.at(-1);
  return {
    slots, active, catalog, ctx, visibleTool,
    secondary: children.length > 1 ? children : [],
    more: !ctx.offline && state.more,
    temporary: !slots.includes(active),
    toggleMore: (): RoomTabs => ({ ...state, more: !state.more }),
    close: () => closeCatalog(state),
    pick: (id: RoomEntry) => switchTo(state, id),
    placeSlot,
    undoLayout: () => !ctx.offline && previous ? layout(previous, state.undo.slice(0, -1)) : closeCatalog(state),
    restoreDefault: () => ctx.offline || defaultSlots.every((id, i) => state.saved[i] === id)
      ? closeCatalog(state) : layout(defaultSlots),
  };
}

export type RoomCounts = { tasks: number; asks: number; running: number; waiting: number };
export function roomBadge(id: RoomEntry, counts: RoomCounts, changes: number) {
  const count = id === 'agents' ? counts.running : id === 'tasks' || id === 'list' ? counts.tasks
    : id === 'version' || id === 'changes' ? changes : 0;
  const warn = id === 'tasks' ? counts.waiting + counts.asks
    : id === 'agents' ? counts.waiting : id === 'list' ? counts.asks : 0;
  return { count, warn };
}
export function moreAlert(slots: Slots, counts: RoomCounts) {
  return !slots.includes('tasks') && !!(counts.tasks || counts.running || counts.waiting || counts.asks);
}
