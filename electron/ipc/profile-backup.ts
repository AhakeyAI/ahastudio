import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { fromTopFrame, isStateIpcStopping, senderIdOf, trackStateWrite, IPC_REJECTION_MESSAGES } from './validators.js';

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
  restoreExternal(): Promise<{ scheduled: boolean }>;
  reviews(): Promise<DeliveryReviewSummary[]>;
  resolveReview(id: string, note: string | null): Promise<void>;
}

const ID = /^[0-9a-f-]{36}$/;
const REVIEW_ID = /^[A-Za-z0-9:._@ -]{1,400}$/;

interface Channel {
  args: z.ZodType<unknown[]>;
  /** Changes the Profile: refused once shutdown starts, and awaited by shutdown when accepted. */
  write: boolean;
  run: (...args: never[]) => Promise<unknown>;
}

/**
 * Whole-Profile backup, restore and unknown-outcome review (P4). Person-only: every handler checks the
 * sender; the renderer never passes a path, only a generation id or an outbox id.
 */
export function registerProfileBackupIpc(deps: ProfileBackupIpcDeps): () => void {
  const channels: Record<string, Channel> = {
    'profile-backup:create': { args: z.tuple([]), write: true, run: () => deps.create() },
    'profile-backup:list': { args: z.tuple([]), write: false, run: () => deps.list() },
    'profile-backup:restore-external': { args: z.tuple([]), write: true, run: () => deps.restoreExternal() },
    'profile-backup:restore': {
      args: z.tuple([z.string().regex(ID)]),
      write: true,
      run: (id: string) => deps.restore(id),
    },
    'delivery:reviews': { args: z.tuple([]), write: false, run: () => deps.reviews() },
    'delivery:resolve-review': {
      args: z.tuple([z.string().regex(REVIEW_ID), z.string().max(64_000).nullish()]),
      write: true,
      run: async (id: string, note?: string | null) => {
        await deps.resolveReview(id, typeof note === 'string' ? note.slice(0, 2000) : null);
        return { resolved: true };
      },
    },
  };
  for (const [channel, spec] of Object.entries(channels)) {
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...raw: unknown[]) => {
      const sender = senderIdOf(event);
      if (sender === null || !fromTopFrame(event) || !deps.isPersonSender(sender)) return { ok: false, error: 'permission_denied' };
      if (channel === 'profile-backup:restore-external' && (event.senderFrame == null || event.senderFrame !== event.sender.mainFrame)) {
        return { ok: false, error: 'permission_denied' };
      }
      if (spec.write && isStateIpcStopping()) return { ok: false, error: IPC_REJECTION_MESSAGES.stopping };
      if (channel === 'delivery:resolve-review' && raw.length === 2 && raw[1] === undefined) raw.pop();
      const parsed = spec.args.safeParse(raw);
      if (!parsed.success) return { ok: false, error: 'invalid_argument' };
      const run = () => (spec.run as (...args: unknown[]) => Promise<unknown>)(...parsed.data);
      try {
        return { ok: true, value: await (spec.write ? trackStateWrite(run) : run()) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
  }
  return () => { for (const channel of Object.keys(channels)) ipcMain.removeHandler(channel); };
}
