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
