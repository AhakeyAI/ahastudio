// Real AhaStudio modules the eval runs against (build first: `npm run build:electron`), so the Orchestrator
// sees the same instructions, tool definitions and wake text as in the app.
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const dist = (path) => pathToFileURL(join(repoRoot, 'dist-electron', path)).href;

export const { buildWorkstreamOrchestratorInstructions } = await import(dist('workstream/workstream-agent-runner.js'));
export const { WorkstreamAgentModels } = await import(dist('workstream/workstream-agent-models.js'));
export const { DEFAULT_OBJECTIVE_LIMITS, WorkstreamObjectiveLoop, WorkstreamObjectives } = await import(dist('workstream/workstream-objective.js'));
export const { WorkstreamError } = await import(dist('workstream/workstream-types.js'));
export const { SETUP_NOTES_MAX_BYTES, SETUP_NOTES_PREFIX } = await import(dist('workstream/shared-space-provider.js'));
export const { WORKSTREAM_TOOL_DEFS } = await import(dist('workstream/workstream-tool-defs.js'));
export const { WORKSTREAM_SWARM_TOOLS, WORKSTREAM_TOOL_NAMES, workstreamToolsForCaller } = await import(dist('workstream/workstream-permissions.js'));
export const { buildWorkstreamSwarmInstructions } = await import(dist('workstream/workstream-swarm-instructions.js'));
export const { codexMcpConfigArgs } = await import(dist('orchestration/codex-app-server-pilot.js'));
export const { nativeDriverEntries } = await import(dist('agent-drivers/driver-registry.js'));
export const { toolDefsFor } = await import(dist('agent-runtime/tool-defs.js'));
export const { formatWorkstreamWake } = await import(dist('workstream/workstream-wake-queue.js'));
export const { launchPlanFor } = await import(dist('local-tools/launch-plan.js'));
export const { resolveBinaryFromPath } = await import(dist('bin-resolve.js'));
export const { CLAUDE_BUILTIN_MULTI_AGENT_TOOLS, CLAUDE_PARENT_SESSION_ENV_KEYS, claudeAhaMcpConfig } = await import(dist('agent-drivers/claude/claude-protocol.js'));
export const agentMcpServerPath = join(repoRoot, 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');
