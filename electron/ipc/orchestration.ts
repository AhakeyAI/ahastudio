import { join } from 'node:path';
import { z } from 'zod';
import { readLegacyOrchestrationState } from '../orchestration/orchestration-legacy-reader.js';
import type { IpcContext } from './context.js';
import { handleSecure, mainWindowSenderPolicy } from './validators.js';

/**
 * The v1 orchestration runtime is retired (W4b / ADR D7). What remains here is the read-only
 * legacy archive: people can inspect their historical `<userData>/orchestration-state.json`,
 * which is never written, migrated, or renamed (invariant I10).
 */
export function registerOrchestrationIpc(ctx: IpcContext): { dispose: () => void } {
  const authorize = mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null);

  handleSecure('orchestration:legacy-archive', {
    authorize,
    schema: z.object({}).strict(),
    handler: () => {
      const userDataDir = ctx.userDataDir?.();
      const archive = userDataDir
        ? readLegacyOrchestrationState(join(userDataDir, 'orchestration-state.json'))
        : {
            status: 'missing' as const,
            diagnostic: '无法定位应用数据目录。',
            version: null,
            runs: [],
            tasks: [],
            board: [],
          };
      return { ok: true, archive };
    },
  });

  return { dispose: () => {} };
}
