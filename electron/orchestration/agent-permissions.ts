// Pure-Node permission kernel: the 5-choice permission model, legacy-policy migration, settings
// resolution, driver/terminal clamping, terminal CLI recipes, custom-argument lexing, and Codex /
// Claude permission projections. It must not import Electron, `store.ts`, or any IPC module.
//
// Adapted from Orca (MIT, Copyright (c) 2026 Lovecast Inc.):
// - src/shared/agent-launch/permissions/tui-agent-permission-choice.ts
// - src/shared/agent-launch/permissions/tui-agent-permissions.ts
// - src/shared/agent-launch/permissions/agent-permission-args.ts
// - src/shared/agent-launch/permissions/tui-agent-permission-lift.ts
// - src/shared/agent-launch/permissions/claude-root-bypass-launch.ts
// - src/shared/agent-launch/permissions/codex-permission-policy.ts
// - src/shared/agent-launch/startup/tui-agent-startup-shell.ts
// - src/shared/source-control/ai/generation/commit-message-prompt.ts (POSIX tokenizer)
// - src/main/codex/structured/launch/codex-structured-auto-sandbox.ts
// - src/shared/agent-session/requests/approvals/codex-auto-review-denial.ts

/** Picker order: least to most access. Persisted values: never rename one. */
export const AGENT_PERMISSION_MODES = ['ask', 'accept-edits', 'auto', 'full-access'] as const;
export type AgentPermissionMode = (typeof AGENT_PERMISSION_MODES)[number];
/** `own` adds no permission flag and leaves the agent on its own configuration. */
export const AGENT_PERMISSION_CHOICES = ['own', ...AGENT_PERMISSION_MODES] as const;
export type AgentPermissionChoice = (typeof AGENT_PERMISSION_CHOICES)[number];
/** The three tiers stored before the 5-choice model; still accepted from older callers. */
export type LegacySessionPolicy = 'read-only' | 'workspace-write' | 'full-auto';
/**
 * `direct`: a person's own conversation, which may unlock unsandboxed full access.
 * `sandboxed-worker`: a Swarm / Workstream sub-agent, always confined to its worktree sandbox.
 */
export type PermissionExecutionScope = 'direct' | 'sandboxed-worker';

export interface AgentPermissionState {
  permissionMode: AgentPermissionChoice;
  /** Independent of the mode: the agent may read and plan but never change files. */
  readOnly: boolean;
}

/** A room may narrow a person's choice. A provider without native review must never gain auto-approval for commands. */
export function roomPermission(
  provider: string, member: string, tier: 'ask' | 'auto' | 'full-access' = 'auto', restricted = false,
): AgentPermissionState {
  if (restricted || member !== 'main' || !['codex', 'claude', 'pi'].includes(provider))
    return { permissionMode: 'ask', readOnly: true };
  return { permissionMode: provider === 'pi' && tier === 'auto' ? 'accept-edits' : tier, readOnly: false };
}

export interface EffectivePermissionState {
  /** What the person (or the stored session) asked for. */
  requested: AgentPermissionState;
  /** What the driver enforces after honest clamping. */
  effective: AgentPermissionState;
  /** The provider's own name for its running mode when it reports one (e.g. Claude `acceptEdits`). */
  reported: string | null;
  /** The pick is recorded but takes effect when the next turn starts (or after a relaunch). */
  pendingNextTurn: boolean;
  /** Why `effective` differs from `requested`; null when it does not. */
  fallbackReason: string | null;
  /** The mode the running process is actually in right now, while a pick is pending. */
  activeMode: AgentPermissionChoice | null;
}

export const PERMISSION_AGENT_IDS = ['codex', 'claude', 'opencode', 'qoder', 'kimi', 'qwen', 'pi', 'antigravity', 'grok', 'gemini'] as const;
export type PermissionAgentId = (typeof PERMISSION_AGENT_IDS)[number];
export type PermissionDriverId = 'codex' | 'claude' | 'antigravity' | 'grok' | 'opencode' | 'pi';

export interface AgentPermissionsSettings {
  /** Every agent's permission in terminals and new conversations, unless it has its own below. */
  defaultChoice: AgentPermissionChoice;
  /** Used by agents without an `auto` mode while `defaultChoice` is `auto`. */
  withoutAutoChoice: Exclude<AgentPermissionChoice, 'auto'>;
  /** Agents given their own permission instead of the all-agents one. */
  overrides: Partial<Record<PermissionAgentId, AgentPermissionChoice>>;
  /** Extra terminal launch arguments per CLI; hand-written permission flags here win over presets. */
  customArgs: Partial<Record<PermissionAgentId, string>>;
}

export const DEFAULT_AGENT_PERMISSIONS: Readonly<AgentPermissionsSettings> = Object.freeze({
  defaultChoice: 'ask', withoutAutoChoice: 'ask', overrides: {}, customArgs: {},
});

export const MAX_CUSTOM_ARGS_LENGTH = 4_096;

export function isAgentPermissionChoice(value: unknown): value is AgentPermissionChoice {
  return typeof value === 'string' && (AGENT_PERMISSION_CHOICES as readonly string[]).includes(value);
}

export function isAgentPermissionMode(value: unknown): value is AgentPermissionMode {
  return typeof value === 'string' && (AGENT_PERMISSION_MODES as readonly string[]).includes(value);
}

export function isPermissionAgentId(value: unknown): value is PermissionAgentId {
  return typeof value === 'string' && (PERMISSION_AGENT_IDS as readonly string[]).includes(value);
}

export function isLegacySessionPolicy(value: unknown): value is LegacySessionPolicy {
  return value === 'read-only' || value === 'workspace-write' || value === 'full-auto';
}

// --- Legacy migration ---

/** Lossless: `toLegacySessionPolicy(normalizeLegacyPolicy(p))` returns `p` for every legacy tier. */
export function normalizeLegacyPolicy(policy: LegacySessionPolicy): AgentPermissionState {
  switch (policy) {
    case 'read-only': return { permissionMode: 'ask', readOnly: true };
    case 'full-auto': return { permissionMode: 'full-access', readOnly: false };
    case 'workspace-write':
    default: return { permissionMode: 'ask', readOnly: false };
  }
}

/** The legacy tier closest to a state, for callers that still speak three tiers; never wider. */
export function toLegacySessionPolicy(permissionMode: AgentPermissionChoice, readOnly: boolean): LegacySessionPolicy {
  if (readOnly) return 'read-only';
  return permissionMode === 'full-access' ? 'full-auto' : 'workspace-write';
}

export function samePermissionState(a: AgentPermissionState, b: AgentPermissionState): boolean {
  return a.permissionMode === b.permissionMode && a.readOnly === b.readOnly;
}

/** An explicit state wins; otherwise the legacy tier is migrated; otherwise `ask`. */
export function permissionStateFrom(input: {
  permission?: Partial<AgentPermissionState> | null; policy?: unknown;
}): AgentPermissionState {
  const explicit = input.permission;
  if (explicit && isAgentPermissionChoice(explicit.permissionMode)) {
    return { permissionMode: explicit.permissionMode, readOnly: explicit.readOnly === true };
  }
  if (isLegacySessionPolicy(input.policy)) return normalizeLegacyPolicy(input.policy);
  return { permissionMode: 'ask', readOnly: false };
}

// --- Driver support matrix ---

export interface DriverPermissionSupport {
  /** Choices the driver enforces, `own` included when it can leave the agent on its config. */
  permissionModes: readonly AgentPermissionChoice[];
  /** The agent never stops to ask; there is no approval picker. */
  asksNoApprovals: boolean;
  supportsReadOnly: boolean;
  /** Toggling `readOnly` restarts the process (and resumes the conversation). */
  readOnlyNeedsRelaunch: boolean;
}

export const DRIVER_PERMISSION_SUPPORT: Readonly<Record<PermissionDriverId, DriverPermissionSupport>> = {
  codex: { permissionModes: ['own', 'ask', 'auto', 'full-access'], asksNoApprovals: false, supportsReadOnly: true, readOnlyNeedsRelaunch: false },
  claude: { permissionModes: ['own', 'ask', 'accept-edits', 'auto', 'full-access'], asksNoApprovals: false, supportsReadOnly: true, readOnlyNeedsRelaunch: false },
  antigravity: { permissionModes: ['own', 'ask', 'accept-edits', 'auto', 'full-access'], asksNoApprovals: false, supportsReadOnly: false, readOnlyNeedsRelaunch: false },
  grok: { permissionModes: ['own', 'ask', 'full-access'], asksNoApprovals: false, supportsReadOnly: false, readOnlyNeedsRelaunch: false },
  opencode: { permissionModes: ['own', 'ask', 'full-access'], asksNoApprovals: false, supportsReadOnly: true, readOnlyNeedsRelaunch: false },
  // Pi runs through AhaStudio's RPC bridge extension for per-call approval / boundary gating;
  // read-only also restricts Pi's CLI tool set (`--tools read,grep,find,ls --no-mcp`), requiring a relaunch.
  pi: { permissionModes: ['own', 'ask', 'accept-edits', 'full-access'], asksNoApprovals: false, supportsReadOnly: true, readOnlyNeedsRelaunch: true },
};

export interface ClampedPermission {
  state: AgentPermissionState;
  fallbackReason: string | null;
}

/**
 * The state a surface really runs for a requested one. Never widens: an unsupported mode or
 * read-only falls back to asking, and a sandboxed worker never runs on the agent's own config.
 */
export function clampPermissionChoice(
  support: Pick<DriverPermissionSupport, 'permissionModes' | 'supportsReadOnly' | 'asksNoApprovals'>,
  requested: AgentPermissionState,
  scope: PermissionExecutionScope = 'direct',
): ClampedPermission {
  const reasons: string[] = [];
  let mode = requested.permissionMode;
  let readOnly = requested.readOnly;
  if (scope === 'sandboxed-worker' && mode === 'own') {
    mode = 'ask';
    reasons.push('own_not_allowed_for_worker');
  }
  if (support.asksNoApprovals) {
    const only = support.permissionModes[0] ?? 'full-access';
    if (mode !== only) {
      if (!readOnly && mode !== 'full-access' && support.supportsReadOnly) {
        // Asking is impossible here; read-only tools are the nearest state that is not wider.
        readOnly = true;
        reasons.push('asks_no_approvals_read_only');
      } else if (mode !== 'full-access') {
        reasons.push('asks_no_approvals');
      }
      mode = only;
    }
  } else if (!support.permissionModes.includes(mode)) {
    reasons.push(`unsupported_mode:${mode}`);
    mode = support.permissionModes.includes('ask') ? 'ask' : (support.permissionModes.find((m) => m !== 'own') ?? 'own');
  }
  if (readOnly && !support.supportsReadOnly) {
    readOnly = false;
    if (mode !== 'ask' && support.permissionModes.includes('ask')) mode = 'ask';
    reasons.push('read_only_unsupported');
  }
  return { state: { permissionMode: mode, readOnly }, fallbackReason: reasons.length ? reasons.join(',') : null };
}

export function effectivePermissionState(input: {
  requested: AgentPermissionState; effective?: AgentPermissionState; reported?: string | null;
  pendingNextTurn?: boolean; fallbackReason?: string | null; activeMode?: AgentPermissionChoice | null;
}): EffectivePermissionState {
  return {
    requested: { ...input.requested },
    effective: { ...(input.effective ?? input.requested) },
    reported: input.reported ?? null,
    pendingNextTurn: input.pendingNextTurn === true,
    fallbackReason: input.fallbackReason ?? null,
    activeMode: input.activeMode ?? null,
  };
}

// --- Settings ---

export function normalizeAgentPermissionsSettings(value: unknown): AgentPermissionsSettings {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const overrides: AgentPermissionsSettings['overrides'] = {};
  for (const [agent, choice] of Object.entries(recordOf(raw.overrides))) {
    if (isPermissionAgentId(agent) && isAgentPermissionChoice(choice)) overrides[agent] = choice;
  }
  const customArgs: AgentPermissionsSettings['customArgs'] = {};
  for (const [agent, args] of Object.entries(recordOf(raw.customArgs))) {
    if (isPermissionAgentId(agent) && typeof args === 'string' && validCustomArgs(args)) {
      const trimmed = args.trim();
      if (trimmed) customArgs[agent] = trimmed;
    }
  }
  const withoutAuto = raw.withoutAutoChoice;
  return {
    defaultChoice: isAgentPermissionChoice(raw.defaultChoice) ? raw.defaultChoice : DEFAULT_AGENT_PERMISSIONS.defaultChoice,
    withoutAutoChoice: isAgentPermissionChoice(withoutAuto) && withoutAuto !== 'auto' ? withoutAuto : DEFAULT_AGENT_PERMISSIONS.withoutAutoChoice,
    overrides,
    customArgs,
  };
}

/** Strict parse for person-only IPC: unknown keys or values are refused, not dropped. */
export function parseAgentPermissionsSettings(value: unknown): { ok: true; value: AgentPermissionsSettings } | { ok: false; error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'agentPermissions must be an object' };
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!['defaultChoice', 'withoutAutoChoice', 'overrides', 'customArgs'].includes(key)) return { ok: false, error: `unknown key ${key}` };
  }
  if (!isAgentPermissionChoice(raw.defaultChoice)) return { ok: false, error: 'invalid defaultChoice' };
  if (!isAgentPermissionChoice(raw.withoutAutoChoice) || raw.withoutAutoChoice === 'auto') return { ok: false, error: 'invalid withoutAutoChoice' };
  for (const field of ['overrides', 'customArgs'] as const) {
    const entry = raw[field];
    if (entry === undefined) continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, error: `${field} must be an object` };
    for (const [agent, item] of Object.entries(entry)) {
      if (!isPermissionAgentId(agent)) return { ok: false, error: `unknown agent ${agent} in ${field}` };
      if (field === 'overrides' && !isAgentPermissionChoice(item)) return { ok: false, error: `invalid override for ${agent}` };
      if (field === 'customArgs' && (typeof item !== 'string' || !validCustomArgs(item))) return { ok: false, error: `invalid customArgs for ${agent}` };
    }
  }
  return { ok: true, value: normalizeAgentPermissionsSettings(raw) };
}

function validCustomArgs(args: string): boolean {
  // eslint-disable-next-line no-control-regex
  return args.length <= MAX_CUSTOM_ARGS_LENGTH && !/[\x00-\x08\x0A-\x1F\x7F]/u.test(args);
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export type AgentPermissionSource = 'agent' | 'all' | 'without-auto';

/**
 * Stored intent for one agent; each consuming surface then clamps it to what it supports.
 * `supportsAuto` says whether this surface offers `auto` (agents without it follow `withoutAutoChoice`).
 */
export function resolveAgentPermission(
  agent: PermissionAgentId,
  settings: AgentPermissionsSettings | null | undefined,
  supportsAuto = true,
): { choice: AgentPermissionChoice; source: AgentPermissionSource } {
  const normalized = normalizeAgentPermissionsSettings(settings);
  const override = normalized.overrides[agent];
  if (override) return { choice: override, source: 'agent' };
  if (normalized.defaultChoice === 'auto' && !supportsAuto) return { choice: normalized.withoutAutoChoice, source: 'without-auto' };
  return { choice: normalized.defaultChoice, source: 'all' };
}

/** Sets the all-agents choice; switching to `auto` keeps agents without it on the previous choice. */
export function applyAllAgentsPermission(
  settings: AgentPermissionsSettings | null | undefined,
  choice: AgentPermissionChoice,
  withoutAutoChoice?: Exclude<AgentPermissionChoice, 'auto'>,
): AgentPermissionsSettings {
  const current = normalizeAgentPermissionsSettings(settings);
  let without = current.withoutAutoChoice;
  if (withoutAutoChoice) without = withoutAutoChoice;
  else if (choice === 'auto' && current.defaultChoice !== 'auto') without = current.defaultChoice;
  return { ...current, overrides: { ...current.overrides }, customArgs: { ...current.customArgs }, defaultChoice: choice, withoutAutoChoice: without };
}

/** Sets agents' own choices; `'default'` makes them follow the all-agents choice again. */
export function applyAgentPermissionOverrides(
  settings: AgentPermissionsSettings | null | undefined,
  agents: readonly PermissionAgentId[],
  choice: AgentPermissionChoice | 'default',
): AgentPermissionsSettings {
  const current = normalizeAgentPermissionsSettings(settings);
  const overrides = { ...current.overrides };
  for (const agent of agents) {
    if (choice === 'default') delete overrides[agent];
    else overrides[agent] = choice;
  }
  return { ...current, overrides, customArgs: { ...current.customArgs } };
}

/** Agents whose own choice differs from the all-agents one (for the "follow all" reminder). */
export function overriddenAgents(settings: AgentPermissionsSettings | null | undefined): PermissionAgentId[] {
  const current = normalizeAgentPermissionsSettings(settings);
  return PERMISSION_AGENT_IDS.filter((agent) => current.overrides[agent] !== undefined && current.overrides[agent] !== current.defaultChoice);
}

/** New desktop conversations: stored intent, clamped to the driver. */
export function resolveDriverPermission(
  driver: PermissionDriverId,
  settings: AgentPermissionsSettings | null | undefined,
  readOnly = false,
  scope: PermissionExecutionScope = 'direct',
): ClampedPermission & { source: AgentPermissionSource } {
  const support = DRIVER_PERMISSION_SUPPORT[driver];
  const { choice, source } = resolveAgentPermission(driver, settings, support.permissionModes.includes('auto'));
  return { ...clampPermissionChoice(support, { permissionMode: choice, readOnly }, scope), source };
}

// --- Terminal CLI recipes ---

interface TerminalRecipe extends Partial<Record<AgentPermissionMode, readonly string[]>> {
  readOnly?: readonly string[];
}

/**
 * Flags AhaStudio adds to a terminal CLI per choice. Every Ask recipe states its constraint
 * explicitly so the agent's own config cannot widen it; `own` adds nothing.
 */
export const TERMINAL_PERMISSION_ARGS: Readonly<Record<PermissionAgentId, TerminalRecipe>> = {
  claude: {
    ask: ['--permission-mode', 'default'],
    'accept-edits': ['--permission-mode', 'acceptEdits'],
    auto: ['--permission-mode', 'auto'],
    'full-access': ['--dangerously-skip-permissions'],
    readOnly: ['--permission-mode', 'plan'],
  },
  codex: {
    ask: ['-a', 'on-request', '-s', 'workspace-write', '-c', 'approvals_reviewer="user"'],
    auto: ['-a', 'on-request', '-s', 'workspace-write', '-c', 'approvals_reviewer="auto_review"'],
    'full-access': ['--dangerously-bypass-approvals-and-sandbox'],
    readOnly: ['-a', 'on-request', '-s', 'read-only', '-c', 'approvals_reviewer="user"'],
  },
  antigravity: {
    ask: ['--mode', 'default'],
    'accept-edits': ['--mode', 'accept-edits'],
    auto: ['--mode', 'auto'],
    'full-access': ['--dangerously-skip-permissions'],
  },
  grok: {
    ask: ['--permission-mode', 'default'],
    'full-access': ['--permission-mode', 'bypassPermissions'],
  },
  // Kimi's --yolo still asks when needed; --auto is its never-ask mode.
  kimi: { 'full-access': ['--auto'] },
  qwen: {
    ask: ['--approval-mode', 'default'],
    'accept-edits': ['--approval-mode', 'auto-edit'],
    'full-access': ['--approval-mode', 'yolo'],
    readOnly: ['--approval-mode', 'plan'],
  },
  qoder: { 'full-access': ['--dangerously-skip-permissions'] },
  gemini: {
    ask: ['--approval-mode', 'default'],
    'accept-edits': ['--approval-mode', 'auto_edit'],
    'full-access': ['--approval-mode', 'yolo'],
  },
  opencode: {},
  pi: { readOnly: ['--tools', 'read,grep,find,ls', '--no-mcp'] },
};

export function terminalPermissionSupport(agent: PermissionAgentId): DriverPermissionSupport {
  const recipe = TERMINAL_PERMISSION_ARGS[agent];
  return {
    permissionModes: ['own', ...AGENT_PERMISSION_MODES.filter((mode) => recipe[mode] !== undefined)],
    asksNoApprovals: false,
    supportsReadOnly: recipe.readOnly !== undefined,
    readOnlyNeedsRelaunch: true,
  };
}

/** The preset flags for a terminal launch; an unsupported choice falls back to Ask, or to nothing. */
export function terminalPermissionArgs(agent: PermissionAgentId, state: AgentPermissionState): string[] {
  const recipe = TERMINAL_PERMISSION_ARGS[agent];
  if (state.readOnly && recipe.readOnly) return [...recipe.readOnly];
  if (state.permissionMode === 'own') return [];
  return [...(recipe[state.permissionMode] ?? recipe.ask ?? [])];
}

export interface TerminalPermissionLaunch {
  /** Preset flags followed by the person's own custom arguments. */
  args: string[];
  /** True when the custom arguments set a permission themselves, so no preset was added. */
  customArgsSetPermission: boolean;
  notice: string | null;
  choice: AgentPermissionChoice;
}

/**
 * Terminal launch arguments for a CLI. Hand-written permission flags in `customArgs` win over the
 * preset, except Claude's bypass switch: that is dropped from the final argv for a non-sandboxed
 * POSIX root (Claude refuses it). Pi's unavailable ask mode becomes an explicit read-only tool set.
 */
export function planTerminalPermissionLaunch(input: {
  agent: PermissionAgentId;
  settings: AgentPermissionsSettings | null | undefined;
  /** A session's own state (terminal handoff); otherwise the stored intent for the agent. */
  state?: AgentPermissionState;
  platform?: string;
  isRoot?: boolean;
  env?: readonly (Readonly<Record<string, string | undefined>> | undefined)[];
}): TerminalPermissionLaunch {
  const settings = normalizeAgentPermissionsSettings(input.settings);
  const support = terminalPermissionSupport(input.agent);
  const requested = input.state ?? {
    permissionMode: resolveAgentPermission(input.agent, settings, support.permissionModes.includes('auto')).choice,
    readOnly: false,
  };
  const customText = settings.customArgs[input.agent] ?? '';
  const custom = tokenizeCustomArgs(customText, input.platform ?? 'linux');
  const customArgsSetPermission = agentArgsSetPermission(input.agent, customText);
  const piCannotAsk = input.agent === 'pi' && !requested.readOnly && !customArgsSetPermission &&
    requested.permissionMode !== 'own' && requested.permissionMode !== 'full-access';
  const preset = customArgsSetPermission ? [] : piCannotAsk
    ? [...TERMINAL_PERMISSION_ARGS.pi.readOnly!]
    : terminalPermissionArgs(input.agent, requested);
  let notice: string | null = piCannotAsk
    ? '\r\n[AhaStudio] Pi 无法在每次工具调用前逐项确认，已限制为只读工具 read/grep/find/ls 并禁用 MCP；如需写入，请明确选择「完全访问」或「沿用 CLI 配置」。\r\n'
    : null;
  // Root bypass filtering applies after custom arguments too: hand-writing the flag cannot evade it.
  const assembled = [...preset, ...custom];
  const root = planClaudeRootLaunch({
    agent: input.agent, presetArgs: assembled, isRoot: input.isRoot === true, platform: input.platform ?? 'linux', env: input.env ?? [],
  });
  if (root) notice = [notice, root.notice].filter(Boolean).join('');
  return { args: root?.presetArgs ?? assembled, customArgsSetPermission, notice, choice: requested.permissionMode };
}

export const CLAUDE_ROOT_BYPASS_NOTICE =
  '\r\n[AhaStudio] Claude Code 以 root 身份运行时不接受「完全访问」，已去掉 --dangerously-skip-permissions，按 Claude 自身的权限默认值启动。'
  + '如需消除此提示，请在设置中为 Claude 选择其他权限。\r\n';
// Claude allows bypass as root inside a declared sandbox; AhaStudio never sets these itself.
const CLAUDE_ROOT_SANDBOX_ENV = ['IS_SANDBOX', 'CLAUDE_CODE_BUBBLEWRAP'] as const;

/** Drops Claude's bypass switch from the final argv for a non-sandboxed POSIX root. */
export function planClaudeRootLaunch(input: {
  agent: PermissionAgentId; presetArgs: readonly string[]; isRoot: boolean; platform: string;
  env: readonly (Readonly<Record<string, string | undefined>> | undefined)[];
}): { presetArgs: string[]; notice: string } | null {
  if (input.agent !== 'claude' || !input.isRoot || input.platform === 'win32') return null;
  if (input.env.some((env) => CLAUDE_ROOT_SANDBOX_ENV.some((name) => env?.[name]))) return null;
  if (!input.presetArgs.includes('--dangerously-skip-permissions')) return null;
  return { presetArgs: input.presetArgs.filter((arg) => arg !== '--dangerously-skip-permissions'), notice: CLAUDE_ROOT_BYPASS_NOTICE };
}

// --- Custom-argument lexing (POSIX / PowerShell / cmd) ---

export type PermissionArgsGrammar = 'posix' | 'powershell' | 'cmd';
export const PERMISSION_ARGS_GRAMMARS: readonly PermissionArgsGrammar[] = ['posix', 'powershell', 'cmd'];
export type TokenizeResult = { ok: true; tokens: string[] } | { ok: false; error: string };

/** POSIX-style quotes and escapes only: no expansion, substitution, globbing, or home paths. */
function tokenizePosix(value: string): TokenizeResult {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < value.length && '$`"\\\n'.includes(value[i + 1]!)) {
        current += value[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === '\\' && i + 1 < value.length) {
      current += value[i + 1];
      inToken = true;
      i += 1;
    } else if (/\s/u.test(ch)) {
      if (inToken) tokens.push(current);
      current = '';
      inToken = false;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote) return { ok: false, error: 'Unclosed quote in arguments.' };
  if (inToken) tokens.push(current);
  return { ok: true, tokens };
}

function tokenizeWindows(value: string, shell: 'powershell' | 'cmd'): TokenizeResult {
  const escape = shell === 'cmd' ? '^' : '`';
  const tokens: string[] = [];
  let token = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === escape && i + 1 < value.length && !(shell === 'cmd' && quote === '"') && !(shell === 'powershell' && quote === "'")) {
      token += value[i + 1];
      started = true;
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        if (shell === 'powershell' && quote === "'" && value[i + 1] === "'") {
          token += "'";
          i += 1;
        } else {
          quote = null;
        }
      } else {
        token += ch;
      }
      continue;
    }
    // cmd treats single quotes literally.
    if (ch === '"' || (ch === "'" && shell === 'powershell')) {
      quote = ch;
      started = true;
    } else if (/\s/u.test(ch)) {
      if (started) tokens.push(token);
      token = '';
      started = false;
    } else {
      token += ch;
      started = true;
    }
  }
  if (quote) return { ok: false, error: 'Unclosed quote in arguments.' };
  if (started) tokens.push(token);
  return { ok: true, tokens };
}

export function tokenizePermissionArgs(value: string, grammar: PermissionArgsGrammar): TokenizeResult {
  return grammar === 'posix' ? tokenizePosix(value) : tokenizeWindows(value, grammar);
}

/** Custom arguments as argv for a direct spawn: PowerShell rules on Windows, POSIX elsewhere. */
export function tokenizeCustomArgs(value: string, platform: string): string[] {
  const parsed = tokenizePermissionArgs(value.trim(), platform === 'win32' ? 'powershell' : 'posix');
  return parsed.ok ? parsed.tokens : [];
}

const CODEX_PERMISSION_CONFIG_ROOTS = ['approval_policy', 'sandbox_mode', 'approvals_reviewer', 'sandbox_workspace_write'] as const;

const CLAUDE_PERMISSION_OPTIONS = [
  '--permission-mode', '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--permission-prompt-tool',
  '--permission-prompts', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools',
];

/** Flags that set a permission themselves: a preset added next to them would conflict. */
const PERMISSION_CARRIERS: Readonly<Record<PermissionAgentId, readonly string[]>> = {
  claude: CLAUDE_PERMISSION_OPTIONS,
  codex: ['-a', '--ask-for-approval', '-s', '--sandbox', '--yolo', '--full-auto', '--dangerously-bypass-approvals-and-sandbox', '--approve-for-me'],
  grok: ['--permission-mode', '--always-approve', '--yolo', '--dangerously-skip-permissions'],
  // agy parses Go flags, accepting single-dash spellings of multi-letter names.
  antigravity: ['--mode', '-mode', '--dangerously-skip-permissions', '-dangerously-skip-permissions'],
  // Kimi rejects --yolo (and its aliases) combined with --auto.
  kimi: ['-y', '--yolo', '--yes', '--auto-approve', '--auto'],
  qwen: ['--approval-mode', '-y', '--yolo'],
  gemini: ['--approval-mode', '-y', '--yolo'],
  qoder: ['--dangerously-skip-permissions', '--yolo'],
  opencode: [],
  pi: ['--tools', '--no-tools'],
};

/** Options whose next word is their value, so a flag-looking value is never read as a carrier. */
const VALUE_OPTIONS: Readonly<Record<PermissionAgentId, readonly string[]>> = {
  claude: [
    '--permission-mode', '--permission-prompt-tool', '--model', '--effort', '--append-system-prompt', '--system-prompt',
    '--settings', '--resume', '-r', '--session-id', '--mcp-config', '--add-dir', '--allowedTools', '--allowed-tools',
    '--disallowedTools', '--disallowed-tools', '--tools', '--betas', '--plugin-dir', '--output-format', '--input-format',
    '--fallback-model', '--agents', '--setting-sources',
  ],
  codex: ['-a', '--ask-for-approval', '-s', '--sandbox', '-c', '--config', '-m', '--model', '--local-provider', '--enable', '--disable', '-p', '--profile', '-C', '--cd', '-i', '--image'],
  grok: ['--permission-mode', '--model', '-m', '--resume'],
  antigravity: ['--mode', '-mode', '--model', '--conversation'],
  kimi: ['--model', '-m', '--work-dir', '-w'],
  qwen: ['--approval-mode', '--model', '-m'],
  gemini: ['--approval-mode', '--model', '-m'],
  qoder: ['--model', '-m'],
  opencode: ['--model', '-m', '--session', '-s', '--agent'],
  pi: ['--tools', '--model', '--session', '--provider'],
};
const CLAUDE_VARIADIC = ['--tools', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools', '--add-dir', '--mcp-config', '--betas', '--plugin-dir'];

function optionName(agent: PermissionAgentId, token: string): string {
  // Packed short values (`-aon-request`, `-mgpt-5`); agy's single-dash names are whole words.
  if (agent !== 'antigravity' && ((agent === 'codex' && /^-[acs].+/u.test(token)) || /^-m.+/u.test(token))) return token.slice(0, 2);
  return token.split('=', 1)[0]!;
}

function isCodexPermissionConfig(value: string | undefined): boolean {
  if (!value?.includes('=')) return false;
  const root = value.slice(0, value.indexOf('=')).trim().split('.')[0];
  return CODEX_PERMISSION_CONFIG_ROOTS.some((key) => key === root);
}

/** Indices of tokens that set a permission, honoring `--`, option values, and Claude variadics. */
export function permissionCarrierIndices(agent: PermissionAgentId, tokens: readonly string[]): number[] {
  const carriers = new Set(PERMISSION_CARRIERS[agent]);
  const values = new Set(VALUE_OPTIONS[agent]);
  const found: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '--') break;
    if (!token.startsWith('-')) continue;
    const name = optionName(agent, token);
    const inline = token !== name;
    const value = inline ? token.slice(name.length + (token[name.length] === '=' ? 1 : 0)) : tokens[i + 1];
    if (carriers.has(name) || (agent === 'codex' && (name === '-c' || name === '--config') && isCodexPermissionConfig(value))) {
      found.push(i);
    }
    if (!values.has(name) || inline || value === undefined || value.startsWith('-')) continue;
    i += 1;
    if (agent === 'claude' && CLAUDE_VARIADIC.includes(name)) {
      while (tokens[i + 1] !== undefined && !tokens[i + 1]!.startsWith('-')) i += 1;
    }
  }
  return found;
}

/** True when the text sets a permission under any of the three shell grammars. */
export function agentArgsSetPermission(agent: PermissionAgentId, text: string | null | undefined): boolean {
  const value = text?.trim() ?? '';
  if (!value) return false;
  return PERMISSION_ARGS_GRAMMARS.some((grammar) => {
    const parsed = tokenizePermissionArgs(value, grammar);
    return parsed.ok && permissionCarrierIndices(agent, parsed.tokens).length > 0;
  });
}

function quotePosixArg(value: string): string {
  if (value && /^[A-Za-z0-9_@%+=:,./-]+$/u.test(value)) return value;
  return `'${value.replace(/'/gu, `'"'"'`)}'`;
}

function quotePowerShellArg(value: string): string {
  if (value && /^[A-Za-z0-9_@%+=:,./\\-]+$/u.test(value)) return value;
  return `'${value.replace(/'/gu, "''")}'`;
}

/**
 * Lifts an exact preset recipe out of custom arguments into a stored choice, keeping the rest of
 * the text. Anything else that sets a permission leaves the text whole (choice null).
 */
export function liftPermissionArgsFromCustomArgs(
  agent: PermissionAgentId, text: string | null | undefined, platform?: string,
): { choice: AgentPermissionChoice | null; readOnly: boolean; args: string } {
  const original = text?.trim() ?? '';
  const win32 = platform === 'win32';
  const parsed = tokenizePermissionArgs(original, win32 ? 'powershell' : 'posix');
  if (!original || !parsed.ok) return { choice: null, readOnly: false, args: original };
  const recipe = TERMINAL_PERMISSION_ARGS[agent];
  const candidates: { choice: AgentPermissionChoice; readOnly: boolean; words: readonly string[] }[] = [
    ...(recipe.readOnly ? [{ choice: 'ask' as const, readOnly: true, words: recipe.readOnly }] : []),
    ...AGENT_PERMISSION_MODES.flatMap((mode) => recipe[mode] ? [{ choice: mode, readOnly: false, words: recipe[mode]! }] : []),
  ].sort((a, b) => b.words.length - a.words.length);
  const tokens = parsed.tokens;
  const terminator = tokens.indexOf('--');
  const limit = terminator < 0 ? tokens.length : terminator;
  const quote = win32 ? quotePowerShellArg : quotePosixArg;
  for (const candidate of candidates) {
    for (let start = 0; start + candidate.words.length <= limit; start += 1) {
      if (!candidate.words.every((word, offset) => tokens[start + offset] === word)) continue;
      const rest = [...tokens.slice(0, start), ...tokens.slice(start + candidate.words.length)];
      if (permissionCarrierIndices(agent, rest).length > 0) return { choice: null, readOnly: false, args: original };
      // The recipe must start at an option boundary, not inside another option's value.
      if (!permissionCarrierIndices(agent, tokens).includes(start)) continue;
      return { choice: candidate.choice, readOnly: candidate.readOnly, args: rest.map(quote).join(' ') };
    }
  }
  return { choice: null, readOnly: false, args: original };
}

// --- Codex ---

export interface CodexPermissionPolicy {
  approvalPolicy: 'on-request' | 'never';
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** Omitted for `never`: it asks no one, and an explicit reviewer can fail a managed requirement. */
  approvalsReviewer?: 'user' | 'auto_review';
}

/**
 * Codex thread/turn policy for a state, or null for `own` (Codex keeps its own config). A sandboxed
 * worker never leaves the workspace sandbox: its full access only stops the prompts.
 */
export function codexPermissionPolicy(state: AgentPermissionState, scope: PermissionExecutionScope): CodexPermissionPolicy | null {
  const mode = scope === 'sandboxed-worker' && state.permissionMode === 'own' ? 'ask' : state.permissionMode;
  if (state.readOnly) {
    return { approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: mode === 'auto' ? 'auto_review' : 'user' };
  }
  switch (mode) {
    case 'own': return null;
    case 'auto': return { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' };
    case 'full-access':
      return scope === 'direct'
        ? { approvalPolicy: 'never', sandbox: 'danger-full-access' }
        : { approvalPolicy: 'never', sandbox: 'workspace-write' };
    case 'ask':
    case 'accept-edits':
    default:
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' };
  }
}

export const CODEX_SANDBOX_TYPE: Readonly<Record<CodexPermissionPolicy['sandbox'], string>> = {
  'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess',
};

export interface CodexWorkspaceSandbox {
  type: 'workspaceWrite';
  writableRoots: string[];
  networkAccess: boolean;
  excludeTmpdirEnvVar: boolean;
  excludeSlashTmp: boolean;
}

/**
 * The person's own `sandbox_workspace_write` projected onto a turn's sandbox, from Codex
 * `config/read` + `configRequirements/read` answers. Undefined on Windows, under managed
 * requirements, or when the answers cannot be read: then Codex compiles the sandbox itself.
 */
export function projectCodexAutoSandbox(input: { config: unknown; requirements: unknown; platform: string }): CodexWorkspaceSandbox | undefined {
  if (input.platform === 'win32') return undefined;
  const requirements = recordOf(input.requirements);
  if (!('requirements' in requirements) || requirements.requirements !== null) return undefined;
  const config = recordOf(recordOf(input.config).config);
  const workspace = recordOf(config.sandbox_workspace_write);
  const roots = Array.isArray(workspace.writable_roots) ? workspace.writable_roots.filter((root): root is string => typeof root === 'string') : [];
  return {
    type: 'workspaceWrite',
    writableRoots: [...new Set(roots)],
    networkAccess: workspace.network_access === true,
    excludeTmpdirEnvVar: workspace.exclude_tmpdir_env_var === true,
    excludeSlashTmp: workspace.exclude_slash_tmp === true,
  };
}

/** A JSON-RPC error that means the server does not know the method (older Codex builds). */
export function isMethodNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; message?: unknown };
  if (record.code === -32601) return true;
  return typeof record.message === 'string' && /method not found|unknown method|unknown variant|not supported|unsupported/iu.test(record.message);
}

export interface CodexAutoReviewDenial {
  summary: string;
  rationale: string | null;
  threadId: string;
  /** The review as `thread/approveGuardianDeniedAction` takes it; null when it cannot be rebuilt. */
  event: Record<string, unknown> | null;
}

const APPROVABLE_REVIEW_ACTIONS = new Set(['command', 'execve', 'applyPatch', 'networkAccess', 'mcpToolCall']);
const REVIEW_ENUM_FIELDS = new Set(['type', 'source', 'protocol']);
const snakeCase = (key: string): string => key.replace(/[A-Z]/gu, (c) => `_${c.toLowerCase()}`);
const nonEmpty = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

function reviewActionSummary(action: Record<string, unknown>): string | null {
  switch (action.type) {
    case 'command': return nonEmpty(action.command);
    case 'execve': {
      const argv = Array.isArray(action.argv) ? action.argv.filter((a): a is string => typeof a === 'string') : [];
      return argv.length ? argv.join(' ') : nonEmpty(action.program);
    }
    case 'applyPatch': {
      const files = Array.isArray(action.files) ? action.files : [];
      return files.length === 1 && typeof files[0] === 'string' ? `apply_patch touching ${files[0]}` : `apply_patch touching ${files.length} files`;
    }
    case 'networkAccess': return nonEmpty(action.target) && `network access to ${nonEmpty(action.target)}`;
    case 'mcpToolCall': return `MCP ${String(action.toolName ?? '')} on ${String(action.connectorName ?? action.server ?? '')}`;
    default: return null;
  }
}

/** A denied auto review from `item/autoApprovalReview/completed` params; null for anything else. */
export function readCodexAutoReviewDenial(params: unknown): CodexAutoReviewDenial | null {
  const notification = recordOf(params);
  const review = recordOf(notification.review);
  const action = recordOf(notification.action);
  const threadId = nonEmpty(notification.threadId);
  if (!threadId || review.status !== 'denied' || typeof action.type !== 'string') return null;
  const rationale = nonEmpty(review.rationale);
  const reviewId = nonEmpty(notification.reviewId);
  const approvable = APPROVABLE_REVIEW_ACTIONS.has(action.type)
    ? Object.fromEntries(Object.entries(action).map(([key, value]) => [
      snakeCase(key), REVIEW_ENUM_FIELDS.has(key) && typeof value === 'string' ? snakeCase(value) : value,
    ]))
    : null;
  return {
    summary: stripAnsiControl(reviewActionSummary(action) ?? 'an action') ?? 'an action',
    rationale: rationale ? (stripAnsiControl(rationale) ?? null) : null,
    threadId,
    event: approvable && reviewId ? {
      id: reviewId,
      ...(nonEmpty(notification.targetItemId) ? { target_item_id: notification.targetItemId } : {}),
      turn_id: nonEmpty(notification.turnId) ?? '',
      started_at_ms: notification.startedAtMs,
      ...(typeof notification.completedAtMs === 'number' ? { completed_at_ms: notification.completedAtMs } : {}),
      status: 'denied',
      ...(nonEmpty(review.riskLevel) ? { risk_level: review.riskLevel } : {}),
      ...(nonEmpty(review.userAuthorization) ? { user_authorization: review.userAuthorization } : {}),
      ...(rationale ? { rationale } : {}),
      action: approvable,
    } : null,
  };
}

// --- Claude ---

export type ClaudeNativePermissionMode = 'plan' | 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'dontAsk';

export interface ClaudePermissionPlan {
  /** `--permission-mode` at launch and the live target; null for `own` (Claude keeps its settings). */
  mode: ClaudeNativePermissionMode | null;
  /** Pass `--allow-dangerously-skip-permissions` so bypass can be switched on live (direct only). */
  allowBypass: boolean;
  /** The host answers ordinary tool prompts itself (a sandboxed worker's full access). */
  hostAutoAllow: boolean;
  /** The read-only PreToolUse guard denies file writes and ExitPlanMode. */
  readOnlyGuard: boolean;
}

/** A sandboxed worker never runs Claude's bypass mode: its full access is native `auto` behind the boundary hook. */
export function claudePermissionPlan(state: AgentPermissionState, scope: PermissionExecutionScope): ClaudePermissionPlan {
  const direct = scope === 'direct';
  if (state.readOnly) return { mode: 'plan', allowBypass: direct, hostAutoAllow: false, readOnlyGuard: true };
  switch (state.permissionMode) {
    case 'own': return direct
      ? { mode: null, allowBypass: true, hostAutoAllow: false, readOnlyGuard: false }
      : { mode: 'default', allowBypass: false, hostAutoAllow: false, readOnlyGuard: false };
    case 'accept-edits': return { mode: 'acceptEdits', allowBypass: direct, hostAutoAllow: false, readOnlyGuard: false };
    case 'auto': return { mode: 'auto', allowBypass: direct, hostAutoAllow: false, readOnlyGuard: false };
    case 'full-access': return direct
      ? { mode: 'bypassPermissions', allowBypass: true, hostAutoAllow: true, readOnlyGuard: false }
      : { mode: 'auto', allowBypass: false, hostAutoAllow: false, readOnlyGuard: false };
    case 'ask':
    default: return { mode: 'default', allowBypass: direct, hostAutoAllow: false, readOnlyGuard: false };
  }
}

/** The 5-choice state Claude reports for its native mode (`plan` reads as read-only). */
export function permissionChoiceForClaudeMode(mode: string | null | undefined): AgentPermissionState | null {
  switch (mode) {
    case 'plan': return { permissionMode: 'ask', readOnly: true };
    case 'default': return { permissionMode: 'ask', readOnly: false };
    case 'acceptEdits': return { permissionMode: 'accept-edits', readOnly: false };
    case 'auto': return { permissionMode: 'auto', readOnly: false };
    case 'bypassPermissions':
    case 'dontAsk': return { permissionMode: 'full-access', readOnly: false };
    default: return null;
  }
}

/**
 * Why Claude refused a mode: `permanent` refusals (settings disable bypass/auto, restricted mode)
 * stick for the process; `transient` ones (the model or fast mode cannot run auto right now) retry.
 */
export function classifyClaudeModeRefusal(error: unknown): { kind: 'permanent' | 'transient'; code: string; retryAfterMs: number | null } | null {
  if (!(error instanceof Error)) return null;
  const data = recordOf((error as { data?: unknown }).data);
  const code = (typeof data.errorCode === 'string' ? data.errorCode : typeof data.error_code === 'string' ? data.error_code : '') || '';
  const message = error.message;
  if (code === 'bypass_disabled' || code === 'bypass_restricted' || code === 'bypass_not_launched'
    || /bypassPermissions.*(?:disabled by settings|not supported in restricted mode)|not launched with --(?:allow-)?dangerously-skip/iu.test(message)) {
    return { kind: 'permanent', code: code || 'bypass_disabled', retryAfterMs: null };
  }
  if (code === 'auto_mode_settings' || /auto mode disabled by settings/iu.test(message)) {
    return { kind: 'permanent', code: 'auto_mode_settings', retryAfterMs: null };
  }
  if (code === 'auto_mode_model' || /auto mode.*(?:not available|unsupported).*model|model.*does not support auto/iu.test(message)) {
    return { kind: 'transient', code: 'auto_mode_model', retryAfterMs: 60_000 };
  }
  if (code === 'auto_mode_fast_mode' || /fast[- ]mode/iu.test(message)) {
    return { kind: 'transient', code: 'auto_mode_fast_mode', retryAfterMs: 10_000 };
  }
  if (code.startsWith('auto_mode') || /Cannot set permission mode to auto/iu.test(message)) {
    return { kind: 'transient', code: code || 'auto_mode_unavailable', retryAfterMs: 60_000 };
  }
  return null;
}

// --- Approval presentation (anti-spoofing) ---

// eslint-disable-next-line no-control-regex
const ANSI_AND_CONTROL_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** Strips ANSI CSI/OSC sequences, control characters, and bidi overrides; undefined when empty. */
export function stripAnsiControl(value: unknown, maxLength = 4_000): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(ANSI_AND_CONTROL_RE, '').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}…` : cleaned;
}

/** Paths for an approval card: cleaned, deduplicated, with the blocked path first. */
export function presentationPaths(paths: readonly unknown[] | undefined, blockedPath?: unknown): string[] {
  const out: string[] = [];
  for (const raw of [blockedPath, ...(paths ?? [])]) {
    const value = stripAnsiControl(raw, 1_000);
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

// --- Sub-agent ceilings ---

/**
 * What a Swarm member or Workstream sub-agent may do without the person, least to most:
 * `read-only` reads and plans; `ask` runs only the read-only whitelist; `accept-edits` also gets
 * file edits confined to its own worktree; `autonomous` runs known worktree tools unasked. Every
 * tier stays inside the worktree sandbox and the hard boundaries; none is unsandboxed.
 */
export const WORKER_AUTONOMY_TIERS = ['read-only', 'ask', 'accept-edits', 'autonomous'] as const;
export type WorkerAutonomyTier = (typeof WORKER_AUTONOMY_TIERS)[number];
/** Per-agent policy cap values accepted by `swarm(add)` and `SpawnAgent` (never `own`). */
export type WorkerPolicyCap = LegacySessionPolicy | AgentPermissionMode;

export function isWorkerPolicyCap(value: unknown): value is WorkerPolicyCap {
  return isLegacySessionPolicy(value) || isAgentPermissionMode(value);
}

/** The coordinator / Orchestrator permission members inherit as their ceiling. */
export interface PermissionCeiling {
  /** Legacy three-tier view kept for older snapshots and readers; derived from `permission`. */
  policy: LegacySessionPolicy;
  network: boolean;
  /** Absent in snapshots written before the 5-choice model: `policy` is migrated on read. */
  permission?: AgentPermissionState;
}

function tierForState(state: AgentPermissionState): WorkerAutonomyTier {
  if (state.readOnly) return 'read-only';
  switch (state.permissionMode) {
    case 'full-access':
    case 'auto': return 'autonomous';
    case 'accept-edits': return 'accept-edits';
    default: return 'ask';
  }
}

function legacyPolicyForTier(tier: WorkerAutonomyTier): LegacySessionPolicy {
  return tier === 'read-only' ? 'read-only' : tier === 'autonomous' ? 'full-auto' : 'workspace-write';
}

/** A per-agent cap: legacy tiers keep their meaning (`workspace-write` = confined edits, no autonomy). */
function tierForCap(cap: unknown): WorkerAutonomyTier | null {
  if (cap === 'read-only') return 'read-only';
  if (cap === 'workspace-write') return 'accept-edits';
  if (cap === 'full-auto') return 'autonomous';
  if (isAgentPermissionChoice(cap)) return tierForState({ permissionMode: cap, readOnly: false });
  return null;
}

function lowerTier(a: WorkerAutonomyTier, b: WorkerAutonomyTier): WorkerAutonomyTier {
  return WORKER_AUTONOMY_TIERS.indexOf(a) <= WORKER_AUTONOMY_TIERS.indexOf(b) ? a : b;
}

/**
 * The ceiling a running coordinator conversation grants its members: its effective (clamped,
 * running) state, never its intent. A pick that has not landed yet (next turn or relaunch) counts
 * as `ask` until the driver runs it, so a pending escalation never reaches members early, and so
 * does a conversation still starting before its handshake reports a state. An inactive
 * conversation (stopped, failed, saved) uses its stored state, which is what it will launch with.
 */
export function snapshotRunningPermission(input: {
  permission?: Partial<AgentPermissionState> | null;
  policy?: unknown;
  effectivePermission?: EffectivePermissionState | null;
  network?: boolean;
  /** `starting` with no running state yet: the handshake has not confirmed anything. */
  status?: string;
}): Required<PermissionCeiling> {
  const intent = permissionStateFrom(input);
  const running = input.effectivePermission;
  let permission: AgentPermissionState = intent;
  if (!running && input.status === 'starting') {
    permission = { permissionMode: 'ask', readOnly: intent.readOnly };
  } else if (running) {
    const landed = !running.pendingNextTurn && samePermissionState(running.requested, intent);
    const idleAccepted = input.status === 'idle' && running.pendingNextTurn && samePermissionState(running.requested, intent) && !running.fallbackReason;
    permission = landed
      ? { permissionMode: running.effective.permissionMode, readOnly: running.effective.readOnly }
      : idleAccepted
        ? { permissionMode: running.requested.permissionMode, readOnly: running.requested.readOnly }
        : { permissionMode: 'ask', readOnly: intent.readOnly || running.effective.readOnly };
  }
  const tier = tierForState(permission);
  return { policy: legacyPolicyForTier(tier), network: input.network === true && !permission.readOnly, permission };
}

// Room threads are resumable only after a driver has acknowledged this selection.
// A preference, a pending transition and a missing report are not execution evidence.
export function snapshotRoomExecution(info: Parameters<typeof snapshotRunningPermission>[0]) {
  const report = info.effectivePermission;
  const requested = permissionStateFrom(info);
  const confirmed = !!report && !report.pendingNextTurn && samePermissionState(report.requested, requested)
    && typeof info.network === 'boolean';
  const { permission, network } = confirmed ? snapshotRunningPermission(info) : {
    permission: { permissionMode: 'ask' as const, readOnly: requested.readOnly || !!report?.effective.readOnly },
    network: false,
  };
  return { permission, network, confirmed };
}

export function sameCeiling(a: PermissionCeiling | null | undefined, b: PermissionCeiling | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.policy === b.policy && a.network === b.network
    && samePermissionState(permissionStateFrom(a), permissionStateFrom(b));
}

/**
 * The tier one sub-agent works at: the ceiling (a legacy-only snapshot migrated losslessly),
 * lowered by the agent's own read-only flag and cap, never raised by them.
 */
export function workerAutonomyTier(
  ceiling: { policy?: unknown; permission?: Partial<AgentPermissionState> | null } | null | undefined,
  agent: { readOnly?: boolean; policyCap?: unknown },
): WorkerAutonomyTier {
  if (agent.readOnly) return 'read-only';
  const state = permissionStateFrom({ permission: ceiling?.permission ?? null, policy: ceiling?.policy ?? 'workspace-write' });
  const tier = tierForState(state);
  const cap = tierForCap(agent.policyCap);
  return cap ? lowerTier(tier, cap) : tier;
}

export function legacyPolicyForWorkerTier(tier: WorkerAutonomyTier): LegacySessionPolicy {
  return legacyPolicyForTier(tier);
}

/**
 * The 5-choice permission state a sub-agent works at: preserves `auto` vs `full-access` inside the
 * `autonomous` tier so Codex workers run Guardian `auto_review` under `auto` and `never` only under
 * `full-access`.
 */
export function workerPermissionState(
  ceiling: { policy?: unknown; permission?: Partial<AgentPermissionState> | null } | null | undefined,
  agent: { readOnly?: boolean; policyCap?: unknown },
): AgentPermissionState {
  const tier = workerAutonomyTier(ceiling, agent);
  if (tier === 'read-only') return { permissionMode: 'ask', readOnly: true };
  if (tier === 'ask') return { permissionMode: 'ask', readOnly: false };
  if (tier === 'accept-edits') return { permissionMode: 'accept-edits', readOnly: false };
  const state = permissionStateFrom({ permission: ceiling?.permission ?? null, policy: ceiling?.policy ?? 'workspace-write' });
  const full = state.permissionMode === 'full-access'
    && (agent.policyCap === undefined || agent.policyCap === null || agent.policyCap === 'full-access' || agent.policyCap === 'full-auto');
  return { permissionMode: full ? 'full-access' : 'auto', readOnly: false };
}
