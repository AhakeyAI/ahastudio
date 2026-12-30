import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile, lstat, rename, readdir, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, delimiter, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

type Engine = 'soffice' | 'quicklook';
type Tool = { engine: Engine; path: string };
export function conversionTools(path = process.env.PATH ?? ''): Tool[] {
  const dirs = [
    '/Applications/LibreOffice.app/Contents/MacOS',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/snap/bin',
    ...(process.env.ProgramFiles ? [join(process.env.ProgramFiles, 'LibreOffice', 'program')] : []),
    ...path.split(delimiter).filter((p) => isAbsolute(p)),
  ];
  const names = process.platform === 'win32' ? ['soffice.exe'] : ['soffice', 'libreoffice'];
  const tools: Tool[] = [...new Set(dirs.flatMap((dir) => names.map((n) => join(dir, n))))]
    .filter((p) => existsSync(p))
    .map((path) => ({ engine: 'soffice', path }));
  if (process.platform === 'darwin' && existsSync('/usr/bin/qlmanage'))
    tools.push({ engine: 'quicklook', path: '/usr/bin/qlmanage' });
  return tools;
}

export async function prunePdfCache(cache: string, budget = 256 * 1024 * 1024) {
  const files = [];
  for (const name of await readdir(cache)) {
    if (!/^[a-f0-9]{64}\.pdf$/.test(name)) continue;
    const path = join(cache, name);
    const stat = await lstat(path).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (stat?.isFile()) files.push({ path, time: stat.mtimeMs, size: stat.size });
  }
  let size = 0;
  for (const f of files.sort((a, b) => b.time - a.time)) {
    if ((size += f.size) > budget) await rm(f.path, { force: true });
  }
}
async function pdf(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw Error('输出过大或不是有效 PDF');
  const data = await readFile(path);
  if (data.subarray(0, 5).toString() !== '%PDF-') throw Error('输出过大或不是有效 PDF');
  return data;
}
function launch(tool: Tool, dir: string, file: string, signal: AbortSignal) {
  const args =
    tool.engine === 'soffice'
      ? [
          '-env:UserInstallation=' + pathToFileURL(join(dir, 'profile')).href,
          '--headless',
          '--norestore',
          '--convert-to',
          'pdf',
          '--outdir',
          dir,
          file,
        ]
      : ['-p', '-o', dir, file];
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(tool.path, args, {
      cwd: dir,
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        LANG: process.env.LANG,
        HOME: dir,
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
      },
    });
    const kill = () => {
      if (!child.pid) return;
      if (process.platform === 'win32')
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        }).once('error', () => child.kill());
      else
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill();
        }
    };
    signal.addEventListener('abort', kill, { once: true });
    child.once('error', reject);
    child.once('close', (code) => {
      signal.removeEventListener('abort', kill);
      code === 0 && !signal.aborted
        ? resolve()
        : reject(Error(signal.aborted ? '转换超时或已取消' : '程序退出码 ' + code));
    });
  });
}
export async function convertDocument(
  bytes: Buffer,
  ext: 'docx' | 'pptx',
  cache: string,
  abort: AbortSignal,
  tools: Tool[] = conversionTools(),
  timeout = 15000,
) {
  const reasons: string[] = [];
  const reason = (e: unknown) =>
    (e as NodeJS.ErrnoException).code === 'ENOENT'
      ? '没有生成 PDF'
      : e instanceof Error
        ? e.message.slice(0, 160)
        : '转换失败';
  const signal = AbortSignal.any([abort, AbortSignal.timeout(timeout)]);
  const target = join(cache, createHash('sha256').update(bytes).digest('hex') + '.pdf');
  try {
    await mkdir(cache, { recursive: true, mode: 0o700 });
    try {
      signal.throwIfAborted();
      const bytes = await pdf(target);
      await utimes(target, new Date(), new Date());
      await prunePdfCache(cache);
      return { engine: 'cache' as const, bytes };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[office] cache', reason(e));
    }
    for (const tool of tools) {
      signal.throwIfAborted();
      const dir = await mkdtemp(join(cache, 'job-'));
      try {
        const name = 'source.' + ext,
          file = join(dir, name);
        await writeFile(file, bytes, { mode: 0o600 });
        await launch(tool, dir, file, signal);
        signal.throwIfAborted();
        const output =
          tool.engine === 'soffice' ? join(dir, 'source.pdf') : join(dir, name + '.qlpreview', 'Preview.pdf');
        if (
          tool.engine === 'quicklook' &&
          !existsSync(output) &&
          existsSync(join(dir, name + '.qlpreview', 'Preview.html'))
        )
          throw Error('系统快速查看只返回 HTML，无法分页');
        const data = await pdf(output);
        await writeFile(join(dir, 'verified.pdf'), data, { flag: 'wx', mode: 0o600 });
        await rename(join(dir, 'verified.pdf'), target);
        await prunePdfCache(cache);
        return { engine: tool.engine, bytes: data };
      } catch (e) {
        reasons.push(tool.engine + ' · ' + reason(e));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  } catch (e) {
    reasons.push(reason(e));
  }
  const fallbackReason = (reasons.join('，') || '未找到转换程序') + '。请检查本机 LibreOffice 或使用默认排版。';
  console.warn('[office]', fallbackReason);
  return { engine: 'none' as const, fallbackReason };
}
