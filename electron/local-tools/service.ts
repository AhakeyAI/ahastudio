// One place that knows where each local program is and how to start it. Results are cached and
// shared by settings, launch menus and every process the app starts, so they always agree.
import { execFile } from 'node:child_process';
import { safeCliEnvOverlay } from './cli-env.js';
import { cleanToolEnv } from './clean-env.js';
import { hydrateShellPath } from './shell-path.js';
import { accessSync, constants, closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { runProbe } from './probe.js';
import { parseVersion } from './cli-adapters.js';
import { programKey, type VersionCheck } from './cli-checks.js';
import { discoverEngine, isRoomCli, projectFilter, ROOM_CLI_IDS, validMemory, type RoomCli } from './engine-discovery.js';
import {
  LOCAL_CLI_IDS, LOCAL_TOOL_IDS, LOCAL_TOOLS, isLocalToolId, toolIdForCommand,
  type LocalCliId, type LocalToolId, type LocalToolSpec, type RuntimeToolId,
} from './catalog.js';
import { launchPlanFor, type LaunchPlanResult, type LaunchProblem } from './launch-plan.js';
import {
  augmentedPathFor, commandCandidates, dirListing, findCommand, isLaunchableFile, searchDirs,
  type DirListing, type FoundBy, type FoundCommand, type SearchContext,
} from './resolver.js';

export type ToolSource = 'auto' | 'chosen';
export type ToolProblem = 'not-found' | 'chosen-missing' | 'program-invalid' | 'checking' | LaunchProblem;

export interface LocalToolStatus {
  id: LocalToolId;
  kind: LocalToolSpec['kind'];
  label: string;
  command: string;
  /** The program the terminal runs; null when nothing usable was found. */
  path: string | null;
  attemptedPath?: string;
  verifiedVersion?: VersionCheck;
  programId?: string;
  nodeInterpreter?: string;
  source: ToolSource;
  chosenPath: string | null;
  foundBy: FoundBy | 'chosen' | null;
  /** How the app starts it without a shell; null when it cannot be started that way. */
  launch: { file: string; args: string[] } | null;
  problem: ToolProblem | null;
  problemText: string | null;
  checkedAt: number;
}

export interface ToolUse {
  ok: boolean;
  reason: string | null;
}

export interface ToolUses {
  terminal: ToolUse;
  desktop: ToolUse;
  orchestration: ToolUse;
}

export interface LocalToolsServiceOptions {
  env?: () => NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
  /** Ask npm for its global prefix in the background (POSIX only; Windows reads %APPDATA%\npm). */
  probeNpmPrefix?: boolean;
  systemLocations?: boolean;
  shellPath?: typeof hydrateShellPath;
}

interface CacheEntry {
  found: FoundCommand | null;
  fingerprint: string;
  checkedAt: number;
}

interface Snapshot {
  ctx: SearchContext;
  fingerprint: string;
}

const FINGERPRINT_KEYS = ['PATH', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'USERPROFILE', 'GROK_HOME', 'NPM_CONFIG_PREFIX'];

/** A missing program is looked for again after this long; a found one is checked on every read. */
const MISSING_RECHECK_MS = 30_000;
const CONFIG_VERSION = 1;

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function problemText(spec: LocalToolSpec, problem: ToolProblem, chosen: string | null, path: string | null): string {
  switch (problem) {
    case 'not-found':
      return `没有找到 ${spec.label}。安装后点「重新检测」，或点「选择程序」指定它的位置。`;
    case 'chosen-missing':
      return `你选择的程序已不存在或不能启动：${chosen ?? ''}。请重新选择，或恢复自动查找。`;
    case 'program-invalid':
      return '程序异常，请重新选择或复检。';
    case 'checking':
      return '正在检测程序，请稍后重试。';
    case 'node-missing':
      return `${spec.label} 需要 Node.js 才能在桌面会话中启动，但没有找到 Node.js。`;
    case 'launcher-unsupported':
      return `无法从 ${path ? basename(path) : spec.command} 读出 ${spec.label} 的启动方式，桌面会话不能启动它；终端仍可使用。`;
  }
}

// Inspect the wrapper only. Native installations need no system Node.js.
function needsNode(path: string) {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const header = Buffer.alloc(512);
    const text = header.subarray(0, readSync(fd, header, 0, header.length, 0)).toString();
    return /^#![^\n]*\bnode\b/.test(text) || /^#![^\n]*sh\b/.test(text) && /\n\s*(?:exec\s+)?node\s/.test(text);
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export class LocalToolsService {
  private readonly env: () => NodeJS.ProcessEnv;
  private cliEnvProvider?: (id: LocalCliId) => Record<string, string>;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly systemLocations: boolean;
  private readonly cache = new Map<string, CacheEntry>();
  private chosen = new Map<LocalToolId, string>();
  private automatic = new Map<RoomCli, FoundCommand>();
  private readonly verified = new Map<RoomCli, LocalToolStatus>();
  private readonly verifying = new Map<RoomCli, { controller: AbortController; done: Promise<void> }>();
  private projectRoots?: () => string[];
  private filter?: { roots: readonly string[]; allowed: (file: string) => boolean };
  private readonly listeners = new Set<(tools: LocalToolStatus[]) => void>();
  private readonly scanListeners = new Set<() => void>();
  private readonly inflight = new Map<string, Promise<LocalToolStatus[]>>();
  private configFile: string | null = null;
  private writes: Promise<void> = Promise.resolve();
  private readonly shellPath?: typeof hydrateShellPath;
  private shellDirs: string[] = [];
  private hydrating = false;
  private hydrated = false;
  private tuiCheck?: { key: string; pending: boolean; issue?: string; version?: VersionCheck };
  private npmPrefix: string | null = null;
  private npmProbe: 'idle' | 'running' | 'done';
  private lastEmitted: string | null = null;
  private scanScheduled: 'full' | 'npm-prefix' | false = false;
  /** Shared environment for one list / refresh step, so each lookup in it sees the same PATH. */
  private snapshot: Snapshot | null = null;
  private readonly plans = new Map<string, { key: string; result: LaunchPlanResult }>();

  constructor(options: LocalToolsServiceOptions = {}) {
    this.shellPath = options.shellPath;
    this.env = options.env ?? (() => process.env);
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? Date.now;
    this.systemLocations = options.systemLocations ?? true;
    this.npmProbe = options.probeNpmPrefix === false || this.platform === 'win32' ? 'done' : 'idle';
  }

  setCliEnvProvider(provider: LocalToolsService['cliEnvProvider'] | null) {
    this.cliEnvProvider = provider ?? undefined;
  }

  cliEnvOverlay(id: LocalCliId) {
    return safeCliEnvOverlay(this.cliEnvProvider?.(id));
  }

  // Only these non-secret settings determine the launcher's profile and delegation.
  dshSettings() {
    const env = this.env();
    const overlay = this.cliEnvOverlay('dsh');
    const result: Record<string, string> = {};
    for (const key of ['DSH_HOME', 'DSH_TUI_NO_DELEGATE']) {
      const value = overlay[key] ?? env[key];
      if (value !== undefined) result[key] = value;
    }
    return result;
  }

  syncDshEnvironment() {
    if (this.tuiCheck) this.emitIfChanged();
  }

  /** Loads the person's chosen paths from `configFile` (a per-run file, never part of the Profile). */
  configure(options: { configFile: string | null }): void {
    this.configFile = options.configFile;
    this.chosen.clear();
    this.automatic.clear();
    this.verified.clear();
    this.tuiCheck = undefined;
    for (const job of this.verifying.values()) job.controller.abort();
    this.verifying.clear();
    this.projectRoots = undefined;
    this.filter = undefined;
    if (!this.configFile) return;
    let raw: string;
    try {
      raw = readFileSync(this.configFile, 'utf8');
    } catch {
      return;
    }
    try {
      const value = JSON.parse(raw) as { version?: unknown; chosen?: unknown; automatic?: unknown };
      if (value?.version !== CONFIG_VERSION || !value.chosen || typeof value.chosen !== 'object') return;
      for (const [id, path] of Object.entries(value.chosen as Record<string, unknown>)) {
        if (isLocalToolId(id) && typeof path === 'string' && isAbsolute(path)) this.chosen.set(id, path);
      }
      if (value.automatic && typeof value.automatic === 'object') {
        for (const [id, entry] of Object.entries(value.automatic)) {
          if (isRoomCli(id) && validMemory(id, entry, this.platform))
            this.automatic.set(id, { path: entry.path, foundBy: entry.foundBy });
        }
      }
    } catch (error) {
      console.warn('[local-tools] ignoring unreadable chosen paths:', error);
    }
  }

  /** Start after the Profile's project roots are known, before opening any room. */
  async startEngineDiscovery(projectRoots: () => string[]): Promise<void> {
    this.projectRoots = projectRoots;
    if (!this.hydrated && !this.hydrating && this.platform !== 'win32' && (this.systemLocations || this.shellPath)) {
      this.hydrating = true;
      void (this.shellPath ?? hydrateShellPath)(this.env(), this.platform, this.allowedProgram()).then(async dirs => {
        if (!dirs.length) return;
        this.shellDirs = dirs;
        await Promise.allSettled([...this.verifying.values()].map(job => job.done));
        await this.scanClis('npm-prefix');
      }).catch(() => {}).finally(() => {
        this.hydrated = true;
        this.hydrating = false;
        this.emitIfChanged();
      });
    }
    await this.scanClis();
  }

  /** Revisit misses and changed files without waiting for a slow engine to publish the others.
   * The checks service follows the resulting program identities, never a second PATH lookup. */
  async scanClis(reason: 'full' | 'npm-prefix' = 'full'): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const id of LOCAL_CLI_IDS) {
      if (!isRoomCli(id)) {
        this.cache.delete(LOCAL_TOOLS[id].command);
        continue;
      }
      if (this.verified.get(id)?.path && this.engineStatus(id).launch) continue;
      pending.push(this.verify(id).then(() => this.emitIfChanged()));
    }
    this.emitIfChanged();
    // Dependency repairs need not change any files we track. Notify checks once per
    // full scan, never on individual engine completions or the startup prefix update.
    if (reason === 'full') for (const listener of this.scanListeners) listener();
    await Promise.all(pending);
  }

  onCliScan(listener: () => void): () => void {
    this.scanListeners.add(listener);
    return () => this.scanListeners.delete(listener);
  }

  scheduleCliScan(reason: 'full' | 'npm-prefix' = 'full'): void {
    if (this.scanScheduled) {
      if (reason === 'full') this.scanScheduled = reason;
      return;
    }
    this.scanScheduled = reason;
    setImmediate(() => {
      const scan = this.scanScheduled;
      this.scanScheduled = false;
      if (scan) void this.scanClis(scan).catch(() => console.warn('[local-tools] 本机程序后台复查未完成。'));
    });
  }

  private allowedProgram() {
    const roots = this.projectRoots?.() ?? [];
    if (this.filter && this.filter.roots.length === roots.length && this.filter.roots.every((v, i) => roots[i] === v)) return this.filter.allowed;
    const env = this.env();
    const allowed = projectFilter(this.platform, roots, env.HOME || env.USERPROFILE || homedir());
    this.filter = { roots: [...roots], allowed };
    return allowed;
  }

  private verify(id: RoomCli, replace = false): Promise<void> {
    const pending = this.verifying.get(id);
    if (pending && !replace) return pending.done;
    pending?.controller.abort();
    const controller = new AbortController();
    const chosen = this.chosen.get(id) ?? null;
    const allowed = (file: string) => this.allowedProgram()(file);
    const node = this.get('node', { fresh: true }).path;
    const done = discoverEngine(id, {
      ctx: this.context(true), chosen, remembered: this.automatic.get(id), allowed, now: this.now,
      node: node && (this.chosen.has('node') || allowed(node)) ? node : null, signal: controller.signal,
    }).then(async status => {
      if (controller.signal.aborted || chosen !== (this.chosen.get(id) ?? null)) return;
      this.verified.set(id, status);
      if (chosen) return;
      const old = this.automatic.get(id);
      if (old?.path === status.path && old?.foundBy === status.foundBy) return;
      if (status.path && status.foundBy && status.foundBy !== 'chosen') {
        this.automatic.set(id, { path: status.path, foundBy: status.foundBy });
      } else if (!this.automatic.delete(id)) return;
      // A cache write must never roll back a concurrent explicit choice.
      this.writes = this.writes.then(() => this.persist(this.chosen)).catch(() => {
        console.warn('[local-tools] 无法保存自动查找结果。');
      });
      await this.writes;
    }).finally(() => {
      if (this.verifying.get(id)?.controller === controller) this.verifying.delete(id);
    });
    this.verifying.set(id, { controller, done });
    return done;
  }

  private engineStatus(id: RoomCli): LocalToolStatus {
    const status = this.verified.get(id);
    const chosen = this.chosen.get(id) ?? null;
    // A cached miss belongs to the last scan. Reads can arrive between scheduling
    // the next scan and starting its probes, or while a shared probe is running.
    const pending = this.scanScheduled || this.verifying.has(id) || (this.hydrating && !chosen);
    if (status && status.chosenPath === chosen) {
      if (!status.path && !pending) return status;
      if (status.path && status.programId === programKey(status) && isLaunchableFile(status.path, this.platform)
        && (chosen || [...new Set([status.path, status.launch!.file, ...status.launch!.args])].every(this.allowedProgram()))) return status;
    }
    // A new/moved file must pass its own check. Never launch a second PATH hit here.
    if (!pending) void this.verify(id).then(() => this.emitIfChanged());
    return { id, command: id, label: LOCAL_TOOLS[id].label, kind: 'cli', source: chosen ? 'chosen' : 'auto',
      path: null, chosenPath: chosen, launch: null, foundBy: null, checkedAt: this.now(),
      problem: 'checking', problemText: '正在检测程序，请稍后重试。' };
  }

  private context(forLaunch = false): SearchContext {
    if (this.npmProbe === 'idle' && (!this.configFile || this.projectRoots)) this.startNpmProbe();
    const ctx: SearchContext = { env: this.env(), platform: this.platform, npmPrefix: this.npmPrefix, systemLocations: this.systemLocations };
    if (!this.projectRoots) return ctx;
    // Direct lookup checks every actual hit against current roots and realpath below.
    // Resolve the entire execution PATH only at launch boundaries, not on every UI snapshot.
    if (!forLaunch) return { ...ctx, shellDirs: this.shellDirs };
    const allowed = this.allowedProgram();
    const delimiter = this.platform === 'win32' ? ';' : ':';
    const dirs = searchDirs({ ...ctx, shellDirs: this.shellDirs })
      .filter(dir => allowed(dir) && allowed(dir + (this.platform === 'win32' ? '\\.path' : '/.path')));
    return { ...ctx, dirs, shellDirs: this.shellDirs, safePath: dirs.join(delimiter) };
  }

  private fingerprint(ctx: SearchContext): string {
    // One pass: enumerating process.env is slow on Windows.
    const values = FINGERPRINT_KEYS.map(() => null as string | null);
    for (const [key, value] of Object.entries(ctx.env)) {
      const index = FINGERPRINT_KEYS.indexOf(key.toUpperCase());
      if (index >= 0 && values[index] === null) values[index] = value ?? '';
    }
    return values.map((value) => value ?? '').concat(ctx.npmPrefix ?? '', ...(ctx.shellDirs ?? [])).join('\u0000');
  }

  private takeSnapshot(listings?: Map<string, DirListing>): Snapshot {
    const base = this.context();
    const ctx: SearchContext = { ...base, dirs: base.dirs ?? searchDirs(base) };
    // With project roots available, check only literal candidate names. Never enumerate
    // a user's project just because its directory is present in PATH.
    if (listings && !this.projectRoots) {
      ctx.listing = (dir) => {
        if (!listings.has(dir)) listings.set(dir, dirListing(dir, this.platform));
        return listings.get(dir);
      };
    }
    return { ctx, fingerprint: this.fingerprint(base) };
  }

  /** Runs `fn` with one environment snapshot; with `listings`, each folder is read at most once. */
  private batch<T>(fn: () => T, listings?: Map<string, DirListing>): T {
    if (this.snapshot) return fn();
    this.snapshot = this.takeSnapshot(listings);
    try {
      return fn();
    } finally {
      this.snapshot = null;
    }
  }

  /** The launch plan for a shim, reused while the shim file and node are unchanged and its target still exists. */
  private launchPlan(path: string, nodePath: string | null, npmEntry: string | undefined): LaunchPlanResult {
    const deps = npmEntry ? { npmEntry } : {};
    if (!/\.(cmd|bat)$/iu.test(path)) return launchPlanFor(path, nodePath, deps);
    let key: string | null = null;
    try {
      const stat = statSync(path);
      key = `${stat.mtimeMs}:${stat.size}:${nodePath ?? ''}`;
    } catch {
      key = null;
    }
    const hit = key ? this.plans.get(path) : undefined;
    if (hit && hit.key === key && hit.result.ok) {
      const plan = hit.result.plan;
      if (existsSync(plan.kind === 'node-script' ? plan.entry : plan.file)) return hit.result;
    }
    const result = launchPlanFor(path, nodePath, deps);
    if (key && result.ok) this.plans.set(path, { key, result });
    else this.plans.delete(path);
    return result;
  }

  private startNpmProbe(): void {
    this.npmProbe = 'running';
    const env = { ...this.env() };
    const ctx = { env, platform: this.platform, npmPrefix: null, systemLocations: this.systemLocations };
    const allowed = this.allowedProgram();
    env.PATH = searchDirs(ctx).filter(dir => allowed(dir) && allowed(dir + '/npm')).join(':');
    const npm = findCommand('npm', ctx, file => allowed(file) && isLaunchableFile(file, this.platform));
    if (!npm) { this.npmProbe = 'done'; return; }
    execFile(npm.path, ['config', 'get', 'prefix'], { cwd: env.HOME || homedir(), encoding: 'utf8', timeout: 5_000, env: cleanToolEnv(env, env.PATH), windowsHide: true }, (error, stdout) => {
      this.npmProbe = 'done';
      const prefix = error ? '' : String(stdout).trim();
      if (!isAbsolute(prefix) || !existsSync(prefix)) return;
      this.npmPrefix = prefix;
      if (this.projectRoots) this.scheduleCliScan('npm-prefix');
      else void this.refresh();
    });
  }

  /** Where `command` is found automatically; `fresh` skips a cached "not found". */
  private find(command: string, fresh = false, aliases?: readonly string[]): FoundCommand | null {
    const ctx = this.snapshot?.ctx ?? this.context();
    const allowed = this.projectRoots ? this.allowedProgram() : undefined;
    const usable = (file: string) => isLaunchableFile(file, this.platform) && (!allowed || allowed(file));
    const fingerprint = this.snapshot?.fingerprint ?? this.fingerprint(ctx);
    const cached = this.cache.get(command);
    if (cached && cached.fingerprint === fingerprint) {
      if (cached.found) {
        if (usable(cached.found.path)) return cached.found;
      } else if (!fresh && this.now() - cached.checkedAt < MISSING_RECHECK_MS) {
        return null;
      }
    }
    const found = findCommand(command, ctx, usable, aliases);
    this.cache.set(command, { found, fingerprint, checkedAt: this.now() });
    return found;
  }

  get(id: LocalToolId, options: { fresh?: boolean } = {}): LocalToolStatus {
    return this.batch(() => this.status(id, options));
  }

  private status(id: LocalToolId, options: { fresh?: boolean }): LocalToolStatus {
    if (this.projectRoots && isRoomCli(id)) return this.engineStatus(id);
    const spec = LOCAL_TOOLS[id];
    const chosenPath = this.chosen.get(id) ?? null;
    let path: string | null = null;
    let foundBy: LocalToolStatus['foundBy'] = null;
    let problem: ToolProblem | null = null;
    let checkedAt = this.now();
    if (chosenPath) {
      // A chosen program wins and is never replaced by a same-named one found on PATH.
      if (isLaunchableFile(chosenPath, this.platform)) {
        path = chosenPath;
        foundBy = 'chosen';
      } else {
        problem = 'chosen-missing';
      }
    } else {
      const found = this.find(spec.command, options.fresh, spec.aliases);
      checkedAt = this.cache.get(spec.command)?.checkedAt ?? checkedAt;
      if (found) {
        path = found.path;
        foundBy = found.foundBy;
      } else {
        problem = 'not-found';
      }
    }
    let launch: LocalToolStatus['launch'] = null;
    if (path) {
      if (spec.kind === 'runtime') {
        launch = { file: path, args: [] };
      } else {
        const result = this.launchPlan(path, this.status('node', options).path, spec.npmEntry);
        if (result.ok && !chosenPath && this.projectRoots && result.plan.file !== path &&
            ![result.plan.file, ...result.plan.args].every(this.allowedProgram())) {
          path = null;
          foundBy = null;
          problem = 'not-found';
        } else if (result.ok) launch = { file: result.plan.file, args: result.plan.args };
        else problem = result.problem;
      }
    }
    const executable = path && spec.aliases ? basename(path).replace(/\.(?:cmd|bat|exe|com)$/i, '').toLowerCase() : null;
    const status: LocalToolStatus = {
      id, kind: spec.kind, label: spec.label,
      command: executable && spec.aliases?.includes(executable) ? executable : spec.command,
      path, source: chosenPath ? 'chosen' : 'auto', chosenPath, foundBy, launch,
      problem, problemText: problem ? problemText(spec, problem, chosenPath, path) : null, checkedAt,
    };
    if (path && spec.kind === 'cli') {
      let reason: string | undefined;
      if (id === 'qoder') {
        let target = path;
        try { target = realpathSync.native(path); } catch { /* checked by the launch plan */ }
        if ([path, target, ...(launch?.args ?? [])].some(p => /(?:^|[\\/])qoderclicn(?:[.-]|$)/i.test(p)))
          reason = 'qoderclicn 与 Qoder CLI 的命令不同，请选择 qoder 或 qodercli。';
      }
      if (id === 'dsh' || id === 'zcode') {
        const tui = id === 'dsh' && (executable === 'dsh-tui' || executable === 'dst');
        const node = this.status('node', options).path;
        const useNode = () => {
          if (!node || !/^node(?:\.exe)?$/i.test(basename(node)) || dirname(node).includes(this.platform === 'win32' ? ';' : ':'))
            reason = '此启动脚本需要可通过 node 命令运行的 Node.js，请选择 node 程序后复检。';
          else status.nodeInterpreter = node;
        };
        if (problem === 'node-missing' || needsNode(path) || (node && launch?.file === node)) useNode();
        if (tui && !reason) {
          // An env-node launcher already runs with the selected interpreter first.
          // A script host may itself require this prefix. Re-resolve after adding it.
          let host = this.tuiHost(status);
          if (host && !status.nodeInterpreter && needsNode(host.path)) {
            useNode();
            if (!reason) host = this.tuiHost(status);
          }
          if (!host) reason = '此终端界面需要 dsh 宿主，请安装兼容版本后复检。';
          else if (!reason && launch && this.projectRoots) {
            const check = this.checkTui(status, host);
            if (check.pending) return { ...status, launch: null, path: null, attemptedPath: path, problem: 'checking', problemText: '正在核对终端依赖…' };
            status.verifiedVersion = check.version;
            reason = check.issue;
          }
        }
      }
      if (reason) return { ...status, launch: null, path: null, attemptedPath: path, problem: 'program-invalid', problemText: reason };
    }
    if (this.projectRoots && spec.kind === 'cli' && launch) status.programId = programKey(status) ?? undefined;
    return status;
  }

  // dsh-TUI uses PATH lookup, not our extra known installation locations.
  private tuiDependency(name: 'dsh' | 'pnpm', env: NodeJS.ProcessEnv, dirs: string[]) {
    for (const { path, foundBy } of commandCandidates(name, { env, platform: this.platform, dirs })) {
      if (foundBy !== 'path') break;
      if (!isLaunchableFile(path, this.platform)) continue;
      // Don't validate a later program if a project-owned one would shadow it.
      if (!this.projectRoots || this.allowedProgram()(path)) return path;
      break;
    }
  }

  private tuiHost(status: LocalToolStatus) {
    const path = this.augmentedPath(status);
    const dirs = path.split(this.platform === 'win32' ? ';' : ':');
    const env = { ...this.env(), ...this.dshSettings() };
    const host = this.tuiDependency('dsh', env, dirs);
    if (host) return { path: host, searchPath: path, dirs, env };
  }

  // dsh-TUI answers --version before bootstrapping. Never run the launcher without that flag.
  private checkTui(status: LocalToolStatus, host: NonNullable<ReturnType<LocalToolsService['tuiHost']>>) {
    const { env, dirs, searchPath: path } = host;
    const home = env.HOME || env.USERPROFILE || homedir();
    const profile = join(env.DSH_HOME || join(home, '.dsh'), 'profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui', 'dsh-tui', 'package.json');
    let ready = false;
    // A relative DSH_HOME follows the eventual terminal cwd. Do not mistake
    // a profile under the application's own cwd for a bootstrapped one.
    if (isAbsolute(profile)) {
      try { accessSync(profile, constants.R_OK); ready = statSync(profile).isFile(); } catch { /* first run */ }
    }
    // A nondelegating 0.22.2 launcher also bootstraps when the profile has no version.
    const noDelegate = env.DSH_TUI_NO_DELEGATE === '1';
    if (ready && noDelegate) {
      try { ready = statSync(profile).size < 256 * 1024 && JSON.parse(readFileSync(profile, 'utf8')).version !== undefined; }
      catch { ready = false; }
    }
    const pnpm = ready ? undefined : this.tuiDependency('pnpm', env, dirs);
    const key = JSON.stringify([programKey(status), profile, ready, env.DSH_TUI_NO_DELEGATE, path,
      programKey({ ...status, path: host.path }),
      pnpm && programKey({ ...status, path: pnpm })]);
    if (this.tuiCheck?.key === key) return this.tuiCheck;
    const check: NonNullable<typeof this.tuiCheck> = { key, pending: true };
    this.tuiCheck = check;
    const probe = (launch: NonNullable<LocalToolStatus['launch']>) =>
      runProbe({ file: launch.file, args: [...launch.args, '--version'] }, { cwd: home, timeoutMs: 3500,
        env: cleanToolEnv(env, path, { NO_COLOR: '1', NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false' }) });
    void probe(status.launch!).then(async result => {
      const parsed = parseVersion(result);
      check.version = { ...parsed, phase: 'done', durationMs: result.durationMs, checkedAt: this.now(), command: status.command + ' --version' };
      if (!parsed.version) {
        check.issue = result.timedOut ? 'dsh-TUI 版本检测超时，请复检。' : '无法核对 dsh-TUI 的版本，请复检。';
        return;
      }
      if (ready || parsed.version !== '0.22.2') return;
      const plan = pnpm && this.launchPlan(pnpm, this.status('node', {}).path, undefined);
      if (plan && plan.ok && [plan.plan.file, ...plan.plan.args].every(this.allowedProgram())) {
        const version = parseVersion(await probe(plan.plan)).version;
        if (version && Number(version.split('.')[0]) >= 10) return;
      }
      check.issue = 'dsh-TUI 0.22.2 首次启动需要 pnpm 10 或更高版本，请自行安装后复检。';
    }).catch(() => { check.issue = '无法核对 dsh-TUI 的启动依赖，请复检。'; }).finally(() => {
      check.pending = false;
      if (this.tuiCheck === check) this.emitIfChanged();
    });
    return check;
  }

  list(): LocalToolStatus[] {
    return this.batch(() => LOCAL_TOOL_IDS.map((id) => this.status(id, {})), new Map());
  }

  /** The program a command runs: the catalog entry (chosen path included) or a plain PATH search. */
  resolveCommand(command: string, options: { fresh?: boolean } = {}): string | null {
    const id = toolIdForCommand(command);
    if (id) return this.get(id, options).path;
    return this.find(command, options.fresh)?.path ?? null;
  }

  /** The file and leading arguments that start `command` without a shell; throws a person-readable reason. */
  launchCommand(command: string): { file: string; args: string[] } {
    const id = toolIdForCommand(command);
    if (id) {
      const status = this.get(id, { fresh: true });
      if (status.launch) return { file: status.launch.file, args: [...status.launch.args] };
      if (status.problem === 'not-found') throw new Error(`没有找到 ${command} 命令，请先安装并登录对应 CLI`);
      throw new Error(status.problemText ?? `无法启动 ${command}`);
    }
    const found = this.find(command, true);
    if (!found) throw new Error(`没有找到 ${command} 命令，请先安装并登录对应 CLI`);
    const result = launchPlanFor(found.path, this.nodePath());
    if (!result.ok) throw new Error(result.problem === 'node-missing' ? `${command} 需要 Node.js 才能启动，但没有找到 Node.js` : `无法解析 ${command} 的启动脚本`);
    return { file: result.plan.file, args: [...result.plan.args] };
  }

  /** Required launches must never let the OS substitute another copy for a missing selection. */
  requireRuntimePath(id: RuntimeToolId): string {
    const status = this.get(id, { fresh: true });
    if (!status.path) throw new Error(status.problemText ?? `无法启动 ${status.label}`);
    return status.path;
  }

  nodePath(): string | null {
    return this.get('node').path;
  }

  gitPath(): string | null {
    return this.get('git').path;
  }

  /** A shell or other program outside the catalog, found on PATH. */
  findProgram(command: string): string | null {
    return this.find(command)?.path ?? null;
  }

  /** Cache identity follows the actual, deduplicated and filtered process PATH. */
  pathIdentity(): string {
    return this.augmentedPath();
  }

  /** PATH for child processes: inherited entries plus standard install folders. */
  augmentedPath(status?: LocalToolStatus): string {
    const path = augmentedPathFor(this.context(true));
    if (!status?.nodeInterpreter) return path;
    const separator = this.platform === 'win32' ? ';' : ':';
    return [...new Set([dirname(status.nodeInterpreter), ...path.split(separator)])].join(separator);
  }

  /** Looks everything up again off the cached results; concurrent identical requests share one run. */
  refresh(ids?: readonly LocalToolId[]): Promise<LocalToolStatus[]> {
    const targets = ids && ids.length ? [...new Set(ids)] : [...LOCAL_TOOL_IDS];
    const key = [...targets].sort().join(',');
    const running = this.inflight.get(key);
    if (running) return running;
    const job = (async () => {
      if (targets.includes('dsh')) this.tuiCheck = undefined;
      const listings = new Map<string, DirListing>();
      const engines = targets.filter(isRoomCli);
      if (this.projectRoots && engines.length) {
        const pending = engines.map(id => this.verify(id));
        this.emitIfChanged();
        await Promise.all(pending);
      }
      for (const id of targets) {
        if (this.projectRoots && isRoomCli(id)) continue;
        // Each lookup is synchronous and written at once, so whatever it stores is the newest answer;
        // yielding between tools keeps the main thread responsive during a full rescan.
        await yieldToEventLoop();
        const command = LOCAL_TOOLS[id].command;
        this.batch(() => {
          this.cache.delete(command);
          this.find(command, true, LOCAL_TOOLS[id].aliases);
        }, listings);
      }
      this.emitIfChanged();
      return this.list();
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  async choose(id: LocalToolId, file: string): Promise<LocalToolStatus> {
    if (!isAbsolute(file) || !isLaunchableFile(file, this.platform)) {
      throw new Error(this.platform === 'win32'
        ? '请选择可以直接运行的程序（.exe、.cmd、.bat 或 .com）。'
        : '请选择可以直接运行的程序文件（需要可执行权限）。');
    }
    return this.updateChoice(id, file);
  }

  reset(id: LocalToolId): Promise<LocalToolStatus> {
    return this.updateChoice(id, null);
  }

  /** Serialize the whole change so a failed write can neither become visible nor leak into the next one. */
  private updateChoice(id: LocalToolId, path: string | null): Promise<LocalToolStatus> {
    const update = this.writes.then(async () => {
      const next = new Map(this.chosen);
      if (path === null) next.delete(id);
      else next.set(id, path);
      await this.persist(next);
      this.chosen = next;
      if (path === null) this.cache.delete(LOCAL_TOOLS[id].command);
    });
    this.writes = update.then(() => {}, () => {});
    return update.then(async () => {
      if (this.projectRoots && isRoomCli(id)) await this.verify(id, true);
      if (this.projectRoots && id === 'node') await Promise.all(ROOM_CLI_IDS.map(cli => this.verify(cli, true)));
      this.emitIfChanged();
      return this.get(id);
    });
  }

  onChange(listener: (tools: LocalToolStatus[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitIfChanged(): void {
    const tools = this.list();
    const key = this.pathIdentity() + JSON.stringify(tools.map(tool => [tool.id, tool.path, tool.chosenPath, tool.attemptedPath,
      tool.source, tool.problem, tool.launch, tool.programId]));
    if (key === this.lastEmitted) return;
    this.lastEmitted = key;
    for (const listener of [...this.listeners]) {
      try {
        listener(tools);
      } catch (error) {
        console.warn('[local-tools] change listener failed:', error);
      }
    }
  }

  private async persist(choices: ReadonlyMap<LocalToolId, string>): Promise<void> {
    const file = this.configFile;
    if (!file) return;
    const automatic = this.automatic.size ? Object.fromEntries(this.automatic) : undefined;
    const body = `${JSON.stringify({ version: CONFIG_VERSION, chosen: Object.fromEntries(choices), automatic }, null, 2)}\n`;
    await mkdir(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(temp, body, 'utf8');
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }
}

/** What a CLI can be used for right now, each with the reason when it cannot. */
export function toolUses(
  status: LocalToolStatus,
  context: { hasDriver: boolean; canOrchestrate: boolean; node: LocalToolStatus; controlPlaneReady: boolean; mcpServerReady?: boolean },
): ToolUses {
  const found = status.path !== null;
  const terminal: ToolUse = found ? { ok: true, reason: null } : { ok: false, reason: status.problemText };
  let desktop: ToolUse;
  if (!context.hasDriver) desktop = { ok: false, reason: `${status.label} 暂不支持桌面会话，可以在终端中使用。` };
  else if (!found || !status.launch) desktop = { ok: false, reason: status.problemText };
  else desktop = { ok: true, reason: null };
  let orchestration: ToolUse;
  if (!context.canOrchestrate) orchestration = { ok: false, reason: `${status.label} 不能担任协调者。` };
  else if (!desktop.ok) orchestration = { ok: false, reason: desktop.reason };
  else if (context.mcpServerReady === false) orchestration = { ok: false, reason: '协作服务组件缺失，请重新安装 AhaStudio。' };
  else if (!context.node.path) orchestration = { ok: false, reason: '协作功能需要 Node.js，但没有找到 Node.js。' };
  else if (!context.controlPlaneReady) orchestration = { ok: false, reason: '协作服务没有启动，请重启 AhaStudio 后再试。' };
  else orchestration = { ok: true, reason: null };
  return { terminal, desktop, orchestration };
}

/** The app-wide instance; main configures its chosen-path file at start-up. */
export const localTools = new LocalToolsService();

/** Resolve on each MCP launch, including launches by an already running coordinator. */
export function requireMcpNode(): string {
  return localTools.requireRuntimePath('node');
}
