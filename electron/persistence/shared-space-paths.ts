// Logical Shared Space path rules shared by the SQLite worker repository and the main-process file
// coordinator. Mirrors electron/workstream/shared-space-provider.ts (which persistence may not
// import) and adds the host-owned staging area.

/** Binary and text documents are both capped at 50 MiB. */
export const SHARED_SPACE_MAX_DOC_BYTES = 50 * 1024 * 1024;
/** Host-owned directories inside one Workstream's shared-space root. */
export const SHARED_SPACE_RESERVED = ['.conflicts', '.versions', '.staging'] as const;

export function sharedSpacePathProblem(path: unknown): string | null {
  if (typeof path !== 'string' || !path) return 'empty path';
  if (path.length > 512) return 'path too long';
  if (/[\u0000-\u001f\u007f\\:*?"<>|]/.test(path)) return 'forbidden character';
  if (path.startsWith('/')) return 'absolute path';
  const segments = path.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return 'empty, . or .. segment';
    if (/[. ]$/.test(segment)) return 'segment ends with dot or space';
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(segment)) return 'reserved device name';
  }
  const first = segments[0]!.toLowerCase();
  const last = segments[segments.length - 1]!.toLowerCase();
  if (first.startsWith('.space-manifest') || (SHARED_SPACE_RESERVED as readonly string[]).includes(first)) return 'reserved host path';
  if (first === 'tasks' && last === 'task.json') return 'reserved task metadata path';
  if (last.endsWith('.aha-guarded')) return 'reserved host path';
  return null;
}

/** A Workstream id that is safe as one directory name under the shared-space root. */
export function sharedSpaceWorkstreamProblem(id: unknown): string | null {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return 'invalid workstream id';
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id)) return 'reserved device name';
  return null;
}
