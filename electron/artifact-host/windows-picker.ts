import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { release } from 'node:os';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { safeSourceTitle } from '../artifacts/probe-guard.js';

const executable = fileURLToPath(new URL('./capture/single-window.exe', import.meta.url)).replace(
  /([\\/])app\.asar([\\/])/,
  '$1app.asar.unpacked$2',
);

export async function checkWindows(version = release(), path = executable, arch = process.arch) {
  const [major, , build] = version.split('.').map(Number);
  if (major !== 10 || !(build >= 19041) || !['x64', 'arm64'].includes(arch))
    throw Error('Windows 单窗口预览需要 Windows 10 2004 或更高版本及 x64 或 ARM64 组件');
  const stat = await lstat(path).catch(() => null);
  if (!stat?.isFile() || !stat.size) throw Error('Windows 单窗口组件未安装，请检查应用构建');
}

const candidates = z
  .array(
    z.strictObject({
      kind: z.literal('window'),
      token: z.string().regex(/^[a-f0-9]{32}$/),
      name: z.string().min(1).max(200),
    }),
  )
  .max(128);
type Option = { token: string; name: string };
type Callbacks = {
  catalog: (options: Option[]) => void;
  authorize: () => Promise<void>;
  frame: (png: string) => void;
  fail: (reason: string) => void;
};
const unavailable = '无法确认单窗口来源，已停止预览';
const exits: Record<number, string> = {
  1: 'Windows 图形捕获不可用，请检查系统版本或策略',
  2: '已取消窗口选择',
  3: '窗口访问被拒绝，请检查系统权限',
  4: '窗口已关闭或发生变化',
  5: unavailable,
  6: '图形设备不可用',
  7: '窗口尺寸无效或过大，请调整后重新选择',
  8: '无法建立单窗口流，请检查图形设备和系统权限',
  9: '无法核验窗口画面，已停止预览',
};
export function windowsPicker(signal: AbortSignal, callbacks: Callbacks) {
  const child = spawn(executable, [String(process.pid)], {
    signal,
    windowsHide: true,
    cwd: dirname(executable),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      USERPROFILE: process.env.USERPROFILE,
    },
  });
  child.stderr.resume();
  return monitorWindows(child, signal, callbacks);
}

// One pipe, one catalog and one authorization. No window identifier returns to the native API.
export function monitorWindows(
  child: ChildProcessWithoutNullStreams,
  signal: AbortSignal,
  callbacks: Callbacks,
  timeout = 10000,
) {
  let state: 'opening' | 'listed' | 'selected' | 'authorizing' | 'waiting' | 'shown' | 'closed' = 'opening';
  let selected: string | undefined;
  let received = false;
  let held = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let verification: Promise<boolean> | undefined;
  let checking: ((valid: boolean) => void) | undefined;
  const offered = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (reason?: string) => {
    if (state === 'closed') return;
    state = 'closed';
    clearInterval(heartbeat);
    checking?.(false);
    clearTimeout(timer);
    offered.clear();
    if (reason && !signal.aborted) callbacks.fail(reason);
  };
  const arm = (message: string, limit = timeout) => {
    clearTimeout(timer);
    timer = setTimeout(() => stop(message), limit);
  };
  arm('窗口列表加载超时');
  signal.addEventListener('abort', () => stop(), { once: true });
  child.once('error', () => stop('Windows 单窗口组件启动失败'));
  child.once('close', (code) => stop(exits[code ?? -1] ?? '单窗口组件已退出'));
  child.stdin.on('error', () => stop('单窗口组件连接已断开'));
  createInterface({ input: child.stdout }).on('line', async (line) => {
    if (state === 'closed' || signal.aborted) return;
    try {
      if (state === 'opening' && line.startsWith('windows:') && line.length <= 200000) {
        const rows = candidates.parse(JSON.parse(line.slice(8)));
        const labels = rows.map((r) => r.name.normalize('NFKC').trim().toLowerCase());
        const options: Option[] = [];
        for (const [i, row] of rows.entries()) {
          if (rows.some((r, j) => i !== j && r.token === row.token)) throw Error();
          if (
            !labels[i] ||
            labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i]) ||
            /[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(row.name) ||
            !safeSourceTitle(row.name)
          )
            continue;
          offered.add(row.token);
          options.push({ name: row.name, token: row.token });
        }
        if (!options.length) return stop('没有可核验的单窗口，请检查标题或系统权限后重试');
        clearTimeout(timer);
        state = 'listed';
        callbacks.catalog(options);
        return;
      }
      if (state === 'selected' && line === 'selected:' + selected) {
        state = 'authorizing';
        await callbacks.authorize();
        if (signal.aborted || state !== 'authorizing') return;
        state = 'waiting';
        arm('等待首帧超时，请检查窗口和权限');
        child.stdin.write('start\n');
        return;
      }
      if (line === 'valid' && checking && state === 'shown') {
        checking(true);
        return;
      }
      if (state === 'waiting' && received && line === 'idle') {
        // Idle messages must not renew the deadline set by next().
        return;
      }
      if (state !== 'waiting' || line.length > 12000000 || !line.startsWith('iVBORw0KGgo')) throw Error();
      const bytes = Buffer.from(line, 'base64');
      if (
        bytes.length < 45 ||
        bytes.toString('base64') !== line ||
        bytes.readUInt32BE(12) !== 0x49484452 ||
        bytes.readUInt32BE(16) < 1 ||
        bytes.readUInt32BE(16) > 1600 ||
        bytes.readUInt32BE(20) < 1 ||
        bytes.readUInt32BE(20) > 1200 ||
        bytes.subarray(-8).toString('hex') !== '49454e44ae426082'
      )
        throw Error();
      clearTimeout(timer);
      state = 'shown';
      received = true;
      callbacks.frame('data:image/png;base64,' + line);
    } catch {
      stop(unavailable);
    }
  });
  return {
    choose(token: unknown) {
      if (state !== 'listed' || typeof token !== 'string' || !offered.has(token)) return stop(unavailable);
      offered.clear();
      selected = token;
      state = 'selected';
      arm('等待窗口授权超时');
      child.stdin.write('select:' + token + '\n');
    },
    hold(value: boolean) {
      held = value;
      clearInterval(heartbeat);
      if (value && state !== 'closed')
        heartbeat = setInterval(() => {
          if (state === 'shown' && !checking) void this.verify().catch(() => stop(unavailable));
        }, 400);
    },
    async verify() {
      if (state !== 'shown' || signal.aborted) throw Error(unavailable);
      const valid = await (verification ??= new Promise<boolean>((resolve) => {
        const deadline = setTimeout(() => stop(unavailable), 900);
        checking = (ok) => {
          clearTimeout(deadline);
          checking = undefined;
          verification = undefined;
          resolve(ok);
        };
        child.stdin.write('check\n');
      }));
      if (!valid || signal.aborted) throw Error(unavailable);
    },
    next() {
      if (state !== 'shown' || signal.aborted || held) return;
      if (verification) {
        void verification.then((valid) => {
          if (valid) this.next();
        });
        return;
      }
      state = 'waiting';
      arm('窗口长时间无响应，已停止预览', Math.min(timeout, 1400));
      child.stdin.write('next\n');
    },
  };
}
