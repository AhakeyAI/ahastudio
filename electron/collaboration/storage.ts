import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import type { AppState } from '../persistence/sqlite/client.js';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { validateLocalDirectoryPath } from '../git/git-exec.js';

const areas = ['repos', 'workers', 'reviews'] as const;
type Area = typeof areas[number];
type Registry = { selected: string; roots: Record<string, string>; bindings: Record<string, string>; pendingRepos: string[] };

function contains(root: string, path: string) {
  const child = relative(root, path);
  return !isAbsolute(child) && !/^\.\.(?:[\\/]|$)/.test(child);
}

function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false, bigint: true });
}

function plain(path: string) {
  const info = stat(path);
  if (!info?.isDirectory() || info.isSymbolicLink() || relative(path, realpathSync.native(path))) {
    throw new Error('协作位置不可用或包含链接，请重新连接原磁盘。');
  }
  return String(info.dev) + ':' + String(info.ino);
}

function checkPath(path: string) {
  for (let p = path; dirname(p) !== p; p = dirname(p)) {
    if (stat(p)?.isSymbolicLink() || stat(join(p, '.git')) ||
        (stat(join(p, 'HEAD')) && stat(join(p, 'objects')))) {
      throw new Error('协作目录不能位于链接或 Git 仓库内。');
    }
  }
}

async function measure(path: string): Promise<number> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return 0;
  if (!info.isDirectory()) return info.isFile() ? info.size : 0;
  let total = 0;
  for (const name of await readdir(path)) total += await measure(join(path, name));
  return total;
}

// New allocations switch at restart. Bindings and execution claims stay on the control disk.
export class CollaborationStorage {
  readonly defaultRoot = join(homedir(), 'AhaStudio-Projects');
  readonly active: string;
  private data: Registry;
  private error?: string;
  private pending = Promise.resolve();

  static async openRegistry(userData: string, db: AppState, program = dirname(process.execPath)) {
    const { document, revision } = await db.readCollaboration('storage');
    const { count } = await db.readCollaborationRecovery();
    return new CollaborationStorage(userData, db, program, revision, document, count);
  }

  private constructor(private readonly userData: string, private readonly db: AppState,
    private readonly program: string, private revision: number, document: Record<string, unknown> | null,
    private readonly recoveryCount: number) {
    this.data = { selected: this.defaultRoot, roots: {}, bindings: {}, pendingRepos: [] };
    try {
      if (document) {
        const saved = document as Registry;
        const roots = Object.keys(saved.roots);
        if (!Array.isArray(saved.pendingRepos) || !saved.pendingRepos.every(name =>
            typeof name === 'string' && saved.bindings['repos/' + name]) ||
            (saved.selected !== this.defaultRoot && !roots.includes(saved.selected)) || !roots.every(root => validateLocalDirectoryPath(root) &&
            /^\d+:\d+$/.test(saved.roots[root])) ||
            !Object.entries(saved.bindings).every(([key, dir]) => {
              const area = key.split('/')[0] as Area;
              if (key.startsWith('github/')) return roots.includes(dir);
              return areas.includes(area) && roots.some(root => join(root, area) === dir);
            })) throw new Error();
        this.data = saved;
      }
    } catch {
      this.error = '协作位置登记损坏，已暂停文件操作。请恢复原配置后重启，切勿删除执行记录。';
    }
    this.active = this.data.selected;
  }

  private save(next: Registry) {
    if (this.error) throw new Error(this.error);
    this.data = next;
    this.pending = this.pending.then(async () => {
      this.revision = await this.db.saveCollaboration('storage', this.revision, next);
    });
    void this.pending.catch(() => { this.error = '协作位置写入失败，已暂停文件操作。'; });
  }

  flush() {
    return this.pending;
  }

  private check(root: string) {
    if (this.error) throw new Error(this.error);
    const intersects = (other: string) => contains(other, root) || contains(root, other);
    if (!validateLocalDirectoryPath(root) || dirname(root) === root || !relative(homedir(), root) ||
        intersects(this.program) || intersects(this.userData) ||
        [...Object.keys(this.data.roots), this.defaultRoot].some(other => relative(other, root) && intersects(other))) {
      throw new Error('请选择独立的空目录，不能使用盘根、程序、配置或已有协作目录的父子目录。');
    }
    checkPath(root);
    const expected = this.data.roots[root];
    if (expected && plain(root) !== expected) throw new Error('协作磁盘或目录已变化，请恢复原位置。');
  }

  select(path: string, activate = true) {
    if (!validateLocalDirectoryPath(path)) throw new Error('请选择本机绝对路径。');
    const root = [...Object.keys(this.data.roots), this.defaultRoot].find(item => !relative(item, path)) ?? resolve(path);
    this.check(root);
    if (root === this.defaultRoot && !stat(root)) mkdirSync(root, { mode: 0o700 });
    const identity = plain(root);
    if (!this.data.roots[root] && root !== this.defaultRoot && readdirSync(root).length) {
      throw new Error('请新建空文件夹，或选择此前使用的协作位置。');
    }
    for (const area of areas) {
      const child = join(root, area);
      if (!stat(child)) continue;
      plain(child);
      checkPath(child);
      if (!this.data.roots[root] && area !== 'repos' && readdirSync(child).length) throw new Error('已有其他数据，无法接管。');
    }
    const probe = join(root, '.write-' + randomUUID());
    writeFileSync(probe, '', { flag: 'wx' });
    unlinkSync(probe);
    this.save({ ...this.data, selected: activate ? root : this.data.selected, roots: { ...this.data.roots, [root]: identity } });
  }

  private partition(root: string, area: Area) {
    this.check(root);
    if (!this.data.roots[root]) {
      if (root !== this.defaultRoot) throw new Error('未登记的协作目录。');
      this.select(root, false);
    }
    const dir = join(root, area);
    if (!stat(dir)) mkdirSync(dir, { mode: 0o700 });
    plain(dir);
    checkPath(dir);
    return dir;
  }

  path(area: Area, name: string, claim = false) {
    if (!/^(?:[0-9a-f]{20}|[0-9a-f]{64}|local-prj_[0-9a-f-]{36})$/.test(name)) throw new Error('协作标识无效。');
    if (this.error) throw new Error(this.error);
    const key = area + '/' + name;
    const bound = this.data.bindings[key];
    const dir = bound ?? join(this.active, area);
    const root = dirname(dir);
    if (claim && !bound) this.partition(root, area);
    else this.check(root);
    if (stat(dir)) {
      plain(dir);
      checkPath(dir);
    }
    const target = join(dir, name);
    const exists = !!stat(target);
    if (bound && area === 'repos' && !exists && !this.data.pendingRepos.includes(name)) {
      throw new Error('原托管仓库缺失，请恢复原目录。');
    }
    if (bound && area === 'workers' && !exists) throw new Error('原执行目录不可用，请核对原磁盘。');
    if (exists) {
      plain(target);
      if (area === 'workers') {
        for (const file of ['worktree', 'repo', 'pending', 'unsaved', 'exit-confirmed', 'pending.tmp', 'retained']) {
          const info = stat(join(target, file));
          if (info && (info.isSymbolicLink() || (file !== 'worktree' && (!info.isFile() || info.nlink !== 1n)))) {
            throw new Error('执行记录包含链接或无效文件。');
          }
        }
      }
    }
    if (claim && area === 'workers' && (bound || exists)) throw new Error('此任务尝试已有执行记录，禁止重派。');
    if (!bound && (claim || exists)) {
      const pendingRepos = area === 'repos' && !exists ? [...this.data.pendingRepos, name] : this.data.pendingRepos;
      const roots = !this.data.roots[root] ? { ...this.data.roots, [root]: plain(root) } : this.data.roots;
      this.save({ ...this.data, roots, pendingRepos, bindings: { ...this.data.bindings, [key]: dir } });
    } else if (area === 'repos' && exists && this.data.pendingRepos.includes(name)) {
      this.save({ ...this.data, pendingRepos: this.data.pendingRepos.filter(item => item !== name) });
    }
    return target;
  }

  claimedWorker(key: string) {
    return !!this.data.bindings['workers/' + key];
  }

  knownReview(handle: string) {
    return join(this.data.bindings['reviews/' + handle] ?? join(this.active, 'reviews'), handle);
  }

  checkManaged(projectId: string, path: string) {
    const name = 'local-' + projectId;
    if (!this.data.bindings['repos/' + name] && !stat(path)) throw new Error('原托管仓库缺失，请恢复原目录。');
    if (this.path('repos', name) !== path || !stat(dirname(path))) throw new Error('托管仓库绑定已变化。');
  }

  repositories(projectId: string, claim = true) {
    if (!/^prj_[a-f0-9-]{36}$/.test(projectId)) throw new Error('托管项目标识无效。');
    const key = 'github/' + projectId;
    const root = this.data.bindings[key] ?? this.active;
    const dir = this.partition(root, 'repos');
    if (claim && !this.data.bindings[key]) this.save({ ...this.data, bindings: { ...this.data.bindings, [key]: root } });
    return dir;
  }

  reviewRoots() {
    return Array.from(new Set([this.active, ...Object.keys(this.data.roots)]), root => join(root, 'reviews'));
  }

  view() {
    const available = (dir: string) => {
      try { return !!stat(dir); } catch { return false; }
    };
    const previous = [...new Set([this.defaultRoot, ...Object.keys(this.data.roots)])]
      .filter(root => root !== this.data.selected && (this.data.roots[root] || available(root)));
    return { error: this.error, recoveryCount: this.recoveryCount, selected: this.data.selected, active: this.active, defaultRoot: this.defaultRoot, previous };
  }

  open(index?: number) {
    if (this.error) throw new Error(this.error);
    const root = index === undefined ? this.data.selected : this.view().previous[index];
    if (!root) throw new Error('位置已变化。');
    this.check(root);
    if (!this.data.roots[root] && root === this.data.selected) this.select(root);
    plain(root);
    return root;
  }

  async usage() {
    const root = this.open();
    await this.flush();
    const sizes: Record<string, number> = {};
    for (const area of areas) {
      const dir = join(root, area);
      if (stat(dir)) plain(dir);
      sizes[area] = stat(dir) ? await measure(dir) : 0;
    }
    return { root, sizes };
  }
}
