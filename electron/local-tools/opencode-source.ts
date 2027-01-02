import { readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// 2.x may keep a subscription in opencode.db or a channel-specific database.
// Never open the database, read credentials, or treat an inaccessible store as empty.
export function hasOpenCodeDatabase(env: NodeJS.ProcessEnv) {
  const home = env.HOME || env.USERPROFILE;
  if (!home || env.OPENCODE_DB || env.OPENCODE_TEST_HOME) return true;
  const data = env.XDG_DATA_HOME || join(home, '.local', 'share');
  if (!isAbsolute(data)) return true;
  try {
    return readdirSync(join(data, 'opencode')).some(name => /^opencode(?:-.*)?\.db(?:-|$)/i.test(name));
  } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}
