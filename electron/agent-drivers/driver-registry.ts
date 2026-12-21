import { randomUUID } from 'node:crypto';
import type { AgentSessionDriver, AgentSessionEvents, AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import {
  permissionStateFrom, type AgentPermissionState, type PermissionExecutionScope,
} from '../orchestration/agent-permissions.js';
import { AcpSessionDriver } from './acp/acp-session-driver.js';
import { ACP_LAUNCH_SPECS, acpLaunchArgs, acpLaunchGrantsFullAccess, type AcpLaunchSpec } from './acp/acp-dialects.js';
import { workerGitEnvironment } from '../git/worker-git.js';
import { resolveAgentCommand, spawnAgentProcess } from './agent-process.js';
import {
  CLAUDE_BUILTIN_MULTI_AGENT_TOOLS, CLAUDE_PARENT_SESSION_ENV_KEYS, CLAUDE_SESSION_ENV, claudeAhaMcpConfig, claudeLaunchArgs,
} from './claude/claude-protocol.js';
import { ClaudeSessionDriver } from './claude/claude-session-driver.js';
import {
  AGENT_DRIVER_IDS, driverCapabilities, normalizeDriverId, type AgentDriverCapabilities, type AgentDriverId,
} from './driver-capabilities.js';
import { PiSessionDriver, piRpcArgs } from './pi/pi-session-driver.js';
import { ahaMcpSecrets } from './secret-redaction.js';

export interface DriverLaunchOptions {
  policy: AgentSessionPolicy;
  /** The 5-choice state; wins over `policy`. */
  permission?: AgentPermissionState;
  /** Absent means `sandboxed-worker`; a person's own conversation passes `direct`. */
  executionScope?: PermissionExecutionScope;
  /** The conversation the process is started to rejoin (Pi takes its session file at launch). */
  resumeSessionId?: string;
  /** Coordinator rules for an orchestrating session; Claude Code takes them at launch. */
  developerInstructions?: string;
  /** The Swarm 2.0 session this coordinator drives; it mounts `agent-mcp-server.cjs` on the Swarm plane. */
  swarmId?: string;
  /** A plain conversation that may start a Swarm itself: it gets the Swarm MCP in lobby mode. */
  swarmLobby?: boolean;
  /** A Workstream's resident Orchestrator: it gets the Workstream MCP server (and never the lobby). */
  workstreamId?: string;
  /** A plain conversation with no coordination MCP: it gets only the project memory tools. */
  brainMcp?: boolean;
  /** Per-CLI default environment variables (already filtered against reserved keys). */
  env?: Record<string, string>;
}

/** How to start the Aha MCP server over stdio, with the caller's own credentials in `env`. */
export interface AhaMcpServerSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Tool that must appear in the MCP server before opening (Claude); `null` disables the check. */
  requiredTool?: string | null;
  /** Non-fatal tool to wait briefly for before Turn 1 when `requiredTool` is null (e.g. optional project memory). */
  warmTool?: string | null;
  /** Explicit Aha MCP tools auto-approved for a worker; callers pass plane tools explicitly (omitted hits the legacy fallback allowlist). */
  approvedTools?: readonly string[];
  /** Additional secret values to redact from driver output, timeline, and errors (merged with `ahaMcpSecrets(env)`). */
  secrets?: readonly string[];
}

export interface NativeDriverOptions {
  /**
   * The Aha MCP server for an orchestrating session's process; throws when it cannot start. Without
   * it, a driver's orchestration capability is unused (the manager refuses to switch it on).
   */
  coordinatorMcp?: (sessionId: string, options?: { swarmId?: string; swarmLobby?: boolean; workstreamId?: string; brainMcp?: boolean }) => AhaMcpServerSpec;
}

const AHA_ACP_SERVER_NAME: Readonly<Record<AcpLaunchSpec['driver'], string>> = {
  // Antigravity lets a global terminal `aha` MCP entry shadow a same-named ACP server; a distinct name avoids the collision.
  antigravity: 'aha_orchestration',
  grok: 'aha',
  opencode: 'aha',
};

function acpMcpServers(mcp: AhaMcpServerSpec, name: string) {
  return [{ name, command: mcp.command, args: [...mcp.args], env: Object.entries(mcp.env).map(([k, value]) => ({ name: k, value })) }];
}

/**
 * Built-in Claude tools to disallow for a session: active Workstream Orchestrators, active Swarm
 * Coordinators, and headless Workstream/Swarm workers must use Aha MCP rather than Claude's
 * internal sub-agent/team tools; plain direct and Swarm lobby conversations keep Claude's defaults.
 */
export function claudeDisallowedToolsForSession(options: {
  workstreamId?: string;
  swarmId?: string;
  role?: 'coordinator' | 'worker';
}): readonly string[] | undefined {
  return options.workstreamId || options.swarmId || options.role === 'worker'
    ? CLAUDE_BUILTIN_MULTI_AGENT_TOOLS
    : undefined;
}

function launchClaude(cwd: string, events: AgentSessionEvents, options: {
  policy: AgentSessionPolicy; resumeSessionId?: string; mcp?: AhaMcpServerSpec; role?: 'coordinator' | 'worker'; instructions?: string;
  allowSubWorkers?: boolean; requiredTool?: string | null; approvedTools?: readonly string[];
  permission?: AgentPermissionState; executionScope: PermissionExecutionScope; workerEnv?: Record<string, string>;
  userEnv?: Record<string, string>;
  disallowedTools?: readonly string[];
}): ClaudeSessionDriver {
  const {
    policy, resumeSessionId, mcp, role, instructions, allowSubWorkers, requiredTool, approvedTools,
    permission, executionScope, disallowedTools,
  } = options;
  const sessionId = resumeSessionId ?? randomUUID();
  const effectiveRequiredTool = requiredTool !== undefined
    ? requiredTool
    : mcp?.requiredTool !== undefined
      ? mcp.requiredTool
      : (role === 'coordinator' ? 'delegate_task' : 'report_done');
  const effectiveApprovedTools = approvedTools ?? mcp?.approvedTools;
  return new ClaudeSessionDriver(
    spawnAgentProcess({
      command: 'claude', cwd,
      args: claudeLaunchArgs({
        policy, executionScope, ...(permission ? { permission } : {}),
        ...(resumeSessionId ? { resumeSessionId } : { sessionId }),
        ...(mcp ? { mcpConfig: claudeAhaMcpConfig(mcp) } : {}),
        ...(disallowedTools?.length ? { disallowedTools } : {}),
        ...(instructions ? { appendSystemPrompt: instructions } : {}),
      }),
      env: { ...options.userEnv, ...CLAUDE_SESSION_ENV, ...options.workerEnv },
      envToDelete: CLAUDE_PARENT_SESSION_ENV_KEYS,
    }),
    events, {
      sessionId, policy, executionScope, ...(permission ? { permission } : {}),
      ...(mcp && role ? {
        ahaMcp: {
          role,
          ...(effectiveRequiredTool ? { requiredTool: effectiveRequiredTool } : {}),
          ...(!effectiveRequiredTool && mcp.warmTool ? { warmTool: mcp.warmTool } : {}),
          ...(allowSubWorkers ? { allowSubWorkers: true } : {}),
          ...(effectiveApprovedTools !== undefined ? { approvedTools: effectiveApprovedTools } : {}),
        },
      } : {}),
      ...(mcp ? { secrets: ahaMcpSecrets(mcp.env, mcp.secrets) } : {}),
    },
  );
}

function launchAcp(spec: AcpLaunchSpec, cwd: string, events: AgentSessionEvents, options: {
  mcp?: AhaMcpServerSpec; role?: 'coordinator' | 'worker'; allowSubWorkers?: boolean; approvedTools?: readonly string[];
  permission: AgentPermissionState; executionScope: PermissionExecutionScope; workerEnv?: Record<string, string>;
  userEnv?: Record<string, string>;
}): AcpSessionDriver {
  const { mcp, role, allowSubWorkers, approvedTools, permission, executionScope } = options;
  const effectiveApprovedTools = approvedTools ?? mcp?.approvedTools;
  const serverName = AHA_ACP_SERVER_NAME[spec.driver];
  return new AcpSessionDriver(
    spawnAgentProcess({ command: spec.command, args: acpLaunchArgs(spec, permission, executionScope), cwd, env: { ...options.userEnv, ...spec.env, ...options.workerEnv } }), spec, events,
    {
      permission, executionScope, launchedFullAccess: acpLaunchGrantsFullAccess(spec, permission, executionScope),
      ...(mcp ? { mcpServers: acpMcpServers(mcp, serverName), secrets: ahaMcpSecrets(mcp.env, mcp.secrets) } : {}),
      ...(mcp && role ? {
        ahaMcp: {
          role,
          serverName,
          ...(allowSubWorkers ? { allowSubWorkers: true } : {}),
          ...(effectiveApprovedTools !== undefined ? { approvedTools: effectiveApprovedTools } : {}),
        },
      } : {}),
    },
  );
}

/** CLI executable name for a non-Codex headless Worker driver (`antigravity` runs `agy`). */
export function headlessWorkerCommand(cliId: 'claude' | 'antigravity' | 'grok'): string {
  return cliId === 'claude' ? 'claude' : ACP_LAUNCH_SPECS[cliId].command;
}

export interface HeadlessWorkerDriverLaunchOptions {
  userDataDir?: string;
  policy: AgentSessionPolicy;
  permission?: AgentPermissionState;
  mcp: AhaMcpServerSpec;
  allowSubWorkers?: boolean;
  resumeSessionId?: string;
  /** Developer/system instructions passed at process launch where supported (Claude `--append-system-prompt`). */
  developerInstructions?: string;
  /** Aha MCP tool that must be listed before the session opens; `null` disables the check. */
  requiredTool?: string | null;
  /** Explicit Aha MCP tools auto-approved without a driver prompt; callers pass plane tools explicitly (omitted hits the legacy fallback allowlist). */
  approvedTools?: readonly string[];
}

/**
 * A headless orchestration Worker on Claude Code, Antigravity, or Grok, with the Worker's own Aha
 * MCP credentials in `mcp.env`. Codex Workers use the Codex app-server pilot instead.
 */
export function launchHeadlessWorkerDriver(
  cliId: 'claude' | 'antigravity' | 'grok', cwd: string, events: AgentSessionEvents,
  options: HeadlessWorkerDriverLaunchOptions,
): AgentSessionDriver {
  const workerEnv = workerGitEnvironment(cwd, options.userDataDir);
  const { allowSubWorkers, resumeSessionId, developerInstructions, requiredTool, approvedTools } = options;
  if (cliId === 'claude') {
    const disallowedTools = claudeDisallowedToolsForSession({ role: 'worker' });
    return launchClaude(cwd, events, {
      policy: options.policy, workerEnv, mcp: options.mcp, role: 'worker', allowSubWorkers, executionScope: 'sandboxed-worker',
      ...(options.permission ? { permission: options.permission } : {}),
      ...(disallowedTools ? { disallowedTools } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(developerInstructions ? { instructions: developerInstructions } : {}),
      ...(requiredTool !== undefined ? { requiredTool } : {}),
      ...(approvedTools !== undefined ? { approvedTools } : {}),
    });
  }
  return launchAcp(ACP_LAUNCH_SPECS[cliId], cwd, events, {
    workerEnv, mcp: options.mcp, role: 'worker', allowSubWorkers,
    permission: permissionStateFrom({ permission: options.permission, policy: options.policy }), executionScope: 'sandboxed-worker',
    ...(approvedTools !== undefined ? { approvedTools } : {}),
  });
}

export type DriverLaunch = (sessionId: string, cwd: string, events: AgentSessionEvents, options: DriverLaunchOptions) => AgentSessionDriver;

export interface AgentDriverEntry {
  id: AgentDriverId;
  label: string;
  /** The CLI the driver runs, and the one a terminal continues the conversation in. */
  command: string;
  capabilities: AgentDriverCapabilities;
  launch: DriverLaunch;
}

export interface AgentDriverSummary {
  id: AgentDriverId;
  label: string;
  command: string;
  installed: boolean;
  capabilities: AgentDriverCapabilities;
}

/** Native session drivers by id. Codex stays the default for sessions saved before there were others. */
export class DriverRegistry {
  private readonly entries = new Map<AgentDriverId, AgentDriverEntry>();

  constructor(entries: readonly AgentDriverEntry[], private readonly resolve: (command: string) => string | null = resolveAgentCommand) {
    for (const entry of entries) this.entries.set(entry.id, entry);
  }

  get(id: unknown): AgentDriverEntry {
    const entry = this.entries.get(normalizeDriverId(id));
    if (!entry) throw new Error(`没有可用的会话驱动：${String(id)}`);
    return entry;
  }

  has(id: AgentDriverId): boolean {
    return this.entries.has(id);
  }

  launch(sessionId: string, cwd: string, events: AgentSessionEvents, options: DriverLaunchOptions & { provider: unknown }): AgentSessionDriver {
    return this.get(options.provider).launch(sessionId, cwd, events, options);
  }

  list(): AgentDriverSummary[] {
    return AGENT_DRIVER_IDS.flatMap((id) => {
      const entry = this.entries.get(id);
      if (!entry) return [];
      return [{ id, label: entry.label, command: entry.command, installed: this.resolve(entry.command) !== null, capabilities: entry.capabilities }];
    });
  }
}

/** Claude Code, ACP, and Pi drivers, launched as the person's own installed CLIs. */
export function nativeDriverEntries(native: NativeDriverOptions = {}): AgentDriverEntry[] {
  const coordinatorMcp = (
    sessionId: string, swarmId?: string, swarmLobby?: boolean, workstreamId?: string, brainMcp?: boolean,
  ): AhaMcpServerSpec | undefined => {
    if (!swarmId && !swarmLobby && !workstreamId && !brainMcp) return undefined;
    if (!native.coordinatorMcp) throw new Error('Aha MCP Server is unavailable');
    return native.coordinatorMcp(sessionId, {
      ...(swarmId ? { swarmId } : {}), ...(swarmLobby ? { swarmLobby } : {}), ...(workstreamId ? { workstreamId } : {}),
      ...(brainMcp ? { brainMcp } : {}),
    });
  };
  const claude: AgentDriverEntry = {
    id: 'claude', label: 'Claude Code', command: 'claude', capabilities: driverCapabilities('claude'),
    launch: (sessionId, cwd, events, {
      policy, permission, executionScope, resumeSessionId, developerInstructions, swarmId, swarmLobby, workstreamId, brainMcp, env,
    }) => {
      const mcp = coordinatorMcp(sessionId, swarmId, swarmLobby, workstreamId, brainMcp);
      const disallowedTools = mcp ? claudeDisallowedToolsForSession({ workstreamId, swarmId, role: 'coordinator' }) : undefined;
      return launchClaude(cwd, events, {
        policy, executionScope: executionScope ?? 'sandboxed-worker', ...(permission ? { permission } : {}),
        ...(env ? { userEnv: env } : {}),
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(mcp ? {
          mcp, role: 'coordinator' as const,
          ...(disallowedTools ? { disallowedTools } : {}),
          ...(developerInstructions ? { instructions: developerInstructions } : {}),
        } : {}),
      });
    },
  };
  const acp = Object.values(ACP_LAUNCH_SPECS).map((spec): AgentDriverEntry => ({
    id: spec.driver, label: spec.label, command: spec.command, capabilities: driverCapabilities(spec.driver),
    launch: (sessionId, cwd, events, { policy, permission, executionScope, swarmId, swarmLobby, workstreamId, brainMcp, env }) => {
      const mcp = coordinatorMcp(sessionId, swarmId, swarmLobby, workstreamId, brainMcp);
      return launchAcp(spec, cwd, events, {
        ...(mcp ? { mcp, role: 'coordinator' as const } : {}),
        ...(env ? { userEnv: env } : {}),
        permission: permissionStateFrom({ permission, policy }), executionScope: executionScope ?? 'sandboxed-worker',
      });
    },
  }));
  const pi: AgentDriverEntry = {
    id: 'pi', label: 'Pi', command: 'pi', capabilities: driverCapabilities('pi'),
    launch: (_sessionId, cwd, events, { policy, permission, resumeSessionId, env }) => new PiSessionDriver(
      spawnAgentProcess({
        command: 'pi', cwd,
        ...(env ? { env } : {}),
        args: piRpcArgs({ policy, ...(permission ? { permission } : {}), ...(resumeSessionId ? { sessionFile: resumeSessionId } : {}) }),
      }),
      events, { policy, ...(permission ? { permission } : {}) },
    ),
  };
  return [claude, ...acp, pi];
}
