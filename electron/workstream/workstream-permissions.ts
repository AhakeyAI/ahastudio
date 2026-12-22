import { posix } from 'node:path';
import { SETUP_NOTES_PREFIX } from './shared-space-provider.js';
import { WorkstreamError, type WorkstreamTaskStatus } from './workstream-types.js';

/**
 * The unified Workstream MCP surface (docs/architecture.md): 19 platform primitives, 4 retained
 * Swarm primitives, and 5 D7.1 managed Git tools (no host `verify` / `publish_to_main`). `scripts/check-architecture.mjs` reads this
 * literal array and requires it to equal the keys of `WORKSTREAM_TOOL_DEFS` in `workstream-tool-defs.ts`.
 */
export const WORKSTREAM_TOOL_NAMES = [
  'CreateTask',
  'ListTasks',
  'ReadTask',
  'UpdateTask',
  'DeleteTask',
  'SpawnAgent',
  'ListAgents',
  'ReadAgentTranscript',
  'InspectAgentOutcome',
  'SendMessage',
  'InterruptAgent',
  'HandoffAgent',
  'RenameAgent',
  'ArchiveAgent',
  'AskUser',
  'WithdrawAskUser',
  'RequestAttention',
  'SpaceDoc',
  'StartTaskSwarm',
  'swarm',
  'post_message',
  'read_board',
  'board_wait',
  'GitCommit',
  'GitPush',
  'GitMergePreview',
  'GitMerge',
  'GitCleanup',
] as const;
export type WorkstreamToolName = (typeof WORKSTREAM_TOOL_NAMES)[number];

/** The retained Swarm primitives, proxied to `dispatchSwarmTool` of the mounted nested Swarm. */
export const WORKSTREAM_SWARM_TOOLS: ReadonlySet<string> = new Set<string>(['swarm', 'post_message', 'read_board', 'board_wait']);

export type WorkstreamCallerRole = 'orchestrator' | 'task-agent' | 'swarm-member' | 'listener' | 'user';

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
  /** The client needs a tool list that never changes (Codex reads it once; Antigravity): it sees tools that only work later. */
  fixedToolList?: boolean;
}

const ALL: readonly WorkstreamToolName[] = WORKSTREAM_TOOL_NAMES;

/**
 * D7.1 managed Git tools (shared with the Swarm plane). The person changes Git delivery only through
 * the desktop UI, never as a tool caller; writers get only their own commit / push.
 */
export const WORKSTREAM_GIT_TOOLS: ReadonlySet<string> = new Set<string>(['GitCommit', 'GitPush', 'GitMergePreview', 'GitMerge', 'GitCleanup']);

/** Declarative role matrix: what each caller sees in `tools/list` and may call. */
const TOOLS_BY_ROLE: Readonly<Record<WorkstreamCallerRole, readonly WorkstreamToolName[]>> = {
  // `workstreamToolsForCaller` decides when the Swarm primitives are advertised; until a Swarm is
  // mounted the host refuses them (`no_swarm`), advertised or not.
  orchestrator: ALL,
  user: ALL.filter((tool) => tool !== 'AskUser' && tool !== 'WithdrawAskUser' && tool !== 'RequestAttention' && !WORKSTREAM_GIT_TOOLS.has(tool)),
  'task-agent': [
    'ListTasks', 'ReadTask', 'UpdateTask', 'ListAgents', 'ReadAgentTranscript', 'SendMessage',
    'AskUser', 'WithdrawAskUser', 'RequestAttention', 'SpaceDoc', 'GitCommit', 'GitPush',
  ],
  'swarm-member': ['SpaceDoc', 'swarm', 'post_message', 'read_board', 'board_wait'],
  listener: ['CreateTask', 'ListTasks', 'ReadTask', 'UpdateTask', 'ListAgents', 'SendMessage', 'SpaceDoc'],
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
    case 'ReadAgentTranscript':
    case 'read_board':
    case 'board_wait':
    case 'GitMergePreview':
      return true;
    case 'WithdrawAskUser':
      return !Array.isArray(args.askIds) || args.askIds.length === 0;
    case 'SpaceDoc':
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

/**
 * What `tools/list` advertises to one caller: an Orchestrator without a mounted Swarm does not see
 * the Swarm primitives (the MCP server emits `notifications/tools/list_changed` once one is bound).
 * A `fixedToolList` client sees them from the start: Codex ignores that notification and its model can
 * only call listed tools.
 */
export function workstreamToolsForCaller(caller: Pick<WorkstreamCaller, 'role' | 'swarmId' | 'fixedToolList'>): readonly WorkstreamToolName[] {
  const tools = TOOLS_BY_ROLE[caller.role];
  if (caller.role === 'orchestrator' && !caller.swarmId && !caller.fixedToolList) return tools.filter((tool) => !WORKSTREAM_SWARM_TOOLS.has(tool));
  return tools;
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

/** True for a Shared File Space path under `setup-notes/` (case-insensitive, after normalizing backslashes, `./`, leading `/` and `..` segments). */
export function isSetupNotesPath(path: unknown): boolean {
  if (typeof path !== 'string') return false;
  const normalized = posix.normalize(path.trim().replace(/\\/g, '/')).replace(/^(?:\.?\/)+/, '').toLowerCase();
  const prefix = SETUP_NOTES_PREFIX.toLowerCase();
  return normalized === prefix.replace(/\/$/, '') || normalized.startsWith(prefix);
}

const SPACE_MUTATING_ACTIONS: ReadonlySet<string> = new Set(['write', 'edit', 'delete']);
/** Host-owned Shared File Space folder (overflow copies, message attachments). */
export const SYSTEM_SPACE_PREFIX = 'system/';

/** True for a Shared File Space path under `system/`, normalized like {@link isSetupNotesPath}. */
export function isSystemSpacePath(path: unknown): boolean {
  if (typeof path !== 'string') return false;
  const normalized = posix.normalize(path.trim().replace(/\\/g, '/')).replace(/^(?:\.?\/)+/, '').toLowerCase();
  return normalized === SYSTEM_SPACE_PREFIX.replace(/\/$/, '') || normalized.startsWith(SYSTEM_SPACE_PREFIX);
}

/**
 * Throws `permission_denied` (HTTP 403) unless `caller` may call `tool` with `args`. Role-level
 * rules come from the matrix; argument-level rules that need no state live here too. The service
 * still enforces state-dependent rules (task ownership) before executing.
 */
export function assertWorkstreamToolAllowed(
  caller: WorkstreamCaller, tool: string, args: Record<string, unknown>,
): asserts tool is WorkstreamToolName {
  if (!isWorkstreamToolName(tool)) throw new WorkstreamError('not_found', `未知的 Workstream 工具：${tool}`);
  const label = caller.role === 'user' ? '人' : `@${caller.handle}（${caller.role}）`;
  if (!TOOLS_BY_ROLE[caller.role].includes(tool)) deny(`${label} 不能调用 ${tool}。`);
  const action = typeof args.action === 'string' ? args.action : '';
  // setup-notes/ is injected into the Orchestrator's instructions and every agent preamble, so
  // only the Orchestrator and the person may change it.
  if (tool === 'SpaceDoc' && caller.role !== 'orchestrator' && caller.role !== 'user'
    && SPACE_MUTATING_ACTIONS.has(action) && isSetupNotesPath(args.path)) {
    deny(`${label} 不能修改 ${SETUP_NOTES_PREFIX}：它会注入所有 Agent 的指令，只有 @orchestrator 或人可以改。`);
  }
  if (tool === 'SpaceDoc' && caller.role !== 'orchestrator' && caller.role !== 'user'
    && action === 'delete' && isSystemSpacePath(args.path)) {
    deny(`${label} 不能删除 ${SYSTEM_SPACE_PREFIX} 下的宿主文档，只有 @orchestrator 或人可以删。`);
  }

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
      if (tool === 'SendMessage' && args.steer === true) deny(`${label} 不能实时引导（steer）其他 Agent；请用普通 SendMessage 汇报。`);
      if (tool === 'SendMessage' && !targetsOrchestrator(caller, args.sessionId ?? args.to)) {
        deny(`${label} 只能给 Orchestrator 发消息。`);
      }
      if (tool === 'SendMessage' && args.taskId !== undefined) deny(`${label} 不能用 SendMessage 重新分配任务。`);
      // A task agent's questions always belong to its own task, so the answer can find its way back.
      if (tool === 'AskUser' && args.taskId !== undefined && args.taskId !== null && args.taskId !== caller.taskId) {
        deny(`${label} 只能就自己的任务${caller.taskId ? ` ${caller.taskId}` : ''}向人提问。`);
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
      if (tool === 'SendMessage' && args.steer === true) deny(`${label} 不能实时引导（steer）其他 Agent；请用普通 SendMessage 汇报。`);
      if (tool === 'SendMessage' && !targetsOrchestrator(caller, args.sessionId ?? args.to)) {
        deny(`${label} 只能给 Orchestrator 发消息。`);
      }
      if (tool === 'SendMessage' && args.taskId !== undefined) deny(`${label} 不能用 SendMessage 重新分配任务。`);
      if (tool === 'SpaceDoc' && !READ_ONLY_SPACE_ACTIONS.has(action)) deny(`${label} 只能 list / read 共享文档。`);
      return;
    case 'swarm-member':
      if (tool === 'SpaceDoc' && !READ_ONLY_SPACE_ACTIONS.has(action)) deny(`${label} 只能 list / read 共享文档。`);
      // Aligned with swarm-permissions.ts: members run status only.
      if (tool === 'swarm' && !MEMBER_SWARM_ACTIONS.has(action)) deny(`成员只能执行 swarm(action="status")；${action || '该动作'} 由协调者执行。`);
      if (tool === 'post_message' && (args.verdict !== undefined || args.findings !== undefined)) {
        deny('post_message 不支持 verdict / findings 参数。');
      }
      return;
    default:
      return;
  }
}
