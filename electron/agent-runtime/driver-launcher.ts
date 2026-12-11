import { launchHeadlessWorkerDriver } from '../agent-drivers/driver-registry.js';
import { workerGitEnvironment } from '../git/worker-git.js';
import type { AgentSessionDriver, AgentSessionEvents, AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import type { AgentPermissionState } from '../orchestration/agent-permissions.js';
import { launchCodexPilot } from '../orchestration/codex-app-server-pilot.js';

/** Which tool plane of the unified agent MCP server a process speaks (U2). */
export type AgentMcpPlane = 'swarm' | 'workstream';

/** The MCP environment of one agent process: the unified server's endpoint, token and plane. */
export function agentMcpEnv(plane: AgentMcpPlane, credentials: { url: string; token: string }): Record<string, string> {
  return { AHA_AGENT_URL: credentials.url, AHA_AGENT_TOKEN: credentials.token, AHA_AGENT_PLANE: plane };
}

export interface AgentDriverLaunch {
  plane: AgentMcpPlane;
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

/**
 * Real-CLI launch for every sub-agent (Swarm members and Workstream sub-agents alike): Codex through
 * its app-server, Claude / Antigravity / Grok through their native drivers. Each process's MCP server
 * (`agent-mcp-server.cjs`) gets only its own credentials. Null for a CLI that cannot run headless.
 */
export function launchAgentDriver(
  opts: { mcpServerPath: string; nodePath: string; userDataDir?: string },
  spec: AgentDriverLaunch,
): AgentSessionDriver | null {
  const common = {
    env: agentMcpEnv(spec.plane, spec.credentials), requiredTool: spec.requiredTool, approvedTools: [...spec.approvedTools], secrets: [spec.credentials.token],
  };
  if (spec.cliId === 'codex') {
    return launchCodexPilot({ cwd: spec.cwd, env: workerGitEnvironment(spec.cwd, opts.userDataDir), mcp: { serverPath: opts.mcpServerPath, ...common }, events: spec.events });
  }
  if (spec.cliId === 'claude' || spec.cliId === 'antigravity' || spec.cliId === 'grok') {
    return launchHeadlessWorkerDriver(spec.cliId, spec.cwd, spec.events, {
      policy: spec.policy, userDataDir: opts.userDataDir,
      ...(spec.permission ? { permission: spec.permission } : {}),
      ...(spec.developerInstructions ? { developerInstructions: spec.developerInstructions } : {}),
      ...(spec.resumeSessionId ? { resumeSessionId: spec.resumeSessionId } : {}),
      mcp: { command: opts.nodePath, args: [opts.mcpServerPath], ...common },
    });
  }
  return null;
}
