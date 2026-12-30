export const roomTools = {
  files: '文件',
  snapshots: '快照',
  memory: '记忆',
  agents: '代理',
  graph: '关系图',
  board: '公告板',
  docs: '文档',
  tasks: '任务',
  settings: '工作流设置',
  screen: '画面',
  archive: '历史',
  changes: '变更',
  worktrees: '工作树',
};
export type RoomTool = keyof typeof roomTools;
export const roomToolDescriptions: Record<RoomTool, string> = {
  files: '浏览文件或打开项目产物',
  snapshots: '保存版本并比较文件内容',
  memory: '查看项目记忆与偏好',
  agents: '查看项目代理与工作状态',
  graph: '了解成员之间的协作关系',
  board: '查看团队共享的公告',
  docs: '阅读项目协作文档',
  tasks: '跟踪任务、依赖和交付',
  settings: '编排启动方式、交付策略与角色模型',
  screen: '选择窗口或模拟器画面',
  archive: '回看原目录的讨论与快照',
  changes: '检查 Git 文件变更',
  worktrees: '查看和管理 Git 工作树',
};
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
