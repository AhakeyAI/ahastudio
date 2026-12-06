import { SWARM_TOOL_NAMES } from '../swarm/swarm-permissions.js';
import { WorkstreamError, type WorkstreamTaskStatus } from './workstream-types.js';

/**
 * The unified Workstream MCP surface (docs/workstreams-plan-a-architecture.md §6.1): 16 platform
 * primitives plus the 6 retained Swarm primitives. `scripts/check-architecture.mjs` reads this
 * literal array and requires it to equal the keys of `TOOL_DEFS` in `workstream-mcp-server.cjs`.
 */
export const WORKSTREAM_TOOL_NAMES = [
  'CreateTask',
  'ListTasks',
  'ReadTask',
  'UpdateTask',
  'DeleteTask',
  'SpawnAgent',
  'ListAgents',
  'InspectAgentOutcome',
  'SendMessage',
  'InterruptAgent',
  'RenameAgent',
  'ArchiveAgent',
  'AskUser',
  'SpaceDoc',
  'StartTaskSwarm',
  'Automation',
  'swarm',
  'post_message',
  'read_board',
  'board_wait',
  'verify',
  'publish_to_main',
] as const;
export type WorkstreamToolName = (typeof WORKSTREAM_TOOL_NAMES)[number];

/** The retained Swarm primitives, proxied to `dispatchSwarmTool` of the mounted nested Swarm. */
export const WORKSTREAM_SWARM_TOOLS: ReadonlySet<string> = new Set<string>(SWARM_TOOL_NAMES);

export type WorkstreamCallerRole = 'orchestrator' | 'task-agent' | 'swarm-member' | 'blind-reviewer' | 'listener' | 'user';

/** An authenticated caller, resolved by the host from its in-memory Bearer token on every request. */
export interface WorkstreamCaller {
  workstreamId: string;
  role: WorkstreamCallerRole;
  /** WorkstreamAgent id; null only for the person (`user`). */
  agentId: string | null;
  /** `@handle` of the agent, or `user`. */
  handle: string;
  /** The conversation behind an Orchestrator token (used for person-turn checks). */
  sessionId: string | null;
  /** Nested Swarm hot-bound to this credential (zero restart), if any. */
  swarmId: string | null;
  /** Task bound to a task-agent / listener; the only task a task-agent may update. */
  taskId: string | null;
  /** Agent id of the Workstream's Orchestrator (the only message target of a task-agent or listener). */
  orchestratorAgentId: string;
}

const ALL: readonly WorkstreamToolName[] = WORKSTREAM_TOOL_NAMES;

/** Declarative role matrix (§6.1): what each caller sees in `tools/list` and may call. */
const TOOLS_BY_ROLE: Readonly<Record<WorkstreamCallerRole, readonly WorkstreamToolName[]>> = {
  // Swarm primitives are listed up front so a hot-bound Swarm needs no restart (clients cache the list);
  // the host refuses them until a Swarm is mounted.
  orchestrator: ALL,
  user: ALL.filter((tool) => tool !== 'AskUser'),
  'task-agent': ['ListTasks', 'ReadTask', 'UpdateTask', 'SendMessage', 'SpaceDoc', 'verify'],
  'swarm-member': ['SpaceDoc', 'swarm', 'post_message', 'read_board', 'board_wait', 'verify'],
  'blind-reviewer': ['post_message', 'read_board'],
  listener: ['CreateTask', 'ListTasks', 'ReadTask', 'UpdateTask', 'ListAgents', 'SendMessage', 'SpaceDoc', 'Automation'],
};

const READ_ONLY_SPACE_ACTIONS: ReadonlySet<string> = new Set(['list', 'read']);
/** Status moves a task-agent may make on its own task: never closing it, never skipping review. */
const TASK_AGENT_STATUSES: ReadonlySet<WorkstreamTaskStatus> = new Set(['in_progress', 'in_review']);
const TASK_AGENT_UPDATE_KEYS: ReadonlySet<string> = new Set(['taskId', 'status', 'notes', 'appendNotes', 'stage', 'fields', 'addLinks']);
/** A listener may only add to a task (repeat counts, notes, links): never close, reassign or restructure it. */
const LISTENER_UPDATE_KEYS: ReadonlySet<string> = new Set(['taskId', 'appendNotes', 'fields', 'addLinks']);
const LISTENER_CREATE_KEYS: ReadonlySet<string> = new Set(['title', 'notes', 'repoId', 'stage', 'fields', 'links']);
const MEMBER_SWARM_ACTIONS: ReadonlySet<string> = new Set(['status']);

/** Calls that only read state: the only ones a read-only (newer-version) Workstream still serves (I10). */
export function isWorkstreamReadCall(tool: string, args: Record<string, unknown>): boolean {
  const action = typeof args.action === 'string' ? args.action : '';
  switch (tool) {
    case '_context':
    case 'ListTasks':
    case 'ReadTask':
    case 'ListAgents':
    case 'read_board':
    case 'board_wait':
      return true;
    case 'SpaceDoc':
    case 'Automation':
      return READ_ONLY_SPACE_ACTIONS.has(action);
    case 'swarm':
      return action === 'status';
    default:
      return false;
  }
}

/** Throws `state_read_only` for any state-changing or side-effecting call on a read-only Workstream. */
export function assertWorkstreamCallWritable(readOnly: boolean, tool: string, args: Record<string, unknown>): void {
  if (readOnly && !isWorkstreamReadCall(tool, args)) {
    throw new WorkstreamError('state_read_only', `这个 Workstream 的快照来自更新版本，只能查看；${tool} 已被拒绝。`, { reason: 'state_read_only' });
  }
}

export function workstreamToolsForRole(role: WorkstreamCallerRole): readonly WorkstreamToolName[] {
  return TOOLS_BY_ROLE[role];
}

export function isWorkstreamToolName(tool: string): tool is WorkstreamToolName {
  return (WORKSTREAM_TOOL_NAMES as readonly string[]).includes(tool);
}

function deny(message: string): never {
  throw new WorkstreamError('permission_denied', message, { reason: 'permission_denied' });
}

function definedKeys(args: Record<string, unknown>): string[] {
  return Object.keys(args).filter((key) => args[key] !== undefined);
}

/** True when `target` names the Orchestrator by agent id or `@handle`. */
function targetsOrchestrator(caller: WorkstreamCaller, target: unknown): boolean {
  if (typeof target !== 'string') return false;
  const value = target.trim().replace(/^@/, '').toLowerCase();
  return target.trim() === caller.orchestratorAgentId || value === 'orchestrator';
}

/**
 * Throws `permission_denied` (HTTP 403) unless `caller` may call `tool` with `args`. Role-level
 * rules come from the matrix; argument-level rules that need no state live here too. The service
 * still enforces state-dependent rules (task ownership, automation ownership) before executing.
 */
export function assertWorkstreamToolAllowed(
  caller: WorkstreamCaller, tool: string, args: Record<string, unknown>,
): asserts tool is WorkstreamToolName {
  if (!isWorkstreamToolName(tool)) throw new WorkstreamError('not_found', `未知的 Workstream 工具：${tool}`);
  const label = caller.role === 'user' ? '人' : `@${caller.handle}（${caller.role}）`;
  if (!TOOLS_BY_ROLE[caller.role].includes(tool)) deny(`${label} 不能调用 ${tool}。`);
  const action = typeof args.action === 'string' ? args.action : '';

  switch (caller.role) {
    case 'task-agent':
      if (tool === 'UpdateTask') {
        if (!caller.taskId || args.taskId !== caller.taskId) deny(`${label} 只能更新自己绑定的任务${caller.taskId ? ` ${caller.taskId}` : ''}。`);
        const extra = definedKeys(args).filter((key) => !TASK_AGENT_UPDATE_KEYS.has(key));
        if (extra.length) deny(`${label} 不能修改任务的 ${extra.join(', ')}。`);
        if (args.status !== undefined && !TASK_AGENT_STATUSES.has(args.status as WorkstreamTaskStatus)) {
          deny(`${label} 不能把任务置为 ${String(args.status)}：完成要经 Orchestrator 审阅，请推到 in_review。`);
        }
      }
      if (tool === 'SendMessage' && !targetsOrchestrator(caller, args.sessionId ?? args.to)) {
        deny(`${label} 只能给 Orchestrator 发消息。`);
      }
      if (tool === 'SendMessage' && args.taskId !== undefined) deny(`${label} 不能用 SendMessage 重新分配任务。`);
      if (tool === 'verify') {
        if (args.scope !== undefined && args.scope !== 'member') deny(`${label} 只能验证自己的快照（scope="member"）。`);
        if (args.name !== undefined && args.name !== caller.handle) deny(`${label} 只能验证自己的快照。`);
      }
      return;
    case 'listener':
      if (tool === 'CreateTask') {
        const extra = definedKeys(args).filter((key) => !LISTENER_CREATE_KEYS.has(key));
        if (extra.length) deny(`${label} 只能创建新的提案/告警任务，不能设置 ${extra.join(', ')}。`);
      }
      if (tool === 'UpdateTask') {
        const extra = definedKeys(args).filter((key) => !LISTENER_UPDATE_KEYS.has(key));
        if (extra.length) deny(`${label} 只能追加字段、备注或链接，不能修改 ${extra.join(', ')}。`);
      }
      if (tool === 'SendMessage' && !targetsOrchestrator(caller, args.sessionId ?? args.to)) {
        deny(`${label} 只能给 Orchestrator 发消息。`);
      }
      if (tool === 'SendMessage' && args.taskId !== undefined) deny(`${label} 不能用 SendMessage 重新分配任务。`);
      if (tool === 'SpaceDoc' && !READ_ONLY_SPACE_ACTIONS.has(action)) deny(`${label} 只能 list / read 共享文档。`);
      if (tool === 'Automation' && action !== 'read') deny(`${label} 只能读取自己的自动化游标（action="read"）。`);
      return;
    case 'swarm-member':
      if (tool === 'SpaceDoc' && !READ_ONLY_SPACE_ACTIONS.has(action)) deny(`${label} 只能 list / read 共享文档。`);
      // Aligned with swarm-permissions.ts: members run status only, verify themselves, never give verdicts.
      if (tool === 'swarm' && !MEMBER_SWARM_ACTIONS.has(action)) deny(`成员只能执行 swarm(action="status")；${action || '该动作'} 由协调者执行。`);
      // The member-name check happens in swarm-permissions.ts, against the Swarm member name.
      if (tool === 'verify' && args.scope !== undefined && args.scope !== 'member') deny('成员只能验证自己的快照（scope="member"）。');
      if (tool === 'post_message' && (args.verdict !== undefined || args.findings !== undefined)) {
        deny('只有出口盲审者可以提交 verdict / findings。');
      }
      return;
    default:
      return;
  }
}
