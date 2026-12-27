import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import {
  DRIVER_PERMISSION_SUPPORT, clampPermissionChoice,
  type AgentPermissionChoice, type AgentPermissionState, type ClampedPermission, type PermissionExecutionScope,
} from '../orchestration/agent-permissions.js';

export const AGENT_DRIVER_IDS = ['codex', 'claude', 'antigravity', 'grok', 'opencode', 'pi'] as const;
export type AgentDriverId = (typeof AGENT_DRIVER_IDS)[number];

/**
 * What a session's driver can actually do. The composer and slash menu show a control only when
 * its flag is on, so no driver offers a button it would refuse.
 */
export interface AgentDriverCapabilities {
  /** Legacy permission tiers the driver enforces; the first is the default. */
  policies: readonly AgentSessionPolicy[];
  /** 5-choice permission modes the driver enforces (`own` = the agent's own configuration). */
  permissionModes: readonly AgentPermissionChoice[];
  /** The agent never stops to ask before a tool; no approval picker is shown. */
  asksNoApprovals: boolean;
  /** `readOnly` can be switched on independently of the mode. */
  supportsReadOnly: boolean;
  /** Toggling `readOnly` restarts the agent process (and resumes its conversation). */
  readOnlyNeedsRelaunch: boolean;
  /** A policy change restarts the agent process (and resumes its conversation). */
  policyNeedsRelaunch: boolean;
  /** Sandboxed commands may be allowed onto the network per turn. */
  network: boolean;
  models: boolean;
  efforts: boolean;
  /** Images go to the model as images; otherwise saved images are named by path like any file. */
  images: boolean;
  compact: boolean;
  goal: boolean;
  feedback: boolean;
  usageLimits: boolean;
  skills: boolean;
  plugins: boolean;
  /** Past conversations of this folder can be listed and reopened from the provider's store. */
  history: boolean;
  /** Runs as an orchestration Coordinator through Aha MCP. */
  orchestration: boolean;
  /** The provider stores the session's title. */
  rename: boolean;
  /** The conversation can be rejoined after its process ends. */
  resume: boolean;
  /** The CLI can continue the same conversation in a terminal pane. */
  terminalResume: boolean;
  /**
   * How stable the provider's conversation id is: `strong` ids name one conversation for good,
   * `weak` ones point at storage that can move (Pi's session file), `none` means no id at all.
   */
  nativeThreadIds: 'strong' | 'weak' | 'none';
  /**
   * The conversation can be resumed from a different working directory. Claude Code keys its
   * sessions by cwd, so a Worker that moves to another worktree cannot `--resume` there.
   */
  resumeAcrossCwd: boolean;
  /** Coordinator rules can be set as developer/system context instead of leading the first message. */
  acceptsDeveloperContext: boolean;
  /** A running turn can take extra input without being interrupted. */
  supportsSteer: boolean;
  /** The stdout shape its permission hooks expect back from AhaStudio. */
  hookApprovalDialect: HookApprovalDialect;
}

/**
 * `hook-specific`: Claude's `hookSpecificOutput` only. `top-level`: a bare `{ decision, reason }`.
 * `combined`: both, for Claude-compatible runners that read either.
 */
export type HookApprovalDialect = 'hook-specific' | 'top-level' | 'combined';

type PermissionCapabilityKeys = 'policies' | 'permissionModes' | 'asksNoApprovals' | 'supportsReadOnly' | 'readOnlyNeedsRelaunch';

const NONE: Omit<AgentDriverCapabilities, PermissionCapabilityKeys> = {
  policyNeedsRelaunch: false, network: false, models: false, efforts: false, images: false, compact: false,
  goal: false, feedback: false, usageLimits: false, skills: false, plugins: false, history: false,
  orchestration: false, rename: false, resume: false, terminalResume: false,
  nativeThreadIds: 'strong', resumeAcrossCwd: false, acceptsDeveloperContext: false, supportsSteer: false,
  hookApprovalDialect: 'combined',
};

export const AGENT_DRIVER_CAPABILITIES: Readonly<Record<AgentDriverId, AgentDriverCapabilities>> = {
  codex: {
    ...DRIVER_PERMISSION_SUPPORT.codex,
    policies: ['workspace-write', 'read-only', 'full-auto'], policyNeedsRelaunch: false, network: true, models: true,
    efforts: true, images: true, compact: true, goal: true, feedback: true, usageLimits: true, skills: true,
    plugins: true, history: true, orchestration: true, rename: true, resume: true, terminalResume: true,
    nativeThreadIds: 'strong', resumeAcrossCwd: true, acceptsDeveloperContext: true, supportsSteer: true,
    hookApprovalDialect: 'combined',
  },
  // Claude Code runs over bidirectional stream-json stdio with live permission modes and can_use_tool prompts.
  // Orchestration: Aha MCP per process via `--mcp-config`, Coordinator rules via `--append-system-prompt`.
  claude: {
    ...NONE, ...DRIVER_PERMISSION_SUPPORT.claude, policies: ['workspace-write', 'read-only', 'full-auto'], models: true, efforts: true, images: true,
    compact: true, skills: true, plugins: true, history: true, orchestration: true, rename: true, resume: true, terminalResume: true,
    acceptsDeveloperContext: true, supportsSteer: true, hookApprovalDialect: 'hook-specific',
  },
  // ACP agents ask through session/request_permission; AhaStudio answers by policy or asks the person.
  // Orchestration: Antigravity starts ACP `mcpServers` under `aha_orchestration` (a global terminal
  // `aha` entry shadows a same-named ACP server) and takes Coordinator rules via
  // `_meta.antigravity.systemPrompt.append` (falling back to the first prompt when absent).
  antigravity: {
    ...NONE, ...DRIVER_PERMISSION_SUPPORT.antigravity, policies: ['workspace-write', 'full-auto'], models: true, efforts: true, images: true,
    compact: true, skills: true, plugins: true, history: true, orchestration: true, resume: true, terminalResume: true, acceptsDeveloperContext: true, supportsSteer: true,
    hookApprovalDialect: 'top-level',
  },
  // Effort is each agent's `thought_level` session option. Orchestration: Grok starts the ACP
  // `mcpServers` it is given on session/new|load|resume; ACP has no system prompt, so the
  // Coordinator rules lead the first message of each process.
  grok: {
    ...NONE, ...DRIVER_PERMISSION_SUPPORT.grok, policies: ['workspace-write', 'full-auto'], models: true, efforts: true, images: true, compact: true,
    orchestration: true, resume: true, terminalResume: true,
  },
  // OpenCode's read-only tier is its own `plan` mode, with every permission request refused as well.
  // Orchestration: OpenCode starts the ACP `mcpServers` given on session/new|load|resume; ACP has no
  // system prompt hook, so Coordinator rules lead the first message of each process.
  opencode: {
    ...NONE, ...DRIVER_PERMISSION_SUPPORT.opencode, policies: ['workspace-write', 'read-only', 'full-auto'], models: true, images: true, compact: true,
    skills: true, history: true, orchestration: true, resume: true, terminalResume: true, supportsSteer: true,
  },
  // Pi runs over JSON-lines RPC with AhaStudio's bridge extension for per-process Aha tools,
  // `tool_call` approval / boundary gating, and `--append-system-prompt` rules.
  pi: {
    ...NONE, ...DRIVER_PERMISSION_SUPPORT.pi, policies: ['workspace-write', 'read-only', 'full-auto'], policyNeedsRelaunch: false, models: true, efforts: true,
    images: true, compact: true, orchestration: true, rename: true, resume: true, terminalResume: true, nativeThreadIds: 'weak',
    acceptsDeveloperContext: true, supportsSteer: true,
  },
};

/** Stored sessions from before multiple drivers had no provider (or the `acp` placeholder): they are Codex. */
export function normalizeDriverId(value: unknown): AgentDriverId {
  return typeof value === 'string' && (AGENT_DRIVER_IDS as readonly string[]).includes(value)
    ? value as AgentDriverId
    : 'codex';
}

export function driverCapabilities(id: AgentDriverId): AgentDriverCapabilities {
  return AGENT_DRIVER_CAPABILITIES[id];
}

/** The tier a driver runs when asked for one it does not enforce. */
export function supportedPolicy(id: AgentDriverId, wanted: AgentSessionPolicy): AgentSessionPolicy {
  const { policies } = AGENT_DRIVER_CAPABILITIES[id];
  if (policies.includes(wanted)) return wanted;
  // Never widen: a refused read-only falls back to asking, never to running unasked.
  if (wanted === 'read-only' && policies.includes('workspace-write')) return 'workspace-write';
  return policies[0]!;
}

/** The 5-choice state a driver runs for a requested one; never wider than asked. */
export function supportedPermission(
  id: AgentDriverId, wanted: AgentPermissionState, scope: PermissionExecutionScope = 'direct',
): ClampedPermission {
  return clampPermissionChoice(AGENT_DRIVER_CAPABILITIES[id], wanted, scope);
}

/** The command that continues `providerSessionId` in a terminal, or null when the CLI cannot. */
export function terminalResumeArgs(id: AgentDriverId, providerSessionId: string): string[] | null {
  if (!providerSessionId.trim() || providerSessionId.startsWith('-')) return null;
  switch (id) {
    case 'codex': return ['resume', providerSessionId];
    case 'claude': return ['--resume', providerSessionId];
    case 'antigravity': return ['--conversation', providerSessionId];
    case 'grok': return ['--resume', providerSessionId];
    case 'opencode': return ['--session', providerSessionId];
    // Pi resumes from the session file it reported, not an id.
    case 'pi': return ['--session', providerSessionId];
  }
}
