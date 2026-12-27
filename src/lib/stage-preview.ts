// File / diff previews opened as main-stage tabs (`StageWindowType = 'file'`). The target is encoded
// into the window's `filePath` so the persisted workspace schema (strict zod in
// electron/ipc/shell-pty.ts) needs no new field: older builds still read the saved layout.

import type { GitChangeGroupId } from './git-panel-model';

export type PanelPreviewTarget =
  | { kind: 'snapshot-diff'; cwd: string; fromSnapshotId: string | null; toSnapshotId: string | 'working'; path: string }
  | {
    kind: 'diff'; cwd: string; path: string; staged: boolean; group: GitChangeGroupId;
    /** A committed branch outcome (`base..head`, full OIDs) instead of the working tree. */
    range?: { base: string; head: string };
  }
  | { kind: 'file'; rootPath: string; relativePath: string };

export interface StagePreview {
  target: PanelPreviewTarget;
  /** Absolute root a diff's repo-relative path resolves against (the Git root). */
  rootPath: string;
}

export const STAGE_PREVIEW_PREFIX = 'aha-preview:';
/** `filePath` limit of the persisted workspace schema. */
export const STAGE_PREVIEW_MAX_ENCODED = 1024;

const GROUPS: readonly GitChangeGroupId[] = ['conflicts', 'staged', 'changes', 'untracked'];

/** The encoded `filePath`, or null when it would not fit the persisted schema. */
export function encodeStagePreview(preview: StagePreview): string | null {
  const t = preview.target;
  const body = t.kind === 'snapshot-diff'
    ? { k: t.kind, r: preview.rootPath, c: t.cwd, p: t.path, f: t.fromSnapshotId, t: t.toSnapshotId }
    : t.kind === 'diff'
    ? { k: 'diff', r: preview.rootPath, c: t.cwd, p: t.path, s: t.staged ? 1 : 0, g: t.group, ...(t.range ? { b: t.range.base, h: t.range.head } : {}) }
    : { k: 'file', r: preview.rootPath, c: t.rootPath, p: t.relativePath };
  const encoded = STAGE_PREVIEW_PREFIX + JSON.stringify(body);
  return encoded.length <= STAGE_PREVIEW_MAX_ENCODED ? encoded : null;
}

const str = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Null for anything that is not a well-formed preview (legacy file tabs, damaged saved state). */
export function decodeStagePreview(filePath: string | undefined | null): StagePreview | null {
  if (!filePath?.startsWith(STAGE_PREVIEW_PREFIX)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(filePath.slice(STAGE_PREVIEW_PREFIX.length));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (!str(v.r) || !str(v.c) || !str(v.p)) return null;
  if (v.k === 'file') return { rootPath: v.r, target: { kind: 'file', rootPath: v.c, relativePath: v.p } };
  if (v.k === 'snapshot-diff') {
    const hash = (id: unknown): id is string => str(id) && /^[a-f0-9]{64}$/.test(id);
    if ((v.f !== null && !hash(v.f)) || (v.t !== 'working' && !hash(v.t)) || v.r !== v.c ||
        v.p.split('/').some(part => !part || part === '..' || part === '.') || v.p.includes('\\')) return null;
    return { rootPath: v.r, target: { kind: v.k, cwd: v.c, path: v.p, fromSnapshotId: v.f, toSnapshotId: v.t } };
  }
  if (v.k !== 'diff') return null;
  const group = GROUPS.find((g) => g === v.g) ?? 'changes';
  const oid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value);
  const range = oid(v.b) && oid(v.h) ? { base: v.b, head: v.h } : undefined;
  return { rootPath: v.r, target: { kind: 'diff', cwd: v.c, path: v.p, staged: v.s === 1, group, ...(range ? { range } : {}) } };
}

const norm = (path: string) => {
  const p = path.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  return /^[a-zA-Z]:/.test(path) || path.includes('\\') ? p.toLowerCase() : p;
};

/**
 * Same file (or same side of the same diff) → same tab, whichever change group listed it and
 * whichever folder the panel was showing: a diff path is relative to its Git root, so the root (not
 * the terminal cwd the diff was read from) identifies it.
 */
export function stagePreviewIdentity(preview: StagePreview): string {
  const t = preview.target;
  if (t.kind === 'snapshot-diff') return JSON.stringify([t.kind, norm(t.cwd), t.fromSnapshotId, t.toSnapshotId, norm(t.path)]);
  return t.kind === 'diff'
    ? `diff:${t.range ? `r:${t.range.base}..${t.range.head}` : t.staged ? 's' : 'w'}:${norm(preview.rootPath)}:${norm(t.path)}`
    : `file:${norm(t.rootPath)}:${norm(t.relativePath)}`;
}

export function stagePreviewTitle(preview: StagePreview): string {
  const t = preview.target;
  const path = t.kind !== 'file' ? t.path : t.relativePath;
  const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  if (t.kind === 'snapshot-diff') return `${name} · 快照差异`;
  return t.kind === 'diff' ? `${name} · ${t.range ? '分支成果' : '差异'}` : name;
}

/** A main-stage window that shows a file / diff preview (never a PTY terminal). */
export function isStagePreviewWindow(win: { type: string; filePath?: string }): boolean {
  return win.type === 'file' && decodeStagePreview(win.filePath) !== null;
}

/** Only `terminal` windows own PTY panes (search, split, close confirmation). */
export function isPtyStageWindow(win: { type: string } | null | undefined): boolean {
  return win?.type === 'terminal';
}

/** `diff` / `file` for a preview tab, null for any other window. */
export function stagePreviewKind(win: { type: string; filePath?: string }): 'diff' | 'file' | null {
  if (win.type !== 'file') return null;
  const kind = decodeStagePreview(win.filePath)?.target.kind;
  return kind === 'snapshot-diff' ? 'diff' : kind ?? null;
}
