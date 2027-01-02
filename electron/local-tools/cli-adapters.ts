// What AhaStudio knows about checking each CLI: the version and sign-in commands verified against
// the installed CLI's own help and output (December 2026), how to read their answers, and which
// fixed terminal actions (login, logout, switch account, usage) the CLI itself offers.
// Parsers keep only derived fields; the raw output is never stored or returned.
import type { LocalCliId } from './catalog.js';
import type { ProbeResult } from './probe.js';

export type AuthState = 'signed-in' | 'other-auth' | 'signed-out' | 'expired' | 'unknown' | 'unsupported';
export type AuthMethod = 'subscription' | 'api-key' | 'token' | 'cloud' | 'providers' | 'other';
/** Why a check could not give an answer; never read as "signed out". */
export type CheckIssue = 'timeout' | 'network' | 'version-unsupported' | 'quota' | 'output-too-large' | 'not-started' | 'failed';

export interface AuthProvider {
  name: string;
  via: 'login' | 'api-key' | 'env' | 'other';
}

export interface AuthFinding {
  state: AuthState;
  method: AuthMethod | null;
  /** One short Chinese sentence for the detail view. */
  detail: string;
  /** Masked account (e.g. `j***@g***.com`), only when the CLI itself reported it. */
  account: string | null;
  plan: string | null;
  providers: AuthProvider[] | null;
  issue: CheckIssue | null;
}

export interface VersionFinding {
  version: string | null;
  issue: CheckIssue | null;
  detail: string | null;
}

export type TerminalAction = 'open' | 'login' | 'logout' | 'switch-account' | 'usage';
export const TERMINAL_ACTIONS: readonly TerminalAction[] = ['open', 'login', 'logout', 'switch-account', 'usage'];

export interface AuthCheckSpec {
  args: readonly string[];
  timeoutMs: number;
  /** Run when the settings page opens; otherwise only when the person asks (network, slow). */
  auto: boolean;
  /** Shown beside the manual check button. */
  note: string | null;
  parse: (result: ProbeResult) => AuthFinding;
}

export interface CliAdapter {
  id: LocalCliId;
  version: { args: readonly string[]; timeoutMs: number };
  /** null: the CLI offers no non-interactive status; `unsupportedReason` says so. */
  auth: AuthCheckSpec | null;
  unsupportedReason: string | null;
  /** One account per CLI, or credentials per model provider (OpenCode, Pi). */
  accountModel: 'single' | 'providers';
  terminal: Partial<Record<Exclude<TerminalAction, 'open'>, readonly string[]>>;
  /** What to do inside the CLI when it has no shell login command. */
  loginHint: string | null;
  /** Codex reads account and usage through its app-server; others only offer `usage` in a terminal. */
  appUsage: boolean;
  /** Extra environment for checks (e.g. keep a CLI from updating itself while asked for its version). */
  probeEnv?: Readonly<Record<string, string>>;
}

export const VERSION_TIMEOUT_MS = 4_000;
export const AUTH_TIMEOUT_MS = 5_000;

// ---------------------------------------------------------------- helpers

export function maskEmail(value: string): string {
  const match = /^([^@\s]+)@([^@\s.]+)((?:\.[^@\s.]+)+)$/.exec(value.trim());
  if (!match) return maskText(value);
  const [, local, host, tail] = match;
  return `${local!.charAt(0)}***@${host!.charAt(0)}***${tail}`;
}

export function summaryLabel(value: unknown): string | null {
  return typeof value === 'string' && /^[\p{L}\d ._()+-]{1,40}$/u.test(value)
    && !/sk-|token|secret|password|[a-z\d]{22}/i.test(value) ? value : null;
}

function maskText(value: string): string {
  const text = value.trim();
  if (text.length <= 2) return '***';
  return `${text.charAt(0)}***${text.charAt(text.length - 1)}`;
}

const NETWORK = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|getaddrinfo|network (is )?unreachable|network error|fetch failed|socket hang up|could not connect|无法连接|网络/i;
const UNSUPPORTED = /unknown (command|option|subcommand|argument)|unrecognized (option|subcommand|arguments?)|unexpected argument|invalid choice|no such (command|option)|not a valid command/i;
const QUOTA = /usage limit|rate.?limit|quota|insufficient (credit|balance)|额度/i;
const AUTH_FAILED = /\b401\b|unauthori[sz]ed|invalid (api )?key|token (has )?expired|session expired|re-?authenticate|认证失败|已过期/i;

const finding = (state: AuthState, detail: string, extra: Partial<AuthFinding> = {}): AuthFinding => ({
  state, method: null, detail, account: null, plan: null, providers: null, issue: null, ...extra,
});

/** A run that gave no usable answer: timeout, too much output, could not start, offline… */
export function failedRun(result: ProbeResult): AuthFinding | null {
  if (result.canceled) return finding('unknown', '检查已取消。', { issue: 'failed' });
  if (result.timedOut) return finding('unknown', '检查超时，暂时无法确认登录状态。', { issue: 'timeout' });
  if (result.overflow) return finding('unknown', '检查输出过多，已停止，暂时无法确认。', { issue: 'output-too-large' });
  if (result.spawnError) return finding('unknown', `无法运行检查命令（${result.spawnError}）。`, { issue: 'not-started' });
  // Look for conflicting diagnostics outside structured provider data (names can contain "quota").
  const output = result.stdout.trim();
  const details = /^[{\[]/.test(output) ? result.stderr : output + '\n' + result.stderr;
  if (/\b(?:timed? ?out|timeout)\b|超时/i.test(details)) return finding('unknown', '检查超时，暂时无法确认。', { issue: 'timeout' });
  if (NETWORK.test(details)) return finding('unknown', '网络不可用，暂时无法确认登录状态。', { issue: 'network' });
  if (QUOTA.test(details)) return finding('unknown', 'CLI 报告额度已用尽；这不代表未登录。', { issue: 'quota' });
  return null;
}

/** Classifies a non-answer by its text: offline, an older CLI without the command, used-up quota. */
function unclear(result: ProbeResult, fallback: string): AuthFinding {
  const text = `${result.stdout}\n${result.stderr}`;
  if (UNSUPPORTED.test(text)) return finding('unknown', '当前版本的 CLI 不支持这个状态查询，请更新后再检查。', { issue: 'version-unsupported' });
  if (NETWORK.test(text)) return finding('unknown', '网络不可用，暂时无法确认登录状态。', { issue: 'network' });
  if (QUOTA.test(text)) return finding('unknown', 'CLI 报告额度已用尽；这不代表未登录。', { issue: 'quota' });
  if (AUTH_FAILED.test(text)) return finding('expired', '认证已失效，请重新登录。', { issue: null });
  return finding('unknown', fallback, { issue: 'failed' });
}

// ---------------------------------------------------------------- version

const VERSION = /\bv?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/;

export function parseVersion(result: ProbeResult): VersionFinding {
  if (result.timedOut) return { version: null, issue: 'timeout', detail: '版本检查超时。' };
  if (result.overflow) return { version: null, issue: 'output-too-large', detail: '版本输出过多，已停止。' };
  if (result.canceled) return { version: null, issue: 'failed', detail: '版本检查已取消。' };
  if (result.spawnError) return { version: null, issue: 'not-started', detail: `无法运行（${result.spawnError}）。` };
  // stdout first: some CLIs print warnings (certificates, deprecations) on stderr.
  const match = VERSION.exec(result.stdout) ?? (result.stdout.trim() ? null : VERSION.exec(result.stderr));
  if (result.exitCode !== 0) {
    if (UNSUPPORTED.test(`${result.stdout}\n${result.stderr}`)) return { version: null, issue: 'version-unsupported', detail: '这个 CLI 不支持 --version。' };
    return { version: null, issue: 'failed', detail: `版本命令失败（退出码 ${result.exitCode ?? '未知'}）。` };
  }
  if (!match) return { version: null, issue: 'failed', detail: '无法从输出中读出版本号。' };
  return { version: match[1]!, issue: null, detail: null };
}

// ---------------------------------------------------------------- Codex

/**
 * `codex login status` (codex-cli 0.179): "Logged in using ChatGPT", "Logged in using an API key - sk-…",
 * "Logged in using access token / personal access token / Amazon Bedrock … / workload identity",
 * "Not logged in" (exit 1), "Error checking login status: …".
 */
export function parseCodexAuth(result: ProbeResult): AuthFinding {
  const failed = failedRun(result);
  if (failed) return failed;
  const text = `${result.stdout}\n${result.stderr}`;
  if (/Error checking login status/i.test(text)) return unclear(result, 'Codex 无法读取登录状态。');
  if (result.exitCode === 1 && /^\s*Not logged in\.?\s*$/im.test(text)) return finding('signed-out', 'Codex 尚未登录。');
  if (result.exitCode !== 0) return unclear(result, 'Codex 无法读取登录状态。');
  if (/Logged in using ChatGPT/i.test(text)) return finding('signed-in', '已使用 ChatGPT 账号登录。', { method: 'subscription' });
  if (/Logged in using (an )?API key/i.test(text)) return finding('other-auth', '使用 API Key 认证。', { method: 'api-key' });
  if (/Bedrock|workload identity|Vertex|\bgcp\b/i.test(text)) return finding('other-auth', '使用云平台凭据认证。', { method: 'cloud' });
  if (/Logged in using (personal )?access token/i.test(text)) return finding('other-auth', '使用访问令牌认证。', { method: 'token' });
  if (/^\s*Logged in(?: using .+)?\s*$/im.test(text)) return finding('signed-in', 'Codex 已登录。', { method: 'other' });
  return unclear(result, '无法识别 Codex 的登录状态输出。');
}

// ---------------------------------------------------------------- Claude Code

const CLAUDE_PROVIDERS: Record<string, string> = {
  bedrock: 'Amazon Bedrock', vertex: 'Google Vertex AI', foundry: 'Microsoft Foundry',
};

function jsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1)) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * `claude auth status --json` (Claude Code 2.1): `{ loggedIn, authMethod, apiProvider, email?,
 * subscriptionType?, loginExpiresAt? }` on stdout; exit 0 signed in, 1 not. Certificate and other
 * warnings go to stderr, so only stdout is parsed.
 */
export function parseClaudeAuth(result: ProbeResult, now = Date.now()): AuthFinding {
  const failed = failedRun(result);
  if (failed) return failed;
  const value = jsonObject(result.stdout);
  if (!value || typeof value.loggedIn !== 'boolean') {
    if (result.exitCode === 1 && /not logged in|not signed in/i.test(result.stdout)) return finding('signed-out', 'Claude Code 尚未登录。');
    return unclear(result, '无法识别 Claude Code 的登录状态输出。');
  }
  if (!value.loggedIn && result.exitCode === 1) return finding('signed-out', 'Claude Code 尚未登录。');
  if (!value.loggedIn || result.exitCode !== 0) return unclear(result, 'Claude Code 的登录结果与退出状态不一致。');
  const provider = str(value.apiProvider);
  const method = str(value.authMethod)?.toLowerCase() ?? '';
  const email = str(value.email);
  const account = email ? maskEmail(email) : null;
  const plan = summaryLabel(value.subscriptionType);
  const expires = typeof value.loginExpiresAt === 'number' ? value.loginExpiresAt
    : typeof value.loginExpiresAt === 'string' ? Date.parse(value.loginExpiresAt) : NaN;
  if (Number.isFinite(expires) && expires < now) return finding('expired', '登录已过期，请重新登录。', { account });
  if (provider && provider.toLowerCase() !== 'firstparty') {
    const name = CLAUDE_PROVIDERS[provider.toLowerCase()] ?? summaryLabel(provider) ?? '其他平台';
    return finding('other-auth', `通过第三方平台（${name}）认证。`, { method: 'cloud' });
  }
  if (method.includes('api_key') || method.includes('apikey')) return finding('other-auth', '使用 API Key 认证。', { method: 'api-key' });
  if (method === 'oauth_token') return finding('other-auth', '使用长期令牌认证（setup-token 或环境变量）。', { method: 'token', account });
  if (method === 'claude.ai' || method.includes('claude')) return finding('signed-in', '已使用 Claude 账号登录。', { method: 'subscription', account, plan });
  return finding('signed-in', 'Claude Code 已认证。', { method: 'other', account, plan });
}

// ---------------------------------------------------------------- Antigravity

/** `agy login --status` (agy 1.6): "Signed in as <email> (Google OAuth)." exit 0; exit 1 when not signed in. */
export function parseAntigravityAuth(result: ProbeResult): AuthFinding {
  const failed = failedRun(result);
  if (failed) return failed;
  const text = `${result.stdout}\n${result.stderr}`;
  const signed = /^\s*Signed in as:?\s+(\S+?)(?:\s+\(([^)]*)\))?\.?\s*$/m.exec(text);
  if (result.exitCode === 0 && signed) {
    const who = signed[1]!;
    return finding('signed-in', summaryLabel(signed[2]) ? `已登录（${signed[2]}）。` : '已登录。', {
      method: 'subscription', account: who.includes('@') ? maskEmail(who) : maskText(who),
    });
  }
  if (result.exitCode === 1 && /not signed in/i.test(text)) return finding('signed-out', 'Antigravity 尚未登录。');
  return unclear(result, '无法确认 Antigravity 的登录状态。');
}

// ---------------------------------------------------------------- OpenCode

/**
 * `opencode auth list --format json --standalone` (opencode 2.5): an array of integrations, each
 * with `connections` of `{ type: 'env', name }` or `{ type: 'credential', method, label }`. One CLI,
 * many providers: summarized per provider, never as a single account.
 */
export function parseOpenCodeAuth(result: ProbeResult): AuthFinding {
  const failed = failedRun(result);
  if (failed) return failed;
  const start = result.stdout.indexOf('[');
  const end = result.stdout.lastIndexOf(']');
  let list: unknown = null;
  if (start >= 0 && end > start) {
    try { list = JSON.parse(result.stdout.slice(start, end + 1)); } catch { list = null; }
  }
  if (!Array.isArray(list) || result.exitCode !== 0) return unclear(result, '无法读取 OpenCode 的供应商配置。');
  const providers: AuthProvider[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const name = str(item.name) ?? str(item.id);
    const connections = Array.isArray(item.connections) ? item.connections as Record<string, unknown>[] : [];
    if (!name || connections.length === 0) continue;
    const first = connections[0] ?? {};
    const method = str(first.method)?.toLowerCase() ?? '';
    const via: AuthProvider['via'] = first.type === 'env' ? 'env'
      : method.includes('oauth') ? 'login' : method.includes('api') ? 'api-key' : 'other';
    providers.push({ name: summaryLabel(name) ?? '其他供应商', via });
  }
  if (providers.length === 0) return finding('signed-out', 'OpenCode 还没有配置任何模型供应商。', { method: 'providers', providers: [] });
  return finding('other-auth', `已配置 ${providers.length} 个模型供应商。`, { method: 'providers', providers });
}

// ---------------------------------------------------------------- registry

const version = { args: ['--version'], timeoutMs: VERSION_TIMEOUT_MS } as const;

export const CLI_ADAPTERS: Readonly<Record<LocalCliId, CliAdapter>> = {
  codex: {
    id: 'codex', version, accountModel: 'single', appUsage: true, loginHint: null, unsupportedReason: null,
    auth: { args: ['login', 'status'], timeoutMs: AUTH_TIMEOUT_MS, auto: true, note: null, parse: parseCodexAuth },
    // Signing in again replaces the current account.
    terminal: { login: ['login'], logout: ['logout'], 'switch-account': ['login'] },
  },
  claude: {
    id: 'claude', version, accountModel: 'single', appUsage: false, loginHint: null, unsupportedReason: null,
    auth: { args: ['auth', 'status', '--json'], timeoutMs: AUTH_TIMEOUT_MS, auto: true, note: null, parse: (r) => parseClaudeAuth(r) },
    terminal: { login: ['auth', 'login'], logout: ['auth', 'logout'], 'switch-account': ['auth', 'login'] },
  },
  antigravity: {
    id: 'antigravity', version, accountModel: 'single', appUsage: false, loginHint: null, unsupportedReason: null,
    // Measured ~4 s: it confirms the sign-in online, so it runs only when asked.
    auth: { args: ['login', '--status'], timeoutMs: 10_000, auto: false, note: '需要联网确认，约需几秒。', parse: parseAntigravityAuth },
    terminal: { login: ['login'], logout: ['logout'], 'switch-account': ['login'], usage: ['usage'] },
  },
  grok: {
    id: 'grok', version, accountModel: 'single', appUsage: false, probeEnv: { GROK_DISABLE_AUTOUPDATER: '1' }, unsupportedReason: 'Grok 没有提供非交互的登录状态命令，无法自动确认。',
    auth: null, loginHint: null,
    terminal: { login: ['login'], logout: ['logout'], 'switch-account': ['login'], usage: ['usage'] },
  },
  opencode: {
    id: 'opencode', version, accountModel: 'providers', appUsage: false, loginHint: null, unsupportedReason: null,
    // --standalone: a private server that exits with the command, instead of starting the background service.
    auth: { args: ['auth', 'list', '--format', 'json', '--standalone'], timeoutMs: 10_000, auto: true, note: null, parse: parseOpenCodeAuth },
    terminal: { login: ['auth', 'login'], logout: ['auth', 'logout'], 'switch-account': ['auth', 'switch'] },
  },
  pi: {
    id: 'pi', version, accountModel: 'providers', appUsage: false, auth: null,
    unsupportedReason: 'Pi 按模型供应商分别认证，没有统一的账号状态；可在终端运行 pi auth check --provider <供应商> 检查。',
    loginHint: '打开后在 Pi 中输入 /login 选择供应商登录。', terminal: {},
  },
  gemini: {
    id: 'gemini', version, accountModel: 'single', appUsage: false, auth: null,
    unsupportedReason: 'Gemini CLI 没有提供非交互的登录状态命令。',
    loginHint: '首次运行时按提示登录，或在 Gemini CLI 中输入 /auth 更换认证方式。', terminal: {},
  },
  kimi: {
    id: 'kimi', version, accountModel: 'single', appUsage: false, auth: null,
    unsupportedReason: 'Kimi 没有提供非交互的登录状态命令。', loginHint: null,
    terminal: { login: ['login'] },
  },
  qwen: {
    id: 'qwen', version, accountModel: 'single', appUsage: false, auth: null,
    unsupportedReason: 'Qwen Code 没有提供非交互的登录状态命令。',
    loginHint: '打开后在 Qwen Code 中输入 /auth 选择认证方式。', terminal: {},
  },
  dsh: {
    id: 'dsh', version, accountModel: 'providers', appUsage: false, auth: null,
    unsupportedReason: 'DeepSeek Harness 由各配置管理认证，没有统一登录检测。',
    loginHint: '仅安装 dsh 宿主时，请按帮助选择已配置的运行方式。', terminal: {},
  },
  zcode: {
    id: 'zcode', version, accountModel: 'single', appUsage: false, auth: null,
    unsupportedReason: '此 ZCode CLI 未提供独立的登录状态命令。', loginHint: null,
    terminal: { login: ['login'], logout: ['logout'] },
  },
  qoder: {
    id: 'qoder', version, accountModel: 'single', appUsage: false, auth: null,
    unsupportedReason: '尚未在本机验证 Qoder CLI 的状态命令，暂不自动检查。',
    loginHint: null, terminal: { login: ['login'] },
  },
};

/** The CLI arguments for a terminal action, or null when the CLI does not offer it. */
export function terminalArgs(id: LocalCliId, action: TerminalAction): readonly string[] | null {
  if (action === 'open') return [];
  return CLI_ADAPTERS[id].terminal[action] ?? null;
}
