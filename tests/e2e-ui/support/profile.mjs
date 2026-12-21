// Profile initialization through the product's own code path (what 「新建工作区」 does), so the
// first Electron launch never hits the blocking native first-start dialog.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export async function initProfile(userData) {
  const { appPaths } = await import('../../../dist-electron/app-paths.js');
  const { startProfile } = await import('../../../dist-electron/persistence/profile-startup.js');
  const { openProfile } = await import('../../../dist-electron/persistence/sqlite/client.js');
  const paths = appPaths(userData);
  const result = await startProfile({
    profilesRoot: paths.profiles,
    profileRoot: paths.profile,
    backupsRoot: paths.backups,
    open: openProfile,
    create: true,
  });
  assert.equal(result.kind, 'opened', `profile init must open, got ${result.kind}`);
  await result.profile.close();
  for (const file of ['profile.json', 'app-state.db', 'runtime.db']) {
    assert.ok(existsSync(join(paths.profile, file)), `profile file missing after init: ${file}`);
  }
}
