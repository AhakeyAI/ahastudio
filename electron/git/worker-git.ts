import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { gitBinary, runGitCommand } from './git-exec.js';
import { parseWorktreeListPorcelain } from './porcelain-parser.js';

let standaloneDataDir: string | undefined;

export function workerGitEnvironment(cwd: string, userDataDir?: string): Record<string, string> {
  const dir = join(userDataDir ?? (standaloneDataDir ??= mkdtempSync(join(tmpdir(), 'aha-worker-'))), 'worker-git-hooks');
  const hooks: Record<string, string> = {
    'pre-commit': '#!/bin/sh\necho "Leave changes uncommitted for human review." >&2\nexit 1\n',
    'pre-push': '#!/bin/sh\necho "Pushing is disabled for sub-agents; leave changes for human review." >&2\nexit 1\n',
  };
  for (const [name, content] of Object.entries(hooks)) {
    const hook = join(dir, name);
    if (!existsSync(hook)) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(hook, content, { mode: 0o755 });
    }
  }
  let count = Math.max(0, Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '', 10) || 0);
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(count) };
  const git = (args: string[]) => spawnSync(gitBinary(), args, {
    cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env, LC_ALL: 'C' },
  });
  const remotes = git(['remote']);
  if (remotes.error) throw remotes.error;
  if (remotes.status !== 0 && !remotes.stderr.includes('not a git repository')) throw new Error(remotes.stderr);
  const add = (key: string, value: string) => {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count++}`] = value;
    env.GIT_CONFIG_COUNT = String(count);
  };
  add('core.hooksPath', dir);
  for (const remote of remotes.stdout.split(/\r?\n/).filter(Boolean)) {
    const key = `remote.${remote}.pushurl`;
    const blocked = 'aha-blocked://push-disabled';
    const isBlocked = () => {
      const urls = git(['remote', 'get-url', '--push', '--all', remote]);
      return urls.status === 0 && urls.stdout.trimEnd() === blocked;
    };
    add(key, blocked);
    if (!isBlocked()) {
      // Older Git versions retain earlier push URLs even after an empty value.
      add(key, '');
      add(key, blocked);
      if (!isBlocked()) console.warn(`[worker-git] unable to block the push URL of ${remote}; launching without push blocking`);
    }
  }
  return env;
}

interface TurnGitSnapshot {
  head?: string;
  statuses: Map<string, string>;
}

export async function readTurnGitSnapshot(cwd: string): Promise<TurnGitSnapshot> {
  const snapshot: TurnGitSnapshot = { statuses: new Map() };
  if (!existsSync(cwd)) return snapshot;
  const read = (args: string[], dir: string) => runGitCommand(args, { cwd: dir, readOnly: true }).catch(error => {
    console.warn('[worker-audit] Git status unavailable:', error);
    return null;
  });
  const list = await read(['worktree', 'list', '--porcelain', '-z'], cwd);
  if (!list || list.exitCode !== 0 || list.truncated) return snapshot;
  await Promise.all(parseWorktreeListPorcelain(list.stdout).map(async tree => {
    if (tree.isBare || tree.prunable) return;
    if (!relative(cwd, tree.path)) {
      snapshot.head = tree.head;
      return;
    }
    if (!tree.isMainWorktree) return;
    const status = await read(['status', '--porcelain=v1', '-z', '--untracked-files=all'], tree.path);
    if (status?.exitCode === 0 && !status.truncated) {
      snapshot.statuses.set(tree.path, createHash('sha256').update(status.stdout).digest('hex'));
    }
  }));
  return snapshot;
}

export async function turnGitChanges(cwd: string, before: TurnGitSnapshot): Promise<string[]> {
  const after = await readTurnGitSnapshot(cwd);
  const changes: string[] = [];
  if (before.head && after.head && before.head !== after.head) changes.push('成员工作树 HEAD 已移动');
  for (const [path, status] of after.statuses) {
    if (before.statuses.has(path) && before.statuses.get(path) !== status) changes.push(`工作树状态已变化：${path}`);
  }
  return changes;
}
