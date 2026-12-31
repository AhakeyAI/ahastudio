// Sidebar layout persistence: width, collapsed state, per-project collapse, project pin/order,
// session pin, project scope filter, Workstreams collapse, and the Workstream bind/unbind choice.
// Dynamic width bounds adapted from T3 Code (apps/web/src/components/threadSidebarWidth.ts, MIT,
// Copyright (c) 2026 T3 Tools Inc.).

import type { Workstream } from '../types';

export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 460;
export const SIDEBAR_DEFAULT_WIDTH = 248;
export const SIDEBAR_MAIN_CONTENT_MIN_WIDTH = 480;
export const SIDEBAR_COLLAPSE_DRAG_RATIO = 0.72;

export const SIDEBAR_WIDTH_KEY = 'aha.sidebar.width';
export const SIDEBAR_COLLAPSED_KEY = 'aha.sidebar.collapsed';
export const COLLAPSED_PROJECTS_KEY = 'aha.sidebar.collapsedProjects';
export const PINNED_WINDOWS_KEY = 'aha.sidebar.pinnedWindows';
export const PINNED_PROJECTS_KEY = 'aha.sidebar.pinnedProjects';
export const PROJECT_ORDER_KEY = 'aha.sidebar.projectOrder';
export const PROJECT_SCOPE_KEY = 'aha.sidebar.projectScope';
export const WORKSTREAMS_COLLAPSED_KEY = 'aha.sidebar.workstreamsCollapsed';

const MAX_PERSISTED_KEYS = 200;

interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function safeSetItem(storage: KeyValueStorage, key: string, value: string): void {
  try {
    storage.setItem(key, value);
  } catch {
    // Ignore storage quota or restricted-mode write failures.
  }
}

export function clampSidebarWidth(value: number): number {
  if (!Number.isFinite(value)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, value)));
}

/** Max sidebar width that still leaves room for the main stage on narrower windows. */
export function resolveSidebarMaxWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return SIDEBAR_MAX_WIDTH;
  return Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(SIDEBAR_MAX_WIDTH, Math.floor(viewportWidth) - SIDEBAR_MAIN_CONTENT_MIN_WIDTH),
  );
}

export function clampSidebarWidthForViewport(value: number, viewportWidth?: number): number {
  if (!Number.isFinite(value)) return SIDEBAR_DEFAULT_WIDTH;
  const maxWidth = viewportWidth === undefined ? SIDEBAR_MAX_WIDTH : resolveSidebarMaxWidth(viewportWidth);
  return Math.round(Math.min(maxWidth, Math.max(SIDEBAR_MIN_WIDTH, value)));
}

/** Dragging narrower than ~72% of min width collapses the sidebar instead of sticking on the edge. */
export function shouldCollapseSidebarOnDrag(rawWidth: number): boolean {
  return Number.isFinite(rawWidth) && rawWidth < Math.round(SIDEBAR_MIN_WIDTH * SIDEBAR_COLLAPSE_DRAG_RATIO);
}

export function readSidebarWidth(storage: KeyValueStorage): number {
  const raw = storage.getItem(SIDEBAR_WIDTH_KEY);
  if (raw === null || raw.trim() === '') return SIDEBAR_DEFAULT_WIDTH;
  return clampSidebarWidth(Number(raw));
}

export function writeSidebarWidth(storage: KeyValueStorage, width: number): number {
  const next = clampSidebarWidth(width);
  safeSetItem(storage, SIDEBAR_WIDTH_KEY, String(next));
  return next;
}

export function readSidebarCollapsed(storage: KeyValueStorage): boolean {
  return storage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
}

export function writeSidebarCollapsed(storage: KeyValueStorage, collapsed: boolean): void {
  safeSetItem(storage, SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
}

export function readWorkstreamsCollapsed(storage: KeyValueStorage): boolean {
  return storage.getItem(WORKSTREAMS_COLLAPSED_KEY) === '1';
}

export function writeWorkstreamsCollapsed(storage: KeyValueStorage, collapsed: boolean): void {
  safeSetItem(storage, WORKSTREAMS_COLLAPSED_KEY, collapsed ? '1' : '0');
}

/** Project folders are compared case-insensitively with normalized separators (Windows paths). */
export function projectKey(path: string): string {
  return path.replace(/[\\/]+$/u, '').replace(/\\/gu, '/').toLowerCase();
}

function readStringArray(storage: KeyValueStorage, key: string): string[] {
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? '[]');
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string' || !item || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      if (out.length >= MAX_PERSISTED_KEYS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function readCollapsedProjects(storage: KeyValueStorage): Set<string> {
  return new Set(readStringArray(storage, COLLAPSED_PROJECTS_KEY));
}

export function toggleCollapsedProject(collapsed: ReadonlySet<string>, path: string): Set<string> {
  const key = projectKey(path);
  const next = new Set(collapsed);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function writeCollapsedProjects(storage: KeyValueStorage, collapsed: ReadonlySet<string>): void {
  safeSetItem(storage, COLLAPSED_PROJECTS_KEY, JSON.stringify([...collapsed].slice(0, MAX_PERSISTED_KEYS)));
}

export function isProjectCollapsed(collapsed: ReadonlySet<string>, path: string): boolean {
  return collapsed.has(projectKey(path));
}

// Pinned standalone windows (sessions / terminals / previews) -------------------------------------

export function readPinnedWindows(storage: KeyValueStorage): string[] {
  return readStringArray(storage, PINNED_WINDOWS_KEY);
}

export function writePinnedWindows(storage: KeyValueStorage, ids: readonly string[]): void {
  safeSetItem(storage, PINNED_WINDOWS_KEY, JSON.stringify(ids.slice(0, MAX_PERSISTED_KEYS)));
}

export function togglePinnedWindow(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((item) => item !== id) : [id, ...ids];
}

// Pinned projects and manual project folder order -------------------------------------------------

export function readPinnedProjects(storage: KeyValueStorage): Set<string> {
  return new Set(readStringArray(storage, PINNED_PROJECTS_KEY));
}

export function writePinnedProjects(storage: KeyValueStorage, pinned: ReadonlySet<string>): void {
  safeSetItem(storage, PINNED_PROJECTS_KEY, JSON.stringify([...pinned].slice(0, MAX_PERSISTED_KEYS)));
}

export function togglePinnedProject(pinned: ReadonlySet<string>, path: string): Set<string> {
  const key = projectKey(path);
  const next = new Set(pinned);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function isProjectPinned(pinned: ReadonlySet<string>, path: string): boolean {
  return pinned.has(projectKey(path));
}

export function readProjectOrder(storage: KeyValueStorage): string[] {
  return readStringArray(storage, PROJECT_ORDER_KEY);
}

export function writeProjectOrder(storage: KeyValueStorage, order: readonly string[]): void {
  safeSetItem(storage, PROJECT_ORDER_KEY, JSON.stringify(order.slice(0, MAX_PERSISTED_KEYS)));
}

/** Places pinned projects first, then follows saved manual order, keeping unknown folders at the end. */
export function orderProjectFolders(
  folders: readonly string[],
  pinned: ReadonlySet<string>,
  customOrder: readonly string[],
): string[] {
  const rank = new Map<string, number>();
  customOrder.forEach((key, index) => rank.set(key, index));
  return folders
    .map((path, index) => ({
      path,
      key: projectKey(path),
      isPinned: pinned.has(projectKey(path)),
      index,
    }))
    .sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      const ra = rank.get(a.key);
      const rb = rank.get(b.key);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.index - b.index;
    })
    .map((item) => item.path);
}

/** Reorders a dragged project within its pinned/unpinned section; returns the updated key order. */
export function reorderProjectFolders(
  folders: readonly string[],
  sourcePath: string,
  targetPath: string,
  pinned: ReadonlySet<string>,
  customOrder: readonly string[],
): string[] | null {
  const sourceKey = projectKey(sourcePath);
  const targetKey = projectKey(targetPath);
  if (sourceKey === targetKey) return null;
  if (pinned.has(sourceKey) !== pinned.has(targetKey)) return null;
  const orderedKeys = orderProjectFolders(folders, pinned, customOrder).map(projectKey);
  const from = orderedKeys.indexOf(sourceKey);
  const to = orderedKeys.indexOf(targetKey);
  if (from < 0 || to < 0) return null;
  const next = [...orderedKeys];
  const [moved] = next.splice(from, 1);
  if (!moved) return null;
  next.splice(to, 0, moved);
  return next;
}

// Project scope filter (empty = all projects) -----------------------------------------------------

export function readProjectScope(storage: KeyValueStorage): string[] {
  return readStringArray(storage, PROJECT_SCOPE_KEY);
}

export function writeProjectScope(storage: KeyValueStorage, keys: readonly string[]): void {
  safeSetItem(storage, PROJECT_SCOPE_KEY, JSON.stringify(keys.slice(0, MAX_PERSISTED_KEYS)));
}

export function toggleProjectScopeKey(keys: readonly string[], pathOrKey: string): string[] {
  const key = projectKey(pathOrKey);
  return keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key];
}

// Workstream repo binding action ------------------------------------------------------------------

export type ProjectBindAction =
  | { kind: 'bind'; workstreamId: string; title: string }
  | { kind: 'unbind'; workstreamId: string; repoId: string; title: string }
  | null;

/**
 * The bind entry a project row offers for the active Workstream: unbind when the folder is one of
 * its repos, bind when it is not and the active one is a real (non-default) Workstream. The
 * built-in default Workstream collects unbound folders, so it offers neither.
 */
export function projectBindAction(
  path: string,
  active: Pick<Workstream, 'id' | 'title' | 'isDefault' | 'status' | 'repos'> | null,
  readOnly: boolean,
): ProjectBindAction {
  if (!active || readOnly || active.isDefault || active.status === 'archived') return null;
  const key = projectKey(path);
  const repo = active.repos.find((item) => projectKey(item.rootPath) === key);
  if (repo) return { kind: 'unbind', workstreamId: active.id, repoId: repo.repoId, title: active.title };
  return { kind: 'bind', workstreamId: active.id, title: active.title };
}

// Session list grouping: by recency stream (default) or under each project folder.

export type SidebarGrouping = 'time' | 'project';
export const SIDEBAR_GROUPING_KEY = 'aha.sidebar.grouping';

export function readSidebarGrouping(storage: KeyValueStorage): SidebarGrouping {
  return storage.getItem(SIDEBAR_GROUPING_KEY) === 'project' ? 'project' : 'time';
}

export function writeSidebarGrouping(storage: KeyValueStorage, grouping: SidebarGrouping): void {
  safeSetItem(storage, SIDEBAR_GROUPING_KEY, grouping);
}

export type RecencyBucketKey = 'today' | 'recent' | 'week' | 'month' | 'older';
export interface RecencyBucket<T> {
  key: RecencyBucketKey;
  label: string;
  items: T[];
}

const RECENCY_LABELS: Record<RecencyBucketKey, string> = { today: '今天', recent: '近 3 天', week: '近 7 天', month: '近 30 天', older: '更早' };
const DAY_MS = 86_400_000;

/** Buckets by age, newest first; an item with no known time counts as current. Empty buckets are dropped. */
export function groupByRecency<T>(items: readonly T[], timeOf: (item: T) => number | null | undefined, now: number): RecencyBucket<T>[] {
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const buckets: Record<RecencyBucketKey, { item: T; at: number }[]> = { today: [], recent: [], week: [], month: [], older: [] };
  for (const item of items) {
    const raw = timeOf(item);
    const at = typeof raw === 'number' && Number.isFinite(raw) ? raw : Number.POSITIVE_INFINITY;
    const key: RecencyBucketKey = at >= startOfToday ? 'today' : at >= startOfToday - 2 * DAY_MS ? 'recent' : at >= startOfToday - 6 * DAY_MS ? 'week' : at >= startOfToday - 29 * DAY_MS ? 'month' : 'older';
    buckets[key].push({ item, at });
  }
  return (Object.keys(buckets) as RecencyBucketKey[])
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, label: RECENCY_LABELS[key], items: buckets[key].sort((a, b) => b.at - a.at).map((entry) => entry.item) }));
}
