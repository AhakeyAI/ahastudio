import { randomUUID } from 'node:crypto';
import { appPaths } from '../app-paths.js';
import {
  validateAhaMcpTools, type AhaMcpToolConfig, type AgentSessionDriver, type AgentSessionEvents, type AgentSessionPolicy,
} from '../orchestration/agent-session-driver.js';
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
import { createPiBridgeEnv, stagePiAhaBridge, stagePiInstructionsFile, type PiBridgeMcpConfig } from './pi/pi-aha-bridge.js';
import { PiSessionDriver, piRpcArgs } from './pi/pi-session-driver.js';
import { ahaMcpSecrets } from './secret-redaction.js';

export interface DriverLaunchOptions {
  roomPolicy?: "workspace-write"|"read-only";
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
export interface AhaMcpServerSpec extends AhaMcpToolConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Non-fatal tool to wait briefly for before Turn 1 when `requiredTool` is null (e.g. optional project memory). */
  warmTool?: string | null;
  /** Additional secret values to redact from driver output, timeline, and errors (merged with `ahaMcpSecrets(env)`). */
  secrets?: readonly string[];
}

export interface NativeDriverOptions {
  /** Directory under `<userData>/runtime` for staging per-run driver shims (e.g. Pi's bridge extension). */
  runtimeDir?: string;
  /**
   * The Aha MCP server for an orchestrating session's process; throws when it cannot start. Without
   * it, a driver's orchestration capability is unused (the manager refuses to switch it on).
   */
  coordinatorMcp?: (sessionId: string, options?: {
    swarmId?: string; swarmLobby?: boolean; workstreamId?: string; brainMcp?: boolean;
  }) => AhaMcpServerSpec;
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
  roomPolicy?: DriverLaunchOptions['roomPolicy'];
  policy: AgentSessionPolicy; resumeSessionId?: string; mcp?: AhaMcpServerSpec; role?: 'coordinator' | 'worker'; instructions?: string;
  permission?: AgentPermissionState; executionScope: PermissionExecutionScope; workerEnv?: Record<string, string>;
  userEnv?: Record<string, string>;
  disallowedTools?: readonly string[];
}): ClaudeSessionDriver {
  const {
    policy, resumeSessionId, mcp, role, instructions,
    permission, executionScope, disallowedTools,
  } = options;
  const sessionId = resumeSessionId ?? randomUUID();
  return new ClaudeSessionDriver(
    spawnAgentProcess({
      command: 'claude', cwd,
      args: claudeLaunchArgs({
        roomPolicy: options.roomPolicy,
        policy, executionScope, ...(permission ? { permission } : {}),
        ...(resumeSessionId ? { resumeSessionId } : { sessionId }),
        ...(mcp ? { mcpConfig: claudeAhaMcpConfig(mcp), roomCoordinator: !!options.roomPolicy } : {}),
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
          requiredTool: mcp.requiredTool, approvedTools: mcp.approvedTools,
          ...(mcp.requiredTool === null && mcp.warmTool ? { warmTool: mcp.warmTool } : {}),
        },
      } : {}),
      ...(mcp ? { secrets: ahaMcpSecrets(mcp.env, mcp.secrets) } : {}),
    },
  );
}

function launchAcp(spec: AcpLaunchSpec, cwd: string, events: AgentSessionEvents, options: {
  roomPolicy?: DriverLaunchOptions['roomPolicy'];
  mcp?: AhaMcpServerSpec; role?: 'coordinator' | 'worker';
  permission: AgentPermissionState; executionScope: PermissionExecutionScope; workerEnv?: Record<string, string>;
  userEnv?: Record<string, string>;
}): AcpSessionDriver {
  const { mcp, role, permission, executionScope } = options;
  const serverName = AHA_ACP_SERVER_NAME[spec.driver];
  return new AcpSessionDriver(
    spawnAgentProcess({ command: spec.command, args: acpLaunchArgs(spec, permission, executionScope), cwd, env: { ...options.userEnv, ...spec.env, ...options.workerEnv } }), spec, events,
    {
      roomPolicy: options.roomPolicy, permission, executionScope, launchedFullAccess: acpLaunchGrantsFullAccess(spec, permission, executionScope),
      ...(mcp ? { mcpServers: acpMcpServers(mcp, serverName), secrets: ahaMcpSecrets(mcp.env, mcp.secrets) } : {}),
      ...(mcp && role ? {
        ahaMcp: {
          role,
          serverName,
          approvedTools: mcp.approvedTools,
        },
      } : {}),
    },
  );
}

function piBridgeMcp(mcp: AhaMcpServerSpec): PiBridgeMcpConfig {
  const url = mcp.env.AHA_AGENT_URL || mcp.env.AHA_WS_URL || mcp.env.AHA_SWARM_URL;
  const token = mcp.env.AHA_AGENT_TOKEN || mcp.env.AHA_WS_TOKEN || mcp.env.AHA_SWARM_TOKEN;
  if (!url || !token) throw new Error('Aha 控制面连接信息缺失，无法初始化 Pi 桥接工具。');
  return {
    url, token, requiredTool: mcp.requiredTool,
    ...(mcp.requiredTool === null ? { optional: true } : {}),
  };
}

function launchPi(cwd: string, events: AgentSessionEvents, options: {
  roomPolicy?: DriverLaunchOptions['roomPolicy'];
  policy: AgentSessionPolicy;
  permission?: AgentPermissionState;
  executionScope: PermissionExecutionScope;
  resumeSessionId?: string;
  mcp?: AhaMcpServerSpec;
  role?: 'coordinator' | 'worker';
  instructions?: string;
  workerEnv?: Record<string, string>;
  userEnv?: Record<string, string>;
  runtimeDir?: string;
}): PiSessionDriver {
  const { policy, permission, executionScope, resumeSessionId, mcp, role, instructions, runtimeDir } = options;
  const bridgeExtensionPath = stagePiAhaBridge(runtimeDir);
  const cleanupFiles: string[] = [];
  const appendSystemPromptFile = instructions?.trim() ? stagePiInstructionsFile(runtimeDir, instructions) : undefined;
  if (appendSystemPromptFile) cleanupFiles.push(appendSystemPromptFile);
  const bridge = createPiBridgeEnv({
    gate: true,
    ...(mcp ? { mcp: piBridgeMcp(mcp) } : {}),
  });
  const secrets = [...bridge.secrets, ...(mcp ? ahaMcpSecrets(mcp.env, mcp.secrets) : [])];
  const args = piRpcArgs({
    roomPolicy: options.roomPolicy,
    policy,
    ...(permission ? { permission } : {}),
    executionScope,
    ...(resumeSessionId ? { sessionFile: resumeSessionId } : {}),
    bridgeExtensionPath,
    hasAhaTools: Boolean(mcp), roomCoordinator: !!options.roomPolicy && !!mcp,
    ...(appendSystemPromptFile ? { appendSystemPromptFile } : {}),
  });
  return new PiSessionDriver(
    spawnAgentProcess({
      command: 'pi', cwd, args,
      env: { ...options.userEnv, ...options.workerEnv, ...bridge.env },
    }),
    events,
    {
      policy,
      ...(permission ? { permission } : {}),
      executionScope,
      bridgeSentinel: bridge.sentinel,
      ...(mcp && role ? {
        ahaMcp: {
          role,
          requiredTool: mcp.requiredTool,
          approvedTools: mcp.approvedTools,
          ...(mcp.requiredTool === null && mcp.warmTool ? { warmTool: mcp.warmTool } : {}),
        },
      } : {}),
      secrets,
      ...(cleanupFiles.length ? { cleanupFiles } : {}),
    },
  );
}

/** CLI executable name for a non-Codex headless Worker driver (`antigravity` runs `agy`). */
export function headlessWorkerCommand(cliId: 'claude' | 'antigravity' | 'grok' | 'pi'): string {
  if (cliId === 'claude') return 'claude';
  if (cliId === 'pi') return 'pi';
  return ACP_LAUNCH_SPECS[cliId].command;
}

export interface HeadlessWorkerDriverLaunchOptions {
  userDataDir?: string;
  policy: AgentSessionPolicy;
  permission?: AgentPermissionState;
  mcp: AhaMcpServerSpec;
  resumeSessionId?: string;
  /** Developer/system instructions passed at process launch where supported (Claude / Pi `--append-system-prompt`). */
  developerInstructions?: string;
}

/**
 * A headless orchestration Worker on Claude Code, Antigravity, Grok, or Pi, with the Worker's own
 * Aha credentials. Codex Workers use the Codex app-server pilot instead.
 */
export function launchHeadlessWorkerDriver(
  cliId: 'claude' | 'antigravity' | 'grok' | 'pi', cwd: string, events: AgentSessionEvents,
  options: HeadlessWorkerDriverLaunchOptions,
): AgentSessionDriver {
  validateAhaMcpTools(options.mcp);
  const workerEnv = workerGitEnvironment(cwd, options.userDataDir);
  const { resumeSessionId, developerInstructions } = options;
  if (cliId === 'claude') {
    const disallowedTools = claudeDisallowedToolsForSession({ role: 'worker' });
    return launchClaude(cwd, events, {
      policy: options.policy, workerEnv, mcp: options.mcp, role: 'worker', executionScope: 'sandboxed-worker',
      ...(options.permission ? { permission: options.permission } : {}),
      ...(disallowedTools ? { disallowedTools } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(developerInstructions ? { instructions: developerInstructions } : {}),
    });
  }
  if (cliId === 'pi') {
    return launchPi(cwd, events, {
      policy: options.policy, workerEnv, mcp: options.mcp, role: 'worker', executionScope: 'sandboxed-worker',
      ...(options.permission ? { permission: options.permission } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(developerInstructions ? { instructions: developerInstructions } : {}),
      ...(options.userDataDir ? { runtimeDir: appPaths(options.userDataDir).agentRuntime } : {}),
    });
  }
  return launchAcp(ACP_LAUNCH_SPECS[cliId], cwd, events, {
    workerEnv, mcp: options.mcp, role: 'worker',
    permission: permissionStateFrom({ permission: options.permission, policy: options.policy }), executionScope: 'sandboxed-worker',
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
    const mcp = native.coordinatorMcp(sessionId, {
      ...(swarmId ? { swarmId } : {}), ...(swarmLobby ? { swarmLobby } : {}), ...(workstreamId ? { workstreamId } : {}),
      ...(brainMcp ? { brainMcp } : {}),
    });
    validateAhaMcpTools(mcp);
    return mcp;
  };
  const claude: AgentDriverEntry = {
    id: 'claude', label: 'Claude Code', command: 'claude', capabilities: driverCapabilities('claude'),
    launch: (sessionId, cwd, events, {
      roomPolicy, policy, permission, executionScope, resumeSessionId, developerInstructions, swarmId, swarmLobby, workstreamId, brainMcp, env,
    }) => {
      const mcp = roomPolicy && !workstreamId ? undefined : coordinatorMcp(sessionId, swarmId, swarmLobby, workstreamId, brainMcp);
      const disallowedTools = mcp ? claudeDisallowedToolsForSession({ workstreamId, swarmId, role: 'coordinator' }) : undefined;
      return launchClaude(cwd, events, {
        roomPolicy, policy, executionScope: executionScope ?? 'sandboxed-worker', ...(permission ? { permission } : {}),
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
    launch: (sessionId, cwd, events, { roomPolicy, policy, permission, executionScope, swarmId, swarmLobby, workstreamId, brainMcp, env }) => {
      const mcp = roomPolicy && !workstreamId ? undefined : coordinatorMcp(sessionId, swarmId, swarmLobby, workstreamId, brainMcp);
      return launchAcp(spec, cwd, events, {
        roomPolicy,
        ...(mcp ? { mcp, role: 'coordinator' as const } : {}),
        ...(env ? { userEnv: env } : {}),
        permission: permissionStateFrom({ permission, policy }), executionScope: executionScope ?? 'sandboxed-worker',
      });
    },
  }));
  const pi: AgentDriverEntry = {
    id: 'pi', label: 'Pi', command: 'pi', capabilities: driverCapabilities('pi'),
    launch: (sessionId, cwd, events, {
      roomPolicy, policy, permission, executionScope, resumeSessionId, developerInstructions, swarmId, swarmLobby, workstreamId, brainMcp, env,
    }) => {
      const mcp = roomPolicy && !workstreamId ? undefined : coordinatorMcp(sessionId, swarmId, swarmLobby, workstreamId, brainMcp);
      return launchPi(cwd, events, {
        roomPolicy, policy, executionScope: executionScope ?? 'sandboxed-worker',
        ...(permission ? { permission } : {}),
        ...(env ? { userEnv: env } : {}),
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(mcp ? { mcp, role: 'coordinator' as const } : {}),
        ...(developerInstructions ? { instructions: developerInstructions } : {}),
        ...(native.runtimeDir ? { runtimeDir: native.runtimeDir } : {}),
      });
    },
  };
  return [claude, ...acp, pi];
}
