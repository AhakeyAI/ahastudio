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
  shellDirs?: readonly string[];
  safePath?: string;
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

/** The `prefix=` line of `~/.npmrc`, read without starting npm. */
export function npmrcPrefix(home: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!home) return null;
  let text: string;
  try {
    text = readFileSync(pathFor(platform).join(home, '.npmrc'), 'utf8');
  } catch {
    return null;
  }
  for (const raw of text.split(/\r?\n/)) {
    const match = /^\s*prefix\s*=\s*(.+?)\s*$/.exec(raw);
    if (!match) continue;
    const value = match[1]!.replace(/^["']|["']$/g, '').replace(/^~(?=$|[\\/])/, home);
    return value || null;
  }
  return null;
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
  return dedupe([...inherited, ...(ctx.shellDirs ?? []), ...standardBinDirs(ctx)], ctx.platform);
}

/** PATH for child processes: the inherited entries plus the standard folders, original spelling kept. */
export function augmentedPathFor(ctx: SearchContext): string {
  if (ctx.safePath !== undefined) return ctx.safePath;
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

/** True when `file` is a program this platform can start directly. */
export function isLaunchableFile(file: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') {
    if (!WINDOWS_LAUNCHABLE.includes(win32.extname(file).toUpperCase())) return false;
    try {
      return statSync(file).isFile();
    } catch (error) {
      // App execution aliases (WindowsApps\pwsh.exe) refuse stat but start normally.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EACCES' && code !== 'EPERM') return false;
      try {
        lstatSync(file);
        return true;
      } catch {
        return false;
      }
    }
  }
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function knownLocations(name: string, ctx: SearchContext): string[] {
  const home = homeOf(ctx);
  const grokHome = envValue(ctx.env, 'GROK_HOME', ctx.platform);
  const includeSystem = ctx.systemLocations !== false;
  if (ctx.platform === 'win32') {
    const local = envValue(ctx.env, 'LOCALAPPDATA', ctx.platform);
    const appData = envValue(ctx.env, 'APPDATA', ctx.platform);
    const roomTool = ['codex', 'claude', 'pi', 'opencode'].includes(name);
    const programFiles = [envValue(ctx.env, 'ProgramFiles', ctx.platform) || 'C:\\Program Files',
      envValue(ctx.env, 'ProgramFiles(x86)', ctx.platform) || 'C:\\Program Files (x86)'];
    return [
      ...(includeSystem ? programFiles.flatMap(dir => [
        win32.join(dir, name, name + '.exe'),
        ...(roomTool ? [win32.join(dir, name, 'bin', name + '.exe')] : []),
        // npm's Windows shims require a Node interpreter even with a minimal GUI PATH.
        ...(name === 'node' ? [win32.join(dir, 'nodejs', 'node.exe')] : []),
      ]) : []),
      ...(roomTool && home ? [win32.join(home, '.local', 'bin', name + '.exe')] : []),
      ...(roomTool && local ? [win32.join(local, 'Microsoft', 'WinGet', 'Links', name + '.exe')] : []),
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
    ...(name === 'opencode' && home ? [posix.join(home, '.opencode/bin/opencode')] : []),
    // The ChatGPT macOS distribution ships a launcher here. Never add its
    // private bin directory to PATH or look up other engines beside it.
    ...(name === 'codex' && ctx.platform === 'darwin' && includeSystem
      ? ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'] : []),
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
  for (const candidate of commandCandidates(name, ctx, aliases)) {
    if (isLaunchable(candidate.path, ctx.platform)) return candidate;
  }
  return null;
}

/** Ordered candidates, including broken files so discovery can distinguish a bad install from absence. */
export function* commandCandidates(name: string, ctx: SearchContext, aliases: readonly string[] = []): Generator<FoundCommand> {
  const commands = [name, ...aliases];
  if (commands.some(command => !COMMAND_NAME.test(command))) return;
  const path = pathFor(ctx.platform);
  const extensions = ctx.platform === 'win32' ? windowsExtensions(ctx) : [''];
  for (const dir of ctx.dirs ?? searchDirs(ctx)) {
    if (!path.isAbsolute(dir)) continue;
    const names = ctx.listing?.(dir);
    if (names === null) continue;
    // A legacy alias in an earlier PATH folder still wins over a later installation.
    for (const command of commands) {
      for (const ext of extensions) {
        const file = command + ext.toLowerCase();
        if (names && !names.has(ctx.platform === 'win32' ? file.toLowerCase() : file)) continue;
        const candidate = path.join(dir, file);
        yield { path: candidate, foundBy: 'path' };
      }
    }
  }
  for (const candidate of commands.flatMap(command => knownLocations(command, ctx))) {
    if (path.isAbsolute(candidate)) yield { path: candidate, foundBy: 'known-location' };
  }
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
