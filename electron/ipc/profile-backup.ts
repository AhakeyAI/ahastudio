import { ipcMain, type IpcMainInvokeEvent } from 'electron';

/** A generation as the renderer sees it (no paths outside the Profile, no hashes). */
export interface BackupSummary {
  id: string;
  createdAt: number;
  complete: boolean;
  assets: number;
  missing: Array<{ kind: string; path: string; reason: string }>;
}

/** An unknown external outcome waiting for the person (never re-sent by the host). */
export interface DeliveryReviewSummary {
  id: string;
  kind: string;
  workstreamId: string | null;
  agentId: string | null;
  target: string;
  reason: string | null;
  createdAt: number;
}

export interface ProfileBackupIpcDeps {
  isPersonSender(webContentsId: number): boolean;
  create(): Promise<BackupSummary>;
  list(): Promise<BackupSummary[]>;
  /** Asks the person natively, prepares the restore in isolation and relaunches; false when the person declined. */
  restore(id: string): Promise<{ scheduled: boolean }>;
  reviews(): Promise<DeliveryReviewSummary[]>;
  resolveReview(id: string, note: string | null): Promise<void>;
}

const ID = /^[0-9a-f-]{36}$/;
const REVIEW_ID = /^[A-Za-z0-9:._@ -]{1,400}$/;

/**
 * Whole-Profile backup, restore and unknown-outcome review (P4). Person-only: every handler checks the
 * sender; the renderer never passes a path, only a generation id or an outbox id.
 */
export function registerProfileBackupIpc(deps: ProfileBackupIpcDeps): () => void {
  const guard = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (event: IpcMainInvokeEvent, ...args: A) => {
    if (!deps.isPersonSender(event.sender.id)) return { ok: false, error: 'permission_denied' };
    try {
      return { ok: true, value: await fn(...args) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const channels: Array<[string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown]> = [
    ['profile-backup:create', guard(() => deps.create())],
    ['profile-backup:list', guard(() => deps.list())],
    ['profile-backup:restore', guard(async (id: unknown) => {
      if (typeof id !== 'string' || !ID.test(id)) throw new Error('invalid_argument');
      return deps.restore(id);
    })],
    ['delivery:reviews', guard(() => deps.reviews())],
    ['delivery:resolve-review', guard(async (id: unknown, note?: unknown) => {
      if (typeof id !== 'string' || !REVIEW_ID.test(id)) throw new Error('invalid_argument');
      await deps.resolveReview(id, typeof note === 'string' ? note.slice(0, 2000) : null);
      return { resolved: true };
    })],
  ];
  for (const [channel, handler] of channels) ipcMain.handle(channel, handler);
  return () => { for (const [channel] of channels) ipcMain.removeHandler(channel); };
}
