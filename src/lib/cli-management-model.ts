import type {
  CliAuthCheck,
  CliAuthMethod,
  CliAuthState,
  CliCheckIssue,
  CliTerminalAction,
  CliUpdateCheck,
  CliVersionCheck,
  CodexAccountSummary,
  LocalCliMeta,
  LocalToolChecks,
  LocalToolSummary,
} from '../types';
import { canLaunchAgent, launchUnavailableReason, type LauncherAgent, type LauncherMode, type LauncherPrefs } from './launcher-catalog';
import { ROOM_ENGINES, roomEngineChoices } from './room-onboarding-model';

/** Pure view model for the CLI management page (B2); shared with onboarding (B3). */

export type CliGroup = 'ready' | 'attention' | 'missing';
export type Tone = 'ok' | 'info' | 'warn' | 'bad' | 'muted';

export const GROUP_LABELS: Record<CliGroup, string> = {
  ready: '已安装',
  attention: '需要处理',
  missing: '未检测到',
};

/** Found and startable → installed; found but broken (or the chosen file is gone) → needs attention. */
export function cliGroup(tool: LocalToolSummary): CliGroup {
  if (!tool.problem) return 'ready';
  return tool.problem === 'not-found' ? 'missing' : 'attention';
}

export function groupTools(tools: readonly LocalToolSummary[]): Record<CliGroup, LocalToolSummary[]> {
  const groups: Record<CliGroup, LocalToolSummary[]> = { ready: [], attention: [], missing: [] };
  for (const tool of tools) if (tool.kind === 'cli') groups[cliGroup(tool)].push(tool);
  return groups;
}

export interface StatusText {
  label: string;
  tone: Tone;
  detail: string | null;
}

export function installStatus(tool: LocalToolSummary): StatusText {
  switch (tool.problem) {
    case null:
      return { label: '已安装', tone: 'ok', detail: null };
    case 'chosen-missing':
      return { label: '所选程序不存在 · 需要修复', tone: 'bad', detail: tool.problemText ?? '你选择的程序已不存在。重新选择，或恢复自动查找。' };
    case 'program-invalid':
      return { label: '程序异常', tone: 'bad', detail: tool.problemText ?? '程序校验失败，请重新选择或复检。' };
    case 'checking':
      return { label: '正在检测…', tone: 'info', detail: null };
    case 'node-missing':
      return { label: '缺少 Node.js', tone: 'warn', detail: tool.problemText ?? '这个 CLI 需要 Node.js 才能启动。' };
    case 'launcher-unsupported':
      return { label: '无法启动', tone: 'bad', detail: tool.problemText ?? 'AhaStudio 无法直接启动这个程序。' };
    default:
      return { label: '未检测到', tone: 'muted', detail: null };
  }
}

export const ISSUE_TEXT: Record<CliCheckIssue, string> = {
  timeout: '检测超时',
  network: '网络不可用',
  'version-unsupported': '当前版本不支持这项检查',
  quota: '额度已用尽',
  'output-too-large': '输出过长，已停止读取',
  'not-started': '无法启动程序',
  failed: '检测失败',
};

export function versionText(tool: LocalToolSummary, check: CliVersionCheck | null | undefined): StatusText {
  if (!tool.path) return { label: '—', tone: 'muted', detail: null };
  if (check?.version) return { label: check.version, tone: 'ok', detail: null };
  if (!check || check.phase === 'idle') return { label: '版本待检测', tone: 'muted', detail: null };
  if (check.phase === 'checking') return { label: '正在检测版本…', tone: 'info', detail: null };
  const reason = check.issue ? ISSUE_TEXT[check.issue] : null;
  return { label: reason ? `版本未知（${reason}）` : '版本未知', tone: 'warn', detail: check.detail };
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemverParts(raw: string | null | undefined) {
  if (!raw) return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ? match[4].split('.') : [] };
}

export function compareVersions(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null {
  const left = parseSemverParts(a);
  const right = parseSemverParts(b);
  if (!left || !right) return null;
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  const len = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < len; i += 1) {
    const aPart = left.pre[i];
    const bPart = right.pre[i];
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

export interface UpdateView extends StatusText {
  status: CliUpdateCheck['status'];
  latestVersion: string | null;
  source: string | null;
  checkedAt: number | null;
}

/** Combines the newest check result with the currently detected version so an upgrade clears outdated immediately. */
export function updateView(
  tool: LocalToolSummary,
  version: CliVersionCheck | null | undefined,
  update: CliUpdateCheck | null | undefined,
): UpdateView {
  if (!tool.path || !update || update.phase === 'idle') {
    return { status: 'idle', label: '未检查', tone: 'muted', detail: null, latestVersion: null, source: null, checkedAt: null };
  }
  if (update.phase === 'checking' || update.status === 'checking') {
    return { status: 'checking', label: '正在检查更新…', tone: 'info', detail: null, latestVersion: update.latestVersion, source: update.source, checkedAt: update.checkedAt };
  }
  if (!update.latestVersion) {
    return { status: 'unknown', label: update.error ? `检查失败（${update.error}）` : '无法确认最新版', tone: 'warn', detail: update.error, latestVersion: null, source: update.source, checkedAt: update.checkedAt };
  }
  const cmp = compareVersions(version?.version ?? null, update.latestVersion);
  if (cmp === null) {
    return { status: 'unknown', label: `最新 ${update.latestVersion}（当前版本未知）`, tone: 'info', detail: null, latestVersion: update.latestVersion, source: update.source, checkedAt: update.checkedAt };
  }
  if (cmp < 0) {
    return { status: 'outdated', label: `有新版本 ${update.latestVersion}`, tone: 'warn', detail: `当前 ${version?.version}，最新 ${update.latestVersion}`, latestVersion: update.latestVersion, source: update.source, checkedAt: update.checkedAt };
  }
  return { status: 'latest', label: '已是最新', tone: 'ok', detail: null, latestVersion: update.latestVersion, source: update.source, checkedAt: update.checkedAt };
}

/** Inline command preview for the CLI row: never includes env values, only variable names. */
export function commandPreview(
  tool: LocalToolSummary,
  options: { permissionFlags?: readonly string[]; customArgs?: string; envKeys?: readonly string[] } = {},
): string {
  const base = tool.source === 'chosen' && tool.path ? tool.path : tool.command;
  const parts = [base];
  if (options.permissionFlags?.length) parts.push(...options.permissionFlags);
  const custom = options.customArgs?.trim();
  if (custom) parts.push(custom);
  if (options.envKeys?.length) parts.push(...options.envKeys);
  return parts.join(' ');
}

export type AuthViewState = 'not-installed' | 'unchecked' | 'checking' | CliAuthState;

export interface AuthView extends StatusText {
  state: AuthViewState;
  method: string | null;
  account: string | null;
  plan: string | null;
  providers: { name: string; via: string }[] | null;
  /** The person can start a check (supported, program found). */
  canCheck: boolean;
  /** Shown beside the check button: why it does not run by itself. */
  manualNote: string | null;
}

export const AUTH_METHOD_LABELS: Record<CliAuthMethod, string> = {
  subscription: '订阅账号',
  'api-key': 'API Key',
  token: '访问令牌',
  cloud: '云服务商凭据',
  providers: '多个模型供应商',
  other: '其他方式',
};

const PROVIDER_VIA: Record<string, string> = { login: '已登录', 'api-key': 'API Key', env: '环境变量', other: '其他' };

const AUTH_LABELS: Record<CliAuthState, { label: string; tone: Tone }> = {
  'signed-in': { label: '已登录', tone: 'ok' },
  'other-auth': { label: '其他认证', tone: 'info' },
  'signed-out': { label: '需要登录', tone: 'warn' },
  expired: { label: '登录已失效', tone: 'bad' },
  unknown: { label: '暂无法确认', tone: 'warn' },
  unsupported: { label: '不支持检测', tone: 'muted' },
};

export function authView(tool: LocalToolSummary, auth: CliAuthCheck | null | undefined): AuthView {
  const base = { method: null, account: null, plan: null, providers: null, canCheck: false, manualNote: null };
  if (!tool.path) return { ...base, state: 'not-installed', label: '未检测', tone: 'muted', detail: null };
  if (!auth || !auth.supported) {
    return { ...base, state: 'unsupported', label: '不支持检测', tone: 'muted', detail: auth?.unsupportedReason ?? null };
  }
  const finding = auth.phase === 'done' ? auth.finding : null;
  const facts = {
    method: finding?.method ? AUTH_METHOD_LABELS[finding.method] : null,
    account: finding?.account ?? null,
    plan: finding?.plan ?? null,
    providers: finding?.providers?.map((provider) => ({ name: provider.name, via: PROVIDER_VIA[provider.via] ?? provider.via })) ?? null,
    canCheck: true,
    manualNote: auth.auto ? null : auth.note,
  };
  if (auth.phase === 'checking') return { ...facts, state: 'checking', label: '检查中…', tone: 'info', detail: finding?.detail ?? null };
  if (!finding) {
    return { ...facts, state: 'unchecked', label: '未检查', tone: 'muted', detail: auth.auto ? null : auth.note };
  }
  const shown = AUTH_LABELS[finding.state];
  const reason = finding.state === 'unknown' && finding.issue ? `（${ISSUE_TEXT[finding.issue]}）` : '';
  return { ...facts, state: finding.state, label: `${shown.label}${reason}`, tone: shown.tone, detail: finding.detail };
}

export type UsageId = 'terminal' | 'desktop' | 'orchestration';
export interface UsageMode {
  id: UsageId;
  label: string;
  /** `unsupported`: AhaStudio cannot use this CLI that way at all; `blocked`: it could, but not right now. */
  state: 'ok' | 'blocked' | 'unsupported';
  reason: string | null;
}

export const USAGE_LABELS: Record<UsageId, string> = { terminal: '终端', desktop: '桌面对话', orchestration: '编排' };

export function usageModes(tool: LocalToolSummary): UsageMode[] {
  const supports = tool.supports ?? null;
  return (['terminal', 'desktop', 'orchestration'] as const).map((id): UsageMode => {
    if (id !== 'terminal' && supports && !supports[id]) {
      return {
        id, label: USAGE_LABELS[id], state: 'unsupported',
        reason: id === 'desktop' ? `AhaStudio 暂不支持 ${tool.label} 的桌面对话，可以在终端中使用。` : `${tool.label} 不能作为 Workstream / Swarm 编排 Agent。`,
      };
    }
    const use = tool.uses?.[id];
    if (!use) return { id, label: USAGE_LABELS[id], state: 'blocked', reason: tool.problemText ?? '暂时无法判断。' };
    return { id, label: USAGE_LABELS[id], state: use.ok ? 'ok' : 'blocked', reason: use.ok ? null : use.reason };
  });
}

// ------------------------------------------------------------------ Defaults

export interface DefaultStatus {
  mode: LauncherMode;
  /** The saved preference, kept even while it cannot be used. */
  preferred: string | null;
  /** What a new conversation actually starts with; null when nothing can launch. */
  effective: string | null;
  effectiveLabel: string | null;
  /** Why the saved preference is not the one in use, with the replacement. */
  problem: string | null;
}

const labelOf = (id: string, agents: readonly LauncherAgent[], tools: readonly LocalToolSummary[]) =>
  agents.find((agent) => agent.id === id)?.label ?? tools.find((tool) => tool.id === id)?.label ?? id;

export function defaultStatus(
  mode: LauncherMode,
  preferred: string | null,
  agents: readonly LauncherAgent[],
  tools: readonly LocalToolSummary[] = [],
  disabledClis: readonly string[] = [],
): DefaultStatus {
  const isDisabled = (id: string) => disabledClis.includes(id);
  const launchable = agents.filter((agent) => !isDisabled(agent.id) && canLaunchAgent(agent, mode));
  const effective = preferred && launchable.some((agent) => agent.id === preferred) ? preferred : launchable[0]?.id ?? null;
  let problem: string | null = null;
  if (preferred && preferred !== effective) {
    const agent = agents.find((entry) => entry.id === preferred);
    const reason = isDisabled(preferred)
      ? '已在设置中停用'
      : agent
        ? launchUnavailableReason(agent, mode) ?? '当前无法启动。'
        : mode === 'orchestrator' ? '它不能作为编排 Agent。' : '没有找到这个程序。';
    const fallback = effective ? `新会话会先使用 ${labelOf(effective, agents, tools)}` : '目前没有可用的替代工具';
    problem = `默认的 ${labelOf(preferred, agents, tools)} 暂不可用：${reason.replace(/[。.]$/, '')}。${fallback}；修复后会自动恢复你的选择。`;
  }
  return { mode, preferred, effective, effectiveLabel: effective ? labelOf(effective, agents, tools) : null, problem };
}

export function defaultStatuses(
  prefs: Pick<LauncherPrefs, 'defaultOrchestratorCli' | 'defaultSessionCli'> & { disabledClis?: readonly string[] },
  agents: { session: readonly LauncherAgent[]; orchestrator: readonly LauncherAgent[] },
  tools: readonly LocalToolSummary[] = [],
): { session: DefaultStatus; orchestrator: DefaultStatus } {
  const disabled = prefs.disabledClis ?? [];
  return {
    session: defaultStatus('session', prefs.defaultSessionCli, agents.session, tools, disabled),
    orchestrator: defaultStatus('orchestrator', prefs.defaultOrchestratorCli, agents.orchestrator, tools, disabled),
  };
}

/** Whether `id` can become the default for `mode`, and why not. */
export function canSetDefault(
  id: string,
  mode: LauncherMode,
  agents: readonly LauncherAgent[],
  disabledClis: readonly string[] = [],
): { ok: boolean; reason: string | null } {
  if (disabledClis.includes(id)) return { ok: false, reason: '已停用，请先启用后再设为默认。' };
  const agent = agents.find((entry) => entry.id === id);
  if (!agent) return { ok: false, reason: mode === 'orchestrator' ? '这个 CLI 不能作为编排 Agent。' : '没有找到可以启动的程序。' };
  if (canLaunchAgent(agent, mode)) return { ok: true, reason: null };
  return { ok: false, reason: launchUnavailableReason(agent, mode) ?? '当前无法启动。' };
}

export interface DefaultBadge {
  mode: LauncherMode;
  label: string;
  /** The saved default that is not usable right now. */
  unavailable: boolean;
}

export function defaultBadges(id: string, statuses: { session: DefaultStatus; orchestrator: DefaultStatus }): DefaultBadge[] {
  const badges: DefaultBadge[] = [];
  for (const status of [statuses.session, statuses.orchestrator]) {
    const name = status.mode === 'session' ? '默认单聊' : '默认编排';
    if (status.effective === id) badges.push({ mode: status.mode, label: name, unavailable: false });
    else if (status.preferred === id) badges.push({ mode: status.mode, label: `${name}（不可用）`, unavailable: true });
  }
  return badges;
}

// ------------------------------------------------------------------ Actions

export type DetailAction =
  | 'recheck' | 'check-auth' | 'choose' | 'reset' | 'copy-path' | 'open-terminal'
  | 'login' | 'switch-account' | 'logout' | 'usage' | 'codex-account'
  | 'docs' | 'install-guide' | 'update-guide';

/** What the detail view offers for this CLI, from what the CLI and AhaStudio actually support. */
export function detailActions(tool: LocalToolSummary, meta: LocalCliMeta | null, auth: CliAuthCheck | null | undefined): DetailAction[] {
  const actions: DetailAction[] = ['recheck'];
  const found = Boolean(tool.path);
  if (found && auth?.supported) actions.push('check-auth');
  actions.push('choose');
  if (tool.source === 'chosen') actions.push('reset');
  if (tool.path ?? tool.chosenPath) actions.push('copy-path');
  const terminal = new Set<CliTerminalAction>(meta?.terminalActions ?? []);
  if (found) {
    if (terminal.has('open')) actions.push('open-terminal');
    if (terminal.has('login')) actions.push('login');
    if (terminal.has('switch-account')) actions.push('switch-account');
    if (terminal.has('logout')) actions.push('logout');
    if (terminal.has('usage')) actions.push('usage');
    if (meta?.appUsage) actions.push('codex-account');
  }
  if (meta) {
    actions.push('docs');
    if (!found || tool.problem) actions.push('install-guide');
    else if (meta.updateUrl || meta.update.length) actions.push('update-guide');
  }
  return actions;
}

/** Sign-out and account switches touch every program on this machine that uses the CLI. */
export function needsConfirmation(action: CliTerminalAction): boolean {
  return action === 'logout' || action === 'switch-account';
}

export function confirmationText(label: string, action: CliTerminalAction): { title: string; body: string; confirm: string } {
  return action === 'logout'
    ? {
      title: `退出 ${label} 登录？`,
      body: `退出会影响这台电脑上所有使用 ${label} 的程序（其他终端、编辑器插件、AhaStudio 中正在进行的会话）。AhaStudio 只会在新终端里运行 ${label} 自己的退出命令，不会删除任何认证文件。`,
      confirm: '在终端中退出',
    }
    : {
      title: `切换 ${label} 账号？`,
      body: `切换后，这台电脑上所有使用 ${label} 的程序都会改用新账号，原账号会被替换。AhaStudio 只会在新终端里运行 ${label} 自己的登录命令，由你完成操作。`,
      confirm: '在终端中切换',
    };
}

export const TERMINAL_ACTION_LABELS: Record<CliTerminalAction, string> = {
  open: '在终端打开',
  login: '登录',
  logout: '退出登录',
  'switch-account': '管理或切换账号',
  usage: '查看额度',
};

export const FOUND_BY_LABELS: Record<string, string> = {
  path: '自动找到（PATH）',
  'known-location': '自动找到（常见安装位置）',
  chosen: '你选择的程序',
};

export function sourceText(tool: LocalToolSummary): string {
  if (tool.source === 'chosen') return tool.problem === 'chosen-missing' ? '你选择的程序（文件已不存在）' : '你选择的程序';
  return tool.foundBy ? FOUND_BY_LABELS[tool.foundBy] ?? '自动找到' : '未找到';
}

export function formatCheckedAt(at: number | null | undefined, now: number): string {
  if (!at) return '尚未检测';
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 10) return '刚刚';
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export const CODEX_ACCOUNT_LABELS: Record<NonNullable<CodexAccountSummary['account']>['type'], string> = {
  chatgpt: 'ChatGPT 账号',
  apiKey: 'API Key',
  amazonBedrock: 'Amazon Bedrock',
  gcp: 'Google Cloud',
  none: '未登录',
  other: '其他方式',
};

/** Row summary for B3 and the settings list: one line per CLI. */
export interface CliRowModel {
  tool: LocalToolSummary;
  group: CliGroup;
  install: StatusText;
  version: StatusText;
  auth: AuthView;
  usage: UsageMode[];
}

export function cliRow(tool: LocalToolSummary, checks: LocalToolChecks | null | undefined, disabled: readonly string[] = []): CliRowModel {
  if (tool.programId && tool.programId !== checks?.programId) checks = null;
  const engine = ROOM_ENGINES.some(id => id === tool.id)
    ? roomEngineChoices([tool], checks ? { [tool.id]: checks } : {}, disabled).engines.find(row => row.id === tool.id)
    : undefined;
  // The row renders the disabled badge separately, including for a broken selection.
  const install: StatusText = engine && (engine.enabled || engine.reason) ? {
    label: engine.reason ? '程序异常' : engine.ready ? '已就绪' : engine.status,
    tone: engine.ready ? 'ok' : engine.reason ? 'bad' : engine.installed ? 'warn' : 'muted',
    detail: engine.reason,
  } : installStatus(tool);
  return {
    tool,
    group: engine?.reason ? 'attention' : cliGroup(tool),
    install,
    version: versionText(tool, checks?.version),
    auth: authView(tool, checks?.auth),
    usage: usageModes(tool),
  };
}
