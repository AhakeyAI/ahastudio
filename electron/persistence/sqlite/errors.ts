export type StorageCode = 'CONFLICT' | 'BUSY' | 'PERMISSION' | 'DISK_FULL' | 'IO' | 'CORRUPT' | 'MISSING'
  | 'INCOMPATIBLE' | 'READ_ONLY' | 'INVALID_PROFILE' | 'INVALID_SNAPSHOT' | 'RESTORE_REQUIRED'
  | 'CLOSE_TIMEOUT' | 'CLOSE_FAILED' | 'CLOSED' | 'CONSTRAINT' | 'INTERNAL' | 'UPGRADE_FAILED' | 'TIMEOUT';

export class StorageError extends Error {
  constructor(readonly code: StorageCode, message: string) { super(message); }
}

const sqliteCodes: Record<number, StorageCode> = {
  3: 'PERMISSION', 5: 'BUSY', 6: 'BUSY', 8: 'PERMISSION', 10: 'IO', 11: 'CORRUPT',
  13: 'DISK_FULL', 14: 'IO', 15: 'IO', 19: 'CONSTRAINT', 23: 'PERMISSION', 26: 'CORRUPT',
};
const fsCodes: Record<string, StorageCode> = {
  EACCES: 'PERMISSION', EPERM: 'PERMISSION', EROFS: 'PERMISSION', EBUSY: 'BUSY',
  ENOSPC: 'DISK_FULL', EDQUOT: 'DISK_FULL', EIO: 'IO', ENOENT: 'MISSING',
};

export function describeError(err: unknown) {
  const error = err as NodeJS.ErrnoException & { errcode?: number };
  const nativeCode = error?.code;
  const code = err instanceof StorageError ? err.code
    : sqliteCodes[(error?.errcode ?? 0) & 0xff] ?? fsCodes[nativeCode ?? ''] ?? 'INTERNAL';
  return { code, message: error?.message ?? String(err), nativeCode, errcode: error?.errcode };
}
