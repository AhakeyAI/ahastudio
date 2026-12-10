import { launchHeadlessWorkerDriver } from '../agent-drivers/driver-registry.js';
import type { AgentSessionDriver } from '../orchestration/agent-session-driver.js';
import { workerGitEnvironment } from '../git/worker-git.js';
import { launchCodexPilot } from '../orchestration/codex-app-server-pilot.js';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import type { SwarmDriverLaunchSpec, SwarmDriverLauncher } from './swarm-service.js';

/**
 * Real-CLI launcher for Swarm members: Codex through its app-server, Claude / Antigravity / Grok
 * through their native drivers. Each member's MCP server gets only its own Swarm credentials.
 */
export function createSwarmDriverLauncher(opts: { mcpServerPath: string; nodePath: string; userDataDir?: string }): SwarmDriverLauncher {
  return (spec: SwarmDriverLaunchSpec): AgentSessionDriver => {
    const env = { AHA_SWARM_URL: spec.credentials.url, AHA_SWARM_TOKEN: spec.credentials.token };
    const common = { env, requiredTool: spec.requiredTool, approvedTools: spec.approvedTools, secrets: [spec.credentials.token] };
    if (spec.cliId === 'codex') {
      return launchCodexPilot({ cwd: spec.cwd, env: workerGitEnvironment(spec.cwd, opts.userDataDir), mcp: { serverPath: opts.mcpServerPath, ...common }, events: spec.events });
    }
    if (spec.cliId === 'claude' || spec.cliId === 'antigravity' || spec.cliId === 'grok') {
      return launchHeadlessWorkerDriver(spec.cliId, spec.cwd, spec.events, {
        policy: spec.policy, userDataDir: opts.userDataDir,
        ...(spec.permission ? { permission: spec.permission } : {}),
        resumeSessionId: spec.resumeSessionId,
        developerInstructions: spec.developerInstructions,
        mcp: { command: opts.nodePath, args: [opts.mcpServerPath], ...common },
      });
    }
    throw new OrchestrationError('invalid_argument', `${spec.cliId} 不能作为 Swarm 成员运行。`);
  };
}
