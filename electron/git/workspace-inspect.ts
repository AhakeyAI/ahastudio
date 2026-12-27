import { constants } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { assertWorkspaceSymlinkChainSafe } from '../shared/path-safety.js';
import { redactText } from '../diagnostics/redaction.js';
import { localTools } from '../local-tools/service.js';
import { runGitCommand, validateLocalDirectoryPath } from './git-exec.js';

export type WorkspaceKind = 'git' | 'folder';
export type GitRepoState = 'ready' | 'unborn' | 'none';
export type WorkspaceInspectErrorCode = 'invalid-path' | 'not-found' | 'not-directory' | 'permission-denied' | 'symlink-unsafe' | 'restricted-path' | 'dubious-ownership' | 'git-corrupt' | 'git-error';
export type WorkspaceInspectResult =
  | { ok: true; kind: WorkspaceKind; gitState: GitRepoState; gitInstalled: boolean; cwd: string; rootPath: string; commonDir: string | null; gitDir: string | null; head: string | null; branch: string | null }
  | { ok: false; code: WorkspaceInspectErrorCode; error: string; detail?: string };

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function redact(detail: string, cwd: string) {
  return redactText(detail.slice(0, 2048).replaceAll(homedir(), '~').replaceAll(cwd, '[workspace]'));
}


export function assertSelectableWorkspaceDir(real: string, userData?: string): Extract<WorkspaceInspectResult, { ok: false }> | null {
  const home = resolve(homedir());
  const path = resolve(real);
  const canonical = (p: string) => process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
  if (path === parse(path).root || canonical(path) === canonical(home) || (userData && inside(canonical(resolve(userData)), canonical(path)))) {
    return { ok: false, code: 'restricted-path', error: '不能选择系统根目录、家目录或应用数据目录' };
  }
  return null;
}

export async function inspectLocalWorkspaceDirectory(cwd: string, opts: { checkSelectable?: boolean; userData?: string } = {}): Promise<{ ok: true; cwd: string; rootPath: string } | Extract<WorkspaceInspectResult, { ok: false }>> {
  const valid = validateLocalDirectoryPath(cwd);
  if (!valid) return { ok: false, code: 'invalid-path', error: '无效的工作目录路径' };
  try { await assertWorkspaceSymlinkChainSafe(valid); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, code: 'not-found', error: '目录不存在' };
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, code: 'permission-denied', error: '没有权限访问该目录' };
    return { ok: false, code: 'symlink-unsafe', error: '路径包含不安全的符号链接' };
  }
  try {
    if (!(await stat(valid)).isDirectory()) return { ok: false, code: 'not-directory', error: '所选路径不是文件夹' };
    await access(valid, constants.R_OK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, code: 'not-found', error: '目录不存在' };
    return { ok: false, code: 'permission-denied', error: '没有权限访问该目录' };
  }
  const real = await realpath(valid);
  if (opts.checkSelectable) {
    const userData = opts.userData ? await realpath(opts.userData).catch(() => resolve(opts.userData!)) : undefined;
    const home = await realpath(homedir()).catch(() => resolve(homedir()));
    const restriction = assertSelectableWorkspaceDir(real, userData) ??
      ((process.platform === 'darwin' || process.platform === 'win32' ? real.toLowerCase() === home.toLowerCase() : real === home)
        ? { ok: false as const, code: 'restricted-path' as const, error: '不能选择系统根目录、家目录或应用数据目录' } : null);
    if (restriction) return restriction;
  }
  return { ok: true, cwd: valid, rootPath: real };
}

export async function inspectWorkspaceDirectory(cwd: string, opts: { checkSelectable?: boolean; userData?: string; gitPath?: string | null; runGit?: typeof runGitCommand } = {}): Promise<WorkspaceInspectResult> {
  const local = await inspectLocalWorkspaceDirectory(cwd, opts);
  if (!local.ok) return local;
  const valid = local.cwd;
  const real = local.rootPath;
  const gitInstalled = (opts.gitPath === undefined ? !!localTools.get('git', { fresh: true }).path : !!opts.gitPath);
  const folder = (): WorkspaceInspectResult => ({ ok: true, kind: 'folder', gitState: 'none', gitInstalled, cwd: valid, rootPath: real, commonDir: null, gitDir: null, head: null, branch: null });
  if (!gitInstalled) return folder();
  const execGit = opts.runGit ?? runGitCommand;
  let rev;
  try {
    rev = await execGit(['rev-parse', '--show-toplevel', '--git-common-dir', '--git-dir'], { cwd: valid, readOnly: true });
  } catch (e) { return { ok: false, code: 'git-error', error: 'Git 仓库状态异常，无法安全识别', detail: redact(String(e), valid) }; }
  if (rev.exitCode !== 0 || rev.truncated) {
    const detail = redact(rev.stderr || rev.stdout, valid);
    if (!rev.truncated && /not a git repository/i.test(rev.stderr)) {
      const marker = await lstat(join(valid, '.git')).catch(() => null);
      if (!marker) return folder();
    }
    const code = /dubious ownership/i.test(rev.stderr) ? 'dubious-ownership' : /permission denied|unable to read|cannot open/i.test(rev.stderr) ? 'permission-denied' : /corrupt|bad config|not a valid object|invalid gitfile|not a git repository/i.test(rev.stderr) ? 'git-corrupt' : 'git-error';
    return { ok: false, code, error: code === 'dubious-ownership' ? 'Git 拒绝访问此仓库（目录所有者不一致，请检查 git safe.directory 配置）' : code === 'permission-denied' ? '没有权限读取该目录的 Git 信息' : 'Git 仓库状态异常，无法安全识别', detail };
  }
  const lines = rev.stdout.trim().split(/\r?\n/);
  if (lines.length !== 3) return { ok: false, code: 'git-corrupt', error: 'Git 仓库状态异常，无法安全识别' };
  const [rootPath, commonDir, gitDir] = lines.map(line => resolve(valid, line));
  const [headRes, branchRes] = await Promise.all([
    execGit(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: rootPath, readOnly: true }),
    execGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: rootPath, readOnly: true }),
  ]);
  if (headRes.exitCode !== 0 && !/needed a single revision|unknown revision|bad revision|ambiguous argument/i.test(headRes.stderr)) return { ok: false, code: 'git-corrupt', error: 'Git 仓库状态异常，无法安全识别', detail: redact(headRes.stderr, valid) };
  const head = headRes.exitCode === 0 ? headRes.stdout.trim() : null;
  return { ok: true, kind: 'git', gitState: head ? 'ready' : 'unborn', gitInstalled, cwd: valid, rootPath, commonDir, gitDir, head, branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() || null : null };
}
