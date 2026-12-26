// Runs the real startup sequence (pending restore, diagnostics, open, backup) against a userData
// directory. Used by tests/sqlite-p6.test.mjs under the legacy access sentinel.
import { appPaths } from '../../dist-electron/app-paths.js';
import { openProfile } from '../../dist-electron/persistence/sqlite/client.js';
import { createProfileBackup } from '../../dist-electron/persistence/profile-backup.js';
import { startProfile } from '../../dist-electron/persistence/profile-startup.js';

const paths = appPaths(process.argv[2]);
const start = create => startProfile({ profilesRoot: paths.profiles, profileRoot: paths.profile, backupsRoot: paths.backups, open: openProfile, create });
const steps = [];
const first = await start(false);
steps.push(first.kind);
for (const create of [true, false]) {
  const result = await start(create);
  steps.push(result.kind);
  if (result.kind !== 'opened') break;
  const { profile } = result;
  try {
    if (create) {
      await profile.orchestration.createTask({ workstreamId: 'ws_default', title: 'sentinel', at: 1 });
      await createProfileBackup(profile, { profileRoot: paths.profile, backupsRoot: paths.backups });
      const search = profile.startSearch();
      await search.sync();
      steps.push((await search.query('sentinel')).hits.length > 0 ? 'found' : 'not-found');
    } else {
      const { tasks } = await profile.orchestration.listTasks({ workstreamId: 'ws_default' });
      steps.push(tasks.map(task => task.title).join(','));
    }
  } finally { await profile.close(); }
}
process.stdout.write(JSON.stringify(steps));
