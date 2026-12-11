import { launchAgentDriver } from '../agent-runtime/driver-launcher.js';
import type { AgentSessionDriver } from '../orchestration/agent-session-driver.js';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import type { SwarmDriverLaunchSpec, SwarmDriverLauncher } from './swarm-service.js';

/**
 * Real-CLI launcher for Swarm members on the shared agent launcher (Swarm plane of the unified agent
 * MCP server). Each member's MCP server gets only its own credentials.
 */
export function createSwarmDriverLauncher(opts: { mcpServerPath: string; nodePath: string; userDataDir?: string }): SwarmDriverLauncher {
  return (spec: SwarmDriverLaunchSpec): AgentSessionDriver => {
    const driver = launchAgentDriver(opts, { ...spec, plane: 'swarm' });
    if (!driver) throw new OrchestrationError('invalid_argument', `${spec.cliId} 不能作为 Swarm 成员运行。`);
    return driver;
  };
}
