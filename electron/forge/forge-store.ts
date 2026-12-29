import { ForgeError } from './forge-types.js';

/** The `forge:token:<host>` rows of the Profile. */
export interface ForgeSecretPort {
  readForgeSecrets(): Promise<{ host: string; ciphertext: string }[]>;
  saveForgeSecret(secret: { host: string; ciphertext: string }): Promise<unknown>;
  deleteForgeSecret(host: string): Promise<unknown>;
}

/** System encryption. Both throw when the system offers none, so a token is never kept in plain text. */
export interface ForgeCipher {
  encrypt(plain: string): string;
  decrypt(ciphertext: string): string;
}

/** Tokens the person saved in the app, encrypted at rest. */
export class ForgeStore {
  constructor(private readonly secrets: ForgeSecretPort, private readonly cipher: ForgeCipher) {}

  async hasToken(host: string): Promise<boolean> {
    return (await this.secrets.readForgeSecrets()).some(row => row.host === host);
  }

  async readToken(host: string): Promise<string | null> {
    const row = (await this.secrets.readForgeSecrets()).find(entry => entry.host === host);
    if (!row) return null;
    try {
      return this.cipher.decrypt(row.ciphertext);
    } catch {
      throw new ForgeError('credential_unreadable', '无法解密已保存的 Token，请重新填写或删除', { source: 'app' });
    }
  }

  async saveToken(host: string, token: string): Promise<void> {
    let ciphertext: string;
    try {
      ciphertext = this.cipher.encrypt(token);
    } catch {
      throw new ForgeError('encryption_unavailable', '系统加密不可用，无法安全保存 Token');
    }
    await this.secrets.saveForgeSecret({ host, ciphertext });
  }

  async deleteToken(host: string): Promise<void> {
    await this.secrets.deleteForgeSecret(host);
  }
}
