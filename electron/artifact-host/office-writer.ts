import { constants, lstatSync, realpathSync, renameSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join, dirname, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { editOffice, editRequest } from '../artifacts/office/office-edit.js';
import { writeScopeKey, type WorkspaceWriteMutex } from '../agent-runtime/workspace-write-mutex.js';
import type { WorkspaceSnapshotManager } from '../snapshots/snapshot-manager.js';
import { confinedWriteProblem } from '../orchestration/permission-policy.js';
import { RoomWriterGate } from './room-writer-gate.js';

type Scope = { root: string; actor: string; turn: string; mode: 'direct' | 'shared-folder' | 'worktree' };
export function officeTarget(root: string, path: string) {
  const parts = path.split('/');
  if (
    !isAbsolute(root) ||
    realpathSync.native(root) !== root ||
    isAbsolute(path) ||
    /[\\:\x00-\x1f]/.test(path) ||
    !/\.(docx|pptx|xlsx)$/i.test(path) ||
    parts.some((p) => !p || /[. ]$|^~\$|^\.(git|aha|pi|claude|codex|github|vscode|idea)$/i.test(p)) ||
    confinedWriteProblem({ toolName: 'Edit', cwd: root, paths: [path] }, root)
  )
    throw Error('只能修改写根内的 Office 文件');
  let target = root;
  for (const part of parts) {
    target = join(target, part);
    if (lstatSync(target).isSymbolicLink()) throw Error('不能通过链接写入');
  }
  const stat = lstatSync(target, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 33554432n || realpathSync.native(target) !== target)
    throw Error('不支持链接、过大或非法文件');
  return {
    target,
    stamp: [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':'),
    mode: Number(stat.mode) & 0o777,
  };
}

export class OfficeWriter {
  readonly gate = new RoomWriterGate();
  private active = new Set<string>();
  private wordSources = new Map<string, { path: string; hash: string }>();
  // Bind only the referenced Word version for this live turn. No model-supplied
  // parameters can opt out of the check, or change the snapshot being compared.
  pinWord(actor: string, path: string, source: string) {
    const pin = { path, hash: source.split(':')[0] };
    this.wordSources.set(actor, pin);
    return () => {
      if (this.wordSources.get(actor) === pin) this.wordSources.delete(actor);
    };
  }
  constructor(
    private mutex: WorkspaceWriteMutex,
    private snapshots: WorkspaceSnapshotManager,
  ) {}
  async run(scope: Scope, input: unknown, current: () => boolean, signal?: AbortSignal) {
    const { root, actor, turn, mode } = scope;
    const request = editRequest.parse(input);
    const key = writeScopeKey(root);
    const check = () => {
      signal?.throwIfAborted();
      if (!current() || this.gate.needsReview(root)) throw Error('讨论室写入授权已过期');
    };
    check();
    if (this.active.has(key)) throw Error('另一次 Office 改稿尚未结束，请稍后重试');
    const holder = mode === 'direct' ? turn : actor;
    const retained = this.mutex.retainHeld(key, holder);
    const writeId = 'office-' + randomUUID();
    const own =
      !retained && mode === 'worktree' ? this.mutex.tryAcquire(key, writeId, 'Office 改稿', () => {}) : undefined;
    if (own === null) {
      this.mutex.forget(writeId);
      throw Error('工作树正在写入');
    }
    const release = retained ?? own?.release;
    if (!release) throw Error('目录写锁与回合不匹配');
    let finish: (() => void) | undefined;
    this.active.add(key);
    try {
      if (mode === 'direct') {
        if (!this.gate.blocked(root)) throw Error('缺少讨论室写入租约');
      } else finish = this.gate.begin(root);
      const { path } = request;
      const { target, stamp, mode: fileMode } = officeTarget(root, path);
      const before = (
        await this.snapshots.capture(root, {
          trigger: 'pre-turn',
          activate: false,
          turnKey: turn,
          agentId: actor,
          label: 'Office 改稿前 · ' + path,
        })
      ).snapshot.snapshotId;
      const bytes = await this.snapshots.readSnapshotBuffer(root, before, path);
      check();
      const pin = this.wordSources.get(actor);
      if (
        pin &&
        pin.path.normalize().toLowerCase() === path.normalize().toLowerCase() &&
        createHash('sha256').update(bytes).digest('hex') !== pin.hash
      )
        throw Error('Word 原文已变化，请刷新后重新圈选');
      const changed = await editOffice(bytes, request);
      const verify = () => {
        check();
        if (officeTarget(root, path).stamp !== stamp) throw Error('文件已变化，请先刷新');
      };
      verify();
      const temp = join(dirname(target), '~$aha-' + randomUUID() + '.tmp');
      const file = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, fileMode);
      try {
        try {
          await file.writeFile(changed);
          await file.sync();
        } finally {
          await file.close();
        }
        verify();
        renameSync(temp, target);
      } finally {
        await rm(temp, { force: true });
      }
      try {
        const after = (
          await this.snapshots.capture(root, {
            trigger: 'post-turn',
            agentId: actor,
            turnKey: turn,
            parentId: before,
            label: 'Office 改稿后 · ' + path,
          })
        ).snapshot.snapshotId;
        if (!(await this.snapshots.readSnapshotBuffer(root, after, path)).equals(changed))
          throw Error('文件与写后快照不一致');
        return { path, before, after, changed: changed.length };
      } catch (cause) {
        this.gate.markUnknown(root);
        throw Error('写后快照失败，请核查文件。写前版本 ' + before, { cause });
      }
    } finally {
      this.active.delete(key);
      finish?.();
      release();
    }
  }
}
