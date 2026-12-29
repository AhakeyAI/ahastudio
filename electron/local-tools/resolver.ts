// Finds a command the way the OS would start it, without spawning `where` / `which`.
import { accessSync, constants, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

export interface SearchContext {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** npm's global prefix when it was learned from `npm config get prefix`. */
  npmPrefix?: string | null;
  systemLocations?: boolean;
  /** Precomputed `searchDirs` for a batch of lookups. */
  dirs?: readonly string[];
  /**
   * File names in a folder for a batch of lookups (see `dirListing`), so each folder is read once
   * instead of probed once per name and extension.
   */
  listing?: (dir: string) => DirListing;
}

/** Names in a folder (lowercased on Windows); null when the folder does not exist; undefined when unreadable. */
export type DirListing = ReadonlySet<string> | null | undefined;

export type FoundBy = 'path' | 'known-location';
export interface FoundCommand {
  path: string;
  foundBy: FoundBy;
}

const COMMAND_NAME = /^[a-zA-Z0-9._-]+$/;
const WINDOWS_LAUNCHABLE = ['.COM', '.EXE', '.BAT', '.CMD'];

export function defaultSearchContext(npmPrefix: string | null = null): SearchContext {
  return { env: process.env, platform: process.platform, npmPrefix };
}

const pathFor = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix);

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name];
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key ? env[key] : undefined;
}

function homeOf(ctx: SearchContext): string {
  return envValue(ctx.env, 'HOME', ctx.platform) ?? envValue(ctx.env, 'USERPROFILE', ctx.platform) ?? '';
}

const NPMRC_CACHE_TTL_MS = 2_000;
const NPMRC_CACHE_MAX_ENTRIES = 64;

export interface NpmrcCacheEntry {
  signature: string;
  prefix: string | null;
  checkedAt: number;
}

export type NpmrcPrefixCache = Map<string, NpmrcCacheEntry>;

const npmrcCache: NpmrcPrefixCache = new Map();

export interface NpmrcPrefixOptions {
  now?: () => number;
  readFile?: (path: string) => string;
  stat?: (path: string) => {
    isFile(): boolean;
    dev: bigint | number;
    ino: bigint | number;
    mtimeNs?: bigint;
    mtimeMs?: bigint | number;
    size: bigint | number;
  };
  bypassCache?: boolean;
  /** Optional isolated cache map (when omitted and custom `stat`/`readFile` are passed, the shared cache is skipped). */
  cache?: NpmrcPrefixCache;
}

/** Creates an isolated cache map for `npmrcPrefix` (useful in tests with custom FS seams). */
export function createNpmrcPrefixCache(): NpmrcPrefixCache {
  return new Map();
}

/** Clears cached `~/.npmrc` prefix lookups (for tests or forced re-reads). */
export function clearNpmrcPrefixCache(): void {
  npmrcCache.clear();
}

function npmrcStatSignature(
  filePath: string,
  statFn: NonNullable<NpmrcPrefixOptions['stat']>,
): string {
  try {
    const stat = statFn(filePath);
    if (!stat.isFile()) return 'non-file';
    const mtime = stat.mtimeNs !== undefined ? String(stat.mtimeNs) : String(stat.mtimeMs ?? 0);
    return `${stat.dev}:${stat.ino}:${mtime}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

/** The `prefix=` line of `~/.npmrc`, read without starting npm, cached by stat signature + short TTL. */
export function npmrcPrefix(
  home: string,
  platform: NodeJS.Platform = process.platform,
  options?: NpmrcPrefixOptions,
): string | null {
  if (!home) return null;
  const npmrcPath = pathFor(platform).join(home, '.npmrc');
  const now = (options?.now ?? Date.now)();
  const statFn = options?.stat ?? ((filePath: string) => statSync(filePath, { bigint: true }));
  const readFn = options?.readFile ?? ((filePath: string) => readFileSync(filePath, 'utf8'));
  const normalizedPath = platform === 'win32' ? npmrcPath.toLowerCase() : npmrcPath;
  const cacheKey = `${platform}\u0000${normalizedPath}`;
  const signature = npmrcStatSignature(npmrcPath, statFn);
  // Never mix custom stat/readFile test stubs with the shared module-level cache.
  const activeCache: NpmrcPrefixCache | null = options?.bypassCache
    ? null
    : (options?.cache ?? (options?.stat || options?.readFile ? null : npmrcCache));

  if (activeCache) {
    const cached = activeCache.get(cacheKey);
    const age = cached ? now - cached.checkedAt : -1;
    if (cached && cached.signature === signature && age >= 0 && age < NPMRC_CACHE_TTL_MS) {
      return cached.prefix;
    }
  }

  let prefix: string | null = null;
  if (signature !== 'missing' && signature !== 'non-file') {
    try {
      const text = readFn(npmrcPath);
      for (const raw of text.split(/\r?\n/)) {
        const match = /^\s*prefix\s*=\s*(.+?)\s*$/.exec(raw);
        if (!match) continue;
        const value = match[1]!.replace(/^["']|["']$/g, '').replace(/^~(?=$|[\\/])/, home);
        prefix = value || null;
        break;
      }
    } catch {
      prefix = null;
    }
  }

  if (activeCache) {
    if (!activeCache.has(cacheKey) && activeCache.size >= NPMRC_CACHE_MAX_ENTRIES) {
      const oldest = activeCache.keys().next().value;
      if (oldest !== undefined) activeCache.delete(oldest);
    }
    activeCache.set(cacheKey, { signature, prefix, checkedAt: now });
  }
  return prefix;
}

function npmGlobalBins(ctx: SearchContext): string[] {
  const path = pathFor(ctx.platform);
  const prefixes = [
    ctx.npmPrefix,
    envValue(ctx.env, 'npm_config_prefix', ctx.platform) ?? envValue(ctx.env, 'NPM_CONFIG_PREFIX', ctx.platform),
    npmrcPrefix(homeOf(ctx), ctx.platform),
  ].filter((value): value is string => Boolean(value && value.trim()));
  return prefixes.map((prefix) => (ctx.platform === 'win32' ? prefix : path.join(prefix, 'bin')));
}

/** Standard install folders a GUI-launched app may not have on PATH. */
export function standardBinDirs(ctx: SearchContext): string[] {
  const home = homeOf(ctx);
  const grokHome = envValue(ctx.env, 'GROK_HOME', ctx.platform);
  const includeSystem = ctx.systemLocations !== false;
  if (ctx.platform === 'win32') {
    const appData = envValue(ctx.env, 'APPDATA', ctx.platform);
    const localAppData = envValue(ctx.env, 'LOCALAPPDATA', ctx.platform);
    return [
      ...(appData ? [`${appData}\\npm`] : []),
      ...(localAppData ? [`${localAppData}\\agy\\bin`] : []),
      ...(grokHome ? [`${grokHome}\\bin`] : []),
      ...(home ? [`${home}\\.grok\\bin`, `${home}\\scoop\\shims`] : []),
      ...(includeSystem ? ['C:\\ProgramData\\chocolatey\\bin'] : []),
      ...npmGlobalBins(ctx),
    ];
  }
  return [
    ...(includeSystem ? ['/usr/local/bin', '/opt/homebrew/bin'] : []),
    ...(grokHome ? [`${grokHome}/bin`] : []),
    ...(home ? [`${home}/.local/bin`, `${home}/.bin`, `${home}/bin`, `${home}/.grok/bin`, `${home}/.kimi-code/bin`, `${home}/.npm-global/bin`] : []),
    ...npmGlobalBins(ctx),
  ];
}

function dedupe(dirs: readonly string[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const key = platform === 'win32' ? dir.toLowerCase().replace(/[\\/]+$/, '') : dir.replace(/\/+$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

/** The inherited PATH in order, followed by the standard folders it lacks. */
export function searchDirs(ctx: SearchContext): string[] {
  const delimiter = ctx.platform === 'win32' ? ';' : ':';
  const inherited = (envValue(ctx.env, 'PATH', ctx.platform) ?? '').split(delimiter);
  return dedupe([...inherited, ...standardBinDirs(ctx)], ctx.platform);
}

/** PATH for child processes: the inherited entries plus the standard folders, original spelling kept. */
export function augmentedPathFor(ctx: SearchContext): string {
  const delimiter = ctx.platform === 'win32' ? ';' : ':';
  const parts = (envValue(ctx.env, 'PATH', ctx.platform) ?? '').split(delimiter).filter(Boolean);
  const have = new Set(parts.map((p) => (ctx.platform === 'win32' ? p.toLowerCase() : p)));
  for (const dir of standardBinDirs(ctx)) {
    const key = ctx.platform === 'win32' ? dir.toLowerCase() : dir;
    if (!have.has(key)) {
      have.add(key);
      parts.push(dir);
    }
  }
  return parts.join(delimiter);
}

/** Launcher extensions in PATHEXT order, limited to what CreateProcess / ConPTY can start. */
function windowsExtensions(ctx: SearchContext): string[] {
  const listed = (envValue(ctx.env, 'PATHEXT', ctx.platform) ?? '').split(';').map((e) => e.trim().toUpperCase()).filter(Boolean);
  const usable = listed.filter((ext) => WINDOWS_LAUNCHABLE.includes(ext));
  return usable.length ? [...new Set(usable)] : WINDOWS_LAUNCHABLE;
}

/**
 * Non-null stat signature when `file` is a program this platform can start directly; returns null
 * when missing or not launchable and changes whenever the file is modified.
 */
export function launchableFileStamp(file: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'win32') {
    if (!WINDOWS_LAUNCHABLE.includes(win32.extname(file).toUpperCase())) return null;
    try {
      const stat = statSync(file, { bigint: true });
      return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}` : null;
    } catch (error) {
      // App execution aliases (WindowsApps\pwsh.exe) refuse stat but start normally.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EACCES' && code !== 'EPERM') return null;
      try {
        const stat = lstatSync(file, { bigint: true });
        return `alias:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}`;
      } catch {
        return null;
      }
    }
  }
  try {
    const stat = statSync(file, { bigint: true });
    if (!stat.isFile()) return null;
    accessSync(file, constants.X_OK);
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}`;
  } catch {
    return null;
  }
}

/** True when `file` is a program this platform can start directly. */
export function isLaunchableFile(file: string, platform: NodeJS.Platform = process.platform): boolean {
  return launchableFileStamp(file, platform) !== null;
}

function knownLocations(name: string, ctx: SearchContext): string[] {
  const home = homeOf(ctx);
  const grokHome = envValue(ctx.env, 'GROK_HOME', ctx.platform);
  const includeSystem = ctx.systemLocations !== false;
  if (ctx.platform === 'win32') {
    const local = envValue(ctx.env, 'LOCALAPPDATA', ctx.platform);
    const appData = envValue(ctx.env, 'APPDATA', ctx.platform);
    return [
      ...(includeSystem ? [
        `C:\\Program Files\\${name}\\${name}.exe`,
        `C:\\Program Files (x86)\\${name}\\${name}.exe`,
      ] : []),
      ...(local ? [
        `${local}\\${name}\\${name}.exe`, `${local}\\${name}\\bin\\${name}.exe`,
        `${local}\\Programs\\${name}\\${name}.exe`, `${local}\\Programs\\${name}\\bin\\${name}.exe`,
      ] : []),
      ...(appData ? [`${appData}\\npm\\${name}.cmd`, `${appData}\\npm\\${name}.exe`] : []),
      ...(home ? [
        `${home}\\scoop\\shims\\${name}.exe`, `${home}\\scoop\\apps\\${name}\\current\\${name}.exe`,
        `${home}\\.kimi-code\\bin\\${name}.exe`, `${home}\\.grok\\bin\\${name}.exe`,
      ] : []),
      ...(grokHome ? [`${grokHome}\\bin\\${name}.exe`] : []),
      ...(includeSystem ? [`C:\\ProgramData\\chocolatey\\bin\\${name}.exe`] : []),
    ];
  }
  return [
    ...(includeSystem ? [`/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`] : []),
    ...(home ? [`${home}/.local/bin/${name}`, `${home}/.bin/${name}`, `${home}/bin/${name}`, `${home}/.grok/bin/${name}`,
      `${home}/.kimi-code/bin/${name}`, `${home}/.npm-global/bin/${name}`] : []),
    ...(grokHome ? [`${grokHome}/bin/${name}`] : []),
    ...(includeSystem ? [
      `/opt/homebrew/lib/node_modules/${name}/bin/${name}`,
      `/usr/local/lib/node_modules/${name}/bin/${name}`,
      `/usr/lib/node_modules/${name}/bin/${name}`,
    ] : []),
    ...(home ? [`${home}/.npm-global/lib/node_modules/${name}/bin/${name}`] : []),
    ...(includeSystem ? [`/snap/bin/${name}`] : []),
  ];
}

/**
 * First launchable `name` in PATH order (then the standard folders, then known install spots).
 * On Windows each folder is tried with the PATHEXT launcher extensions only, so npm's
 * extensionless Shell script beside `codex.cmd` is never picked.
 */
export function findCommand(name: string, ctx: SearchContext = defaultSearchContext(), isLaunchable = isLaunchableFile, aliases: readonly string[] = []): FoundCommand | null {
  const commands = [name, ...aliases];
  if (commands.some(command => !COMMAND_NAME.test(command))) return null;
  const path = pathFor(ctx.platform);
  const extensions = ctx.platform === 'win32' ? windowsExtensions(ctx) : [''];
  for (const dir of ctx.dirs ?? searchDirs(ctx)) {
    const names = ctx.listing?.(dir);
    if (names === null) continue;
    // A legacy alias in an earlier PATH folder still wins over a later installation.
    for (const command of commands) {
      for (const ext of extensions) {
        const file = command + ext.toLowerCase();
        if (names && !names.has(ctx.platform === 'win32' ? file.toLowerCase() : file)) continue;
        const candidate = path.join(dir, file);
        if (isLaunchable(candidate, ctx.platform)) return { path: candidate, foundBy: 'path' };
      }
    }
  }
  for (const candidate of commands.flatMap(command => knownLocations(command, ctx))) {
    if (isLaunchable(candidate, ctx.platform)) return { path: candidate, foundBy: 'known-location' };
  }
  return null;
}

export function dirListing(dir: string, platform: NodeJS.Platform = process.platform): DirListing {
  try {
    const names = readdirSync(dir);
    return new Set(platform === 'win32' ? names.map((entry) => entry.toLowerCase()) : names);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
  }
}

export function defaultHome(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? homedir();
}
