import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProfile } from '../../dist-electron/persistence/sqlite/client.js';

/** A temporary Profile for AutoMemory: `root` is its memory folder, `database` its app-state port. */
export async function memoryProfile(t, prefix = 'aha-memory-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const profile = await openProfile(join(dir, 'profile'));
  t.after(async () => {
    await profile.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root: join(dir, 'profile', 'memory'), database: profile.appState, profile };
}
