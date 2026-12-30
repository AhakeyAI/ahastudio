import { workspaceKey } from '../snapshots/snapshot-manager.js';
import { RoomDirectory } from './room-directory.js';
import { RoomHistory } from './room-turn.js';
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { writeFileDurable } from '../persistence/durable-file-write.js';
import type { WorkstreamStore } from '../workstream/workstream-store.js';
import type { ArtifactWorkspaceBinding } from '../artifacts/workspace-binding.js';
import type { WorkspaceWriteMutex } from '../agent-runtime/workspace-write-mutex.js';

function key(p: string) {
  const path = resolve(p).split(sep).join('/');
  return ['darwin', 'win32'].includes(process.platform) ? path.toLowerCase() : path;
}
export function identity(root: string) {
  try {
    const s = statSync(root, { bigint: true });
    accessSync(root, constants.R_OK);
    if (s.isDirectory() && s.ino && realpathSync.native(root) === root)
      return [s.dev, s.ino, s.birthtimeNs].join('.');
  } catch {
    /* Offline rooms retain their last known identity. */
  }
  return '';
}
// Synchronous at admission: an async Git inspection alone leaves a gap before
// launching a driver or reusing a warm process. Never trust just the saved path.
function metadata(path: string) {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > 8192) throw Error('无效的 Git 元数据');
  return readFileSync(path, 'utf8').trim();
}
export function roomRepository(root: string) {
  const entry = join(root, '.git');
  if (!existsSync(entry)) return;
  try {
    const linked = lstatSync(entry).isFile();
    const link = linked && metadata(entry).match(/^gitdir: (.+)$/)?.[1];
    const dir = link ? resolve(root, link) : entry;
    if (!identity(dir)) return;
    const common = linked ? resolve(dir, metadata(join(dir, 'commondir'))) : dir;
    const proof = identity(common);
    const head = metadata(join(dir, 'HEAD'));
    const branch = head.match(/^ref: refs\/heads\/(.+)$/)?.[1];
    if (!proof || linked && resolve(dir, metadata(join(dir, 'gitdir'))) !== entry) return;
    // A packed or reftable repository is never safe for a legacy shared writer.
    const ready = !branch || existsSync(join(common, 'refs', 'heads', branch)) ||
      existsSync(join(common, 'packed-refs')) || existsSync(join(common, 'reftable'));
    return { proof, linked, branch, ready, dir: identity(dir) };
  } catch { return; }
}
export function overlaps(path: string, others: string[]) {
  const a = key(path);
  if (others.some((p) => key(p) === a)) throw Error('此目录已绑定其他项目');
  return others.some((p) => a.startsWith(key(p) + '/') || key(p).startsWith(a + '/'));
}
type Pin = { root: string; identity: string; hash: string; history: string };
export class RoomRelocate {
  readonly directory: RoomDirectory;
  private busy = false;
  private pins = new Map<string, Pin>();
  constructor(
    private store: WorkstreamStore,
    private binding: ArtifactWorkspaceBinding,
    private mutex: WorkspaceWriteMutex,
    private dir: string,
    private pick: () => Promise<string | undefined>,
    private confirm: (message: string, path: string) => Promise<boolean>,
    private blocked: (id: string) => boolean,
    private list?: (key: string) => Promise<Record<string, unknown>[]>,
  ) {
    this.directory = new RoomDirectory(dir, store, async (id, root) => {
      try {
        const pin = JSON.parse(await readFile(this.file(id, root), 'utf8')) as Pin;
        if (!pin.identity || pin.root !== root || !pin.history || typeof pin.history !== 'string')
          throw Error('原目录记录异常，请核实后重试。');
        return pin.history;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return root;
        throw e;
      }
    });
  }
  private project(id: string) {
    const ws = this.store.getWorkstream(id);
    if (!ws || ws.isDefault || ws.repos.length !== 1 || id !== this.store.getActiveWorkstreamId())
      throw Error('项目已切换');
    return ws;
  }
  private file(id: string, root: string) {
    return join(
      this.dir,
      createHash('sha256')
        .update(JSON.stringify([id, root]))
        .digest('hex') + '.binding',
    );
  }
  private async save(id: string, p: Pin) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const f = this.file(id, p.root);
    await writeFileDurable(f + '.' + randomUUID(), f, JSON.stringify(p), 0o600);
  }
  history(root: string) {
    return this.pins.get(root)?.history ?? root;
  }
  valid(root: string) {
    const p = this.pins.get(root);
    return !p || identity(root) === p.identity;
  }
  async check(id: string, initialize: boolean) {
    const root = this.project(id).repos[0].rootPath;
    let pin = this.pins.get(root);
    if (!pin) {
      try {
        pin = JSON.parse(await readFile(this.file(id, root), 'utf8')) as Pin;
        if (!pin.identity || pin.root !== root) throw Error('目录绑定异常');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    const current = identity(root);
    if (pin) this.pins.set(root, pin);
    if (!current || (pin && pin.identity !== current)) return { valid: false };
    if (initialize) {
      const inspected = await this.binding.inspect(root);
      if (inspected.rootPath !== root) throw Error('目录授权失效');
      const { dirtyHash } = await this.binding.snapshots.measureWorkingDigest(root);
      if (identity(root) !== current || this.project(id).repos[0].rootPath !== root) return { valid: false };
      // A first commit outside the app can turn a previously unborn binding
      // into a worktree-capable project before the first worker is spawned.
      const repo = this.project(id).repos[0];
      if (inspected.gitState === 'ready' && repo.gitState !== 'ready' && !this.store.isWorkstreamReadOnly(id)) {
        this.store.refreshRepoCapabilities(id, repo.repoId, {
          kind: 'git', gitState: 'ready', defaultBranch: inspected.branch ?? 'main',
        });
        await this.store.flushDurable();
        if (identity(root) !== current || this.project(id).repos[0].rootPath !== root) return { valid: false };
      }
      pin = { root, identity: current, hash: dirtyHash, history: pin?.history ?? root };
      await this.save(id, pin);
      this.pins.set(root, pin);
    }
    return { valid: !!pin };
  }
  unavailableRoot(id: string) {
    const root = this.project(id).repos[0].rootPath;
    if (identity(root) && this.valid(root)) throw Error('目录已恢复，请重新打开项目');
    return root;
  }
  async archive(id: string, snapshotId?: string, path?: string, roomId?: string) {
    const root = this.project(id).repos[0].rootPath;
    const original = this.history(root);
    const key = workspaceKey(original);
    const versions = ((await this.list?.(key)) ?? []).map((v) => ({
      id: String(v.snapshotId),
      label: String(v.label),
    }));
    const history = roomId ? this.directory.history({ workstreamId: id, roomId }) : new RoomHistory(this.dir, original);
    const rows = (await history.load()).map(({ name, text }) => ({ name, text }));
    if (snapshotId && !versions.some((v) => v.id === snapshotId)) throw Error('快照已过期或不属于该项目');
    const files = snapshotId
      ? Object.keys((await this.binding.snapshots.openSnapshotFiles(key, snapshotId)).entries)
      : [];
    const file =
      snapshotId && path && files.includes(path)
        ? await this.binding.snapshots.readSnapshotFile(key, snapshotId, path)
        : null;
    if (this.project(id).repos[0].rootPath !== root) throw Error('项目已切换');
    return {
      versions,
      rows,
      files: files.slice(0, 5000),
      content: file?.binary ? '二进制文件' : file?.content,
      truncated: file?.truncated,
    };
  }
  async move(id: string) {
    if (this.busy) throw Error('正在重定位');
    this.busy = true;
    try {
      const ws = this.project(id),
        repo = ws.repos[0],
        prior = repo.rootPath;
      if ((await this.check(id, false)).valid || (!this.pins.has(prior) && identity(prior)))
        throw Error('原目录仍然有效');
      const check = () => {
        const current = this.project(id).repos[0];
        if (
          current.rootPath !== prior ||
          current.kind !== repo.kind ||
          (identity(prior) && this.valid(prior)) ||
          current.repoId !== repo.repoId ||
          this.blocked(id) ||
          this.store.isWorkstreamReadOnly(id) ||
          this.mutex.holderOf(key(prior))
        )
          throw Error('项目处于只读、运行或切换中');
      };
      check();
      const picked = await this.pick();
      if (!picked) return {};
      const selected = await this.binding.inspect(picked);
      const { rootPath: root, kind, repoRoot } = selected;
      const proof = identity(root);
      if (!proof || resolve(picked) !== root || repoRoot !== root || (kind !== repo.kind && kind !== 'git'))
        throw Error('请选择相同类型的真实项目目录');
      const conflict = () =>
        overlaps(
          root,
          this.store
            .listWorkstreams()
            .filter((w) => w.id !== id)
            .flatMap((w) => w.repos.map((r) => r.rootPath)),
        );
      const priorPin = this.pins.get(prior);
      const overlap = conflict();
      const digest = async () => (await this.binding.snapshots.measureWorkingDigest(root)).dirtyHash;
      const hash = await digest();
      if (
        (hash !== priorPin?.hash || overlap) &&
        !(await this.confirm(
          (hash !== priorPin?.hash ? '目录内容已变化或指纹未知。' : '') +
            (overlap ? '与其他项目目录重叠，写入会互斥。' : '') +
            '确认重定位并授权此目录？',
          root,
        ))
      )
        return {};
      const pin = { root, identity: proof, hash, history: priorPin?.history ?? prior };
      const available = () => {
        if (proof !== identity(root) || conflict() !== overlap || this.mutex.holderOf(key(root)))
          throw Error('目录身份或占用已变化，请重试');
        check();
      };
      available();
      await this.save(id, pin);
      try {
        const latest = await this.binding.inspect(root);
        if (
          latest.rootPath !== root || latest.repoRoot !== root || latest.kind !== kind ||
          latest.gitState !== selected.gitState || latest.branch !== selected.branch
        )
          throw Error('目录类型或仓库状态已变化，请重试');
        // Git inspection yields to other writers. Recheck the approved content
        // afterwards, then leave no await between the identity check and commit.
        if ((await digest()) !== hash) throw Error('目录内容已变化，请重试并重新确认');
        available();
        this.store.relocateRepo(id, repo.repoId, prior, root, {
          kind,
          gitState: latest.gitState,
          defaultBranch: kind === 'folder' ? null
            : repo.gitState === 'ready' && latest.gitState === 'ready' ? repo.defaultBranch : latest.branch ?? 'main',
        });
      } catch (error) {
        // A replacement at the original path shares its persisted identity file.
        if (root === prior && priorPin) await this.save(id, priorPin);
        throw error;
      }
      this.pins.set(root, pin);
      this.store.setActiveWorkstream(id);
      await this.store.flushDurable();
      return { workstream: this.store.getWorkstream(id) };
    } finally {
      this.busy = false;
    }
  }
}
