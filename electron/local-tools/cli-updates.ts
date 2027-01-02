// Read-only latest-release lookups for installed CLIs.
// Never downloads, installs, or modifies PATH; only queries public version metadata when the person asks.
import { LOCAL_CLI_IDS, type LocalCliId } from './catalog.js';

export type CliUpdateStatus = 'idle' | 'checking' | 'latest' | 'outdated' | 'unknown';

export interface CliUpdateCheck {
  id: LocalCliId;
  phase: 'idle' | 'checking' | 'done';
  status: CliUpdateStatus;
  latestVersion: string | null;
  checkedAt: number | null;
  /** Short source label (e.g. "npm", "GitHub", "official"). */
  source: string | null;
  error: string | null;
}

export const CLI_UPDATE_TTL_MS = 60 * 60_000;
const LOOKUP_TIMEOUT_MS = 8_000;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const AGY_MANIFESTS = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const GROK_UNIFIED_FEEDS = [
  'https://x.ai/cli',
  'https://storage.googleapis.com/grok-build-public-artifacts/cli',
] as const;

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemver(raw: string | null | undefined): ParsedVersion | null {
  if (!raw) return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

/** Standard SemVer precedence comparison (-1 / 0 / 1), or null when either side is unparseable. */
export function compareSemver(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  const lp = left.prerelease;
  const rp = right.prerelease;
  if (lp.length === 0 && rp.length === 0) return 0;
  if (lp.length === 0) return 1;
  if (rp.length === 0) return -1;
  const len = Math.max(lp.length, rp.length);
  for (let i = 0; i < len; i += 1) {
    const aPart = lp[i];
    const bPart = rp[i];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNum = /^\d+$/.test(aPart);
    const bNum = /^\d+$/.test(bPart);
    if (aNum && bNum) return Number(aPart) < Number(bPart) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return aPart < bPart ? -1 : 1;
  }
  return 0;
}

export function extractVersionString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v/, '');
  return parseSemver(trimmed) ? trimmed : null;
}

export function classifyUpdateStatus(installedVersion: string | null, latestVersion: string | null): CliUpdateStatus {
  if (!latestVersion) return 'unknown';
  if (!installedVersion) return 'unknown';
  const cmp = compareSemver(installedVersion, latestVersion);
  if (cmp === null) return 'unknown';
  return cmp < 0 ? 'outdated' : 'latest';
}

export function agyPlatformKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | null {
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null;
  if (!cpu) return null;
  if (platform === 'win32') return `windows_${cpu}`;
  if (platform === 'darwin') return `darwin_${cpu}`;
  if (platform === 'linux') return `linux_${cpu}`;
  return null;
}

type FetchLike = (url: string, init: { headers?: Record<string, string>; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

interface LookupResult {
  version: string;
  source: string;
}

async function fetchJson(fetchFn: FetchLike, url: string, accept?: string): Promise<unknown> {
  const res = await fetchFn(url, {
    ...(accept ? { headers: { Accept: accept } } : {}),
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchNpmLatest(fetchFn: FetchLike, pkg: string): Promise<LookupResult> {
  const data = await fetchJson(fetchFn, `https://registry.npmjs.org/${pkg.replace('/', '%2f')}/latest`) as Record<string, unknown> | null;
  const version = extractVersionString(data?.version);
  if (!version) throw new Error('npm 未返回有效版本号');
  return { version, source: 'npm' };
}

async function fetchGitHubLatest(fetchFn: FetchLike, repo: string, tagPrefix: string): Promise<LookupResult> {
  const data = await fetchJson(
    fetchFn,
    `https://api.github.com/repos/${repo}/releases/latest`,
    'application/vnd.github+json',
  ) as Record<string, unknown> | null;
  const tag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
  const raw = tag.startsWith(tagPrefix) ? tag.slice(tagPrefix.length) : tag;
  const version = extractVersionString(raw);
  if (!version) throw new Error('GitHub 未返回有效版本号');
  return { version, source: 'GitHub' };
}

async function fetchAgyLatest(fetchFn: FetchLike, platform: NodeJS.Platform, arch: string): Promise<LookupResult> {
  const key = agyPlatformKey(platform, arch);
  if (!key) throw new Error('当前平台暂不支持查询 Antigravity 最新版本');
  const data = await fetchJson(fetchFn, `${AGY_MANIFESTS}/${key}.json`) as Record<string, unknown> | null;
  const version = extractVersionString(data?.version);
  if (!version) throw new Error('官方清单未返回有效版本号');
  return { version, source: '官方清单' };
}

async function fetchGrokUnifiedLatest(fetchFn: FetchLike, platform: NodeJS.Platform): Promise<LookupResult> {
  const pointer = platform === 'win32' ? 'latest-windows' : 'latest';
  let lastError: unknown;
  for (const base of GROK_UNIFIED_FEEDS) {
    try {
      const res = await fetchFn(`${base}/unified/${pointer}`, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const line = (await res.text()).trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
      const version = extractVersionString(line);
      if (!version) throw new Error('官方渠道未返回有效版本号');
      return { version, source: '官方渠道' };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function isUnifiedGrokHint(installedVersion: string | null, realPath: string | null): boolean {
  if (realPath && /(?:^|[/\\])agent-host(?:-[^/\\]+)?(?:\.exe)?$/i.test(realPath)) return true;
  const parsed = parseSemver(installedVersion);
  return Boolean(parsed && parsed.major >= 2020);
}

async function lookupLatestForCli(
  id: LocalCliId,
  installedVersion: string | null,
  realPath: string | null,
  deps: { fetch: FetchLike; platform: NodeJS.Platform; arch: string },
): Promise<LookupResult> {
  switch (id) {
    case 'codex':
      try {
        return await fetchGitHubLatest(deps.fetch, 'openai/codex', 'rust-v');
      } catch {
        return fetchNpmLatest(deps.fetch, '@openai/codex');
      }
    case 'claude':
      return fetchNpmLatest(deps.fetch, '@anthropic-ai/claude-code');
    case 'opencode': {
      const major = parseSemver(installedVersion)?.major;
      const pkg = major !== undefined && major < 2 ? 'opencode-ai' : '@opencode/cli';
      return fetchNpmLatest(deps.fetch, pkg);
    }
    case 'pi':
      return fetchNpmLatest(deps.fetch, '@earendil-works/pi-coding-agent');
    case 'antigravity':
      return fetchAgyLatest(deps.fetch, deps.platform, deps.arch);
    case 'grok':
      if (isUnifiedGrokHint(installedVersion, realPath)) {
        return fetchGrokUnifiedLatest(deps.fetch, deps.platform);
      }
      return fetchNpmLatest(deps.fetch, '@xai-official/grok');
    case 'gemini':
      return fetchNpmLatest(deps.fetch, '@google/gemini-cli');
    case 'kimi':
      return fetchNpmLatest(deps.fetch, '@moonshot-ai/kimi-code');
    case 'qwen':
      return fetchNpmLatest(deps.fetch, '@qwen-code/qwen-code');
    case 'dsh':
      if (!/(?:^|[\\/])dsh(?:\.(?:cmd|bat|exe|com))?$/i.test(realPath ?? '')) throw Error('独立终端版本请向其发行方确认');
      return fetchNpmLatest(deps.fetch, '@deepseek-ai/dsh');
    case 'zcode':
      throw Error('请通过 ZCode 应用检查更新');
    case 'qoder':
      return fetchNpmLatest(deps.fetch, '@qoder-ai/qodercli');
  }
}

function emptyUpdate(id: LocalCliId): CliUpdateCheck {
  return { id, phase: 'idle', status: 'idle', latestVersion: null, checkedAt: null, source: null, error: null };
}

function friendlyError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  if (/^(独立终端版本请向其发行方确认|请通过 ZCode 应用检查更新)$/.test(msg)) return msg;
  if (/AbortError|TimeoutError|timed? ?out/i.test(msg)) return '查询超时';
  if (/HTTP 403|rate limit/i.test(msg)) return '请求受限，请稍后再试';
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|fetch failed|network/i.test(msg)) return '网络不可用';
  return '查询失败';
}

export interface CliUpdatesServiceOptions {
  fetch?: FetchLike;
  now?: () => number;
  platform?: NodeJS.Platform;
  arch?: string;
  ttlMs?: number;
}

export class CliUpdatesService {
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly ttlMs: number;
  private readonly entries = new Map<LocalCliId, CliUpdateCheck>();
  private readonly inflight = new Map<LocalCliId, Promise<CliUpdateCheck>>();

  constructor(options: CliUpdatesServiceOptions = {}) {
    this.fetchFn = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.now = options.now ?? Date.now;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.ttlMs = options.ttlMs ?? CLI_UPDATE_TTL_MS;
  }

  snapshot(ids: readonly LocalCliId[] = LOCAL_CLI_IDS): CliUpdateCheck[] {
    return ids.map((id) => ({ ...(this.entries.get(id) ?? emptyUpdate(id)) }));
  }

  async check(
    targets: readonly { id: LocalCliId; installedVersion: string | null; path: string | null }[],
    options: { force?: boolean } = {},
  ): Promise<CliUpdateCheck[]> {
    const results = await Promise.all(
      targets.map(async (target) => {
        const cached = this.entries.get(target.id);
        if (
          !options.force &&
          cached?.phase === 'done' &&
          cached.checkedAt !== null &&
          cached.latestVersion !== null &&
          this.now() - cached.checkedAt < this.ttlMs
        ) {
          const next = { ...cached, status: classifyUpdateStatus(target.installedVersion, cached.latestVersion) };
          this.entries.set(target.id, next);
          return next;
        }
        const pending = this.inflight.get(target.id);
        if (pending) return pending;
        this.entries.set(target.id, {
          ...(cached ?? emptyUpdate(target.id)),
          phase: 'checking',
          status: 'checking',
          error: null,
        });
        const run = lookupLatestForCli(target.id, target.installedVersion, target.path, {
          fetch: this.fetchFn,
          platform: this.platform,
          arch: this.arch,
        })
          .then(({ version, source }): CliUpdateCheck => ({
            id: target.id,
            phase: 'done',
            status: classifyUpdateStatus(target.installedVersion, version),
            latestVersion: version,
            checkedAt: this.now(),
            source,
            error: null,
          }))
          .catch((error): CliUpdateCheck => ({
            id: target.id,
            phase: 'done',
            status: 'unknown',
            latestVersion: null,
            checkedAt: this.now(),
            source: null,
            error: friendlyError(error),
          }))
          .finally(() => {
            this.inflight.delete(target.id);
          });
        this.inflight.set(target.id, run);
        const settled = await run;
        this.entries.set(target.id, settled);
        return settled;
      }),
    );
    return results;
  }
}
