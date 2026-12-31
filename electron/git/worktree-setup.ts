import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AppState } from '../persistence/sqlite/client.js';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { augmentedPath } from '../bin-resolve.js';
import { findAvailableSafeLoopbackPort } from '../shared/loopback-port.js';
import { PendingTasks } from '../shared/pending-tasks.js';
import { z } from 'zod';
import { killProcessTree, markProcessGroupLeader, SPAWN_AGENT_PROCESS_GROUP } from '../agent-drivers/process-tree.js';
import { personTrust } from '../shared/person-trust.js';
import { FULL_GIT_OID, runGitCommand } from './git-exec.js';

export const setupCommand = z.string().trim().max(2048).regex(/^[^\x00-\x1f\x7f]*$/);
const config = z.object({ command: setupCommand.min(1), trustedHead: z.string().nullable(), revision: z.string().optional() }).strict();
/** `always`: the label of a second, standing answer. The dialog closes unanswered (false) when `signal` aborts. */
type Prompt = (title: string, detail: string, action: string, opts: { always?: string; signal: AbortSignal }) => Promise<boolean | 'always'>;
const standingScope = (file: string) => `setup:${file}`;

async function availablePort(): Promise<number> {
  return findAvailableSafeLoopbackPort();
}

// Only the native retry dialog sees command output. Never forward it to agents or logs.
export async function runSetup(command: string, cwd: string, timeout = 600_000, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return '应用正在退出';
  const port = await availablePort();
  if (signal?.aborted) return '应用正在退出';
  const windows = process.platform === 'win32';
  const env = { ...process.env, PATH: augmentedPath(), GCM_INTERACTIVE: 'never', AHA_WORKTREE_PATH: cwd, AHA_WORKTREE_PORT: String(port), GIT_TERMINAL_PROMPT: '0' };
  return new Promise((resolve) => {
    const child = markProcessGroupLeader(spawn(command, {
      cwd, env, shell: windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : '/bin/sh',
      windowsHide: true, detached: SPAWN_AGENT_PROCESS_GROUP, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    let tail = '';
    let expired = false;
    let aborted = false;
    const stopChild = () => {
      if (windows && child.pid && child.exitCode === null) {
        execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 },
          (error) => { if (error) killProcessTree(child); });
      } else killProcessTree(child);
    };
    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk) => { tail = (tail + chunk).slice(-1500); });
    }
    const timer = setTimeout(() => {
      expired = true;
      stopChild();
    }, timeout);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    child.once('error', (err) => { cleanup(); resolve(aborted ? '应用正在退出' : err.message); });
    child.once('close', (code, sig) => {
      cleanup();
      const reason = aborted ? '应用正在退出' : expired ? '执行超时' : '退出状态 ' + (sig ?? code);
      resolve(!aborted && !expired && code === 0 ? null : reason + '\n' + tail.replaceAll('\0', ''));
    });
  });
}

export class WorktreeSetup {
  private pending = new Map<string, Promise<boolean>>();
  // Only track fast storage reads/writes, never user prompts or long-running setup scripts.
  private readonly operations = new PendingTasks();
  private readonly controller = new AbortController();

  settled() { return this.operations.settled(); }
  stop() {
    this.controller.abort();
    return this.operations.settled();
  }
  constructor(private db: AppState, private prompt: Prompt) {}

  private dbOp<T>(work: () => Promise<T>): Promise<T> {
    if (this.controller.signal.aborted) return Promise.reject(new Error('应用正在退出'));
    return this.operations.track(work());
  }

  private file(commonDir: string) {
    return realpath(commonDir);
  }

  private async load(file: string) {
    const value = await this.dbOp(() => this.db.readSetup(file));
    return value && config.parse(value);
  }

  async command(commonDir: string) {
    return (await this.load(await this.file(commonDir)))?.command ?? '';
  }

  save(commonDir: string, value: string) {
    return this.dbOp(() => this.saveCommand(commonDir, value));
  }

  /** Whether the person trusts the saved command for every version already in the main checkout's history. */
  async standing(commonDir: string): Promise<boolean> {
    const file = await this.file(commonDir);
    const saved = await this.load(file);
    return Boolean(saved?.revision && personTrust.has(standingScope(file), saved.revision));
  }

  async revoke(commonDir: string): Promise<void> {
    const file = await this.file(commonDir);
    await personTrust.clear(standingScope(file));
    const saved = await this.load(file);
    // A new revision also forgets the last approved commit.
    if (saved) await this.save(commonDir, saved.command);
  }

  private async saveCommand(commonDir: string, value: string) {
    const file = await this.file(commonDir);
    const command = setupCommand.parse(value);
    await personTrust.clear(standingScope(file));
    return this.db.saveSetup({ commonDir: file, command, revision: randomUUID() });
  }

  prepare(commonDir: string, cwd: string) {
    return this.prepareWorktree(commonDir, cwd);
  }

  private async prepareWorktree(commonDir: string, cwd: string) {
    if (this.controller.signal.aborted) throw new Error('应用正在退出');
    const file = await this.file(commonDir);
    const saved = await this.load(file);
    if (!saved) return;
    const { command } = saved;
    const readHead = async () => {
      const result = await runGitCommand(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd, readOnly: true });
      if (result.exitCode || !FULL_GIT_OID.test(result.stdout.trim())) throw new Error('无法确认工作树版本');
      return result.stdout.trim();
    };
    const readSymbolicHead = async () => {
      const result = await runGitCommand(['symbolic-ref', '--quiet', 'HEAD'], { cwd, readOnly: true });
      if (result.exitCode === 0) return result.stdout.trim();
      if (result.exitCode === 1) return null;
      throw new Error('无法确认工作树分支');
    };
    const [head, symbolicHead] = await Promise.all([readHead(), readSymbolicHead()]);
    const detail = [commonDir, cwd, head, command].join('\n');
    const current = async () => {
      const value = await this.load(file);
      if (value?.command !== command || value.revision !== saved.revision) throw new Error('初始化设置已改变');
      return value;
    };
    // Scripts an agent wrote are not covered: a standing answer reaches only commits the person's own checkout already contains.
    const known = (await runGitCommand(['merge-base', '--is-ancestor', head, 'HEAD'], { cwd: file, readOnly: true })).exitCode === 0;
    const trusted = (value: { trustedHead: string | null }) => value.trustedHead === head ||
      (known && saved.revision !== undefined && personTrust.has(standingScope(file), saved.revision));
    if (!trusted(await current())) {
      if (this.controller.signal.aborted) throw new Error('应用正在退出');
      const key = JSON.stringify([file, head, command, saved.revision]);
      let approval = this.pending.get(key);
      if (!approval) {
        approval = this.prompt('允许自动初始化这个版本的新工作树？',
          detail + '\n\n命令可运行项目脚本，以你的系统权限访问文件和网络。仅信任熟悉的代码。相同提交和命令会自动运行。' +
          (known ? '\n选择“此仓库始终信任”后，主检出已包含的版本不再询问；Agent 新写的提交、修改命令后仍会询问。可在「工作树」面板撤销。' : '\n这个版本不在主检出的历史里，可能包含 Agent 写的脚本。'),
          '信任并运行', { signal: this.controller.signal, ...(known ? { always: '此仓库始终信任' } : {}) })
          .then(async (allowed) => {
            if (allowed) {
              await current();
              const rev = saved.revision;
              if (!rev) throw new Error('初始化设置已改变');
              await this.dbOp(() => this.db.trustSetup({ commonDir: file, revision: rev, head }));
              if (allowed === 'always' && known) await personTrust.add(standingScope(file), rev);
            }
            return allowed !== false;
          })
          .finally(() => this.pending.delete(key));
        this.pending.set(key, approval);
      }
      if (!await approval) throw new Error('未授权初始化');
    }
    // A user can edit a checked-out script while the consent dialog is open.
    // Retry in place may have generated untracked files, but tracked scripts must still match.
    let retry = false;
    for (;;) {
      if (this.controller.signal.aborted) throw new Error('应用正在退出');
      const status = await runGitCommand(['status', '--porcelain=v1', retry ? '-uno' : '-uall'], {
        cwd, readOnly: true, maxBytes: 4096,
      });
      if (status.exitCode !== 0 || status.truncated || status.stdout) {
        throw new Error('工作树内容已改变或无法确认，已停止初始化');
      }
      const [beforeHead, beforeSymbolicHead] = await Promise.all([readHead(), readSymbolicHead()]);
      if (beforeHead !== head || beforeSymbolicHead !== symbolicHead || !trusted(await current())) {
        throw new Error('工作树版本或初始化命令已改变');
      }
      retry = true;
      const failure = await runSetup(command, cwd, undefined, this.controller.signal);
      if (!failure) {
        const [afterHead, afterSymbolicHead] = await Promise.all([readHead(), readSymbolicHead()]);
        if (afterHead !== head) throw new Error('初始化期间提交已改变，已停止启动');
        if (afterSymbolicHead !== symbolicHead) throw new Error('初始化期间分支已改变，已停止启动');
        return;
      }
      if (this.controller.signal.aborted) throw new Error('应用正在退出');
      if (!await this.prompt('工作树初始化失败', detail + '\n\n' + failure + '\n取消将保留工作树并停止本次启动。', '原地重试', { signal: this.controller.signal })) {
        throw new Error('初始化失败，已停止启动');
      }
    }
  }
}

export let worktreeSetup: WorktreeSetup | undefined;
export function installWorktreeSetup(service: WorktreeSetup) { worktreeSetup = service; }
