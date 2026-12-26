// Renderer mirror of the pure parts of electron/orchestration/agent-permissions.ts (the renderer may
// not runtime-import main-process modules). tests/agent-permissions-renderer.test.mjs keeps the two
// behaviorally equal; change both together. Presentation helpers for the Chinese UI follow at the end.
//
// Adapted from Orca (MIT, Copyright (c) 2026 Lovecast Inc.):
// - src/shared/agent-launch/permissions/tui-agent-permission-choice.ts
// - src/shared/agent-launch/permissions/tui-agent-permissions.ts
// - src/shared/agent-launch/permissions/agent-permission-args.ts
// - src/shared/agent-launch/permissions/tui-agent-permission-lift.ts
// - src/shared/source-control/ai/generation/commit-message-prompt.ts (POSIX tokenizer)
// - src/renderer/src/components/settings/agent-permission-settings-section.tsx (labels and copy)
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

// --- Presentation (Chinese UI; renderer only) ---

export const PERMISSION_CHOICE_LABELS: Readonly<Record<AgentPermissionChoice, string>> = {
  own: '沿用 CLI 配置',
  ask: '逐项确认',
  'accept-edits': '自动接受编辑',
  auto: '智能代审',
  'full-access': '完全访问',
};

export const READ_ONLY_LABEL = '只读保护';
export const READ_ONLY_DESCRIPTION = '只读取代码和规划，不改动任何文件';

export const PERMISSION_AGENT_LABELS: Readonly<Record<PermissionAgentId, string>> = {
  codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', qoder: 'Qoder', kimi: 'Kimi', qwen: 'Qwen Code',
  pi: 'Pi', antigravity: 'Antigravity', grok: 'Grok', gemini: 'Gemini CLI',
};

/** One line per choice; Codex full access is the only one that also leaves the OS sandbox. */
export function permissionChoiceDescription(choice: AgentPermissionChoice, agent?: string | null): string {
  switch (choice) {
    case 'own': return '不添加任何权限参数，按这个 CLI 自己的配置运行';
    case 'ask': return '可以编辑工作区，执行有风险的操作前先问你';
    case 'accept-edits': return '文件编辑自动通过，运行命令前仍会问你';
    case 'auto': return agent === 'codex'
      ? '由 Codex 智能代审判断每次请求，只把它拒绝的操作交给你'
      : '由 Agent 自己的审查器代为判断，只把有风险的操作交给你';
    case 'full-access': return agent === 'codex'
      ? '跳过审批并关闭沙箱：可以修改任意文件并访问网络'
      : '不再询问，直接执行读写与命令';
    default: return '';
  }
}

/** The pick warrants a warning tone (no approvals and no OS sandbox). */
export function isUnsandboxedChoice(choice: AgentPermissionChoice, agent?: string | null): boolean {
  return choice === 'full-access' && agent === 'codex';
}

export function isPermissionDriverId(value: unknown): value is PermissionDriverId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(DRIVER_PERMISSION_SUPPORT, value);
}

/**
 * What a CLI's own setting can hold: its desktop driver's choices when it has one (they also cover
 * its terminal launches), otherwise its terminal recipes.
 */
export function agentPermissionSupport(agent: PermissionAgentId): DriverPermissionSupport {
  return isPermissionDriverId(agent) ? DRIVER_PERMISSION_SUPPORT[agent] : terminalPermissionSupport(agent);
}

/** A session's support: the host-reported capabilities, else the static driver matrix. */
export function sessionPermissionSupport(input: {
  provider: string;
  capabilities?: { permissionModes?: readonly AgentPermissionChoice[]; asksNoApprovals?: boolean; supportsReadOnly?: boolean; readOnlyNeedsRelaunch?: boolean } | null;
}): DriverPermissionSupport {
  const fallback = isPermissionDriverId(input.provider) ? DRIVER_PERMISSION_SUPPORT[input.provider] : DRIVER_PERMISSION_SUPPORT.codex;
  const caps = input.capabilities;
  if (!caps?.permissionModes?.length) return fallback;
  return {
    permissionModes: [...caps.permissionModes],
    asksNoApprovals: caps.asksNoApprovals === true,
    supportsReadOnly: caps.supportsReadOnly === true,
    readOnlyNeedsRelaunch: caps.readOnlyNeedsRelaunch === true,
  };
}

/** A session's stored permission; older main processes report only the legacy tier. */
export function sessionPermissionState(info: { permission?: AgentPermissionState | null; policy?: unknown }): AgentPermissionState {
  return permissionStateFrom({ permission: info.permission ?? null, policy: info.policy });
}

const FALLBACK_REASON_TEXT: Readonly<Record<string, string>> = {
  own_not_allowed_for_worker: '子 Agent 不能沿用 CLI 自身配置，已按逐项确认运行',
  asks_no_approvals_read_only: '这个 Agent 不会弹出审批，已改为只读工具',
  asks_no_approvals: '这个 Agent 不会弹出审批，按完全访问运行',
  read_only_unsupported: '这个 Agent 不支持只读保护',
  bypass_disabled: 'Claude 的设置禁用了完全访问',
  bypass_restricted: 'Claude 处于受限模式，不能完全访问',
  bypass_not_launched: 'Claude 启动时未允许完全访问，需要重启会话',
  auto_mode_settings: 'Claude 的设置禁用了智能代审',
  auto_mode_model: '当前模型暂不支持 Claude 智能代审',
  auto_mode_fast_mode: '快速模式下暂不能使用 Claude 智能代审',
  auto_mode_unavailable: 'Claude 智能代审暂不可用',
};

/** A clamp/refusal reason list (`a,b,unsupported_mode:auto`) as one Chinese sentence. */
export function fallbackReasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const parts = reason.split(',').map((code) => code.trim()).filter(Boolean).map((code) => {
    const [head, arg] = code.split(':', 2) as [string, string | undefined];
    if (head === 'unsupported_mode' || head === 'mode_unavailable') {
      const label = isAgentPermissionChoice(arg) ? PERMISSION_CHOICE_LABELS[arg] : arg ?? '';
      return `不支持「${label}」`;
    }
    return FALLBACK_REASON_TEXT[head] ?? code;
  });
  return parts.length ? [...new Set(parts)].join('；') : null;
}

function stateLabel(state: AgentPermissionState): string {
  const base = PERMISSION_CHOICE_LABELS[state.permissionMode];
  return state.readOnly ? `${base} · ${READ_ONLY_LABEL}` : base;
}

const CLAUDE_REPORTED_LABELS: Readonly<Record<string, string>> = {
  plan: '规划（只读）', default: '逐项确认', acceptEdits: '自动接受编辑', auto: '智能代审', bypassPermissions: '完全访问', dontAsk: '不再询问',
};

export interface PermissionRuntimeNote {
  kind: 'pending' | 'reported' | 'fallback';
  text: string;
  tone: 'info' | 'warning';
}

/**
 * The running state next to the picker: what an `own` session really runs, a pick that has not
 * landed yet, or why the driver runs something narrower than asked.
 */
export function permissionRuntimeNotes(input: {
  provider: string;
  providerLabel: string;
  requested: AgentPermissionState;
  effective?: EffectivePermissionState | null;
  support: DriverPermissionSupport;
  policyNeedsRelaunch?: boolean;
}): PermissionRuntimeNote[] {
  const notes: PermissionRuntimeNote[] = [];
  const eff = input.effective;
  if (!eff) return notes;
  if (eff.pendingNextTurn || !samePermissionState(eff.requested, input.requested)) {
    const relaunch = input.policyNeedsRelaunch === true
      || (input.support.readOnlyNeedsRelaunch && eff.effective.readOnly !== input.requested.readOnly);
    if (relaunch) {
      notes.push({ kind: 'pending', text: `${stateLabel(input.requested)}：将重启会话进程生效`, tone: 'info' });
    } else {
      const running = eff.activeMode
        ? stateLabel({ permissionMode: eff.activeMode, readOnly: eff.effective.readOnly })
        : stateLabel(eff.effective);
      notes.push({ kind: 'pending', text: `下一条消息起生效为${stateLabel(input.requested)}；当前仍运行在${running}`, tone: 'info' });
    }
  } else if (input.requested.permissionMode === 'own' && eff.reported) {
    const reported = input.provider === 'claude' ? CLAUDE_REPORTED_LABELS[eff.reported] ?? eff.reported : eff.reported;
    notes.push({ kind: 'reported', text: `实际模式（来自 ${input.providerLabel} 配置）：${stripAnsiControl(reported, 120) ?? ''}`, tone: 'info' });
  }
  const fallback = fallbackReasonText(eff.fallbackReason);
  if (fallback && !samePermissionState(eff.requested, eff.effective)) {
    notes.push({ kind: 'fallback', text: `实际按${stateLabel(eff.effective)}运行：${fallback}`, tone: 'warning' });
  } else if (fallback) {
    notes.push({ kind: 'fallback', text: fallback, tone: 'warning' });
  }
  return notes;
}

/** Approval-card text: ANSI/control stripped, surrounding blank lines dropped, blank runs collapsed. */
export function approvalCardText(value: unknown, maxLength = 8_000): string | null {
  const cleaned = stripAnsiControl(typeof value === 'string' ? value.replace(/\r\n?/gu, '\n') : value, maxLength);
  if (!cleaned) return null;
  const text = cleaned.split('\n').map((line) => line.replace(/\s+$/u, '')).join('\n').replace(/\n{3,}/gu, '\n\n').trim();
  return text || null;
}

export interface ApprovalCardModel {
  /** The action itself (the shell command for command requests), pinned first. */
  action: string | null;
  isCommand: boolean;
  /** Provider reasons, deduplicated. */
  notes: string[];
  matchedAskRule: string | null;
  /** Paths not already the action, blocked path first. */
  paths: string[];
  sandboxBypass: boolean;
  personOnly: boolean;
}

/** What an approval card shows, from untrusted provider text: every field cleaned before display. */
export function approvalCardModel(item: {
  input?: string | null; reason?: string | null;
  presentation?: {
    isCommand?: boolean; decisionReason?: string; matchedAskRule?: string; paths?: string[];
    dangerouslyDisableSandbox?: boolean; personOnly?: boolean;
  } | null;
}): ApprovalCardModel {
  const p = item.presentation ?? {};
  const action = approvalCardText(item.input);
  const notes: string[] = [];
  for (const raw of [p.decisionReason, item.reason]) {
    const note = approvalCardText(raw, 2_000);
    if (note && note !== action && !notes.includes(note)) notes.push(note);
  }
  return {
    action,
    isCommand: p.isCommand === true,
    notes,
    matchedAskRule: approvalCardText(p.matchedAskRule, 500),
    paths: presentationPaths(p.paths).filter((path) => path !== action),
    sandboxBypass: p.dangerouslyDisableSandbox === true,
    personOnly: p.personOnly === true,
  };
}
