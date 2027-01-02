// Version and sign-in checks for the local tools, run in the background off the program B1 resolved.
// Results live in memory only: at most two checks run at once, identical requests share one run,
// a newer request or a changed program discards an older answer, and a changed program clears its
// cached answers.
import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { LOCAL_TOOL_IDS, LOCAL_TOOLS, isLocalCliId, type LocalCliId, type LocalToolId } from './catalog.js';
import { CLI_ADAPTERS, parseVersion, VERSION_TIMEOUT_MS, type AuthFinding, type CheckIssue } from './cli-adapters.js';
import { safeCliEnvOverlay } from './cli-env.js';
import { cleanToolEnv } from './clean-env.js';
import { hasOpenCodeDatabase } from './opencode-source.js';
import { catalogStamp } from './catalog-stamp.js';
import { runProbe, type ProbeCommand, type ProbeOptions, type ProbeResult } from './probe.js';
import type { LocalToolStatus } from './service.js';

export type CheckKind = 'version' | 'auth';
export type CheckPhase = 'idle' | 'checking' | 'done';

export interface VersionCheck {
  phase: CheckPhase;
  version: string | null;
  issue: CheckIssue | null;
  detail: string | null;
  checkedAt: number | null;
  durationMs: number | null;
  /** The fixed command that was run, for the diagnostics view (no output). */
  command: string;
}

export interface AuthCheck {
  phase: CheckPhase;
  /** False when the CLI has no non-interactive status command. */
  supported: boolean;
  /** Checked when the page opens; otherwise only on request. */
  auto: boolean;
  note: string | null;
  unsupportedReason: string | null;
  finding: AuthFinding | null;
  checkedAt: number | null;
  durationMs: number | null;
  command: string | null;
}

export interface ToolChecks {
  id: LocalToolId;
  programId?: string;
  version: VersionCheck;
  /** null for runtimes (Node.js, Git). */
  auth: AuthCheck | null;
}

export interface ChecksToolsSource {
  get(id: LocalToolId): LocalToolStatus;
  augmentedPath(status?: LocalToolStatus): string;
  dshSettings?(): Record<string, string>;
  onChange(listener: (tools: LocalToolStatus[]) => void): () => void;
  onCliScan?(listener: () => void): () => void;
}

export interface ToolChecksOptions {
  tools: ChecksToolsSource;
  run?: (command: ProbeCommand, options: ProbeOptions) => Promise<ProbeResult>;
  env?: () => NodeJS.ProcessEnv;
  /** Same per-program defaults as direct dispatch. Only the opaque revision belongs in the scheduler. */
  codexAuth?: { revision(): string | undefined; env(): Record<string, string>; statusStamp?(): string | undefined };
  providerEnv?: (id: 'claude' | 'opencode') => Record<string, string> | undefined;
  home?: () => string;
  now?: () => number;
  concurrency?: number;
  /** A sign-in answer older than this is checked again when the page asks. */
  authTtlMs?: number;
}

interface Slot {
  phase: CheckPhase;
  generation: number;
  controller: AbortController | null;
  queued: boolean;
}

interface Entry {
  key: string | null;
  version: VersionCheck;
  auth: AuthCheck | null;
  slots: Record<CheckKind, Slot>;
}

interface Job {
  id: LocalToolId;
  kind: CheckKind;
  generation: number;
}

const AUTH_TTL_MS = 5 * 60_000;
const RETRY_FACTOR = 2;
const slot = (): Slot => ({ phase: 'idle', generation: 0, controller: null, queued: false });

function commandText(id: LocalToolId, args: readonly string[]): string {
  return [LOCAL_TOOLS[id].command, ...args].join(' ');
}

function emptyAuth(id: LocalToolId): AuthCheck | null {
  if (!isLocalCliId(id)) return null;
  const adapter = CLI_ADAPTERS[id];
  return {
    phase: 'idle', supported: adapter.auth !== null, auto: adapter.auth?.auto ?? false,
    note: adapter.auth?.note ?? null, unsupportedReason: adapter.unsupportedReason,
    finding: null, checkedAt: null, durationMs: null,
    command: adapter.auth ? commandText(id, adapter.auth.args) : null,
  };
}

function versionArgs(id: LocalToolId): readonly string[] {
  return isLocalCliId(id) ? CLI_ADAPTERS[id].version.args : ['--version'];
}

function emptyVersion(id: LocalToolId): VersionCheck {
  return { phase: 'idle', version: null, issue: null, detail: null, checkedAt: null, durationMs: null, command: commandText(id, versionArgs(id)) };
}

/** What identifies the program a check ran against: the launch and the file's last change. */
export function programKey(status: LocalToolStatus): string | null {
  if (!status.path) return null;
  // An npm upgrade can replace the entry script without changing its shim.
  const launch = status.launch ? [status.launch.file, ...status.launch.args] : [];
  const files = new Set([status.path, ...launch.filter(isAbsolute), ...(status.nodeInterpreter ? [status.nodeInterpreter] : [])]);
  const stamps = [...files].map(file => {
    try {
      const stat = statSync(file);
      return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch {
      return 'unreadable';
    }
  });
  // The identifier also crosses IPC and keys room reuse. Never put the actual path in room history.
  return createHash('sha256').update([status.path, ...launch, ...(status.nodeInterpreter ? [status.nodeInterpreter] : []), ...stamps].join('\u0000')).digest('hex');
}

export class ToolChecksService {
  private readonly tools: ChecksToolsSource;
  private readonly run: NonNullable<ToolChecksOptions['run']>;
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly codexAuth?: ToolChecksOptions['codexAuth'];
  private codexRevision?: string;
  private codexStatusStamp?: string;
  private readonly providerEnv?: ToolChecksOptions['providerEnv'];
  private readonly providerRevisions = new Map<string,string>();
  private readonly home: () => string;
  private readonly now: () => number;
  private readonly concurrency: number;
  private readonly authTtlMs: number;
  private readonly entries = new Map<LocalToolId, Entry>();
  private readonly automaticAuth = new Set<LocalToolId>();
  private readonly queue: Job[] = [];
  private running = 0;
  private readonly listeners = new Set<(checks: ToolChecks[], revision: number) => void>();
  private emitScheduled = false;
  private disposed = false;
  private rev = 0;
  private readonly offTools: () => void;

  constructor(options: ToolChecksOptions) {
    this.tools = options.tools;
    this.run = options.run ?? runProbe;
    this.env = options.env ?? (() => process.env);
    this.codexAuth = options.codexAuth;
    this.providerEnv = options.providerEnv;
    this.codexRevision = this.codexAuth?.revision();
    this.home = options.home ?? homedir;
    this.now = options.now ?? Date.now;
    this.concurrency = Math.max(1, options.concurrency ?? 2);
    this.authTtlMs = options.authTtlMs ?? AUTH_TTL_MS;
    const offChanges = this.tools.onChange((tools) => this.onToolsChanged(tools));
    const offScan = this.tools.onCliScan?.(() => {
      const retry: LocalToolId[] = [];
      for (const [id, entry] of this.entries) {
        if (isLocalCliId(id) && entry.slots.version.phase === 'done' && !entry.version.version
            && this.tools.get(id).launch) retry.push(id);
      }
      if (retry.length) this.request(retry, ['version']);
    });
    this.offTools = () => { offChanges(); offScan?.(); };
  }

  private entry(id: LocalToolId): Entry {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = { key: null, version: emptyVersion(id), auth: emptyAuth(id), slots: { version: slot(), auth: slot() } };
      this.entries.set(id, entry);
    }
    return entry;
  }

  /** Drops every answer for `id` and stops its running checks. */
  invalidate(id: LocalToolId, key: string | null = null): void {
    const entry = this.entry(id);
    for (const kind of ['version', 'auth'] as const) {
      const s = entry.slots[kind];
      s.generation++;
      s.controller?.abort();
      s.controller = null;
      s.phase = 'idle';
      s.queued = false;
    }
    entry.key = key;
    entry.version = emptyVersion(id);
    entry.auth = emptyAuth(id);
    this.scheduleEmit();
  }

  /** Re-keys `id` against its current program; a different program loses its old answers. */
  private sync(id: LocalToolId, status: LocalToolStatus = this.tools.get(id)): Entry {
    const entry = this.entry(id);
    const key = programKey(status);
    if (entry.key !== key) this.invalidate(id, key);
    return entry;
  }

  private onToolsChanged(tools: readonly LocalToolStatus[]): void {
    for (const status of tools) {
      const entry = this.entries.get(status.id);
      if (!entry) continue;
      this.reconcileProgram(status, entry);
    }
  }

  /** Only automatic checks may follow a changed file. Never transfer a manual request. */
  private reconcileProgram(status: LocalToolStatus, entry: Entry): boolean {
    const key = programKey(status);
    if (key === entry.key) return false;
    const kinds = (['version', 'auth'] as const).filter(kind => entry.slots[kind].phase !== 'idle');
    this.invalidate(status.id, key);
    // A previous miss has no active slots. Follow new programs with local versions,
    // and only the automatic auth checks already requested by the guide or settings.
    if (status.programId && !kinds.includes('version')) kinds.push('version');
    if (this.automaticAuth.has(status.id) && !kinds.includes('auth')) kinds.push('auth');
    if (status.path && kinds.length) this.request([status.id], kinds);
    return true;
  }

  snapshot(ids: readonly LocalToolId[] = LOCAL_TOOL_IDS): ToolChecks[] {
    return ids.map((id) => {
      const entry = this.entry(id);
      return {
        id,
        ...(entry.key ? { programId: entry.key } : {}),
        version: { ...entry.version, phase: entry.slots.version.phase === 'checking' ? 'checking' : entry.version.phase },
        auth: entry.auth ? { ...entry.auth, phase: entry.slots.auth.phase === 'checking' ? 'checking' : entry.auth.phase } : null,
      };
    });
  }

  /** Never transfer a cached login or a queued/running probe across effective Codex environments.
   * Follow only a local check that the guide or settings already requested, as for program changes. */
  syncCodexEnvironment(): void {
    if (this.resetCodexEnvironment()) this.request(['codex'], ['auth']);
  }

  private providerOverlay(id: LocalToolId) {
    return id === 'claude' || id === 'opencode' ? safeCliEnvOverlay(this.providerEnv?.(id)) : {};
  }

  // Invalidate only authentication, leaving local version evidence intact.
  // Re-run only an automatic check previously requested for this source.
  syncProviderEnvironments() {
    if (this.disposed) return;
    for (const id of ['claude', 'opencode'] as const) {
      const stamp = catalogStamp(id, 'auth', this.tools.augmentedPath(), this.providerOverlay(id), this.env())!;
      const previous = this.providerRevisions.get(id);
      if (previous === stamp) continue;
      this.providerRevisions.set(id, stamp);
      if (!previous || !this.automaticAuth.has(id)) continue;
      const entry = this.entry(id);
      const pending = entry.slots.auth;
      pending.generation++;
      pending.controller?.abort();
      entry.slots.auth = { ...slot(), generation: pending.generation };
      entry.auth = emptyAuth(id);
      this.request([id], ['auth']);
    }
  }

  private resetCodexEnvironment(): boolean {
    const revision = this.codexAuth?.revision();
    if (revision === this.codexRevision || this.disposed) return false;
    this.codexRevision = revision;
    if (!this.automaticAuth.has('codex')) return false;
    const entry = this.entry('codex');
    const slot = entry.slots.auth;
    slot.generation++;
    slot.controller?.abort();
    slot.controller = null;
    slot.phase = 'idle';
    slot.queued = false;
    entry.auth = emptyAuth('codex');
    return true;
  }

  // Only for a local status TTL hit on a generic rescan. This is not room authority.
  sameCodexStatusSource() {
    const { auth, slots } = this.entry('codex');
    return slots.auth.phase === 'done' && auth?.finding?.state === 'signed-in' &&
      auth.finding.method === 'subscription' && !!this.codexStatusStamp &&
      this.codexStatusStamp === this.codexAuth?.statusStamp?.();
  }

  // Display-only metadata from an already verified lookup. Never grant a
  // login state, change its generation, or renew the TTL on this path.
  setCodexSummary(account: string | null, plan: string | null) {
    const entry = this.entry('codex');
    const auth = entry.auth, finding = auth?.finding;
    if (!auth || entry.slots.auth.phase !== 'done' || finding?.state !== 'signed-in' ||
        (finding.account === account && finding.plan === plan)) return;
    entry.auth = { ...auth, finding: { ...finding, account, plan } };
    this.scheduleEmit();
  }

  forgetLogin(id: LocalCliId) {
    const entry = this.entry(id);
    const pending = entry.slots.auth;
    pending.generation++;
    pending.controller?.abort();
    entry.slots.auth = { ...slot(), generation: pending.generation };
    entry.auth = emptyAuth(id);
    this.scheduleEmit();
  }

  // A login status tells us the method, never a stable account identifier.
  // Advance on every actual probe (including a same-millisecond retry), not
  // on reads, TTL hits, catalog refreshes or checks of unrelated programs.
  codexRoomAuth(programId?: string) {
    this.syncCodexEnvironment();
    const { key, slots, auth } = this.entry('codex');
    const { generation, phase } = slots.auth;
    const state = auth?.finding?.state;
    const checking = phase === 'checking';
    // Normal rooms need no additional probe on cold startup. Once a check
    // has been requested, never reuse the pre-check or indeterminate state.
    const problem = !this.automaticAuth.has('codex') ? undefined
      : checking ? 'Codex 正在核对登录状态，请稍后重试。'
      : key !== programId || phase !== 'done' || (state !== 'signed-in' && state !== 'other-auth')
        ? 'Codex 登录状态未确认或已失效，请在设置中复查后重试。' : undefined;
    return { generation, problem, authVersion: checking ? -1 : auth?.checkedAt ?? null };
  }

  /** Re-check an automatic local login before granting access to the read-only demo.
   * Never reuse a previous finding during a probe or after a program change. */
  async confirmAuth(id: LocalToolId): Promise<boolean> {
    const status = this.tools.get(id);
    if (this.disposed || !status.launch) return false;
    const expected = programKey(status);
    const revision = id === 'codex' ? this.codexAuth?.revision() : undefined;
    const [first] = this.request([id], ['auth'], { force: true });
    if (first.auth?.phase !== 'checking') return false;
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        off();
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 20_000);
      const off = this.onChange(() => {
        const entry = this.sync(id);
        if (entry.key !== expected || (id === 'codex' && this.codexAuth?.revision() !== revision)) return finish(false);
        if (entry.slots.auth.phase === 'checking') return;
        const state = entry.auth?.finding?.state;
        finish(entry.auth?.phase === 'done' && (state === 'signed-in' || state === 'other-auth'));
      });
    });
  }

  /**
   * Schedules checks. Without `force`, a fresh answer or a run already under way is kept; with it,
   * a running check is stopped and its answer discarded. `manual` allows sign-in checks that only
   * run when the person asks (network, slow).
   */
  request(ids: readonly LocalToolId[], kinds: readonly CheckKind[], options: { force?: boolean; manual?: boolean } = {}): ToolChecks[] {
    if (this.disposed) return this.snapshot(ids);
    if (ids.includes('codex') && kinds.includes('auth')) this.resetCodexEnvironment();
    if ((ids.includes('claude') || ids.includes('opencode')) && kinds.includes('auth')) this.syncProviderEnvironments();
    for (const id of ids) {
      const status = this.tools.get(id);
      const entry = this.sync(id, status);
      for (const kind of kinds) {
        if (kind === 'auth') {
          if (!entry.auth?.supported) continue;
          if (!entry.auth.auto && !options.manual) continue;
          if (entry.auth.auto) this.automaticAuth.add(id);
        }
        if (!status.path) continue;
        const s = entry.slots[kind];
        // Discovery has just run the same version command before publishing this
        // launch plan. Reuse it; authentication can never promote an invalid file.
        if (kind === 'version' && status.verifiedVersion) {
          entry.version = status.verifiedVersion;
          s.phase = 'done';
          continue;
        }
        if (!options.force) {
          if (s.phase === 'checking') continue;
          if (kind === 'version' && entry.version.phase === 'done'
            && (status.kind === 'runtime' || entry.version.version)) continue;
          if (kind === 'auth' && entry.auth?.phase === 'done' && entry.auth.checkedAt !== null
            && this.now() - entry.auth.checkedAt < this.authTtlMs) continue;
        }
        if (id === 'codex' && kind === 'auth') {
          // A fresh check must not publish the last login alongside a new version.
          entry.auth = emptyAuth(id);
          this.codexStatusStamp = undefined;
        }
        s.generation++;
        s.controller?.abort();
        s.controller = null;
        s.phase = 'checking';
        s.queued = true;
        // A forced request replaces a queued one for the same check.
        const stale = this.queue.findIndex((job) => job.id === id && job.kind === kind);
        if (stale >= 0) this.queue.splice(stale, 1);
        this.queue.push({ id, kind, generation: s.generation });
      }
    }
    this.scheduleEmit();
    this.pump();
    return this.snapshot(ids);
  }

  private pump(): void {
    while (!this.disposed && this.running < this.concurrency && this.queue.length) {
      // Once the guide requests a local login check, put it ahead of queued
      // background versions without raising the process limit or cancelling work.
      const auth = this.queue.findIndex(job => job.kind === 'auth' && this.automaticAuth.has(job.id));
      const [job] = this.queue.splice(Math.max(0, auth), 1);
      const s = this.entry(job.id).slots[job.kind];
      if (s.generation !== job.generation) continue;
      s.queued = false;
      this.running++;
      void this.execute(job).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private async execute(job: Job): Promise<void> {
    const entry = this.entry(job.id);
    const s = entry.slots[job.kind];
    const status = this.tools.get(job.id);
    const codexLogin = job.id === 'codex' && job.kind === 'auth';
    const statusStamp = codexLogin ? this.codexAuth?.statusStamp?.() : undefined;
    const current = () => {
      if (codexLogin) this.syncCodexEnvironment();
      else if (job.kind === 'auth' && (job.id === 'claude' || job.id === 'opencode')) this.syncProviderEnvironments();
      return s.generation === job.generation && !this.disposed;
    };
    if (!current()) return;
    if (this.reconcileProgram(status, entry)) return;
    const controller = new AbortController();
    s.controller = controller;
    const isCli = isLocalCliId(job.id);
    const adapter = isCli ? CLI_ADAPTERS[job.id as keyof typeof CLI_ADAPTERS] : null;
    const args = job.kind === 'version' ? versionArgs(job.id) : adapter?.auth?.args ?? [];
    const timeoutMs = job.kind === 'version' ? (adapter?.version.timeoutMs ?? VERSION_TIMEOUT_MS) : adapter?.auth?.timeoutMs ?? 5_000;
    // Runtimes start as themselves; CLIs through the shell-less plan B1 resolved.
    const base = status.kind === 'runtime' ? { file: status.path!, args: [] as string[] } : status.launch;
    let result: ProbeResult;
    if (!base) {
      result = {
        exitCode: null, stdout: '', stderr: '', timedOut: false, overflow: false, canceled: false,
        spawnError: status.problemText ?? '无法以无终端方式启动', durationMs: 0,
      };
    } else {
      const overlay = codexLogin ? safeCliEnvOverlay(this.codexAuth?.env()) : job.kind === 'auth' ? this.providerOverlay(job.id) : {};
      const env = { ...this.env(), ...overlay, ...(job.id === 'dsh' ? this.tools.dshSettings?.() : {}) };
      // Do not let a first auth list materialize a persistent store that would
      // turn an environment-only installation into an ambiguous file source.
      if (job.id === 'opencode' && job.kind === 'auth' && !hasOpenCodeDatabase(env)) env.OPENCODE_DB = ':memory:';
      const attempt = (ms: number) => this.run({ file: base.file, args: [...base.args, ...args] }, {
        timeoutMs: ms,
        env: cleanToolEnv(env, this.tools.augmentedPath(status), { NO_COLOR: '1', ...(adapter?.probeEnv ?? {}) }),
        cwd: this.home(),
        signal: controller.signal,
      });
      result = await attempt(timeoutMs);
      // A cold start (first run after boot, antivirus scan, app start-up load) can take several times
      // the usual time; one slower retry keeps that from reading as a broken CLI.
      if (result.timedOut && !controller.signal.aborted && current() && (job.kind !== 'auth' || adapter?.auth?.auto)) {
        if (this.reconcileProgram(this.tools.get(job.id), entry)) return;
        const first = result.durationMs;
        result = await attempt(timeoutMs * RETRY_FACTOR);
        result = { ...result, durationMs: first + result.durationMs };
      }
    }
    if (s.controller === controller) s.controller = null;
    if (!current() || this.reconcileProgram(this.tools.get(job.id), entry)) return;
    const checkedAt = this.now();
    if (job.kind === 'version') {
      const parsed = parseVersion(result);
      entry.version = { ...entry.version, command: [status.command, ...args].join(' '), phase: 'done', ...parsed, checkedAt, durationMs: result.durationMs };
    } else if (entry.auth && adapter?.auth) {
      if (codexLogin) {
        if (statusStamp !== this.codexAuth?.statusStamp?.()) {
          this.forgetLogin('codex');
          return;
        }
        this.codexStatusStamp = statusStamp;
      }
      entry.auth = { ...entry.auth, phase: 'done', finding: adapter.auth.parse(result), checkedAt, durationMs: result.durationMs };
    }
    s.phase = 'done';
    this.scheduleEmit();
  }

  onChange(listener: (checks: ToolChecks[], revision: number) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Grows with every change, so a reader can drop a snapshot older than one it already has. */
  revision(): number {
    return this.rev;
  }

  private scheduleEmit(): void {
    this.rev++;
    if (this.emitScheduled || this.disposed) return;
    this.emitScheduled = true;
    setImmediate(() => {
      this.emitScheduled = false;
      if (this.disposed) return;
      const checks = this.snapshot();
      const revision = this.rev;
      for (const listener of [...this.listeners]) {
        try {
          listener(checks, revision);
        } catch (error) {
          console.warn('[local-tools] checks listener failed:', error);
        }
      }
    });
  }

  /** True while any check is queued or running. */
  busy(): boolean {
    return this.running > 0 || this.queue.length > 0;
  }

  dispose(): void {
    this.disposed = true;
    this.offTools();
    this.queue.length = 0;
    for (const entry of this.entries.values()) {
      for (const s of Object.values(entry.slots)) s.controller?.abort();
    }
  }
}
