import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { localTools } from '../local-tools/service.js';

export interface WorkspaceFileMatch {
  /** Relative to the searched folder, with forward slashes. */
  path: string;
  fileName: string;
}

const MAX_MATCHES = 30;
const MAX_WALK_ENTRIES = 20_000;
export const WORKSPACE_FILE_LIST_TTL_MS = 30_000;
export const WORKSPACE_FILE_CACHE_LIMIT = 8;
const SKIPPED_DIRS = new Set(['.git', 'node_modules', 'dist', 'dist-electron', 'build', 'out', 'target', '.next', '.venv', '__pycache__']);

/** Git's own view (tracked plus untracked, minus ignored), so `@` never suggests ignored files. */
function gitFiles(cwd: string, git: string | null): Promise<string[] | null> {
  if (!git) return Promise.resolve(null);
  return new Promise((resolveDone) => {
    execFile(git, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd, timeout: 5_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
    }, (error, stdout) => resolveDone(error ? null : stdout.split('\0').filter(Boolean)));
  });
}

async function walk(root: string): Promise<string[]> {
  const files: string[] = [];
  const queue = [root];
  let seen = 0;
  while (queue.length && seen < MAX_WALK_ENTRIES) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > MAX_WALK_ENTRIES) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith('.')) queue.push(full);
      } else if (entry.isFile()) {
        files.push(relative(root, full));
      }
    }
  }
  return files;
}

/** Lower is better; null when the query does not match at all. */
export function scoreWorkspacePath(path: string, query: string): number | null {
  const lowerPath = path.toLowerCase();
  const name = lowerPath.slice(lowerPath.lastIndexOf('/') + 1);
  const q = query.toLowerCase().replace(/\\/gu, '/');
  if (!q) return 0;
  if (name === q) return 0;
  if (name.startsWith(q)) return 1;
  if (name.includes(q)) return 2;
  if (lowerPath.includes(q)) return 3;
  let at = 0;
  for (const char of q) {
    at = lowerPath.indexOf(char, at);
    at = at === -1 ? -1 : at + 1;
    if (at === -1) return null;
  }
  return 4;
}

function normalizeCachePath(cwd: string): string {
  const normalized = resolve(cwd).replace(/\\/gu, '/').replace(/\/+$/u, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

interface CacheEntry {
  key: string;
  git: string | null;
  at: number;
  files: Promise<string[]>;
}

export interface WorkspaceFileSearchOptions {
  now?: () => number;
  maxEntries?: number;
  ttlMs?: number;
  listFiles?: (cwd: string, gitPath: string | null) => Promise<string[]>;
  getGitInfo?: () => { path: string | null; problem?: string | null; problemText?: string | null };
}

/**
 * `@` file search for every session driver, rooted at the session's folder.
 * Uses a per-`cwd` bounded LRU cache (8 worktrees, 30s TTL) so split panes and multi-worktree
 * sessions do not evict each other, and drops matching entries when Git writes refresh a repo.
 */
export class WorkspaceFileSearch {
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly listFiles: (cwd: string, gitPath: string | null) => Promise<string[]>;
  private readonly getGitInfo: () => { path: string | null; problem?: string | null; problemText?: string | null };
  private readonly cache = new Map<string, CacheEntry>();
  private sweepTimer?: NodeJS.Timeout;

  constructor(nowOrOptions: (() => number) | WorkspaceFileSearchOptions = Date.now) {
    const opts: WorkspaceFileSearchOptions = typeof nowOrOptions === 'function' ? { now: nowOrOptions } : nowOrOptions;
    this.now = opts.now ?? Date.now;
    this.maxEntries = Math.max(1, opts.maxEntries ?? WORKSPACE_FILE_CACHE_LIMIT);
    this.ttlMs = Math.max(1, opts.ttlMs ?? WORKSPACE_FILE_LIST_TTL_MS);
    this.listFiles = opts.listFiles ?? ((cwd, gitPath) => gitFiles(cwd, gitPath).then((listed) => listed ?? walk(cwd)));
    this.getGitInfo = opts.getGitInfo ?? (() => localTools.get('git'));
  }

  async search(cwd: string, query: string, limit = MAX_MATCHES): Promise<WorkspaceFileMatch[]> {
    const files = await this.files(cwd);
    const ranked: { path: string; score: number }[] = [];
    for (const file of files) {
      const path = file.replace(/\\/gu, '/');
      const score = scoreWorkspacePath(path, query.trim());
      if (score !== null) ranked.push({ path, score });
    }
    ranked.sort((a, b) => a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
    return ranked.slice(0, limit).map(({ path }) => ({ path, fileName: path.slice(path.lastIndexOf('/') + 1) }));
  }

  /** Invalidates entries overlapping `rootPath`, or the entire cache when `rootPath` is omitted. */
  invalidate(rootPath?: string | null): void {
    if (!rootPath) {
      this.cache.clear();
      this.clearSweep();
      return;
    }
    const target = normalizeCachePath(rootPath);
    for (const key of [...this.cache.keys()]) {
      if (pathsOverlap(key, target)) this.cache.delete(key);
    }
    if (this.cache.size === 0) this.clearSweep();
  }

  /** Diagnostics / tests: normalized cached `cwd` keys from least to most recently used. */
  cachedKeys(): string[] {
    return [...this.cache.keys()];
  }

  dispose(): void {
    this.cache.clear();
    this.clearSweep();
  }

  private clearSweep(): void {
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private scheduleSweep(): void {
    this.clearSweep();
    if (this.cache.size === 0) return;
    let earliestExpiry = Number.POSITIVE_INFINITY;
    for (const entry of this.cache.values()) {
      const expiresAt = entry.at + this.ttlMs;
      if (expiresAt < earliestExpiry) earliestExpiry = expiresAt;
    }
    const delay = Math.max(1, earliestExpiry - this.now());
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = undefined;
      this.pruneExpired();
      this.scheduleSweep();
    }, delay);
    this.sweepTimer.unref();
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [key, entry] of [...this.cache.entries()]) {
      if (now - entry.at >= this.ttlMs) this.cache.delete(key);
    }
  }

  private files(cwd: string): Promise<string[]> {
    const git = this.getGitInfo();
    if (git.problem === 'chosen-missing') throw new Error(git.problemText!);
    const key = normalizeCachePath(cwd);
    const now = this.now();
    const existing = this.cache.get(key);
    if (existing && existing.git === git.path && now - existing.at < this.ttlMs) {
      // Bump LRU recency.
      this.cache.delete(key);
      this.cache.set(key, existing);
      return existing.files;
    }

    this.pruneExpired();
    if (existing) this.cache.delete(key);
    while (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }

    const files = this.listFiles(cwd, git.path);
    const entry: CacheEntry = { key, git: git.path, at: now, files };
    this.cache.set(key, entry);
    void files.catch(() => {
      if (this.cache.get(key) === entry) this.cache.delete(key);
    });
    this.scheduleSweep();
    return files;
  }
}
