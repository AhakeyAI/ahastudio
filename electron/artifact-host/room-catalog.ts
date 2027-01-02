import { roomRecipientIssue } from '../agent-runtime/room-recipient.js';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { statSync } from 'node:fs';
import { LOCAL_TOOLS, type LocalCliId } from '../local-tools/catalog.js';
import { modelIdProblem } from '../agent-runtime/model-settings.js';
import { MODEL_TTL_MS, type CodexModelOption } from '../orchestration/codex-catalog.js';

type Source = LocalCliId;
type Entry = {
  models: CodexModelOption[]; at?: number; scopeKey?: string; problem?: string; partial?: boolean;
  /** One receipt per discovery reader, consumed by its follow-up IPC even on a very fast return. */
  freshFor?: Set<string>;
  pending?: { done: Promise<void>; finish: () => void; abort: () => void; owners: Set<string> };
};
type Result = { models: CodexModelOption[]; partial?: boolean };
export interface CatalogOrigin {
  programId: string;
  revision: number;
  command?: string;
  version?: string;
  inputStamp?: string;
  authVersion?: number | null;
  contextId?: string;
  authProblem?: string;
  restriction?: string;
  authUnknown?: boolean;
  authMethod?: string;
  storedProvider?: boolean;
  launch: { file: string; args: string[] };
  env: Record<string, string>;
}
const empty = (notice: string, available = true, programId?: string) => ({
  programId,
  authVersion: null as number | null,
  models: [] as CodexModelOption[], suggestions: [], efforts: [], notice, available,
});
type CatalogView = ReturnType<typeof empty> & { loginRequired?: boolean; scopeKey?: string; withdrawalKey?: string; pending?: boolean; fetchedAt?: number; stale?: boolean };
const login = '尚未登录，请在程序中自行登录后刷新。';
const denied = '当前项目或程序已变化，请重新打开并刷新。';

// The public "agy models" format has a slug column and a display name.
// A suffix is part of the wire ID, not evidence of a separate effort option.
export function geminiRows(output: string): CodexModelOption[] {
  const seen = new Set<string>();
  const models: CodexModelOption[] = [];
  for (const line of output.split(/\r?\n/)) {
    const row = /^\s*(gemini-[a-z0-9][a-z0-9._-]{0,119})(?:[ \t]+([^\x00-\x1f\x7f]{1,128}))?\s*$/i.exec(line);
    if (!row || seen.has(row[1])) continue;
    const id = row[1];
    seen.add(id);
    models.push({ id, model: id, displayName: row[2]?.trim() || id, description: '',
      efforts: [], defaultEffort: null, isDefault: false, images: false });
  }
  return models;
}

// Safe fallback until a verified version and launch plan have been bound.
export const catalogRestrictions = {
  antigravity: '尚未验证 agy 版本。', kimi: '尚未验证 Kimi 版本。',
  qoder: '尚未验证所选 Qoder CLI 版本。', grok: '尚未验证 Grok 版本。',
  dsh: '尚未验证 DeepSeek Harness 版本。', zcode: '尚未验证 ZCode 版本。',
  qwen: '尚未验证 Qwen Code 版本。', gemini: '独立 Gemini CLI 尚未验证无会话列模或可完整销毁的临时会话。',
};

export class CatalogProblem extends Error {}
export interface CatalogRequest { owner?: string; priority?: boolean; cancel?: boolean }

function usableRows(result: Result, provider: Source) {
  const models: CodexModelOption[] = [];
  const seen = new Set<string>();
  for (const row of result.models) {
    if (!row.model || (provider === 'claude' && row.model === 'default') || modelIdProblem(row.model) || seen.has(row.model) ||
        row.efforts.some(e => !/^[a-z][a-z0-9_-]{0,31}$/.test(e.value))) continue;
    seen.add(row.model);
    models.push(row);
  }
  return { models, partial: result.partial || models.length !== result.models.length };
}

function projectIdentity(cwd: string) {
  if (!cwd) return null; // Host-owned pre-project scope. Never used as a process cwd.
  const s = statSync(cwd, { bigint: true });
  if (!s.isDirectory()) throw Error(denied);
  return [cwd, String(s.dev), String(s.ino), String(s.birthtimeNs)];
}

// Empty cwd denotes the pre-project scope only inside the catalog. No
// subprocess inherits the desktop cwd or an unrelated project's contents.
export async function inCatalogDirectory<T>(_cwd: string, query: (directory: string) => Promise<T>) {
  // Project identity belongs only to the host cache. No project is ever a probe cwd.
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'aha-models-'));
  try { return await query(directory); }
  finally { await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }); }
}

type Query = (cwd: string, origin: CatalogOrigin, provider: Source, signal: AbortSignal) => Promise<Result>;
const valid = (entry: Entry, now: number) => entry.at !== undefined && !entry.problem && now - entry.at < MODEL_TTL_MS;
const hasLiveCatalog = (id: Source) => id === 'claude' || id === 'opencode';

export class RoomCatalog {
  private entries = new Map<string, Entry>();
  private agyEpoch = randomUUID();
  private active = 0;
  private readonly queued: { start: () => void; priority: boolean }[] = [];
  private readonly tasks = new Set<Promise<boolean>>();
  private readonly readers = new Map<string, AbortController>();
  private disposed = false;
  constructor(
    private readonly origin: (id: Source) => CatalogOrigin | undefined,
    private readonly codex: Query,
    private readonly now = Date.now,
    private readonly other?: Query,
    private readonly changed?: (withdrawnAgy?: string) => void,
    private readonly limit: 2 | 3 = 3,
  ) {}

  // Ownership is per mounted picker/source. Closing one viewer must not abort another viewer's flight.
  cancel(owner: string) {
    this.readers.get(owner)?.abort();
    this.readers.delete(owner);
    for (const entry of this.entries.values()) {
      entry.freshFor?.delete(owner);
      const pending = entry.pending;
      if (pending?.owners.delete(owner) && !pending.owners.size) pending.abort();
    }
  }

  invalidate(provider: Source) {
    if (provider === 'antigravity') this.agyEpoch = randomUUID();
    for (const [key, entry] of this.entries) {
      if (JSON.parse(key)[0] !== provider) continue;
      entry.pending?.abort();
      this.entries.delete(key);
    }
  }

  async dispose() {
    this.disposed = true;
    for (const entry of this.entries.values()) entry.pending?.abort();
    for (const reader of this.readers.values()) reader.abort();
    this.readers.clear();
    await Promise.allSettled([...this.tasks]);
  }

  private acquire(signal: AbortSignal, priority: boolean) {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    return new Promise<boolean>(resolve => {
      const job = { priority, start: () => {
        signal.removeEventListener('abort', cancel);
        this.active++;
        resolve(true);
      } };
      const cancel = () => {
        const index = this.queued.indexOf(job);
        if (index >= 0) this.queued.splice(index, 1);
        resolve(false);
      };
      signal.addEventListener('abort', cancel, { once: true });
      const index = priority ? this.queued.findIndex(q => !q.priority) : -1;
      this.queued.splice(index < 0 ? this.queued.length : index, 0, job);
    });
  }

  private key(provider: Source, cwd: string, origin: CatalogOrigin) {
    return JSON.stringify([provider, projectIdentity(cwd), origin.programId, origin.revision, origin.contextId, origin.authVersion, origin.inputStamp, origin.version]);
  }

  // Opaque outside the main process. A live driver's metadata is reusable only
  // when both its launch environment and the identity of the directory match.
  identity(provider: Source, cwd: string) {
    const origin = this.origin(provider);
    if (!origin || origin.authProblem || origin.restriction || origin.authVersion === -1) return;
    try { return this.key(provider, cwd, origin); } catch { return; }
  }

  // Only explicit sign-out is sticky. Timeouts and other probe failures remain retryable.
  agySignedOut(cwd: string) {
    const key = this.identity('antigravity', cwd);
    return !!key && this.entries.get(key)?.problem === login;
  }

  evidence(cwd: string, provider: Source) {
    const key = this.identity(provider, cwd);
    const entry = key && this.entries.get(key);
    return entry && !entry.pending && valid(entry, this.now()) ? entry : undefined;
  }

  validationModels(cwd: string, provider: Source = 'codex') {
    return this.evidence(cwd, provider)?.models ?? [];
  }

  // Model evidence only. A matching row never attests the recipient.
  selectionIssue(cwd: string, provider: Source, model: string | null, effort: string | null) {
    if (!model && !effort) return;
    const result = this.evidence(cwd, provider);
    const review = '请打开模型选择器核对后重新发送，或改选引擎默认。';
    if (!result) return LOCAL_TOOLS[provider].label + ' 的模型或档位尚未在当前项目核准。' + review;
    const row = result.models.find(m => model ? m.model === model : m.isDefault);
    if (!row) return '当前目录无法确认所选模型。' + review;
    if (effort && !row.efforts.some(e => e.value === effort)) return '当前模型无法确认所选思考档位。' + review;
  }

  dispatchIssue(cwd: string, provider: Source, model: string | null, effort: string | null) {
    return roomRecipientIssue(provider) ?? this.selectionIssue(cwd, provider, model, effort);
  }

  // A validated room handshake can contribute scoped capabilities without
  // sending a probe, even after its short-lived driver has been retired.
  observe(provider: Source, cwd: string, key: string, rows: CodexModelOption[]) {
    if (!(hasLiveCatalog(provider) || provider === 'pi') || !cwd || key !== this.identity(provider, cwd)) return;
    if (this.entries.get(key)?.pending) return;
    const result = usableRows({ models: rows }, provider);
    if (!result.models.length) return;
    this.remember(key, { ...result, scopeKey: randomUUID(), at: this.now() });
    this.changed?.();
  }

  private remember(key: string, entry: Entry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > 64) {
      const oldest = this.entries.keys().next().value!;
      this.entries.get(oldest)?.pending?.abort();
      this.entries.delete(oldest);
    }
    if (this.changed && !entry.pending) this.expire(key, entry);
  }

  private expire(key: string, entry: Entry) {
    if (this.changed) setTimeout(() => {
      if (this.entries.get(key) === entry) this.changed?.();
    }, MODEL_TTL_MS + 5).unref();
  }

  async read(provider: Source, resolve: () => Promise<string>, refresh = false, waitForRefresh = false, discover = false, request: CatalogRequest = {}, completed?: Entry): Promise<CatalogView> {
    const name = LOCAL_TOOLS[provider].label;
    const { owner } = request;
    if (owner && request.cancel) { this.cancel(owner); return empty(denied, false); }
    const reader = owner ? new AbortController() : undefined;
    if (reader && owner) this.readers.set(owner, reader);
    try {
      const cwd = await resolve();
      if (reader?.signal.aborted || this.disposed) return empty(denied, false);
      const origin = this.origin(provider);
      if (!origin) return empty(name + ' 未安装、已停用或尚未通过程序检查。', false);
      const { programId, authVersion, authProblem, restriction } = origin;
      const limited = provider === 'antigravity' ? ' · 仅可查看模型，讨论室直聊待下批解锁' :
        hasLiveCatalog(provider) || provider === 'pi' || provider === 'codex' ? '' : ' · 仅可查看，暂不可设为讨论室默认。';
      const unavailable = (reason: string) => ({ ...empty(name + ' · ' + reason + limited, false, programId), authVersion: authVersion ?? null });
      if (authVersion === -1) return unavailable('正在核对登录状态，请稍后重试。');
      if (authProblem) return { ...unavailable(authProblem), loginRequired: true };
      const key = this.key(provider, cwd, origin);
      // scopeKey identifies one successful result. All its siblings in the
      // same project/program/login generation must withdraw together, even
      // after a refresh or cache eviction. Never expose the host key itself.
      const withdrawalKey = provider === 'antigravity'
        ? createHmac('sha256', this.agyEpoch).update(key).digest('hex') : undefined;
      const old = this.entries.get(key);
      if (restriction) return unavailable(restriction);
      if (old?.pending && (discover || waitForRefresh)) old.pending.owners.add(owner ?? 'host');
      if (waitForRefresh && old?.pending) {
        await old.pending.done;
        if (owner) old.freshFor?.delete(owner);
        // Re-resolve after the wait. Never hand the caller a detached entry.
        return this.read(provider, resolve, false, false, false, {}, old);
      }
      let entry = old ?? { models: [] };
      let fresh = !!(waitForRefresh && owner && entry.freshFor?.delete(owner));
      const signedOut = provider === 'antigravity' && old?.problem === login;
      if (!signedOut && (refresh || (discover && !old?.pending && (!old || !valid(old, this.now()))))) {
        old?.pending?.abort();
        let finish!: () => void;
        const done = new Promise<void>(resolve => { finish = resolve; });
        const controller = new AbortController();
        const { signal } = controller;
        const pending = { done, finish, owners: new Set([owner ?? 'host']), abort: () => {
          controller.abort();
          if (this.entries.get(key) === entry) this.entries.delete(key);
          finish();
        } };
        entry = { ...entry, pending, freshFor: undefined };
        this.remember(key, entry);
        this.changed?.();
        const run = async () => {
          let withdrawnAgy: string | undefined;
          let acquired = false;
          let deadline: ReturnType<typeof setTimeout> | undefined;
          try {
            const queued = this.acquire(signal, !!request.priority || refresh);
            acquired = queued ? await queued : true;
            if (signal.aborted || !acquired) return false;
            if (queued && (this.entries.get(key) !== entry || key !== this.identity(provider, await resolve()) || signal.aborted)) {
              pending.abort();
              return false;
            }
            deadline = setTimeout(() => controller.abort(), 20_000);
            deadline.unref();
            let result: Result | undefined;
            let problem: string | undefined;
            try {
              const query = provider === 'codex' ? this.codex : this.other;
              if (!query) throw Error('unsupported');
              result = usableRows(await query(cwd, origin, provider, signal), provider);
              if (signal.aborted) throw Error('timeout');
            } catch (e) {
              const message = e instanceof Error ? e.message : '';
              result = undefined;
              problem = signal.aborted ? '目录获取失败（超时），请重试。' : e instanceof CatalogProblem ? message : message === login ? login : /timeout|timed out|超时/i.test(message) ? '目录获取失败（超时），请重试。' : '目录获取失败，请重试。';
            }
            if (key !== this.identity(provider, await resolve()) || this.entries.get(key) !== entry) {
              if (this.entries.get(key) === entry) this.entries.delete(key);
              return false;
            }
            if (result?.models.length) {
              pending.owners.delete('host');
              entry.freshFor = pending.owners;
              Object.assign(entry, result, { at: this.now(), problem: undefined, scopeKey: randomUUID() });
              this.expire(key, entry);
            } else {
              entry.problem = problem ?? (provider === 'antigravity' ? '本次目录没有可识别的 Gemini。' : '未返回模型。');
              if (problem === login) withdrawnAgy = withdrawalKey;
              entry.models = [];
              entry.scopeKey = undefined;
            }
            return true;
          } catch {
            if (this.entries.get(key) === entry) this.entries.delete(key);
            return false;
          } finally {
            clearTimeout(deadline);
            if (acquired) {
              this.active--;
              this.queued.shift()?.start();
            }
            delete entry.pending;
            finish();
            this.changed?.(withdrawnAgy);
          }
        };
        const task = run();
        this.tasks.add(task);
        void task.then(() => this.tasks.delete(task));
        // Opening a picker renders the existing snapshot immediately. Only an
        // explicit force request waits here; passive waiters share the generation.
        if (refresh) {
          if (!await task) return empty(denied, false);
          fresh = !entry.problem;
        }
      }
      const expired = entry.at !== undefined && this.now() - entry.at >= MODEL_TTL_MS;
      const status = entry.pending ? (entry.at === undefined ? '正在查询…' : '正在刷新…上次缓存') :
        entry.problem || (entry.at === undefined ? '尚无可信目录，请打开选择器查询。' :
          expired ? '缓存已过期，请刷新。' : fresh || completed === entry ? '本次返回' : '上次缓存');
      const confirmed = (provider === 'codex' || provider === 'antigravity') && !entry.pending && valid(entry, this.now()) && entry.models.length;
      const notice = name + ' · ' + status + (entry.partial && !entry.problem ? '（仅列出部分结果）' : '') +
        (origin.authUnknown && !confirmed && !entry.problem ? ' · 登录状态未知' : '') +
        (entry.problem ? '' : hasLiveCatalog(provider) || provider === 'pi' ? ' · 仅供预选，暂不可直聊。' + roomRecipientIssue(provider) : limited);
      return { ...empty(notice, true, programId), authVersion: authVersion ?? null, models: expired || entry.pending || entry.problem ? [] : entry.models,
        ...(entry.problem === login ? { loginRequired: true } : {}),
        withdrawalKey, scopeKey: entry.scopeKey, pending: !!entry.pending, fetchedAt: entry.at, stale: expired || !!entry.problem || !!entry.pending };
    } catch { return empty(denied, false); }
    finally { if (owner && this.readers.get(owner) === reader) this.readers.delete(owner); }
  }
}
