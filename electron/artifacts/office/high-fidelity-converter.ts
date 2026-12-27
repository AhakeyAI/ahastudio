import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile, lstat, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

type Engine = 'soffice' | 'quicklook';
type Tool = { engine: Engine; path: string };
const fallback = { engine: 'none' as const, fallbackReason: '高保真转换不可用，已保留轻量预览' };
async function pdf(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw Error();
  const data = await readFile(path);
  if (data.subarray(0, 5).toString() !== '%PDF-') throw Error();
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
      code === 0 && !signal.aborted ? resolve() : reject(Error());
    });
  });
}
export async function convertDocument(
  bytes: Buffer,
  ext: 'docx' | 'pptx',
  cache: string,
  abort: AbortSignal,
  tools: Tool[] = [
    {
      engine: 'soffice',
      path:
        process.platform === 'darwin' ? '/Applications/LibreOffice.app/Contents/MacOS/soffice' : 'soffice',
    },
    ...(process.platform === 'darwin' ? [{ engine: 'quicklook' as const, path: '/usr/bin/qlmanage' }] : []),
  ],
  timeout = 15000,
) {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(timeout)]);
  const target = join(cache, createHash('sha256').update(bytes).digest('hex') + '.pdf');
  try {
    await mkdir(cache, { recursive: true, mode: 0o700 });
    try {
      return { engine: 'cache' as const, bytes: await pdf(target) };
    } catch {}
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
        const data = await pdf(output);
        await writeFile(join(dir, 'verified.pdf'), data, { flag: 'wx', mode: 0o600 });
        await rename(join(dir, 'verified.pdf'), target);
        return { engine: tool.engine, bytes: data };
      } catch {
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  } catch {}
  return fallback;
}
