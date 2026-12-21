import { OrchestrationError } from '../orchestration/orchestration-types.js';
import { GIT_DELIVERY_TOOL_NAMES, GIT_WRITER_TOOLS } from '../agent-runtime/git-delivery-tools.js';
import type { SwarmCaller, SwarmCallerRole } from './swarm-types.js';

/**
 * The Swarm 2.0 MCP surface (docs/architecture.md). D7.1: no host `verify` / `publish_to_main` / sync / land; managed
 * delivery only through the five Git tools, each re-checked against the person's ceiling per call.
 */
const BOARD_TOOL_NAMES = ['swarm', 'post_message', 'read_board', 'board_wait'] as const;
export const SWARM_TOOL_NAMES = [...BOARD_TOOL_NAMES, ...GIT_DELIVERY_TOOL_NAMES] as const;
export type SwarmToolName = (typeof SWARM_TOOL_NAMES)[number];
export const SWARM_GIT_TOOLS: ReadonlySet<string> = new Set(GIT_DELIVERY_TOOL_NAMES);

export const SWARM_ACTIONS = ['title', 'status', 'models', 'add', 'model', 'channel', 'kill', 'plan', 'approve_plan', 'grant'] as const;
export type SwarmAction = (typeof SWARM_ACTIONS)[number];

/** Every member session must list this tool before it is usable (the board is its only voice). */
export const SWARM_REQUIRED_TOOL: SwarmToolName = 'post_message';

/** Declarative role matrix: which tools each caller sees and may call. */
const TOOLS_BY_ROLE: Readonly<Record<SwarmCallerRole, readonly SwarmToolName[]>> = {
  coordinator: SWARM_TOOL_NAMES,
  // The person changes Git settings and integrations through IPC, never through agent tools.
  user: BOARD_TOOL_NAMES,
  // Members commit and push only their own branch; whether they may is decided per call by the policy.
  member: [...BOARD_TOOL_NAMES, ...GIT_WRITER_TOOLS],
  // A lobby can only start a Swarm (`start_swarm`, checked in the dispatcher); everything else needs one.
  lobby: [],
};

/** Swarm actions a member may run on its own; all other actions are coordinator-only. */
const MEMBER_SWARM_ACTIONS: ReadonlySet<string> = new Set(['status']);

export function swarmToolsForRole(role: SwarmCallerRole): readonly SwarmToolName[] {
  return TOOLS_BY_ROLE[role];
}

/** Tools a member's driver runs without an approval prompt: exactly the ones its role may call. */
export function swarmApprovedTools(roleKind: 'member'): string[] {
  return [...TOOLS_BY_ROLE[roleKind]];
}

function deny(message: string): never {
  throw new OrchestrationError('operation_rejected', message, { reason: 'permission_denied' });
}

/** Throws unless `caller` may call `tool` with `args`; argument-level rules live here, not in prompts. */
export function assertSwarmToolAllowed(caller: SwarmCaller, tool: string, args: Record<string, unknown>): asserts tool is SwarmToolName {
  if (!(SWARM_TOOL_NAMES as readonly string[]).includes(tool)) {
    throw new OrchestrationError('not_found', `Unknown Swarm tool: ${tool}`);
  }
  if (caller.role === 'lobby') {
    deny(`还没有 Swarm：小任务直接自己完成；需要团队时先调用 start_swarm。`);
  }
  if (!TOOLS_BY_ROLE[caller.role].includes(tool as SwarmToolName)) {
    deny(`成员 @${caller.name} 不能调用 ${tool}。`);
  }
  if (tool === 'swarm' && args.action === 'kill' && args.force !== undefined && caller.role !== 'user') {
    deny('强制结束成员会丢弃未提交的改动，只能由人在界面上操作。');
  }
  if (caller.role !== 'member') return;
  if (tool === 'swarm') {
    const action = typeof args.action === 'string' ? args.action : '';
    if (!MEMBER_SWARM_ACTIONS.has(action)) deny(`成员只能执行 swarm(action="status")；${action || '该动作'} 由 @coordinator 执行。`);
  }
}
