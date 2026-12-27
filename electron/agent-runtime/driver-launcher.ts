import { launchHeadlessWorkerDriver } from '../agent-drivers/driver-registry.js';
import { workerGitEnvironment } from '../git/worker-git.js';
import {
  validateAhaMcpTools, type AgentSessionDriver, type AgentSessionEvents, type AgentSessionPolicy,
} from '../orchestration/agent-session-driver.js';
import type { AgentPermissionState } from '../orchestration/agent-permissions.js';
import { launchCodexPilot } from '../orchestration/codex-app-server-pilot.js';

/**
 * The MCP environment of one agent process: the unified server's endpoint and token. The endpoint
 * (a Swarm or Workstream mount) and the token decide which tools the host offers (P4).
 */
export function agentMcpEnv(credentials: { url: string; token: string }): Record<string, string> {
  return { AHA_AGENT_URL: credentials.url, AHA_AGENT_TOKEN: credentials.token };
}

export interface AgentDriverLaunch {
  cliId: string;
  cwd: string;
  policy: AgentSessionPolicy;
  permission?: AgentPermissionState;
  credentials: { url: string; token: string };
  requiredTool: string;
  approvedTools: readonly string[];
  developerInstructions?: string;
  resumeSessionId?: string | null;
  events: AgentSessionEvents;
}

export interface AgentDriverLauncherOptions {
  mcpServerPath: string;
  /** Node for the MCP server; a function is read at each launch so a newly chosen Node applies. */
  nodePath: string | (() => string);
  userDataDir?: string;
}

/**
 * Real-CLI launch for every sub-agent (Swarm members and Workstream sub-agents alike): Codex through
 * its app-server, Claude / Antigravity / Grok / Pi through their native drivers. Each process gets
 * only its own credentials. Null for a CLI that cannot run headless.
 */
export function launchAgentDriver(
  opts: AgentDriverLauncherOptions,
  spec: AgentDriverLaunch,
): AgentSessionDriver | null {
  validateAhaMcpTools(spec);
  const common = {
    env: agentMcpEnv(spec.credentials), requiredTool: spec.requiredTool, approvedTools: [...spec.approvedTools], secrets: [spec.credentials.token],
  };
  if (spec.cliId === 'codex') {
    return launchCodexPilot({ cwd: spec.cwd, env: workerGitEnvironment(spec.cwd, opts.userDataDir), mcp: { serverPath: opts.mcpServerPath, ...common }, events: spec.events });
  }
  if (spec.cliId === 'claude' || spec.cliId === 'antigravity' || spec.cliId === 'grok' || spec.cliId === 'opencode' || spec.cliId === 'pi') {
    return launchHeadlessWorkerDriver(spec.cliId, spec.cwd, spec.events, {
      policy: spec.policy, userDataDir: opts.userDataDir,
      ...(spec.permission ? { permission: spec.permission } : {}),
      ...(spec.developerInstructions ? { developerInstructions: spec.developerInstructions } : {}),
      ...(spec.resumeSessionId ? { resumeSessionId: spec.resumeSessionId } : {}),
      mcp: { command: typeof opts.nodePath === 'function' ? opts.nodePath() : opts.nodePath, args: [opts.mcpServerPath], ...common },
    });
  }
  return null;
}
