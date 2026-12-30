import { realpath } from 'node:fs/promises';
import { dirname, join, basename, resolve } from 'node:path';
import { redactSecretLike } from '../project-brain/memory-secrets.js';

export function safeGitError(error: unknown) {
  return redactSecretLike(error instanceof Error ? error.message : String(error))
    .replace(/(https?:\/\/)[^/\s]*@/gi, '$1***@')
    .replace(/(https?:\/\/[^\s?]+)\?\S+/gi, '$1?[隐藏]').slice(0, 2048);
}

export function gitError(error: unknown) {
  const message = safeGitError(error);
  const code = /结果未知|勿重复推送/.test(message) ? 'unknown'
    : /authentication|permission denied|credential|could not read username|access denied/i.test(message) ? 'auth_failed'
    : /diverged|non-fast-forward|fast-forward|fetch first|分叉/i.test(message) ? 'diverged'
    : /hook|pre-commit|commit-msg/i.test(message) ? 'hook_failed'
    : /\.lock\b|cannot lock|占用/i.test(message) ? 'lock_conflict'
    : /conflict|unmerged|冲突/i.test(message) ? 'conflict'
    : /could not resolve|unable to access|connection|network/i.test(message) ? 'network' : 'unknown';
  return { ok: false as const, code, error: message };
}

const waiting = new Map<string, Promise<void>>();
const initializing = new Set<string>();
const observers = new Set<(rootPath: string, commonDir: string) => void>();
export function observeGitWrites(listener: (rootPath: string, commonDir: string) => void) {
  observers.add(listener);
  return () => { observers.delete(listener); };
}

async function canonical(path: string): Promise<string> {
  const full = resolve(path);
  const name = await realpath(full).catch(async () => {
    const parent = dirname(full);
    return parent === full ? full : join(await canonical(parent), basename(full));
  });
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

export async function reserveSetup(path: string) {
  const key = await canonical(path);
  if (initializing.has(key)) throw new Error('工作树正在初始化');
  initializing.add(key);
  return () => { initializing.delete(key); };
}

/** Whether worktree setup currently holds `path` (see `reserveSetup`). */
export async function isSetupReserved(path: string) {
  return initializing.has(await canonical(path));
}

export async function withGitLocks<T>(commonDir: string | null, paths: string[], action: () => Promise<T>): Promise<T> {
  const roots = await Promise.all(paths.map(canonical));
  const keys = [...new Set(roots.map(root => 'tree:' + root))].sort();
  if (commonDir) keys.unshift('repo:' + await canonical(commonDir));
  const release: (() => void)[] = [];
  try {
    for (const key of keys) {
      const prior = waiting.get(key);
      let done!: () => void;
      const ticket = new Promise<void>(resolve => { done = resolve; });
      waiting.set(key, ticket);
      release.push(() => {
        if (waiting.get(key) === ticket) waiting.delete(key);
        done();
      });
      if (prior) await prior;
    }
    if (roots.some(root => initializing.has(root))) throw new Error('工作树正在初始化，请稍后重试');
    return await action();
  } finally {
    for (const unlock of release.reverse()) unlock();
  }
}

export function gitChanged(root: string, commonDir: string) {
  for (const notify of observers) try { notify(root, commonDir); } catch { /* Window closed during the operation. */ }
}
