import { realpath, stat, readFile } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { OrchestrationError, type OrchestrationDispatchRecord, type OrchestrationRunRecord, type OrchestrationTaskRecord } from './orchestration-types.js';

/** A `Screenshot: <path> | <caption>` line in a board post, addressed by `<boardSeq>.<index>`. */
export interface BoardScreenshotRef {
  assetId: string;
  path: string;
  caption: string;
}

export interface BoardAsset {
  assetId: string;
  mime: string;
  bytes: number;
  dataUrl: string;
  caption: string;
}

export const MAX_SCREENSHOTS_PER_POST = 8;
export const MAX_BOARD_ASSET_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const SCREENSHOT_LINE = /^\s*(?:[-*]\s+)?screenshot:\s*(.+?)\s*$/gim;
const ASSET_ID = /^(\d{1,9})\.(\d{1,2})$/;

export function parseBoardScreenshots(boardSeq: number, body: string): BoardScreenshotRef[] {
  const refs: BoardScreenshotRef[] = [];
  for (const match of body.matchAll(SCREENSHOT_LINE)) {
    if (refs.length >= MAX_SCREENSHOTS_PER_POST) break;
    const [rawPath, ...rest] = match[1]!.split('|');
    const path = rawPath!.trim().replace(/^[`"']+|[`"']+$/g, '');
    if (!path) continue;
    refs.push({ assetId: `${boardSeq}.${refs.length}`, path, caption: rest.join('|').trim().slice(0, 200) });
  }
  return refs;
}

export function parseBoardAssetId(assetId: string): { boardSeq: number; index: number } | null {
  const match = ASSET_ID.exec(assetId);
  return match ? { boardSeq: Number(match[1]), index: Number(match[2]) } : null;
}

const foldCase = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);

function isInside(root: string, candidate: string): boolean {
  const rel = relative(foldCase(root), foldCase(candidate));
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

// UNC and device paths would make the OS reach out to another host before any check runs.
function isNetworkOrDevicePath(path: string): boolean {
  return /^[\\/]{2}/.test(path) || /^[a-z]+:\/\//i.test(path);
}

/**
 * Reads a screenshot named on the board. The path must be an image inside one of the run's
 * workspaces, both before and after symlinks are resolved; the caller never supplies a path.
 */
export async function readBoardScreenshot(opts: {
  ref: BoardScreenshotRef;
  baseDir: string | null;
  roots: readonly string[];
}): Promise<BoardAsset> {
  const reject = (message: string) => new OrchestrationError('operation_rejected', message);
  const { ref } = opts;
  if (isNetworkOrDevicePath(ref.path) || ref.path.includes('\0')) throw reject('截图路径不受支持');
  if (!isAbsolute(ref.path) && !opts.baseDir) throw reject('无法确定截图的相对路径基准');
  const lexical = resolve(opts.baseDir ?? '', ref.path);
  const mime = IMAGE_MIME[extname(lexical).toLowerCase()];
  if (!mime) throw reject('只支持 png / jpg / gif / webp 截图');
  if (lexical.split(sep).some((segment) => segment.toLowerCase() === '.git')) throw reject('截图路径不能位于 .git 目录');
  const lexicalRoots = opts.roots.filter((root) => root && !isNetworkOrDevicePath(root)).map((root) => resolve(root));
  if (!lexicalRoots.some((root) => isInside(root, lexical))) throw reject('截图不在本 Run 的工作区内');

  const realRoots = (await Promise.all(lexicalRoots.map((root) => realpath(root).catch(() => null))))
    .filter((root): root is string => Boolean(root));
  const real = await realpath(lexical).catch(() => null);
  if (!real) throw new OrchestrationError('not_found', '截图文件不存在');
  if (!realRoots.some((root) => isInside(root, real))) throw reject('截图不在本 Run 的工作区内');
  if (IMAGE_MIME[extname(real).toLowerCase()] !== mime) throw reject('截图文件类型不一致');
  const info = await stat(real);
  if (!info.isFile()) throw reject('截图路径不是文件');
  if (info.size > MAX_BOARD_ASSET_BYTES) throw reject('截图超过 8 MB');
  const data = await readFile(real);
  return {
    assetId: ref.assetId,
    mime,
    bytes: data.byteLength,
    dataUrl: `data:${mime};base64,${data.toString('base64')}`,
    caption: ref.caption,
  };
}

/** Workspaces a run's screenshots may live in, and the poster's own directory for relative paths. */
export function boardAssetScope(input: {
  run: OrchestrationRunRecord;
  dispatches: readonly OrchestrationDispatchRecord[];
  tasks: readonly OrchestrationTaskRecord[];
  posterHandle: string;
}): { baseDir: string | null; roots: string[] } {
  const { run, dispatches } = input;
  const roots = new Set<string>();
  const add = (path: string | null | undefined) => { if (path?.trim()) roots.add(path); };
  add(run.integrationRepoRootPath);
  add(run.integrationWorktreePath);
  for (const d of dispatches) { add(d.worktreePath); add(d.repoRootPath); add(d.providerCwd); }
  for (const task of input.tasks) add(task.worktreePath);
  const poster = [...dispatches].reverse().find((d) => d.assigneeHandle === input.posterHandle || d.assigneePaneId === input.posterHandle);
  const baseDir = poster?.worktreePath ?? poster?.providerCwd ?? poster?.repoRootPath ?? run.integrationRepoRootPath
    ?? dispatches.find((d) => d.repoRootPath)?.repoRootPath ?? null;
  return { baseDir, roots: [...roots] };
}
