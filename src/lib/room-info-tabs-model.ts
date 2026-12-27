export const roomTools = {
  files: '文件',
  snapshots: '快照',
  memory: '记忆',
  agents: '代理',
  graph: '关系图',
  board: '公告板',
  docs: '文档',
  tasks: '任务',
  screen: '画面',
  archive: '历史',
  changes: '变更',
  worktrees: '工作树',
};
export type RoomTool = keyof typeof roomTools;
export type RoomTabs = { extra: RoomTool[]; selected?: RoomTool };
export function roomTabs(state: RoomTabs, gitState: string | undefined, native: boolean, offline: boolean) {
  const ready = gitState === 'ready';
  const fixed: RoomTool[] = offline
    ? ['archive']
    : ready
      ? ['changes', 'files', 'memory']
      : ['files', 'snapshots', 'memory'];
  if (native && !offline) fixed.push('screen');
  const available = (Object.keys(roomTools) as RoomTool[]).filter((id) =>
    offline ? id === 'archive' : ready || !['changes', 'worktrees'].includes(id),
  );
  const opened = [...fixed, ...state.extra.filter((id) => available.includes(id) && !fixed.includes(id))];
  const active = state.selected && opened.includes(state.selected) ? state.selected : fixed[0];
  const open = (id: RoomTool): RoomTabs =>
    available.includes(id)
      ? { selected: id, extra: opened.includes(id) ? state.extra : [...state.extra, id] }
      : state;
  const close = (id: RoomTool): RoomTabs =>
    fixed.includes(id) || !opened.includes(id)
      ? state
      : {
          selected: active === id ? opened[opened.indexOf(id) - 1] : active,
          extra: state.extra.filter((x) => x !== id),
        };
  return { fixed, opened, active, available, open, close };
}
