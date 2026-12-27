import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { access, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { safeSourceTitle } from '../artifacts/probe-guard.js';

const helper = fileURLToPath(new URL('./capture/single-window', import.meta.url)).replace(
  /([\\/])app\.asar([\\/])/,
  '$1app.asar.unpacked$2',
);
export async function checkPicker(darwin = Number(release().split('.')[0]), path = helper) {
  if (!(darwin >= 24)) throw Error('单窗口选择器需要 macOS 15 或更高版本');
  try {
    if (!(await lstat(path)).isFile()) throw Error();
    await access(path, constants.X_OK);
  } catch {
    throw Error('单窗口组件未安装或无法执行，请检查构建和系统权限');
  }
}

const reasons: Record<number, string> = {
  1: '需要 macOS 15 或更高版本',
  2: '已取消选择',
  3: '选择器不可用，请检查系统权限',
  4: '窗口流已断开',
  5: '无法确认单窗口身份',
  6: '窗口授权已撤销',
  7: '窗口尺寸无效',
  8: '无法创建窗口流',
  9: '无法开始预览，请检查系统权限',
  10: '画面编码失败',
  11: '窗口标题无法核验',
};
type Handler = (frame: string) => void;
export function systemPicker(
  excluded: string[],
  signal: AbortSignal,
  authorize: () => Promise<void>,
  send: Handler,
  fail: Handler,
) {
  const child = spawn(helper, excluded, { signal, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  return monitorPicker(child, signal, authorize, send, fail);
}

export function monitorPicker(
  child: ChildProcessWithoutNullStreams,
  signal: AbortSignal,
  authorize: () => Promise<void>,
  send: Handler,
  fail: Handler,
  timeout = 10000,
) {
  let state: 'selecting' | 'authorizing' | 'streaming' | 'closed' = 'selecting';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (reason?: string) => {
    if (state === 'closed') return;
    state = 'closed';
    clearTimeout(timer);
    if (!signal.aborted && reason) fail(reason);
  };
  signal.addEventListener('abort', () => stop(), { once: true });
  child.once('error', () => stop('选择器组件启动失败'));
  child.once('close', (code) => stop(reasons[code ?? -1] ?? '窗口选择器异常退出'));
  child.stdin.on('error', () => stop('窗口连接已断开'));
  createInterface({ input: child.stdout }).on('line', async (line) => {
    if (state === 'closed' || signal.aborted) return;
    try {
      if (line.startsWith('selected:') && state === 'selecting') {
        state = 'authorizing';
        const name = Buffer.from(line.slice(9), 'base64').toString('utf8');
        if (!safeSourceTitle(name))
          return stop(reasons[11]);
        await authorize();
        if (signal.aborted || state !== 'authorizing') return;
        state = 'streaming';
        timer = setTimeout(() => stop('等待首帧超时，请检查窗口和系统权限'), timeout);
        child.stdin.write('start\n');
      } else if (state === 'streaming' && line.startsWith('iVBORw0KGgo') && line.length < 12000000) {
        clearTimeout(timer);
        send('data:image/png;base64,' + line);
      } else stop('窗口数据无效');
    } catch {
      stop('窗口授权已失效');
    }
  });
  return () => {
    if (state === 'streaming' && !signal.aborted) {
      clearTimeout(timer);
      timer = setTimeout(() => stop('窗口长时间无响应，已停止预览'), Math.min(timeout, 1400));
      child.stdin.write('next\n');
    }
  };
}
