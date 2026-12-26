import { runGitCommand } from '../git/git-exec.js';

/**
 * Detects two live writers changing the same repository file in their own worktrees, after the fact:
 * each writer's changed paths (against the commit its worktree started from) are compared when one of
 * its turns ends. A warning only; nothing is blocked. Kept in memory and rebuilt as turns end.
 */
export interface FileOverlap {
  /** The other writer, as the coordinator knows it. */
  with: string;
  files: string[];
}

const MAX_FILES = 5_000;

/** Paths the worktree changed since `baseCommit` (committed, staged, unstaged and untracked); null when Git cannot say. */
export async function changedFilesSince(cwd: string, baseCommit: string | null): Promise<string[] | null> {
  const git = (args: string[]) => runGitCommand(['-c', 'core.quotePath=false', ...args], { cwd, readOnly: true, timeoutMs: 20_000, maxBytes: 4 * 1024 * 1024 });
  try {
    const [tracked, untracked] = await Promise.all([
      git(['diff', '--name-only', '--no-renames', '-z', baseCommit ?? 'HEAD']),
      git(['ls-files', '--others', '--exclude-standard', '-z']),
    ]);
    if (tracked.exitCode !== 0 || untracked.exitCode !== 0 || tracked.truncated || untracked.truncated) return null;
    const files = new Set(`${tracked.stdout}${untracked.stdout}`.split('\0').filter(Boolean));
    return files.size > MAX_FILES ? null : [...files];
  } catch {
    return null;
  }
}

export class FileOverlapTracker {
  private readonly writers = new Map<string, { scope: string; label: string; files: Set<string> }>();
  private readonly reported = new Set<string>();

  /**
   * Records a writer's changed paths and returns the overlaps with other writers of the same
   * repository (`scope`) that were not reported before.
   */
  update(writer: { id: string; scope: string; label: string; files: readonly string[] }): FileOverlap[] {
    const scope = writer.scope.split(String.fromCharCode(92)).join('/').toLowerCase();
    const files = new Set(writer.files);
    this.writers.set(writer.id, { scope, label: writer.label, files });
    const overlaps: FileOverlap[] = [];
    for (const [otherId, other] of this.writers) {
      if (otherId === writer.id || other.scope !== scope) continue;
      const pair = writer.id < otherId ? `${writer.id}|${otherId}` : `${otherId}|${writer.id}`;
      const fresh: string[] = [];
      for (const file of files) {
        if (!other.files.has(file)) continue;
        const key = `${pair}|${file}`;
        if (this.reported.has(key)) continue;
        this.reported.add(key);
        fresh.push(file);
      }
      if (fresh.length) overlaps.push({ with: other.label, files: fresh.sort() });
    }
    return overlaps;
  }

  /** The writer is gone (archived, killed, worktree removed). */
  forget(id: string): void {
    if (!this.writers.delete(id)) return;
    for (const key of this.reported) {
      const [a, b] = key.split('|');
      if (a === id || b === id) this.reported.delete(key);
    }
  }
}

export function describeOverlap(writer: string, overlaps: readonly FileOverlap[]): string {
  const parts = overlaps.map((o) => {
    const shown = o.files.slice(0, 8).join('、');
    return `与 ${o.with}：${shown}${o.files.length > 8 ? ` 等 ${o.files.length} 个文件` : ''}`;
  });
  return `[overlap] ${writer} 改动了其他写入者也改过的文件（${parts.join('；')}）。合并时可能冲突，请尽早协调归属。`;
}
