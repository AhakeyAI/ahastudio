// Profile directory layout shared by the SQLite worker and the main process (no SQLite here).

export const kinds = ['app-state', 'runtime'] as const;
export type Kind = typeof kinds[number];
export const lockName = '.profile.lock.db';
/** Pre-upgrade snapshots and databases set aside by a rollback. */
export const upgradeDirName = 'upgrade';
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
export const descriptorTemp = new RegExp(`^\\.profile-${uuid}\\.tmp$`);
export const uuidPattern = uuid;

/** A Profile directory may be initialized only when it holds nothing but a lock or a manifest temp. */
export function isProfileContent(name: string) {
  return name !== lockName && !descriptorTemp.test(name);
}
