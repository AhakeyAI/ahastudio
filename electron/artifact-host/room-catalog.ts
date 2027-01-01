import { roomRecipientIssue } from '../agent-runtime/room-recipient.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { statSync } from 'node:fs';
import { LOCAL_TOOLS, type LocalCliId } from '../local-tools/catalog.js';
import { modelIdProblem } from '../agent-runtime/model-settings.js';
import { MODEL_TTL_MS, type CodexModelOption } from '../orchestration/codex-catalog.js';

type Source = LocalCliId;
type Entry = {
  models: CodexModelOption[]; at?: number; scopeKey?: string; problem?: string; partial?: boolean;
  pending?: { done: Promise<void>; finish: () => void };
};
type Result = { models: CodexModelOption[]; partial?: boolean };
export interface CatalogOrigin {
  programId: string;
  revision: number;
  authVersion?: number | null;
  contextId?: string;
  authProblem?: string;
  restriction?: string;
  authUnknown?: boolean;
  launch: { file: string; args: string[] };
  env: Record<string, string>;
}
const empty = (notice: string, available = true, programId?: string) => ({
  programId,
  authVersion: null as number | null,
  models: [] as CodexModelOption[], suggestions: [], efforts: [], notice, available,
});
type CatalogView = ReturnType<typeof empty> & { scopeKey?: string; pending?: boolean; fetchedAt?: number; stale?: boolean };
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

// Listing and dispatch are independent capabilities. Do not run an unverified
// CLI (even on an explicit refresh), or fall back to a similarly named driver.
export const catalogRestrictions = {
  antigravity: '仅工作台可用。agy models 启动时的隔离尚未验证，Gemini 暂不可选择或发送。',
  kimi: '仅终端可用。Kimi 的目录会话尚未验证启动隔离与清理。',
  qoder: '仅终端可用。尚未验证所选 Qoder CLI 的独立列模与工具隔离。',
  qwen: '仅终端可用。尚未验证此版本的列模命令与扩展隔离。',
  grok: '仅工作台可用。尚未验证 Grok 的启动隔离和只读保障。',
  gemini: '仅终端可用。独立 Gemini CLI 未验证无会话列模，与 Antigravity 分开。',
} as const;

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
export async function inCatalogDirectory<T>(cwd: string, query: (directory: string) => Promise<T>) {
  if (cwd) return query(cwd);
  const directory = await mkdtemp(join(tmpdir(), 'aha-models-'));
  try { return await query(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

type Query = (cwd: string, origin: CatalogOrigin, provider: Source) => Promise<Result>;
const valid = (entry: Entry, now: number) => entry.at !== undefined && !entry.problem && now - entry.at < MODEL_TTL_MS;
const liveOnly = (id: Source) => id === 'claude' || id === 'opencode';

export class RoomCatalog {
  private entries = new Map<string, Entry>();
  constructor(
    private readonly origin: (id: Source) => CatalogOrigin | undefined,
    private readonly codex: Query,
    private readonly now = Date.now,
    private readonly other?: Query,
    private readonly changed?: () => void,
  ) {}

  private key(provider: Source, cwd: string, origin: CatalogOrigin) {
    return JSON.stringify([provider, projectIdentity(cwd), origin.programId, origin.revision, origin.contextId, origin.authVersion]);
  }

  // Opaque outside the main process. A live driver's metadata is reusable only
  // when both its launch environment and the identity of the directory match.
  identity(provider: Source, cwd: string) {
    const origin = this.origin(provider);
    if (!origin || origin.authProblem || origin.restriction || origin.authVersion === -1) return;
    try { return this.key(provider, cwd, origin); } catch { return; }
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
    if (!(liveOnly(provider) || provider === 'pi') || !cwd || key !== this.identity(provider, cwd)) return;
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
      this.entries.get(oldest)?.pending?.finish();
      this.entries.delete(oldest);
    }
    if (this.changed && !entry.pending) this.expire(key, entry);
  }

  private expire(key: string, entry: Entry) {
    if (this.changed) setTimeout(() => {
      if (this.entries.get(key) === entry) this.changed?.();
    }, MODEL_TTL_MS + 5).unref();
  }

  async read(provider: Source, resolve: () => Promise<string>, refresh = false, waitForRefresh = false, discover = false, completed?: Entry): Promise<CatalogView> {
    const name = LOCAL_TOOLS[provider].label;
    try {
      const cwd = await resolve();
      const origin = this.origin(provider);
      if (!origin) return empty(name + ' 未安装、已停用或尚未通过程序检查。', false);
      const { programId, authVersion, authProblem, restriction } = origin;
      const unavailable = (reason: string) => ({ ...empty(name + ' · ' + reason, false, programId), authVersion: authVersion ?? null });
      if (authVersion === -1) return unavailable('正在核对登录状态，请稍后重试。');
      if (authProblem) return unavailable(authProblem);
      const key = this.key(provider, cwd, origin);
      const old = this.entries.get(key);
      if (restriction) return { ...unavailable(restriction), ...(old?.at !== undefined ? {
        models: old.models, stale: true, fetchedAt: old.at, notice: name + ' · 上次缓存，仅供参考。' + restriction,
      } : {}) };
      if (waitForRefresh && old?.pending) {
        await old.pending.done;
        // Re-resolve after the wait. Never hand the caller a detached entry.
        return this.read(provider, resolve, false, false, false, old);
      }
      let entry = old ?? { models: [] };
      let fresh = false;
      if ((refresh && !(discover && old?.pending)) || (discover && !old?.pending && (!old || !valid(old, this.now())))) {
        old?.pending?.finish();
        let finish!: () => void;
        const done = new Promise<void>(resolve => { finish = resolve; });
        const pending = { done, finish };
        entry = { ...entry, pending };
        this.remember(key, entry);
        this.changed?.();
        const run = async () => {
          try {
            let result: Result | undefined;
            let problem: string | undefined;
            try {
              const query = provider === 'codex' ? this.codex : this.other;
              if (!query) throw Error('unsupported');
              result = usableRows(await query(cwd, origin, provider), provider);
            } catch (e) {
              const message = e instanceof Error ? e.message : '';
              problem = message === login ? login : /timeout|timed out|超时/i.test(message) ? '目录获取失败（超时），请重试。' : '目录获取失败，请重试。';
            }
            if (key !== this.identity(provider, await resolve()) || this.entries.get(key) !== entry) {
              if (this.entries.get(key) === entry) this.entries.delete(key);
              return false;
            }
            if (result?.models.length) {
              Object.assign(entry, result, { at: this.now(), problem: undefined, scopeKey: randomUUID() });
              this.expire(key, entry);
            } else {
              entry.problem = problem ?? (liveOnly(provider) ? (cwd ? '本项目没有可同步目录的活动会话。' : '无可同步的同源活动会话。') :
                provider === 'antigravity' ? '本次目录没有可识别的 Gemini。' : '未返回模型。');
              if (provider === 'antigravity' || problem === login) {
                entry.models = [];
                entry.at = undefined;
              }
            }
            return true;
          } catch {
            if (this.entries.get(key) === entry) this.entries.delete(key);
            return false;
          } finally {
            delete entry.pending;
            finish();
            this.changed?.();
          }
        };
        const task = run();
        // Opening a picker renders the existing snapshot immediately. Only an
        // explicit force request waits here; passive waiters share the generation.
        if (refresh) {
          if (!await task) return empty(denied, false);
          fresh = !entry.problem;
        }
      }
      const expired = entry.at !== undefined && this.now() - entry.at >= MODEL_TTL_MS;
      const status = entry.pending ? (entry.at === undefined ? '正在查询…' : '正在刷新…上次缓存') :
        entry.at === undefined ? entry.problem || '尚无可信目录，请打开选择器查询。' :
        fresh || (completed === entry && !entry.problem && !expired) ? '本次返回' :
          (entry.problem ?? '') + (expired ? '缓存已过期，请刷新。' : '上次缓存');
      const notice = name + ' · ' + status + (entry.partial ? '（仅列出部分结果）' : '') +
        (origin.authUnknown ? ' · 登录状态未知' : '') +
        (liveOnly(provider) || provider === 'pi' ? ' · ' + roomRecipientIssue(provider) : '');
      return { ...empty(notice, true, programId), authVersion: authVersion ?? null, models: entry.models,
        scopeKey: entry.scopeKey, pending: !!entry.pending, fetchedAt: entry.at, stale: expired || !!entry.problem || !!entry.pending };
    } catch { return empty(denied, false); }
  }
}
