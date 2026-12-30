import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { augmentedPath, resolveBinaryFromPath } from '../bin-resolve.js';
import type { ForgeStore } from './forge-store.js';
import { ForgeError, type ForgeCredential, type ForgeCredentialSource } from './forge-types.js';

const GH_TIMEOUT_MS = 10_000;
// Short enough that `gh auth switch` is noticed soon, long enough that polling does not start a process each time.
const GH_CACHE_MS = 60_000;

export type GhTokenReader = (host: string, signal: AbortSignal) => Promise<string | null>;

/** `gh auth token`: null when gh is missing or signed out. */
export const readGhToken: GhTokenReader = (host, signal) => new Promise((resolve, reject) => {
  const gh = resolveBinaryFromPath('gh');
  // Node cannot start a .cmd shim without a shell.
  if (!gh || !isAbsolute(gh) || (process.platform === 'win32' && !/\.exe$/i.test(gh))) return resolve(null);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentedPath(), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  // gh echoes these back, which would report an environment token as a gh sign-in.
  for (const key of Object.keys(env)) if (/^(GH_TOKEN|GITHUB_TOKEN)$/i.test(key)) delete env[key];
  execFile(gh, ['auth', 'token', '--hostname', host], { env, signal, timeout: GH_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 },
    (error, stdout) => {
      if (!error) return resolve(stdout.trim() || null);
      if (signal.aborted) return reject(new ForgeError('cancelled', '已取消'));
      if (error.killed) return reject(new ForgeError('timeout', '读取 gh 登录状态超时'));
      // An exit code means gh ran and has no token for this host.
      if (typeof error.code === 'number') return resolve(null);
      // The error text can hold the command's output, so it is not passed on.
      reject(new ForgeError('credential_unreadable', '无法运行 gh，请在终端检查 gh auth status', { source: 'gh' }));
    });
});

export function cleanForgeToken(input: string, source?: ForgeCredentialSource): string {
  const token = input.trim();
  if (!/^[\x21-\x7e]{8,1024}$/.test(token)) throw new ForgeError('invalid_token', 'Token 格式不正确', source ? { source } : {});
  return token;
}

export class ForgeCredentials {
  private readonly seen = new Set<string>();
  private readonly gh = new Map<string, { at: number; token: Promise<string | null> }>();
  private readonly closing = new AbortController();
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly readGh: GhTokenReader;
  private readonly now: () => number;

  constructor(private readonly store: ForgeStore, options: {
    env?: Readonly<Record<string, string | undefined>>; readGh?: GhTokenReader; now?: () => number;
  } = {}) {
    this.env = options.env ?? process.env;
    this.readGh = options.readGh ?? readGhToken;
    this.now = options.now ?? Date.now;
  }

  /**
   * The first source that has a token wins. A later one is never tried because an earlier one was
   * rejected or cannot be read: that could act on GitHub as somebody else.
   */
  async resolve(host: string): Promise<ForgeCredential | null> {
    const saved = await this.store.readToken(host);
    if (saved !== null) return this.credential(host, saved, 'app');
    for (const source of ['GH_TOKEN', 'GITHUB_TOKEN'] as const) {
      const value = this.env[source]?.trim();
      if (value) return this.credential(host, value, source);
    }
    const token = await this.ghToken(host);
    return token ? this.credential(host, token, 'gh') : null;
  }

  /** Makes the next lookup ask gh again. */
  forget(host: string): void {
    this.gh.delete(host);
  }

  /** Keeps a token out of the logs from now on. */
  protect(token: string): void {
    // A stray `GH_TOKEN=a` would otherwise mask that letter everywhere and refuse every description containing it.
    if (token.length >= 8) this.seen.add(token);
  }

  /** Every token used since the app started; an old one may still turn up in a late log line. */
  secrets(): string[] {
    return [...this.seen];
  }

  dispose(): void {
    this.closing.abort();
  }

  private credential(host: string, value: string, source: ForgeCredentialSource): ForgeCredential {
    this.protect(value);
    return { host, token: cleanForgeToken(value, source), source };
  }

  private ghToken(host: string): Promise<string | null> {
    const cached = this.gh.get(host);
    if (cached && this.now() - cached.at < GH_CACHE_MS) return cached.token;
    const entry = { at: this.now(), token: this.readGh(host, this.closing.signal) };
    this.gh.set(host, entry);
    // A failure or a missing sign-in is asked again next time.
    const drop = () => { if (this.gh.get(host) === entry) this.gh.delete(host); };
    entry.token.then(token => { if (!token) drop(); }, drop);
    return entry.token;
  }
}
