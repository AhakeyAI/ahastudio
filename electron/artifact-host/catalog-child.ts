import { protectCatalogHome } from '../local-tools/clean-env.js';
import { stripVTControlCharacters } from 'node:util';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentProcessHandle } from '../agent-drivers/agent-process.js';
import { isProcessTreeAlive, markProcessGroupLeader } from '../agent-drivers/process-tree.js';
import { spawnWindowsCodexJob } from '../orchestration/windows-codex-job.js';
import { CatalogProblem, type CatalogOrigin } from './room-catalog.js';

type Wire = Record<string, unknown>;
export type Exchange = {
  first: Wire;
  receive: (line: Wire) => { next: Wire } | { done: Wire } | undefined;
};

function start(origin: CatalogOrigin, directory: string, env: NodeJS.ProcessEnv, args: string[]) {
  const { file, args: argv } = protectCatalogHome(origin.launch.file, [...origin.launch.args, ...args], directory, env);
  const child = process.platform === 'win32'
    ? spawnWindowsCodexJob(file, argv, directory, env)
    : markProcessGroupLeader(spawn(file, argv, { cwd: directory, env, stdio: 'pipe', detached: true, shell: false }));
  return new AgentProcessHandle(child);
}

// POSIX: both the client and the server are our own group leaders. Never discover
// or signal a PID supplied in untrusted CLI output. Windows uses one job per launch.
async function stopProcess(handle: AgentProcessHandle) {
  const pid = handle.child.pid;
  const stopped = await handle.kill();
  if (!stopped) await handle.exitConfirmed;
  if (pid && process.platform !== 'win32') {
    // Signal zero only. markProcessGroupLeader already reaped the owned group at exit.
    for (let i = 0; i < 100 && isProcessTreeAlive(pid); i++) await delay(10);
    if (isProcessTreeAlive(pid)) throw new CatalogProblem('无法确认目录进程组已退出，已丢弃本次结果。');
  }
}

// OpenCode --standalone detaches its own server before it starts watching stdin.
// Own the same stdio lease directly, including the interval before the ready line.
export async function openCodeModels(origin: CatalogOrigin, directory: string, env: NodeJS.ProcessEnv,
    signal: AbortSignal, timeoutMs = 10_000) {
  signal.throwIfAborted();
  const isolated = { ...env, OPENCODE_PASSWORD: randomBytes(32).toString('base64url'), NO_PROXY: '127.0.0.1,localhost' };
  const server = start(origin, directory, isolated, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0']);
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  const timer = setTimeout(stop, timeoutMs);
  signal.addEventListener('abort', stop, { once: true });
  void server.exitConfirmed.then(stop);
  const cancelled = () => Error(signal.aborted ? 'cancelled' : server.processExited ? 'private service exited' : 'timeout');
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let buffer = '';
      const fail = () => reject(cancelled());
      lifetime.signal.addEventListener('abort', fail, { once: true });
      server.child.stdout.setEncoding('utf8');
      server.child.stdout.on('error', fail);
      const ready = (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 8192) return reject(new CatalogProblem('OpenCode 私有服务就绪响应超限。'));
        const end = buffer.indexOf('\n');
        if (end < 0) return;
        server.child.stdout.off('data', ready);
        try {
          const value = JSON.parse(buffer.slice(0, end)).url;
          if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(value)
              || !new URL(value).port) throw Error();
          resolve(value);
        } catch { reject(new CatalogProblem('OpenCode 未返回有效的本地私有服务地址。')); }
      };
      server.child.stdout.on('data', ready);
    });
    const result = await catalogChild(origin, directory, isolated, ['models', '--server', url], lifetime.signal);
    if (lifetime.signal.aborted) throw cancelled();
    return result.text;
  } catch (error) {
    if (lifetime.signal.aborted) throw cancelled();
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    server.child.stdin.end();
    await stopProcess(server);
  }
}

export async function catalogChild(origin: CatalogOrigin, directory: string, env: NodeJS.ProcessEnv,
    args: string[], signal: AbortSignal, exchange?: Exchange, timeoutMs = 10_000,
    validOutput?: (output: string) => boolean) {
  signal.throwIfAborted();
  const processHandle = start(origin, directory, env, args);
  const child = processHandle.child;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  try {
    return await new Promise<{ text: string; reply?: Wire }>((resolve, reject) => {
      let settled = false;
      const stop = (error: unknown) => { settled = true; void processHandle.kill(); reject(error); };
      abort = () => stop(Error('cancelled'));
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => stop(Error('timeout')), timeoutMs);
      let text = '';
      const help = !exchange && args.length === 1 && args[0] === '--help';
      let helpStderr = '';
      let bytes = 0;
      const loginError = /please (?:sign|log) in|not (?:signed|logged) in|authentication required|未登录/i;
      let signedOut = false;
      let unsupported = false;
      const limit = 2 * 1024 * 1024;
      const count = (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > limit) stop(new CatalogProblem('目录输出超限，已停止查询。'));
        return bytes <= limit;
      };
      const send = (value: Wire) => child.stdin.write(JSON.stringify(value) + '\n');
      child.stderr.on('data', (s: string) => {
        if (!count(s)) return;
        if (help) helpStderr += s;
        if (/unknown (?:command|argument|option|flag)|unrecognized (?:arguments?|option)|unexpected argument|no such (?:command|option)|not a valid command|未知命令|不支持该参数/i.test(s))
          unsupported = true;
        if (loginError.test(s)) signedOut = true;
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('error', stop);
      child.stdout.on('data', (chunk: string) => {
        if (settled || !count(chunk)) return;
        text += chunk;
        if (!exchange) return;
        try {
          let end: number;
          while ((end = text.indexOf('\n')) >= 0) {
            const line = text.slice(0, end).trim();
            text = text.slice(end + 1);
            if (!line) continue;
            const frame = JSON.parse(line);
            if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw Error('protocol');
            const result = exchange.receive(frame);
            if (result && 'next' in result) send(result.next);
            if (result && 'done' in result) {
              settled = true;
              if (signedOut) reject(Error('尚未登录，请在程序中自行登录后刷新。'));
              else resolve({ text: '', reply: result.done });
              void processHandle.kill();
              return;
            }
          }
        } catch (error) { stop(error); }
      });
      void processHandle.closed.then(({ code }) => {
        if (settled) return;
        const output = stripVTControlCharacters(help ? text + '\n' + helpStderr : text);
        // A background cache warning on stderr can precede a successful login
        // and valid output. Never apply that exception to a protocol exchange.
        const warned = signedOut || loginError.test(output);
        const valid = () => validOutput ? validOutput(output) : !!output.trim() && !loginError.test(output);
        if (warned && (exchange || code !== 0 || !valid()))
          reject(Error('尚未登录，请在程序中自行登录后刷新。'));
        else if (unsupported) reject(new CatalogProblem((origin.command ?? 'CLI') + ' ' + (origin.version ?? '') +
          ' 不支持此版本的独立列模参数，未尝试对话。'));
        else if (code !== 0 || exchange) reject(Error('probe failed'));
        else resolve({ text: output });
      });
      if (exchange) send(exchange.first);
      else child.stdin.end();
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    await stopProcess(processHandle);
  }
}
