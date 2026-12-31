// Pure sidebar list partitioning, inline search ranking, project folder grouping,
// jump-hint indexing, and keyboard tree navigation.
// Adapted from T3 Code (packages/client-runtime/src/state/threadList.ts & threadJumpHints.ts,
// MIT, Copyright (c) 2026 T3 Tools Inc.).

import { normalizeSearchQuery, scoreQueryMatch } from './search-ranking';
import { orderProjectFolders, projectKey } from './sidebar-layout';
import { resolveMostUrgentStatus, type SidebarRowStatus } from './sidebar-status';

export const PROJECT_FOLDER_INITIAL_LIMIT = 6;
export const ARCHIVED_SHELF_INITIAL_LIMIT = 10;
export const MAX_JUMP_HINTS = 9;

const STAGE_WINDOW_TS_RE = /^sw-(\d{10,16})-\d+$/;

/** Extracts the creation timestamp embedded in `StageWindow.id` (`sw-<ms>-<seq>`), if present. */
export function parseStageWindowTimestamp(windowId: string): number | null {
  const match = STAGE_WINDOW_TS_RE.exec(windowId);
  if (!match) return null;
  const ts = Number(match[1]);
  return Number.isFinite(ts) && ts > 0 ? ts : null;
}

/**
 * Chronological activity timestamp for ordering sidebar rows across sessions, terminals, and previews.
 * Terminals and previews fall back to their creation/activity time instead of squatting above live sessions.
 */
export function resolveSidebarSortAt(input: {
  windowId: string;
  sessionCreatedAt?: number | null;
  completedAt?: number | null;
  terminalUpdatedAt?: number | null;
}): number {
  const candidates = [
    input.completedAt,
    input.sessionCreatedAt,
    input.terminalUpdatedAt,
    parseStageWindowTimestamp(input.windowId),
  ].filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
  return candidates.length > 0 ? Math.max(...candidates) : 0;
}

export interface SidebarFilterableItem {
  id: string;
  title: string;
  folderPath?: string | undefined;
  folderName?: string | undefined;
  branch?: string | null | undefined;
  providerLabel?: string | null | undefined;
  status: SidebarRowStatus;
  sortAt: number;
}

/** Filters items by active project scope keys (empty = all) and ranks by inline search query. */
export function filterAndRankSidebarItems<T extends SidebarFilterableItem>(
  items: readonly T[],
  opts: {
    query?: string;
    projectScopeKeys?: readonly string[];
  } = {},
): T[] {
  const scopeSet = opts.projectScopeKeys && opts.projectScopeKeys.length > 0
    ? new Set(opts.projectScopeKeys.map(projectKey))
    : null;
  const scoped = scopeSet
    ? items.filter((item) => Boolean(item.folderPath && scopeSet.has(projectKey(item.folderPath))))
    : items;

  const query = normalizeSearchQuery(opts.query ?? '');
  if (!query) return [...scoped];

  const scored: { item: T; score: number }[] = [];
  for (const item of scoped) {
    const candidates = [
      scoreQueryMatch({ value: item.title.toLowerCase(), query, exactBase: 0, prefixBase: 10, boundaryBase: 25, includesBase: 45, fuzzyBase: 80 }),
      item.folderName
        ? scoreQueryMatch({ value: item.folderName.toLowerCase(), query, exactBase: 30, prefixBase: 40, boundaryBase: 55, includesBase: 70, fuzzyBase: 110 })
        : null,
      item.branch
        ? scoreQueryMatch({ value: item.branch.toLowerCase(), query, exactBase: 35, prefixBase: 45, boundaryBase: 60, includesBase: 75, fuzzyBase: 115 })
        : null,
      item.providerLabel
        ? scoreQueryMatch({ value: item.providerLabel.toLowerCase(), query, exactBase: 40, prefixBase: 50, includesBase: 85 })
        : null,
    ].filter((value): value is number => value !== null);
    if (candidates.length === 0) continue;
    scored.push({ item, score: Math.min(...candidates) });
  }
  scored.sort((a, b) => a.score - b.score || b.item.sortAt - a.item.sortAt);
  return scored.map((entry) => entry.item);
}

export interface PartitionedSidebarItems<T> {
  pinned: T[];
  active: T[];
}

/** Splits visible items into ordered pinned items and remaining active items (newest first). */
export function partitionSidebarItems<T extends { id: string; sortAt: number }>(
  items: readonly T[],
  pinnedIds: readonly string[],
): PartitionedSidebarItems<T> {
  const byId = new Map(items.map((item) => [item.id, item] as const));
  const pinned: T[] = [];
  const pinnedSet = new Set<string>();
  for (const id of pinnedIds) {
    const item = byId.get(id);
    if (!item || pinnedSet.has(id)) continue;
    pinned.push(item);
    pinnedSet.add(id);
  }
  const active = items
    .filter((item) => !pinnedSet.has(item.id))
    .sort((a, b) => b.sortAt - a.sortAt);
  return { pinned, active };
}

export interface SidebarProjectFolderGroup<T extends SidebarFilterableItem> {
  path: string;
  key: string;
  pinned: boolean;
  collapsed: boolean;
  allItems: T[];
  visibleItems: T[];
  hiddenCount: number;
  canShowLess: boolean;
  /** Most urgent status among hidden items (when collapsed or folded past the limit). */
  statusDot: Exclude<SidebarRowStatus, 'idle'> | null;
  /** Most urgent status across every item in this folder (used when folders are non-collapsible). */
  allStatusDot: Exclude<SidebarRowStatus, 'idle'> | null;
}

/**
 * Builds ordered project folder groups for the 「按项目」 view.
 * Each folder collapses beyond `limit` items with a "show more" toggle, while always keeping
 * the active row visible when the folder is open. When `forceExpand` is set (inline search),
 * collapsed state and pagination limits are lifted so all matching rows stay reachable.
 */
export function buildProjectFolderGroups<T extends SidebarFilterableItem>(input: {
  folders: readonly string[];
  items: readonly T[];
  pinnedProjects: ReadonlySet<string>;
  customOrder: readonly string[];
  collapsedProjects: ReadonlySet<string>;
  expandedFolders: ReadonlySet<string>;
  projectScopeKeys?: readonly string[];
  activeItemId?: string | null;
  limit?: number;
  forceExpand?: boolean;
}): SidebarProjectFolderGroup<T>[] {
  const limit = input.limit ?? PROJECT_FOLDER_INITIAL_LIMIT;
  const forceExpand = input.forceExpand === true;
  const scopeSet = input.projectScopeKeys && input.projectScopeKeys.length > 0
    ? new Set(input.projectScopeKeys.map(projectKey))
    : null;
  const ordered = orderProjectFolders(input.folders, input.pinnedProjects, input.customOrder)
    .filter((path) => !scopeSet || scopeSet.has(projectKey(path)));

  const itemsByFolder = new Map<string, T[]>();
  for (const item of input.items) {
    if (!item.folderPath) continue;
    const key = projectKey(item.folderPath);
    const list = itemsByFolder.get(key);
    if (list) list.push(item);
    else itemsByFolder.set(key, [item]);
  }
  for (const list of itemsByFolder.values()) {
    list.sort((a, b) => b.sortAt - a.sortAt);
  }

  return ordered.map((path) => {
    const key = projectKey(path);
    const allItems = itemsByFolder.get(key) ?? [];
    const collapsed = forceExpand ? false : input.collapsedProjects.has(key);
    const expandedAll = forceExpand || input.expandedFolders.has(key);
    let visibleItems: T[];
    let hiddenItems: T[];
    if (collapsed) {
      visibleItems = [];
      hiddenItems = allItems;
    } else if (expandedAll || allItems.length <= limit) {
      visibleItems = allItems;
      hiddenItems = [];
    } else {
      const sliced = allItems.slice(0, limit);
      const activeIndex = input.activeItemId
        ? allItems.findIndex((item) => item.id === input.activeItemId)
        : -1;
      if (activeIndex >= limit) {
        visibleItems = [...sliced.slice(0, limit - 1), allItems[activeIndex]!];
        hiddenItems = allItems.filter((item) => !visibleItems.includes(item));
      } else {
        visibleItems = sliced;
        hiddenItems = allItems.slice(limit);
      }
    }
    return {
      path,
      key,
      pinned: input.pinnedProjects.has(key),
      collapsed,
      allItems,
      visibleItems,
      hiddenCount: hiddenItems.length,
      canShowLess: !forceExpand && !collapsed && expandedAll && allItems.length > limit,
      statusDot: hiddenItems.length > 0
        ? resolveMostUrgentStatus(hiddenItems.map((item) => item.status))
        : null,
      allStatusDot: allItems.length > 0
        ? resolveMostUrgentStatus(allItems.map((item) => item.status))
        : null,
    };
  });
}

/** Assigns 1..9 jump hint labels to the first N visible navigable conversation/Workstream rows. */
export function buildJumpHintMap(rowIds: readonly string[], max: number = MAX_JUMP_HINTS): Map<string, string> {
  const map = new Map<string, string>();
  const count = Math.min(max, rowIds.length);
  for (let index = 0; index < count; index += 1) {
    const id = rowIds[index];
    if (id) map.set(id, String(index + 1));
  }
  return map;
}

export interface SidebarTreeNode {
  id: string;
  kind: 'item' | 'folder' | 'section';
  parentId?: string | undefined;
  expanded?: boolean | undefined;
  hasChildren?: boolean | undefined;
}

export type SidebarTreeNavOutcome =
  | { type: 'focus'; id: string }
  | { type: 'toggle'; id: string; expand: boolean }
  | null;

/** Pure WAI-ARIA tree-style keyboard navigation for sidebar rows and collapsible folders. */
export function resolveSidebarTreeKey(
  nodes: readonly SidebarTreeNode[],
  currentId: string | null,
  key: string,
): SidebarTreeNavOutcome {
  if (nodes.length === 0) return null;
  const index = currentId ? nodes.findIndex((node) => node.id === currentId) : -1;
  if (key === 'Home') return { type: 'focus', id: nodes[0]!.id };
  if (key === 'End') return { type: 'focus', id: nodes[nodes.length - 1]!.id };
  if (key === 'ArrowDown') {
    const next = index < 0 ? 0 : Math.min(nodes.length - 1, index + 1);
    return { type: 'focus', id: nodes[next]!.id };
  }
  if (key === 'ArrowUp') {
    const prev = index < 0 ? nodes.length - 1 : Math.max(0, index - 1);
    return { type: 'focus', id: nodes[prev]!.id };
  }
  if (index < 0) return null;
  const current = nodes[index]!;
  if (key === 'ArrowRight') {
    if ((current.kind === 'folder' || current.kind === 'section') && current.hasChildren) {
      if (!current.expanded) return { type: 'toggle', id: current.id, expand: true };
      const firstChild = nodes[index + 1];
      if (firstChild && firstChild.parentId === current.id) return { type: 'focus', id: firstChild.id };
    }
    return null;
  }
  if (key === 'ArrowLeft') {
    if ((current.kind === 'folder' || current.kind === 'section') && current.expanded && current.hasChildren) {
      return { type: 'toggle', id: current.id, expand: false };
    }
    if (current.parentId) return { type: 'focus', id: current.parentId };
    return null;
  }
  return null;
}
