import type { SharedDocComment, SharedDocMime, SharedSpaceDocument } from './workstream-types.js';

/** Binary and text documents are both capped at 50 MiB. */
export const SHARED_SPACE_MAX_DOC_BYTES = 50 * 1024 * 1024;
export const SHARED_SPACE_MANIFEST_FILENAME = '.space-manifest.json';
export const SHARED_SPACE_CONFLICTS_DIRNAME = '.conflicts';
export const SHARED_SPACE_VERSIONS_DIRNAME = '.versions';
const MAX_PATH_LENGTH = 512;

export type SharedDocWriteResult =
  | { ok: true; doc: SharedSpaceDocument }
  | { ok: false; code: 'version_conflict'; currentVersion: number; conflictCopyPath: string; message: string }
  | {
      ok: false;
      code: 'invalid_path' | 'too_large' | 'unsupported_mime' | 'not_found' | 'edit_no_match' | 'read_only' | 'busy';
      message: string;
    };

export type SharedDocDeleteResult =
  | { ok: true; doc: SharedSpaceDocument }
  | { ok: false; code: 'version_conflict'; currentVersion: number; message: string }
  | { ok: false; code: 'invalid_path' | 'not_found' | 'read_only' | 'busy'; message: string };

/**
 * Shared File Space contract (docs/architecture.md, docs/sqlite-storage.md). The local provider
 * stores bodies under `<profile>/shared-space/<workstreamId>/` with metadata in `runtime.db`; a
 * remote-synced provider can replace it later without touching callers. Every write is version-checked.
 */
export interface SharedSpaceProvider {
  readonly kind: 'local' | 'remote-synced';
  listDocs(workstreamId: string, prefix?: string): Promise<SharedSpaceDocument[]>;
  getDoc(workstreamId: string, docPath: string): Promise<{ doc: SharedSpaceDocument; content: Buffer } | null>;
  /** Whole-document write: updating an existing doc requires `expectedVersion`; a mismatch is refused and the bytes are kept in `.conflicts/`. */
  writeDoc(input: {
    workstreamId: string;
    path: string;
    content: Buffer;
    mime: SharedDocMime;
    actor: string;
    expectedVersion?: number;
  }): Promise<SharedDocWriteResult>;
  /** Text replacement: replays onto a newer version while `oldText` still matches exactly once. */
  editTextDoc(input: {
    workstreamId: string;
    path: string;
    oldText: string;
    newText: string;
    actor: string;
    baseVersion?: number;
  }): Promise<SharedDocWriteResult>;
  /** Deletes a document and its comments; `expectedVersion` (optional) must match the current version. */
  deleteDoc?(input: { workstreamId: string; path: string; actor: string; expectedVersion?: number }): Promise<SharedDocDeleteResult>;
  listComments(workstreamId: string, docPath?: string): Promise<SharedDocComment[]>;
  addComment(
    workstreamId: string,
    comment: Omit<SharedDocComment, 'id' | 'status' | 'createdAt' | 'resolvedAt'>,
  ): Promise<SharedDocComment>;
  resolveComment(workstreamId: string, commentId: string): Promise<SharedDocComment | null>;
  /** Local read-only path for tools; writes always go through the provider API. */
  resolveReadableLocalPath(workstreamId: string, docPath: string): string | null;
  /** `setup-notes/*.md` joined for agent instructions within a UTF-8 budget ('' when there are none). */
  collectSetupNotes?(workstreamId: string, maxBytes?: number): string;
  /** Drops cached state of a deleted Workstream so nothing is written for it again. */
  forget?(workstreamId: string): Promise<void>;
  /**
   * Monotonic marker of the Workstream's documents and comments: it moves before and after every
   * write, edit, delete, comment, observed disk edit and recovery. Read caches keyed by it are exact.
   */
  changeRevision?(workstreamId: string): number;
}

/** Shared-space folder whose Markdown notes are injected into every agent's instructions. */
export const SETUP_NOTES_PREFIX = 'setup-notes/';
/** Default UTF-8 budget of the injected setup notes. */
export const SETUP_NOTES_MAX_BYTES = 4 * 1024;

const WINDOWS_DEVICE_NAME_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
// Control chars, backslash and characters Windows forbids (':' also blocks drive letters and ADS).
const FORBIDDEN_CHAR_RE = /[\u0000-\u001f\u007f\\:*?"<>|]/;

export type SpacePathCheck = { ok: true; path: string; segments: string[] } | { ok: false; message: string };

/**
 * Lexical validation of a logical space path. Accepts only relative POSIX paths without empty,
 * `.` or `..` segments, and refuses the reserved host paths: `.space-manifest.json*` (and its
 * backups), `.conflicts/**`, and `tasks/**\/task.json`, whose single source of truth is the task
 * store outside the space. Reserved names compare case-insensitively (Windows/macOS filesystems).
 */
export function checkSharedSpacePath(candidate: unknown): SpacePathCheck {
  if (typeof candidate !== 'string' || candidate.length === 0) return { ok: false, message: '路径不能为空。' };
  if (candidate.length > MAX_PATH_LENGTH) return { ok: false, message: `路径过长（上限 ${MAX_PATH_LENGTH} 字符）。` };
  if (FORBIDDEN_CHAR_RE.test(candidate)) return { ok: false, message: `路径含非法字符：${JSON.stringify(candidate)}` };
  if (candidate.startsWith('/')) return { ok: false, message: `只允许相对路径：${candidate}` };
  const segments = candidate.split('/');
  for (const segment of segments) {
    if (!segment) return { ok: false, message: `路径含空段：${candidate}` };
    if (segment === '.' || segment === '..') return { ok: false, message: `路径不能包含 . 或 ..：${candidate}` };
    if (/[. ]$/.test(segment)) return { ok: false, message: `路径段不能以点或空格结尾：${candidate}` };
    if (WINDOWS_DEVICE_NAME_RE.test(segment)) return { ok: false, message: `路径段是保留设备名：${segment}` };
  }
  const first = segments[0]!.toLowerCase();
  const last = segments[segments.length - 1]!.toLowerCase();
  if (first.startsWith('.space-manifest')) return { ok: false, message: `保留路径（空间索引）：${candidate}` };
  if (first === SHARED_SPACE_CONFLICTS_DIRNAME) return { ok: false, message: `保留路径（冲突副本区）：${candidate}` };
  if (first === SHARED_SPACE_VERSIONS_DIRNAME) return { ok: false, message: `保留路径（历史版本区）：${candidate}` };
  if (first === 'tasks' && last === 'task.json') {
    return { ok: false, message: `保留路径：任务元数据只存于任务库（tasks/TASK-N/task.json 不在共享空间中）：${candidate}` };
  }
  return { ok: true, path: candidate, segments };
}
