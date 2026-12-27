// Pure state for the right panel's single-row tab strip, mode switching (Workstream vs standalone
// project conversation / terminal) and [+] tool launcher.

export type RightPanelToolId = 'agents' | 'tasks' | 'graph' | 'board' | 'docs' | 'memory' | 'snapshots' | 'changes' | 'files' | 'worktrees' | 'settings';

export type RightPanelMode = 'workstream' | 'project';

/** Sub-views of the fused Workstream panel (`SwarmPanelTab`), kept structural to avoid a component import. */
export type WorkstreamSubView = 'overview' | 'board' | 'members' | 'docs' | 'graph' | 'settings';

/** The right panel's persisted top-level tab (`RightPanelTab`). */
export type RightPanelView = 'snapshots' | 'changes' | 'files' | 'worktrees' | 'memory' | 'swarm';

export const DEFAULT_WORKSTREAM_TOOLS: readonly RightPanelToolId[] = ['agents', 'tasks', 'graph', 'settings'];
export const DEFAULT_PROJECT_TOOLS: readonly RightPanelToolId[] = ['changes', 'files', 'memory'];

/** Launcher order in Workstream mode: the pinned tools first, then the closable ones. */
export const RIGHT_PANEL_TOOL_ORDER: readonly RightPanelToolId[] = [
  'agents', 'tasks', 'graph', 'settings', 'board', 'docs', 'memory', 'changes', 'files', 'worktrees', 'snapshots',
];

/** Launcher order in standalone project / conversation mode (plus `agents` when coordinating a Swarm). */
export const PROJECT_PANEL_TOOL_ORDER: readonly RightPanelToolId[] = [
  'changes', 'files', 'memory', 'worktrees', 'snapshots',
];

export const RIGHT_PANEL_TOOL_META: Record<RightPanelToolId, { label: string; description: string }> = {
  agents: { label: '代理', description: 'Orchestrator 派出的子代理' },
  tasks: { label: '任务', description: '这个 Workstream 正在推进的事项' },
  graph: { label: '关系图', description: '代理之间的实时协作关系' },
  board: { label: '公告板', description: '所有代理的动态与消息' },
  docs: { label: '文档', description: 'Workstream 的共享文件与产出' },
  memory: { label: '记忆', description: '项目记忆：搜索与编辑' },
  snapshots: { label: '快照', description: 'AhaStudio 版本快照、变更对比与回滚' },
  changes: { label: '变更', description: 'Git 差异与工作树审阅' },
  files: { label: '文件', description: '仓库文件与预览' },
  worktrees: { label: '工作树', description: '各代理独立的工作树与分支' },
  settings: { label: '设置', description: '这个 Workstream 使用的模型与 CLI' },
};

export const OPEN_TOOLS_STORAGE_KEY = 'aha.rightPanel.openTools.v1';
export const PROJECT_OPEN_TOOLS_STORAGE_KEY = 'aha.rightPanel.projectOpenTools.v1';
export const RIGHT_PANEL_TAB_STORAGE_KEY = 'aha.rightPanel.tab';
export const PROJECT_PANEL_TAB_STORAGE_KEY = 'aha.rightPanel.projectTab';

const TOOL_IDS = new Set<string>(RIGHT_PANEL_TOOL_ORDER);
const GIT_TOOLS = new Set<RightPanelToolId>(['changes', 'worktrees']);

export function isRightPanelToolId(value: unknown): value is RightPanelToolId {
  return typeof value === 'string' && TOOL_IDS.has(value);
}

type ToolOptions = { hasSwarm?: boolean; workspaceKind?: 'git' | 'folder'; gitState?: 'ready' | 'unborn' | 'none' };
const snapshotMode = (opts?: ToolOptions) => opts?.workspaceKind === 'folder' || opts?.gitState === 'unborn' || opts?.gitState === 'none';

export function pinnedToolsForMode(mode: RightPanelMode = 'workstream', opts?: ToolOptions): readonly RightPanelToolId[] {
  if (mode === 'project' && snapshotMode(opts)) return ['snapshots', 'files', 'memory'];
  return mode === 'project' ? DEFAULT_PROJECT_TOOLS : DEFAULT_WORKSTREAM_TOOLS;
}

export function isPinnedTool(id: RightPanelToolId, mode: RightPanelMode = 'workstream', opts?: ToolOptions): boolean {
  return pinnedToolsForMode(mode, opts).includes(id);
}

export function allowedToolsForMode(
  mode: RightPanelMode = 'workstream',
  opts?: ToolOptions,
): readonly RightPanelToolId[] {
  const tools: readonly RightPanelToolId[] = mode === 'workstream' ? RIGHT_PANEL_TOOL_ORDER
    : opts?.hasSwarm ? [...PROJECT_PANEL_TOOL_ORDER, 'agents'] : PROJECT_PANEL_TOOL_ORDER;
  return snapshotMode(opts) ? tools.filter(id => !GIT_TOOLS.has(id)) : tools;
}

export function isToolAllowedInMode(
  id: RightPanelToolId,
  mode: RightPanelMode = 'workstream',
  opts?: ToolOptions,
): boolean {
  return allowedToolsForMode(mode, opts).includes(id);
}

export function toolMetaForMode(
  id: RightPanelToolId,
  mode: RightPanelMode = 'workstream',
): { label: string; description: string } {
  if (mode === 'project' && id === 'agents') {
    return { label: 'Swarm', description: '这个对话协调的 Swarm 团队' };
  }
  return RIGHT_PANEL_TOOL_META[id];
}

export function defaultViewForMode(mode: RightPanelMode): RightPanelView {
  return mode === 'workstream' ? 'swarm' : 'changes';
}

export function sanitizeViewForMode(
  view: unknown,
  mode: RightPanelMode,
  opts?: ToolOptions,
): RightPanelView {
  // The v1 `board` tab was replaced in place by Swarm (Phase S2).
  const normalized = view === 'board' ? 'swarm' : view;
  if (snapshotMode(opts) && (normalized === 'changes' || normalized === 'worktrees')) return 'snapshots';
  if (normalized === 'snapshots' || normalized === 'changes' || normalized === 'files' || normalized === 'worktrees' || normalized === 'memory') {
    return normalized;
  }
  if (normalized === 'swarm' && (mode === 'workstream' || opts?.hasSwarm)) return 'swarm';
  return defaultViewForMode(mode);
}

/** Which tool a (top-level tab, Workstream sub-view) pair shows. */
export function toolForView(
  view: RightPanelView,
  sub: WorkstreamSubView,
  mode: RightPanelMode = 'workstream',
): RightPanelToolId {
  if (view !== 'swarm') return view;
  if (mode === 'project') return 'agents';
  if (sub === 'members') return 'agents';
  if (sub === 'overview') return 'tasks';
  return sub;
}

/** The (top-level tab, Workstream sub-view) pair that shows a tool. */
export function viewForTool(id: RightPanelToolId): { view: RightPanelView; sub: WorkstreamSubView | null } {
  switch (id) {
    case 'agents': return { view: 'swarm', sub: 'members' };
    case 'tasks': return { view: 'swarm', sub: 'overview' };
    case 'graph': return { view: 'swarm', sub: 'graph' };
    case 'board': return { view: 'swarm', sub: 'board' };
    case 'docs': return { view: 'swarm', sub: 'docs' };
    case 'settings': return { view: 'swarm', sub: 'settings' };
    default: return { view: id, sub: null };
  }
}

/** Pinned tools always lead in their fixed order; opened tools follow in the order they were opened. */
export function normalizeOpenTools(
  raw: unknown,
  mode: RightPanelMode = 'workstream',
  opts?: ToolOptions,
): RightPanelToolId[] {
  const pinned = pinnedToolsForMode(mode, opts);
  const allowed = new Set(allowedToolsForMode(mode, opts));
  const extra = Array.isArray(raw)
    ? raw.filter(isRightPanelToolId).filter((id) => allowed.has(id) && !pinned.includes(id))
    : [];
  return [...pinned, ...new Set(extra)];
}

export function openTool(
  open: readonly RightPanelToolId[],
  id: RightPanelToolId,
  mode: RightPanelMode = 'workstream',
  opts?: ToolOptions,
): RightPanelToolId[] {
  const base = normalizeOpenTools(open, mode, opts);
  if (!isToolAllowedInMode(id, mode, opts)) return base;
  return base.includes(id) ? base : [...base, id];
}

/**
 * Closes a non-pinned tool. When it was active, the tab to its left becomes active (Factory / browser
 * behaviour); `active` is `null` when the closed tool was not the active one.
 */
export function closeTool(
  open: readonly RightPanelToolId[],
  id: RightPanelToolId,
  activeId: RightPanelToolId | null,
  mode: RightPanelMode = 'workstream',
  opts?: ToolOptions,
): { open: RightPanelToolId[]; active: RightPanelToolId | null } {
  const base = normalizeOpenTools(open, mode, opts);
  if (isPinnedTool(id, mode, opts) || !base.includes(id)) return { open: base, active: null };
  const index = base.indexOf(id);
  const next = base.filter((tool) => tool !== id);
  if (activeId !== id) return { open: next, active: null };
  return { open: next, active: next[Math.max(0, index - 1)] ?? (mode === 'project' ? 'changes' : 'tasks') };
}

export interface LauncherItem {
  id: RightPanelToolId;
  label: string;
  description: string;
  open: boolean;
  disabled: boolean;
}

/** `[+]` menu rows: every tool allowed in this mode, `OPEN` when already in the strip, Git tools disabled outside a repo. */
export function launcherItems(
  open: readonly RightPanelToolId[],
  opts: ToolOptions & { gitAvailable: boolean; mode?: RightPanelMode; hasSwarm?: boolean },
): LauncherItem[] {
  const mode = opts.mode ?? 'workstream';
  const base = normalizeOpenTools(open, mode, opts);
  return allowedToolsForMode(mode, opts).map((id) => ({
    id,
    ...toolMetaForMode(id, mode),
    open: base.includes(id),
    disabled: GIT_TOOLS.has(id) && !opts.gitAvailable,
  }));
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function openToolsStorageKey(mode: RightPanelMode): string {
  return mode === 'project' ? PROJECT_OPEN_TOOLS_STORAGE_KEY : OPEN_TOOLS_STORAGE_KEY;
}

export function loadOpenTools(
  storage: StorageLike | null | undefined,
  mode: RightPanelMode = 'workstream',
  opts?: ToolOptions,
): RightPanelToolId[] {
  if (!storage) return normalizeOpenTools([], mode, opts);
  try {
    const raw = storage.getItem(openToolsStorageKey(mode));
    return normalizeOpenTools(raw ? JSON.parse(raw) : [], mode, opts);
  } catch {
    return normalizeOpenTools([], mode, opts);
  }
}

export function saveOpenTools(
  storage: StorageLike | null | undefined,
  open: readonly RightPanelToolId[],
  mode: RightPanelMode = 'workstream',
): void {
  if (!storage) return;
  try {
    const closable = normalizeOpenTools(open, mode, { hasSwarm: true }).filter((id) => !isPinnedTool(id, mode));
    storage.setItem(openToolsStorageKey(mode), JSON.stringify(closable));
  } catch {
    // Storage can be unavailable or full; the strip still works for this session.
  }
}

export function readRightPanelTabForMode(
  storage: StorageLike | null | undefined,
  mode: RightPanelMode,
): RightPanelView {
  if (!storage) return defaultViewForMode(mode);
  try {
    if (mode === 'project') {
      const stored = storage.getItem(PROJECT_PANEL_TAB_STORAGE_KEY);
      if (stored !== null) return sanitizeViewForMode(stored, 'project');
      // Migrate a non-Swarm legacy tab once so existing project-mode users keep their preference.
      const legacy = storage.getItem(RIGHT_PANEL_TAB_STORAGE_KEY);
      return sanitizeViewForMode(legacy, 'project');
    }
    const stored = storage.getItem(RIGHT_PANEL_TAB_STORAGE_KEY);
    return stored === null ? defaultViewForMode('workstream') : sanitizeViewForMode(stored, 'workstream');
  } catch {
    return defaultViewForMode(mode);
  }
}

export function writeRightPanelTabForMode(
  storage: StorageLike | null | undefined,
  mode: RightPanelMode,
  view: RightPanelView,
): void {
  if (!storage) return;
  try {
    storage.setItem(mode === 'project' ? PROJECT_PANEL_TAB_STORAGE_KEY : RIGHT_PANEL_TAB_STORAGE_KEY, view);
  } catch {
    // Storage can be unavailable or full.
  }
}
