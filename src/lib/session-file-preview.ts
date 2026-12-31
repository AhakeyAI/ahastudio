// A file named in a conversation, shown in the right panel. The conversation's own directory (a
// sub-agent's worktree) is the root, so the preview is the copy that agent read.

export interface SessionFileLocation {
  rootPath: string;
  relativePath: string;
}

export interface FilePreviewDetail extends SessionFileLocation {
  /** 1-based line to scroll to. */
  line: number | null;
}

export const OPEN_FILE_PREVIEW_EVENT = 'aha:open-file-preview';

/** Whether a workspace took the preview; false leaves the caller to open the file another way. */
export function openFilePreview(detail: FilePreviewDetail): boolean {
  return !window.dispatchEvent(new CustomEvent(OPEN_FILE_PREVIEW_EVENT, { detail, cancelable: true }));
}

export function onOpenFilePreview(handler: (detail: FilePreviewDetail) => void): () => void {
  const listener = (event: Event) => {
    event.preventDefault();
    handler((event as CustomEvent<FilePreviewDetail>).detail);
  };
  window.addEventListener(OPEN_FILE_PREVIEW_EVENT, listener);
  return () => window.removeEventListener(OPEN_FILE_PREVIEW_EVENT, listener);
}

const DRIVE = /^[a-z]:\//i;

function collapse(path: string): string {
  const prefix = DRIVE.test(path) ? path.slice(0, 3) : '/';
  const out: string[] = [];
  for (const part of path.slice(prefix.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return prefix + out.join('/');
}

/**
 * Splits a path into the directory it is read under and the rest. A file outside `cwd` is read under
 * its own folder. Null for what only the main process can resolve (URLs, `~`, network paths).
 */
export function locateSessionFile(target: string, cwd: string | null | undefined): SessionFileLocation | null {
  const windows = /^[a-z]:[\\/]/i.test(cwd ?? '') || /^\/?[a-z]:[\\/]/i.test(target.trim());
  const slashed = (value: string) => (windows ? value.replace(/\\/g, '/') : value);
  let path = slashed(target.trim());
  if (!path || path.includes('://') || /^file:/i.test(path) || path.startsWith('~') || path.startsWith('//')) return null;
  if (windows) path = path.replace(/^\/(?=[a-z]:\/)/i, '').replace(/^\/([a-z])\//i, '$1:/');

  const root = cwd ? slashed(cwd) : '';
  const rootIsAbsolute = DRIVE.test(root) || root.startsWith('/');
  const absolute = DRIVE.test(path) || path.startsWith('/');
  if (!absolute && !rootIsAbsolute) return null;
  const full = collapse(absolute ? path : `${root}/${path}`);

  if (cwd && rootIsAbsolute) {
    const base = collapse(root).replace(/\/$/, '');
    const fold = (value: string) => (windows ? value.toLowerCase() : value);
    if (fold(full) === fold(base)) return null;
    if (fold(full).startsWith(`${fold(base)}/`)) return { rootPath: cwd, relativePath: full.slice(base.length + 1) };
  }
  const cut = full.lastIndexOf('/');
  const relativePath = full.slice(cut + 1);
  if (!relativePath) return null;
  const folder = full.slice(0, cut);
  return { rootPath: !folder || /^[a-z]:$/i.test(folder) ? `${folder}/` : folder, relativePath };
}
