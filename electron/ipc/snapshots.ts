import { z } from 'zod';
import type { IpcContext } from './context.js';
import { handleSecure, mainWindowSenderPolicy } from './validators.js';
import type { WorkspaceSnapshotManager } from '../snapshots/snapshot-manager.js';

const cwd = z.string().min(1).max(1024);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const path = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (p) =>
      !p.includes('\\') &&
      !p.includes('\0') &&
      !p.startsWith('/') &&
      p.split('/').every((s) => !!s && s !== '.' && s !== '..'),
  );
const base = z.object({ cwd }).strict();

export function registerSnapshotsIpc(ctx: IpcContext, manager: WorkspaceSnapshotManager) {
  const authorize = mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null);
  const handle = <S extends z.ZodTypeAny>(
    channel: string,
    schema: S,
    fn: (input: z.infer<S>) => Promise<object>,
    write = false,
  ) =>
    handleSecure(channel, {
      authorize,
      authorizeError: 'Sender is not the main window',
      schema,
      stateWrite: write,
      handler: async (input) => {
        try {
          return { ok: true, ...(await fn(input)) };
        } catch (e) {
          return {
            ok: false,
            code: (e as { code?: string }).code ?? 'snapshot_error',
            error: e instanceof Error ? e.message : String(e),
          };
        }
      },
    });
  handle('snapshots:list', base.extend({ limit: z.number().int().min(1).max(500).optional() }), (input) =>
    manager.list(input.cwd, input.limit),
  );
  handle(
    'snapshots:create',
    base.extend({ label: z.string().max(200).optional(), pinned: z.boolean().optional() }),
    (input) => manager.capture(input.cwd, { label: input.label, pinned: input.pinned }),
    true,
  );
  handle('snapshots:status', base.extend({ baseSnapshotId: hash.optional() }), (input) =>
    manager.status(input.cwd, input.baseSnapshotId),
  );
  handle(
    'snapshots:diff',
    base.extend({
      fromSnapshotId: hash.nullable(),
      toSnapshotId: z.union([hash, z.literal('working')]),
      path: path.optional(),
      contextLines: z.number().int().min(0).max(50).optional(),
    }),
    (input) =>
      manager.diffSnapshots(
        input.cwd,
        input.fromSnapshotId,
        input.toSnapshotId,
        input.path,
        input.contextLines,
      ),
  );
  handle('snapshots:read-file', base.extend({ snapshotId: hash, path }), (input) =>
    manager.readSnapshotFile(input.cwd, input.snapshotId, input.path),
  );
  handle(
    'snapshots:restore',
    base.extend({
      snapshotId: hash,
      paths: z.array(path).min(1).max(500).optional(),
      backupCurrentFirst: z.literal(true).optional(),
      undoToken: z.uuid().optional(),
    }),
    (input) => manager.restoreSnapshot(input.cwd, input.snapshotId, input.paths, input.undoToken),
    true,
  );
  handle(
    'snapshots:pin',
    base.extend({ snapshotId: hash, pinned: z.boolean() }),
    async (input) => {
      await manager.pin(input.cwd, input.snapshotId, input.pinned);
      return {};
    },
    true,
  );
  handle('snapshots:reclaim-preview', base, (input) => manager.reclaimPreview(input.cwd));
  handle(
    'snapshots:reclaim-confirm',
    base.extend({ token: z.string().uuid() }),
    (input) => manager.reclaimConfirm(input.cwd, input.token),
    true,
  );
}
