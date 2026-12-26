// Sidebar layout persistence: width, collapsed state, per-project collapse, and the Workstream
// bind/unbind choice offered in a project row's menu.

import type { Workstream } from '../types';

export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 460;
export const SIDEBAR_DEFAULT_WIDTH = 248;

export const SIDEBAR_WIDTH_KEY = 'aha.sidebar.width';
export const SIDEBAR_COLLAPSED_KEY = 'aha.sidebar.collapsed';
export const COLLAPSED_PROJECTS_KEY = 'aha.sidebar.collapsedProjects';

interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function clampSidebarWidth(value: number): number {
  if (!Number.isFinite(value)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, value)));
}

export function readSidebarWidth(storage: KeyValueStorage): number {
  const raw = storage.getItem(SIDEBAR_WIDTH_KEY);
  if (raw === null || raw.trim() === '') return SIDEBAR_DEFAULT_WIDTH;
  return clampSidebarWidth(Number(raw));
}

export function writeSidebarWidth(storage: KeyValueStorage, width: number): number {
  const next = clampSidebarWidth(width);
  storage.setItem(SIDEBAR_WIDTH_KEY, String(next));
  return next;
}

export function readSidebarCollapsed(storage: KeyValueStorage): boolean {
  return storage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
}

export function writeSidebarCollapsed(storage: KeyValueStorage, collapsed: boolean): void {
  storage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
}

/** Project folders are compared case-insensitively with normalized separators (Windows paths). */
export function projectKey(path: string): string {
  return path.replace(/[\\/]+$/u, '').replace(/\\/gu, '/').toLowerCase();
}

export function readCollapsedProjects(storage: KeyValueStorage): Set<string> {
  try {
    const value: unknown = JSON.parse(storage.getItem(COLLAPSED_PROJECTS_KEY) ?? '[]');
    return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 200) : []);
  } catch {
    return new Set();
  }
}

export function toggleCollapsedProject(collapsed: ReadonlySet<string>, path: string): Set<string> {
  const key = projectKey(path);
  const next = new Set(collapsed);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function writeCollapsedProjects(storage: KeyValueStorage, collapsed: ReadonlySet<string>): void {
  storage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...collapsed]));
}

export function isProjectCollapsed(collapsed: ReadonlySet<string>, path: string): boolean {
  return collapsed.has(projectKey(path));
}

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

// Session list grouping: by recency (default) or under each project folder.

export type SidebarGrouping = 'time' | 'project';
export const SIDEBAR_GROUPING_KEY = 'aha.sidebar.grouping';

export function readSidebarGrouping(storage: KeyValueStorage): SidebarGrouping {
  return storage.getItem(SIDEBAR_GROUPING_KEY) === 'project' ? 'project' : 'time';
}

export function writeSidebarGrouping(storage: KeyValueStorage, grouping: SidebarGrouping): void {
  storage.setItem(SIDEBAR_GROUPING_KEY, grouping);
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
