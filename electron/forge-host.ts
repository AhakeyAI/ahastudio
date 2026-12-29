import { registerSecretProvider } from './diagnostics/redaction.js';
import { ForgeCredentials } from './forge/forge-credentials.js';
import { ForgeHttp } from './forge/forge-http.js';
import { ForgeService } from './forge/forge-service.js';
import { ForgeStore, type ForgeSecretPort } from './forge/forge-store.js';
import { ForgeError } from './forge/forge-types.js';
import { GitHubAdapter } from './forge/github-adapter.js';
import { forgeFetch } from './forge-fetch.js';
import { isStateIpcStopping, trackStateWrite } from './ipc/validators.js';
import { decryptString, encryptString } from './store.js';

/** Fills the ports of `electron/forge/` with the Profile, the system encryption and Chromium's network. */
export function createForgeService(db: ForgeSecretPort): ForgeService {
  // Only the write itself holds up a shutdown, not the GitHub check before it.
  const write = (work: () => Promise<unknown>) => {
    if (isStateIpcStopping()) return Promise.reject(new ForgeError('cancelled', '应用正在退出'));
    return trackStateWrite(work);
  };
  const store = new ForgeStore({
    readForgeSecrets: () => db.readForgeSecrets(),
    saveForgeSecret: secret => write(() => db.saveForgeSecret(secret)),
    deleteForgeSecret: host => write(() => db.deleteForgeSecret(host)),
  }, { encrypt: encryptString, decrypt: decryptString });
  const credentials = new ForgeCredentials(store);
  registerSecretProvider(() => credentials.secrets());
  return new ForgeService(store, credentials, new GitHubAdapter(new ForgeHttp(forgeFetch)));
}
