import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { runGitCommand } from './git-exec.js';

const HOOKS = {
  commit: new Set(['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-index-change', 'reference-transaction']),
  push: new Set(['pre-push', 'reference-transaction']),
};
const MAX_FILES = 200;
const MAX_FILE_BYTES = 1024 * 1024;

export interface ActiveGitHooks {
  names: string[];
  /** Changes with the hook configuration or any hook file; not with scripts the hooks call elsewhere. */
  fingerprint: string;
}

/** A state that cannot be read never matches an earlier answer. */
const unreadable = (): ActiveGitHooks => ({ names: ['无法读取 Hook'], fingerprint: `unreadable:${randomUUID()}` });

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  });
  return entries.filter((entry) => !entry.isDirectory() && !entry.name.endsWith('.sample')).map((entry) => join(dir, entry.name)).sort();
}

/** The hooks Git would run for this step in `cwd`, or null when there are none. */
export async function activeGitHooks(cwd: string, step: keyof typeof HOOKS): Promise<ActiveGitHooks | null> {
  try {
    const located = await runGitCommand(['rev-parse', '--git-path', 'hooks'], { cwd, readOnly: true });
    if (located.exitCode !== 0 || !located.stdout.trim()) return unreadable();
    const dir = resolve(cwd, located.stdout.trim());
    // Newer Git versions also run hooks defined as `hook.<name>.command`. Exit code 1 means none.
    const configured = await runGitCommand(['config', '--get-regexp', '^hook\\.'], { cwd, readOnly: true });
    if (configured.exitCode !== 0 && configured.exitCode !== 1) return unreadable();

    const inDir = await files(dir);
    const names: string[] = [];
    for (const path of inDir) {
      if (!HOOKS[step].has(basename(path))) continue;
      if (process.platform === 'win32' || ((await stat(path)).mode & 0o111)) names.push(basename(path));
    }
    if (configured.stdout.trim()) names.push('hook.* 配置');
    if (!names.length) return null;

    // Husky points Git at `.husky/_`, whose stubs run the real hooks one level up.
    const all = basename(dir) === '_' ? [...inDir, ...await files(dirname(dir))] : inDir;
    if (all.length > MAX_FILES) return unreadable();
    const hash = createHash('sha256').update(configured.stdout);
    for (const path of all) {
      if ((await stat(path)).size > MAX_FILE_BYTES) return unreadable();
      hash.update(`\0${basename(dirname(path))}/${basename(path)}\0`).update(await readFile(path));
    }
    return { names, fingerprint: hash.digest('hex') };
  } catch {
    return unreadable();
  }
}
