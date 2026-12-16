import type { GitStatusFileEntry, GitStatusResult } from '../types';

function sameEntry(a: GitStatusFileEntry, b: GitStatusFileEntry): boolean {
  return a.path === b.path
    && a.origPath === b.origPath
    && a.indexStatus === b.indexStatus
    && a.worktreeStatus === b.worktreeStatus
    && a.staged === b.staged
    && a.unstaged === b.unstaged
    && a.untracked === b.untracked
    && a.conflicted === b.conflicted;
}

/**
 * Structural equality of two `git status` reads. A silent poll that returns an equal result keeps
 * the previous object so downstream memo/effects (preview refresh tokens, decorations) stay put.
 */
export function isGitStatusEqual(a: GitStatusResult | null | undefined, b: GitStatusResult | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (!a.ok || !b.ok) return !a.ok && !b.ok && a.error === b.error;
  if (a.isGitRepo !== b.isGitRepo
    || a.identity !== b.identity || a.stagedHash !== b.stagedHash || a.commonDir !== b.commonDir
    || a.upstreamGone !== b.upstreamGone
    || a.rootPath !== b.rootPath
    || a.branch !== b.branch
    || a.upstream !== b.upstream
    || a.ahead !== b.ahead
    || a.behind !== b.behind
    || a.detached !== b.detached
    || a.head !== b.head
    || a.entries.length !== b.entries.length) return false;
  for (let i = 0; i < a.entries.length; i++) {
    if (!sameEntry(a.entries[i], b.entries[i])) return false;
  }
  return true;
}
