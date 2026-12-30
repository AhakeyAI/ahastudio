// One place that knows where each local program is and how to start it. Results are cached and
// shared by settings, launch menus and every process the app starts, so they always agree.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute } from 'node:path';
import {
  LOCAL_TOOL_IDS, LOCAL_TOOLS, isLocalToolId, toolIdForCommand,
  type LocalToolId, type LocalToolSpec, type RuntimeToolId,
} from './catalog.js';
import { launchPlanFor, type LaunchPlanDeps, type LaunchPlanResult, type LaunchProblem } from './launch-plan.js';
import {
  augmentedPathFor, dirListing, findCommand, isLaunchableFile, launchableFileStamp, searchDirs,
  type DirListing, type FoundBy, type FoundCommand, type SearchContext,
} from './resolver.js';

export type ToolSource = 'auto' | 'chosen';
export type ToolProblem = 'not-found' | 'chosen-missing' | LaunchProblem;

export interface LocalToolLaunch {
  file: string;
  args: string[];
  env?: Record<string, string>;
  pathPrepend?: string[];
}

export interface LocalToolStatus {
  id: LocalToolId;
  kind: LocalToolSpec['kind'];
  label: string;
  command: string;
  /** The program the terminal runs; null when nothing usable was found. */
  path: string | null;
  source: ToolSource;
  chosenPath: string | null;
  foundBy: FoundBy | 'chosen' | null;
  /** How the app starts it without a shell; null when it cannot be started that way. */
  launch: LocalToolLaunch | null;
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
  /** Test seam: overrides `findCommand` for directory-scan assertions. */
  find?: typeof findCommand;
}

interface CacheEntry {
  found: FoundCommand | null;
  fingerprint: string;
  checkedAt: number;
}

interface FreshStatusEntry {
  status: LocalToolStatus;
  fingerprint: string;
  chosenPath: string | null;
  pathStamp: string;
  verifiedAt: number;
}

interface Snapshot {
  ctx: SearchContext;
  fingerprint: string;
}

const FINGERPRINT_KEYS = ['PATH', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'USERPROFILE', 'GROK_HOME', 'NPM_CONFIG_PREFIX'];

/** A missing program is looked for again after this long; a found one is checked on every read. */
const MISSING_RECHECK_MS = 30_000;
/** Short window during which a verified healthy status is reused after one lightweight stat check. */
const FRESH_STATUS_TTL_MS = 1_500;
const CONFIG_VERSION = 1;

function cloneLaunch(launch: LocalToolLaunch | null): LocalToolLaunch | null {
  if (!launch) return null;
  return {
    file: launch.file,
    args: [...launch.args],
    ...(launch.env ? { env: { ...launch.env } } : {}),
    ...(launch.pathPrepend ? { pathPrepend: [...launch.pathPrepend] } : {}),
  };
}

function cloneStatus(status: LocalToolStatus): LocalToolStatus {
  return { ...status, launch: cloneLaunch(status.launch) };
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function problemText(spec: LocalToolSpec, problem: ToolProblem, chosen: string | null, path: string | null): string {
  switch (problem) {
    case 'not-found':
      return `没有找到 ${spec.label}。安装后点「重新检测」，或点「选择程序」指定它的位置。`;
    case 'chosen-missing':
      return `你选择的程序已不存在或不能启动：${chosen ?? ''}。请重新选择，或恢复自动查找。`;
    case 'node-missing':
      return `${spec.label} 需要 Node.js 才能在桌面会话中启动，但没有找到 Node.js。`;
    case 'launcher-unsupported':
      return `无法从 ${path ? basename(path) : spec.command} 读出 ${spec.label} 的启动方式，桌面会话不能启动它；终端仍可使用。`;
  }
}

export class LocalToolsService {
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly systemLocations: boolean;
  private readonly findCmd: typeof findCommand;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly freshStatus = new Map<LocalToolId, FreshStatusEntry>();
  private chosen = new Map<LocalToolId, string>();
  private readonly listeners = new Set<(tools: LocalToolStatus[]) => void>();
  private readonly inflight = new Map<string, Promise<LocalToolStatus[]>>();
  private configFile: string | null = null;
  private writes: Promise<void> = Promise.resolve();
  private npmPrefix: string | null = null;
  private npmProbe: 'idle' | 'running' | 'done';
  private lastEmitted: string | null = null;
  /** Shared environment for one list / refresh step, so each lookup in it sees the same PATH. */
  private snapshot: Snapshot | null = null;
  private readonly plans = new Map<string, { statKey: string; nodePath: string | null; result: LaunchPlanResult }>();

  constructor(options: LocalToolsServiceOptions = {}) {
    this.env = options.env ?? (() => process.env);
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? Date.now;
    this.systemLocations = options.systemLocations ?? true;
    this.findCmd = options.find ?? findCommand;
    this.npmProbe = options.probeNpmPrefix === false || this.platform === 'win32' ? 'done' : 'idle';
  }

  /** Loads the person's chosen paths from `configFile` (a per-run file, never part of the Profile). */
  configure(options: { configFile: string | null }): void {
    this.configFile = options.configFile;
    this.chosen.clear();
    this.freshStatus.clear();
    this.plans.clear();
    if (!this.configFile) return;
    let raw: string;
    try {
      raw = readFileSync(this.configFile, 'utf8');
    } catch {
      return;
    }
    try {
      const value = JSON.parse(raw) as { version?: unknown; chosen?: unknown };
      if (value?.version !== CONFIG_VERSION || !value.chosen || typeof value.chosen !== 'object') return;
      for (const [id, path] of Object.entries(value.chosen as Record<string, unknown>)) {
        if (isLocalToolId(id) && typeof path === 'string' && isAbsolute(path)) this.chosen.set(id, path);
      }
    } catch (error) {
      console.warn('[local-tools] ignoring unreadable chosen paths:', error);
    }
  }

  private context(): SearchContext {
    if (this.npmProbe === 'idle') this.startNpmProbe();
    return { env: this.env(), platform: this.platform, npmPrefix: this.npmPrefix, systemLocations: this.systemLocations };
  }

  private fingerprint(ctx: SearchContext): string {
    // One pass: enumerating process.env is slow on Windows.
    const values = FINGERPRINT_KEYS.map(() => null as string | null);
    for (const [key, value] of Object.entries(ctx.env)) {
      const index = FINGERPRINT_KEYS.indexOf(key.toUpperCase());
      if (index >= 0 && values[index] === null) values[index] = value ?? '';
    }
    return values.map((value) => value ?? '').concat(ctx.npmPrefix ?? '').join('\u0000');
  }

  private takeSnapshot(listings?: Map<string, DirListing>): Snapshot {
    const base = this.context();
    let dirs: readonly string[] | undefined;
    const ctx: SearchContext = {
      ...base,
      get dirs() {
        return (dirs ??= searchDirs(base));
      },
    };
    if (listings) {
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

  /** The launch plan for a shim or npm-wrapped native CLI, reused while its file and target still exist. */
  private launchPlan(path: string, getNodePath: () => string | null, spec: LocalToolSpec): LaunchPlanResult {
    const isShim = /\.(cmd|bat)$/iu.test(path);
    const deps: LaunchPlanDeps = {
      platform: this.platform,
      ...(spec.npmEntry ? { npmEntry: spec.npmEntry } : {}),
      ...(spec.npmNative ? { npmNative: spec.npmNative } : {}),
    };
    if (!isShim && !spec.npmNative) return launchPlanFor(path, null, deps);
    let statKey: string | null = null;
    try {
      const stat = statSync(path);
      statKey = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      statKey = null;
    }
    const hit = statKey ? this.plans.get(path) : undefined;
    if (hit && hit.statKey === statKey && hit.result.ok) {
      const plan = hit.result.plan;
      const nodeOk = plan.kind === 'native' || hit.nodePath === getNodePath();
      const targetExists = existsSync(plan.kind === 'node-script' ? plan.entry : plan.file);
      const prependOk = !plan.pathPrepend?.length || plan.pathPrepend.every((dir) => existsSync(dir));
      if (nodeOk && targetExists && prependOk) return hit.result;
    }
    let resolvedNode: string | null = null;
    const result = launchPlanFor(path, null, {
      ...deps,
      resolveNode: () => {
        resolvedNode = getNodePath();
        return resolvedNode;
      },
    });
    if (statKey && result.ok) this.plans.set(path, { statKey, nodePath: resolvedNode, result });
    else this.plans.delete(path);
    return result;
  }

  private startNpmProbe(): void {
    this.npmProbe = 'running';
    const env = { ...this.env() };
    env.PATH = augmentedPathFor({ env, platform: this.platform, npmPrefix: null, systemLocations: this.systemLocations });
    execFile('npm', ['config', 'get', 'prefix'], { encoding: 'utf8', timeout: 5_000, env, windowsHide: true }, (error, stdout) => {
      this.npmProbe = 'done';
      const prefix = error ? '' : String(stdout).trim();
      if (!prefix || !existsSync(prefix)) return;
      this.npmPrefix = prefix;
      void this.refresh();
    });
  }

  /** Where `command` is found automatically; `fresh` skips a cached "not found". */
  private find(command: string, fresh = false, aliases?: readonly string[]): FoundCommand | null {
    const ctx = this.snapshot?.ctx ?? this.context();
    const fingerprint = this.snapshot?.fingerprint ?? this.fingerprint(ctx);
    const cached = this.cache.get(command);
    if (cached && cached.fingerprint === fingerprint) {
      if (cached.found) {
        if (isLaunchableFile(cached.found.path, this.platform)) return cached.found;
      } else if (!fresh && this.now() - cached.checkedAt < MISSING_RECHECK_MS) {
        return null;
      }
    }
    const found = this.findCmd(command, ctx, isLaunchableFile, aliases);
    this.cache.set(command, { found, fingerprint, checkedAt: this.now() });
    return found;
  }

  /**
   * Reuses a recently verified healthy status (within `FRESH_STATUS_TTL_MS`) after confirming the
   * env fingerprint, chosen path, target file stat stamp, and launch target are all unchanged.
   * Failed/missing statuses are never reused here so newly installed tools are noticed immediately.
   */
  private cachedFreshStatus(id: LocalToolId, fingerprint: string): LocalToolStatus | null {
    const entry = this.freshStatus.get(id);
    if (!entry) return null;
    const chosenPath = this.chosen.get(id) ?? null;
    const age = this.now() - entry.verifiedAt;
    if (
      entry.status.problem !== null
      || !entry.status.path
      || entry.fingerprint !== fingerprint
      || entry.chosenPath !== chosenPath
      || age < 0
      || age >= FRESH_STATUS_TTL_MS
    ) {
      this.freshStatus.delete(id);
      return null;
    }
    const stamp = launchableFileStamp(entry.status.path, this.platform);
    if (stamp === null || stamp !== entry.pathStamp) {
      this.freshStatus.delete(id);
      return null;
    }
    const launch = entry.status.launch;
    if (launch) {
      if (launch.file !== entry.status.path && !existsSync(launch.file)) {
        this.freshStatus.delete(id);
        return null;
      }
      if (launch.args.length > 0 && isAbsolute(launch.args[0]!) && !existsSync(launch.args[0]!)) {
        this.freshStatus.delete(id);
        return null;
      }
      if (launch.pathPrepend?.some((dir) => !existsSync(dir))) {
        this.freshStatus.delete(id);
        return null;
      }
    }
    return cloneStatus(entry.status);
  }

  get(id: LocalToolId, options: { fresh?: boolean } = {}): LocalToolStatus {
    if (!this.snapshot) {
      const fingerprint = this.fingerprint(this.context());
      const cached = this.cachedFreshStatus(id, fingerprint);
      if (cached) return cached;
    }
    return this.batch(() => this.status(id, options));
  }

  private status(id: LocalToolId, options: { fresh?: boolean }): LocalToolStatus {
    const spec = LOCAL_TOOLS[id];
    const chosenPath = this.chosen.get(id) ?? null;
    let path: string | null = null;
    let pathStamp: string | null = null;
    let foundBy: LocalToolStatus['foundBy'] = null;
    let problem: ToolProblem | null = null;
    let checkedAt = this.now();
    if (chosenPath) {
      // A chosen program wins and is never replaced by a same-named one found on PATH.
      const stamp = launchableFileStamp(chosenPath, this.platform);
      if (stamp !== null) {
        path = chosenPath;
        pathStamp = stamp;
        foundBy = 'chosen';
      } else {
        problem = 'chosen-missing';
      }
    } else {
      const found = this.find(spec.command, options.fresh, spec.aliases);
      checkedAt = this.cache.get(spec.command)?.checkedAt ?? checkedAt;
      if (found) {
        path = found.path;
        pathStamp = launchableFileStamp(found.path, this.platform);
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
        const result = this.launchPlan(path, () => this.status('node', options).path, spec);
        if (result.ok) {
          launch = {
            file: result.plan.file,
            args: [...result.plan.args],
            ...(result.plan.env ? { env: { ...result.plan.env } } : {}),
            ...(result.plan.pathPrepend ? { pathPrepend: [...result.plan.pathPrepend] } : {}),
          };
        } else {
          problem = result.problem;
        }
      }
    }
    const executable = path && spec.aliases ? basename(path).replace(/\.(?:cmd|bat|exe|com)$/i, '').toLowerCase() : null;
    const status: LocalToolStatus = {
      id, kind: spec.kind, label: spec.label,
      command: executable && spec.aliases?.includes(executable) ? executable : spec.command,
      path, source: chosenPath ? 'chosen' : 'auto', chosenPath, foundBy, launch,
      problem, problemText: problem ? problemText(spec, problem, chosenPath, path) : null, checkedAt,
    };
    const fingerprint = this.snapshot?.fingerprint ?? this.fingerprint(this.context());
    if (status.problem === null && status.path !== null && pathStamp !== null) {
      this.freshStatus.set(id, {
        status: cloneStatus(status),
        fingerprint,
        chosenPath,
        pathStamp,
        verifiedAt: this.now(),
      });
    } else {
      this.freshStatus.delete(id);
    }
    return status;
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
  launchCommand(command: string): LocalToolLaunch {
    const id = toolIdForCommand(command);
    if (id) {
      const status = this.get(id, { fresh: true });
      if (status.launch) return cloneLaunch(status.launch)!;
      if (status.problem === 'not-found') throw new Error(`没有找到 ${command} 命令，请先安装并登录对应 CLI`);
      throw new Error(status.problemText ?? `无法启动 ${command}`);
    }
    const found = this.find(command, true);
    if (!found) throw new Error(`没有找到 ${command} 命令，请先安装并登录对应 CLI`);
    const result = launchPlanFor(found.path, null, {
      platform: this.platform,
      resolveNode: () => this.nodePath(),
    });
    if (!result.ok) throw new Error(result.problem === 'node-missing' ? `${command} 需要 Node.js 才能启动，但没有找到 Node.js` : `无法解析 ${command} 的启动脚本`);
    return {
      file: result.plan.file,
      args: [...result.plan.args],
      ...(result.plan.env ? { env: { ...result.plan.env } } : {}),
      ...(result.plan.pathPrepend ? { pathPrepend: [...result.plan.pathPrepend] } : {}),
    };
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

  /** PATH for child processes: inherited entries plus standard install folders. */
  augmentedPath(): string {
    return augmentedPathFor(this.context());
  }

  /** Looks everything up again off the cached results; concurrent identical requests share one run. */
  refresh(ids?: readonly LocalToolId[]): Promise<LocalToolStatus[]> {
    const targets = ids && ids.length ? [...new Set(ids)] : [...LOCAL_TOOL_IDS];
    const key = [...targets].sort().join(',');
    const running = this.inflight.get(key);
    if (running) return running;
    const job = (async () => {
      this.freshStatus.clear();
      this.plans.clear();
      const listings = new Map<string, DirListing>();
      for (const id of targets) {
        // Each lookup is synchronous and written at once, so whatever it stores is the newest answer;
        // yielding between tools keeps the main thread responsive during a full rescan.
        await yieldToEventLoop();
        const command = LOCAL_TOOLS[id].command;
        this.batch(() => {
          const { ctx, fingerprint } = this.snapshot!;
          this.cache.set(command, { found: this.findCmd(command, ctx, isLaunchableFile, LOCAL_TOOLS[id].aliases), fingerprint, checkedAt: this.now() });
        }, listings);
      }
      this.freshStatus.clear();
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
      this.freshStatus.clear();
      this.plans.clear();
      this.emitIfChanged();
      return this.get(id);
    });
    this.writes = update.then(() => {}, () => {});
    return update;
  }

  onChange(listener: (tools: LocalToolStatus[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitIfChanged(): void {
    const tools = this.list();
    const key = JSON.stringify(tools.map(({ id, path, source, problem, launch }) => [id, path, source, problem, launch]));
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
    const body = `${JSON.stringify({ version: CONFIG_VERSION, chosen: Object.fromEntries(choices) }, null, 2)}\n`;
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
