import { registerSecretProvider } from './diagnostics/redaction.js';
import type { ForgeAlertStorage } from './forge/forge-alerts.js';
import { ForgeCredentials } from './forge/forge-credentials.js';
import { ForgeHttp } from './forge/forge-http.js';
import { ForgeIssueLinks, type ForgeIssueStorage } from './forge/forge-issues.js';
import { ForgeService } from './forge/forge-service.js';
import { ForgeStore, type ForgeSecretPort } from './forge/forge-store.js';
import { ForgeError } from './forge/forge-types.js';
import { ForgeWatch, type ForgeLinkStorage, type ForgeWatchDeps } from './forge/forge-watch.js';
import { GitHubAdapter } from './forge/github-adapter.js';
import { forgeFetch } from './forge-fetch.js';
import { inspectGitRepo } from './git/git-service.js';
import { isStateIpcStopping, trackStateWrite } from './ipc/validators.js';
import { decryptString, encryptString } from './store.js';

// Only the write itself holds up a shutdown, not the GitHub check before it.
const write = (work: () => Promise<unknown>) => {
  if (isStateIpcStopping()) return Promise.reject(new ForgeError('cancelled', '应用正在退出'));
  return trackStateWrite(work);
};

/** Fills the ports of `electron/forge/` with the Profile, the system encryption and Chromium's network. */
export function createForgeService(db: ForgeSecretPort): ForgeService {
  const store = new ForgeStore({
    readForgeSecrets: () => db.readForgeSecrets(),
    saveForgeSecret: secret => write(() => db.saveForgeSecret(secret)),
    deleteForgeSecret: host => write(() => db.deleteForgeSecret(host)),
  }, { encrypt: encryptString, decrypt: decryptString });
  const credentials = new ForgeCredentials(store);
  registerSecretProvider(() => credentials.secrets());
  return new ForgeService(store, credentials, new GitHubAdapter(new ForgeHttp(forgeFetch)));
}

export function createForgeIssueLinks(db: ForgeIssueStorage, exists: ForgeWatchDeps['exists']): ForgeIssueLinks {
  return new ForgeIssueLinks({ readForgeIssues: () => db.readForgeIssues(), saveForgeIssues: document => write(() => db.saveForgeIssues(document)) }, exists);
}

export function createForgeWatch(db: ForgeLinkStorage & ForgeAlertStorage, service: ForgeService, app: Pick<ForgeWatchDeps, 'exists' | 'conversations' | 'awake' | 'changed'>): ForgeWatch {
  return new ForgeWatch({
    ...app, service,
    storage: { readForgeLinks: () => db.readForgeLinks(), saveForgeLink: input => write(() => db.saveForgeLink(input)) },
    alerts: { readForgeAlerts: () => db.readForgeAlerts(), saveForgeAlerts: document => write(() => db.saveForgeAlerts(document)) },
    checkout: async cwd => {
      const repo = await inspectGitRepo(cwd);
      return repo.ok && repo.rootPath ? { root: repo.rootPath, linked: repo.gitDir !== repo.commonDir } : null;
    },
  });
}
