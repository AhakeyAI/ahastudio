import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AppState } from '../persistence/sqlite/client.js';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { augmentedPath } from '../bin-resolve.js';
import { PendingTasks } from '../shared/pending-tasks.js';
import { z } from 'zod';
import { killProcessTree, markProcessGroupLeader, SPAWN_AGENT_PROCESS_GROUP } from '../agent-drivers/process-tree.js';
import { writeFileAtomically } from '../persistence/atomic-file-publication.js';
import { FULL_GIT_OID, runGitCommand } from './git-exec.js';

export const setupCommand = z.string().trim().max(2048).regex(/^[^\x00-\x1f\x7f]*$/);
const config = z.object({ command: setupCommand.min(1), trustedHead: z.string().nullable(), revision: z.string().optional() }).strict();
type Prompt = (title: string, detail: string, action: string) => Promise<boolean>;

async function availablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close();
      if (!address || typeof address === 'string') reject(new Error('无法分配本地端口'));
      else resolve(address.port);
    });
  });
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
  constructor(private directory: string | AppState, private prompt: Prompt) {}

  private dbOp<T>(work: () => Promise<T>): Promise<T> {
    if (this.controller.signal.aborted) return Promise.reject(new Error('应用正在退出'));
    return this.operations.track(work());
  }

  private async file(commonDir: string) {
    const canonical = await realpath(commonDir);
    if (typeof this.directory !== 'string') return canonical;
    const key = createHash('sha256').update(canonical).digest('hex');
    return join(this.directory, key + '.json');
  }

  private async load(file: string) {
    if (typeof this.directory !== 'string') {
      const db = this.directory;
      const value = await this.dbOp(() => db.readSetup(file));
      return value && config.parse(value);
    }
    try { return config.parse(JSON.parse(readFileSync(file, 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('无法读取本机工作树初始化配置，请重新保存。');
    }
  }

  async command(commonDir: string) {
    return (await this.load(await this.file(commonDir)))?.command ?? '';
  }

  save(commonDir: string, value: string) {
    return this.dbOp(() => this.saveCommand(commonDir, value));
  }

  private async saveCommand(commonDir: string, value: string) {
    const file = await this.file(commonDir);
    const command = setupCommand.parse(value);
    if (typeof this.directory !== 'string') return this.directory.saveSetup({ commonDir: file, command, revision: randomUUID() });
    if (!command) return rm(file, { force: true });
    await mkdir(dirname(file), { recursive: true });
    writeFileAtomically(file, JSON.stringify({ command, trustedHead: null, revision: randomUUID() }), { mode: 0o600 });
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
    const head = await readHead();
    const detail = [commonDir, cwd, head, command].join('\n');
    const current = async () => {
      const value = await this.load(file);
      if (value?.command !== command || value.revision !== saved.revision) throw new Error('初始化设置已改变');
      return value;
    };
    if ((await current()).trustedHead !== head) {
      if (this.controller.signal.aborted) throw new Error('应用正在退出');
      const key = JSON.stringify([file, head, command, saved.revision]);
      let approval = this.pending.get(key);
      if (!approval) {
        approval = this.prompt('允许自动初始化这个版本的新工作树？',
          detail + '\n\n命令可运行项目脚本，以你的系统权限访问文件和网络。仅信任熟悉的代码。相同提交和命令会自动运行。', '信任并运行')
          .then(async (allowed) => {
            if (allowed) {
              await current();
              if (typeof this.directory === 'string') {
                writeFileAtomically(file, JSON.stringify({ ...saved, trustedHead: head }), { mode: 0o600 });
              } else {
                const db = this.directory;
                const rev = saved.revision;
                if (!rev) throw new Error('初始化设置已改变');
                await this.dbOp(() => db.trustSetup({ commonDir: file, revision: rev, head }));
              }
            }
            return allowed;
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
      if (await readHead() !== head || (await current()).trustedHead !== head) {
        throw new Error('工作树版本或初始化命令已改变');
      }
      retry = true;
      const failure = await runSetup(command, cwd, undefined, this.controller.signal);
      if (!failure) {
        if (await readHead() !== head) throw new Error('初始化期间提交已改变，已停止启动');
        return;
      }
      if (this.controller.signal.aborted) throw new Error('应用正在退出');
      if (!await this.prompt('工作树初始化失败', detail + '\n\n' + failure + '\n取消将保留工作树并停止本次启动。', '原地重试')) {
        throw new Error('初始化失败，已停止启动');
      }
    }
  }
}

export let worktreeSetup: WorktreeSetup | undefined;
export function installWorktreeSetup(service: WorktreeSetup) { worktreeSetup = service; }
