// Pure state for the Workstream right panel's single-row tab strip and its [+] tool launcher.

export type RightPanelToolId = 'agents' | 'tasks' | 'graph' | 'board' | 'docs' | 'memory' | 'changes' | 'files' | 'worktrees';

/** Sub-views of the fused Workstream panel (`SwarmPanelTab`), kept structural to avoid a component import. */
export type WorkstreamSubView = 'overview' | 'board' | 'members' | 'docs' | 'graph';

/** The right panel's persisted top-level tab (`RightPanelTab`). */
export type RightPanelView = 'changes' | 'files' | 'worktrees' | 'memory' | 'swarm';

export const DEFAULT_WORKSTREAM_TOOLS: readonly RightPanelToolId[] = ['agents', 'tasks', 'graph'];

/** Launcher order: the pinned tools first, then the closable ones. */
export const RIGHT_PANEL_TOOL_ORDER: readonly RightPanelToolId[] = [
  'agents', 'tasks', 'graph', 'board', 'docs', 'memory', 'changes', 'files', 'worktrees',
];

export const RIGHT_PANEL_TOOL_META: Record<RightPanelToolId, { label: string; description: string }> = {
  agents: { label: 'Agents', description: 'Agents the orchestrator delegated' },
  tasks: { label: 'Tasks', description: 'What the workstream is working on' },
  graph: { label: 'Graph', description: 'Live Star & Sub-Hive collaboration topology' },
  board: { label: 'Board', description: 'Unified multi-agent activity and message feed' },
  docs: { label: 'Docs', description: 'Workstream shared files and outputs' },
  memory: { label: 'Memory', description: '项目记忆：审批、搜索与编辑' },
  changes: { label: 'Changes', description: 'Git diffs and worktree review' },
  files: { label: 'Files', description: 'Repository files and previews' },
  worktrees: { label: 'Worktrees', description: 'Isolated agent worktrees and branches' },
};

export const OPEN_TOOLS_STORAGE_KEY = 'aha.rightPanel.openTools.v1';

const TOOL_IDS = new Set<string>(RIGHT_PANEL_TOOL_ORDER);
const GIT_TOOLS = new Set<RightPanelToolId>(['changes', 'worktrees']);

export function isRightPanelToolId(value: unknown): value is RightPanelToolId {
  return typeof value === 'string' && TOOL_IDS.has(value);
}

export function isPinnedTool(id: RightPanelToolId): boolean {
  return DEFAULT_WORKSTREAM_TOOLS.includes(id);
}

/** Which tool a (top-level tab, Workstream sub-view) pair shows. */
export function toolForView(view: RightPanelView, sub: WorkstreamSubView): RightPanelToolId {
  if (view !== 'swarm') return view;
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
    default: return { view: id, sub: null };
  }
}

/** Pinned tools always lead in their fixed order; opened tools follow in the order they were opened. */
export function normalizeOpenTools(raw: unknown): RightPanelToolId[] {
  const extra = Array.isArray(raw) ? raw.filter(isRightPanelToolId).filter((id) => !isPinnedTool(id)) : [];
  return [...DEFAULT_WORKSTREAM_TOOLS, ...new Set(extra)];
}

export function openTool(open: readonly RightPanelToolId[], id: RightPanelToolId): RightPanelToolId[] {
  const base = normalizeOpenTools(open);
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
): { open: RightPanelToolId[]; active: RightPanelToolId | null } {
  const base = normalizeOpenTools(open);
  if (isPinnedTool(id) || !base.includes(id)) return { open: base, active: null };
  const index = base.indexOf(id);
  const next = base.filter((tool) => tool !== id);
  if (activeId !== id) return { open: next, active: null };
  return { open: next, active: next[Math.max(0, index - 1)] ?? 'tasks' };
}

export interface LauncherItem {
  id: RightPanelToolId;
  label: string;
  description: string;
  open: boolean;
  disabled: boolean;
}

/** `[+]` menu rows: every real tool, `OPEN` when already in the strip, Git tools disabled outside a repo. */
export function launcherItems(
  open: readonly RightPanelToolId[],
  opts: { gitAvailable: boolean },
): LauncherItem[] {
  const base = normalizeOpenTools(open);
  return RIGHT_PANEL_TOOL_ORDER.map((id) => ({
    id,
    ...RIGHT_PANEL_TOOL_META[id],
    open: base.includes(id),
    disabled: GIT_TOOLS.has(id) && !opts.gitAvailable,
  }));
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function loadOpenTools(storage: StorageLike | null | undefined): RightPanelToolId[] {
  if (!storage) return normalizeOpenTools([]);
  try {
    const raw = storage.getItem(OPEN_TOOLS_STORAGE_KEY);
    return normalizeOpenTools(raw ? JSON.parse(raw) : []);
  } catch {
    return normalizeOpenTools([]);
  }
}

export function saveOpenTools(storage: StorageLike | null | undefined, open: readonly RightPanelToolId[]): void {
  if (!storage) return;
  try {
    storage.setItem(OPEN_TOOLS_STORAGE_KEY, JSON.stringify(normalizeOpenTools(open).filter((id) => !isPinnedTool(id))));
  } catch {
    // Storage can be unavailable or full; the strip still works for this session.
  }
}
