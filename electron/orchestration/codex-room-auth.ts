import { maskEmail, summaryLabel } from '../local-tools/cli-adapters.js';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';

import type { RoomAccountQuery } from './agent-session-driver.js';

const unsupported = '无法核实 Codex 的文件授权方式、账号或服务来源。此授权方式暂不能在讨论室发送，请核对所选程序或主动改选其他引擎。';
const inconsistent = '无法核实 Codex 当前账号，活动登录与工作区信息暂不一致。请到设置中重新检测 Codex 登录状态，再打开模型选择器核对。';
const changed = 'Codex 授权环境发生变化，请打开模型选择器核对，再主动发送。';
const object = (raw: unknown) => raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
const valid = (raw: unknown): raw is string => typeof raw === 'string' && !!raw.trim();

const backend = 'https://chatgpt.com/backend-api';
const officialBackend = (value: unknown) => value === backend || value === backend + '/';
const allowedBackend = (value: unknown) => value == null || value === '' || officialBackend(value);

// Metadata is only a revocation signal. Never open auth.json, enumerate its
// directory or put the path, the metadata, or any account identifier in a scope.
export function codexLoginStamp(overlay: Record<string, string>, outer: NodeJS.ProcessEnv = process.env) {
  // A custom endpoint may use an unrelated authority, even if the command
  // reports a successful ChatGPT login. Look only at the names of overrides.
  if ([...Object.keys(overlay),...Object.keys(outer)].some(name =>
    ['OPENAI_BASE_URL','CHATGPT_BASE_URL','CODEX_AUTH_TOKEN','CODEX_ACCESS_TOKEN','CODEX_API_KEY'].includes(name.toUpperCase()))) return;
  const key = Object.keys(overlay).find(k => process.platform === 'win32' ? k.toUpperCase() === 'CODEX_HOME' : k === 'CODEX_HOME');
  const base = key ? overlay[key] : outer.CODEX_HOME ?? join(outer.HOME || outer.USERPROFILE || homedir(), '.codex');
  if (!isAbsolute(base)) return;
  try {
    const home = realpathSync(base);
    const stat = lstatSync(join(home, 'auth.json'), { bigint: true });
    if (stat.isFile() && stat.ino && stat.size > 0n)
      return { home, stamp: [stat.dev,stat.ino,stat.birthtimeNs,stat.ctimeNs,stat.mtimeNs,stat.size].join(':') };
  } catch { /* No verifiable local change signal. */ }
}

type Generation = {
  signal: string; stamp?: string; home?: string; version?: string; id: string; needsCatalog: boolean; problem?: string;
  // Session-random, memory-only equality check. Never returned to the UI or persisted.
  account?: string; history?: string;
};

export class CodexRoomAuth {
  private readonly salt = randomBytes(32);
  private active?: Generation;
  constructor(private readonly invalidate: () => void,
    private readonly summary?: (email: string | null, plan: string | null) => void) {}

  get observed() { return !!this.active; }

  // Equality is only meaningful in this application process. It never goes
  // into an IPC payload, thread scope, log or history file.
  historyOwner(contextId?: string) {
    const g = this.active;
    return g && g.id === contextId && g.account && !g.problem && !g.needsCatalog ? g.history : undefined;
  }

  context(source: string, file: ReturnType<typeof codexLoginStamp>, version?: string) {
    const stamp = file?.stamp;
    const signal = JSON.stringify([source, stamp, file?.home, version]);
    if (!this.active || this.active.signal !== signal) {
      const prior = this.active;
      this.active = { signal, stamp, home:file?.home, version, id:randomUUID(),
        needsCatalog: !!prior && (prior.stamp !== stamp || prior.needsCatalog),
        problem: stamp ? undefined : unsupported };
      if (prior && prior.stamp !== stamp) queueMicrotask(this.invalidate);
    }
    return { id:this.active.id, problem:this.active.problem,
      dispatchIssue:this.active.problem ?? (this.active.needsCatalog ? changed : undefined) };
  }

  // Query only the app-server already being used for this directory lookup or
  // the real room operation. Do not create a probe thread or request a refresh.
  async confirm(expected: string, cwd: string, current: () => string | undefined, query: RoomAccountQuery,
      serverHome: string | undefined, phase: 'directory' | 'listed' | 'dispatch', signal?: AbortSignal) {
    const g = this.active;
    const stillCurrent = () => current() === expected && this.active === g;
    if (!g || expected !== g.id || !stillCurrent()) throw Error(changed);
    if (g.problem || (phase === 'dispatch' && g.needsCatalog)) throw Error(g.problem ?? changed);
    let email: string | null = null, plan: string | null = null;
    let token: string | undefined;
    let history: string | undefined;
    let problem = unsupported;
    let retry = false;
    try {
      if (!serverHome || !isAbsolute(serverHome) || normalize(serverHome) !== g.home) throw Error(unsupported);
      const configValue = object(await query('config/read', {cwd})).config;
      if (!configValue || typeof configValue !== 'object' || Array.isArray(configValue)) throw Error(unsupported);
      const config = object(configValue);
      const requirements = await query('configRequirements/read', {});
      const raw = requirements === null ? null : object(requirements).requirements;
      const required = object(raw);
      // Managed requirements take precedence. An absent/unsupported method
      // cannot prove the effective store. Never force a different store.
      // Only the pinned legacy shape may omit the store or both provider signals.
      // Later servers can report a null provider alongside an explicit file store
      // and the official ChatGPT backend. The active login and routing must still agree.
      const legacy = g.version === '0.180.0-alpha.5.1';
      const store = required.cliAuthCredentialsStore ?? config.cli_auth_credentials_store ?? (legacy ? 'file' : undefined);
      const officialDefault = config.model_provider === null && config.profile === null &&
        config.openai_base_url === null && config.model_providers !== null &&
        typeof config.model_providers === 'object' && !Array.isArray(config.model_providers) &&
        (officialBackend(config.chatgpt_base_url) || officialBackend(required.chatgptBaseUrl));
      const provider = required.modelProvider ?? config.model_provider ?? (legacy || officialDefault ? 'openai' : undefined);
      if ((raw === null || (typeof raw === 'object' && !Array.isArray(raw))) &&
          store === 'file' && provider === 'openai' && !config.profile &&
          (required.allowedLoginMethods == null || (Array.isArray(required.allowedLoginMethods) &&
            required.allowedLoginMethods.includes('chatgpt'))) &&
          (required.allowedModelProviders == null || (Array.isArray(required.allowedModelProviders) &&
            required.allowedModelProviders.includes('openai'))) &&
          !object(required.modelProviders).openai && allowedBackend(required.chatgptBaseUrl) &&
          !object(config.model_providers).openai && !config.openai_base_url && allowedBackend(config.chatgpt_base_url)) {
        // The pinned server can discover workspace routing over the network
        // even for account/read(refreshToken:false). Use that only at listing.
        // accountSession/list(false) reads saved/cached metadata, checks the
        // active login against the server, and skips workspace refresh.
        const state = object(await query('accountSession/list', {refreshWorkspaceMetadata:false}));
        const active = Array.isArray(state.sessions) ? state.sessions.map(object).filter(s => s.isActive === true) : [];
        const selected = active[0];
        if (active.length !== 1 || !selected || !valid(state.activeSessionId) ||
            !Array.isArray(state.sessions) || state.sessions.map(object).filter(s => s.sessionId === state.activeSessionId).length !== 1 ||
            selected.sessionId !== state.activeSessionId || !valid(selected.userId) ||
            !valid(selected.selectedWorkspaceAccountId)) throw Error(unsupported);
        if (phase !== 'dispatch') {
          const snapshot = object(await query('account/read', {refreshToken:false}));
          const workspace = object(snapshot.workspaceRouting);
          const account = object(snapshot.account);
          email = typeof account.email === 'string' && account.email ? maskEmail(account.email) : null;
          plan = summaryLabel(account.planType);
          if (snapshot.requiresOpenaiAuth !== true || object(snapshot.account).type !== 'chatgpt' ||
              !valid(snapshot.userId) || !valid(workspace.chatgptAccountId) ||
              !valid(workspace.backendOrigin) || !['https://chatgpt.com','https://chatgpt.com/'].includes(workspace.backendOrigin))
            throw Error(unsupported);
          if (snapshot.userId !== selected.userId || workspace.chatgptAccountId !== selected.selectedWorkspaceAccountId) {
            problem = inconsistent;
            throw Error(problem);
          }
        }
        // An authorization file rotation alone is not a change of recipient.
        history = createHmac('sha256',this.salt).update(JSON.stringify([
          'openai/chatgpt', selected.userId, selected.selectedWorkspaceAccountId,
        ])).digest('hex');
        token = createHmac('sha256',this.salt).update(JSON.stringify([
          selected.sessionId, selected.userId, selected.selectedWorkspaceAccountId,
        ])).digest('hex');
      }
    } catch (error) {
      // A timeout withdraws eligibility but a new directory check may succeed.
      // Never propagate the server message or any account fields to clients.
      retry = error instanceof Error && /timeout|timed out|超时/i.test(error.message);
    }
    signal?.throwIfAborted();
    if (!stillCurrent()) throw Error(changed);
    if (!token || (g.account && g.account !== token)) {
      this.active = { ...g, account:undefined, history:undefined, id:randomUUID(), needsCatalog:true, problem:token || retry ? undefined : problem };
      queueMicrotask(this.invalidate);
      throw Error(token || retry ? changed : problem);
    }
    g.account = token;
    g.history = history;
    if (phase === 'listed') {
      g.needsCatalog = false;
      this.summary?.(email, plan);
    }
  }
}
