/**
 * Legacy v1 orchestration MCP permission metadata (retired `aha-mcp-server.cjs` surface).
 * Still referenced by `codex-app-server-pilot.ts` (default allowlist/role helpers),
 * `headless-workers.ts` (`SUB_WORKER_HTTP_ACTIONS`, `GATED_COORDINATOR_ACTIONS`, `sessionGateDecision`),
 * and tests. Authoritative active MCP tool definitions and role matrices live in
 * `electron/workstream/workstream-{tool-defs,permissions}.ts` and
 * `electron/swarm/swarm-{tool-defs,permissions}.ts`.
 */

/** Who calls the tool: the Run's Coordinator, or a Worker by what its dispatch may do. */
export type McpToolRole = 'coordinator' | 'writable-worker' | 'readonly-worker' | 'reviewer';
export const MCP_TOOL_ROLES: readonly McpToolRole[] = ['coordinator', 'writable-worker', 'readonly-worker', 'reviewer'];
const WORKER_ROLES = ['writable-worker', 'readonly-worker', 'reviewer'] as const satisfies readonly McpToolRole[];

export type McpToolGroup =
  | 'dispatch-contract' | 'board' | 'roster' | 'delegation' | 'team' | 'management'
  | 'inspection' | 'verification' | 'integration';

/** What the tool reaches: the caller itself, its Run, the Workers it manages, or the repository. */
export type McpToolScope = 'self' | 'run' | 'managed-workers' | 'repository';

/**
 * `read` only observes. `write` records messages, reports or host jobs. `confirmed` starts Workers
 * only after the person confirms the proposal. `gated` changes Workers or Git history and passes
 * the host's per-call gate (`sessionGateDecision`, publication consent).
 */
export type McpToolPermission = 'read' | 'write' | 'confirmed' | 'gated';

export interface McpToolPermissionEntry {
  readonly group: McpToolGroup;
  readonly scope: McpToolScope;
  readonly permission: McpToolPermission;
  /** Roles that always get the tool. */
  readonly roles: readonly McpToolRole[];
  /** Worker roles that get the tool only while their dispatch may start sub-Workers. */
  readonly delegatingRoles?: readonly McpToolRole[];
  /** HTTP orchestration actions the tool calls. */
  readonly actions: readonly string[];
}

// A Worker that may start sub-Workers runs them with non-destructive Coordinator tools. Reviewers
// never delegate: a review stays one isolated, read-only verdict.
const SUB_WORKER_ROLES = ['writable-worker', 'readonly-worker'] as const satisfies readonly McpToolRole[];

export const MCP_TOOL_PERMISSIONS = {
  report_done: { group: 'dispatch-contract', scope: 'self', permission: 'write', roles: WORKER_ROLES, actions: ['worker-done-self'] },
  ask_coordinator: { group: 'dispatch-contract', scope: 'self', permission: 'write', roles: WORKER_ROLES, actions: ['ask-self'] },
  list_coding_agents: { group: 'roster', scope: 'run', permission: 'read', roles: ['coordinator'], delegatingRoles: SUB_WORKER_ROLES, actions: ['agents'] },
  delegate_task: { group: 'delegation', scope: 'run', permission: 'confirmed', roles: ['coordinator'], delegatingRoles: SUB_WORKER_ROLES, actions: ['delegate-task'] },
  team_status: { group: 'team', scope: 'managed-workers', permission: 'read', roles: ['coordinator'], delegatingRoles: SUB_WORKER_ROLES, actions: ['mcp-context'] },
  post_message: { group: 'board', scope: 'run', permission: 'write', roles: MCP_TOOL_ROLES, actions: ['board-post'] },
  read_board: { group: 'board', scope: 'run', permission: 'read', roles: MCP_TOOL_ROLES, actions: ['board-read'] },
  board_wait: { group: 'board', scope: 'run', permission: 'read', roles: MCP_TOOL_ROLES, actions: ['board-wait', 'check'] },
  team_wait: { group: 'team', scope: 'managed-workers', permission: 'read', roles: ['coordinator'], delegatingRoles: SUB_WORKER_ROLES, actions: ['board-wait', 'check'] },
  message_worker: { group: 'team', scope: 'managed-workers', permission: 'write', roles: ['coordinator'], delegatingRoles: SUB_WORKER_ROLES, actions: ['role-message'] },
  manage_worker: { group: 'management', scope: 'managed-workers', permission: 'gated', roles: ['coordinator'], actions: ['role-manage'] },
  reconcile_worker: { group: 'management', scope: 'managed-workers', permission: 'gated', roles: ['coordinator'], actions: ['worker-reconcile'] },
  inspect_worker_diff: { group: 'inspection', scope: 'managed-workers', permission: 'read', roles: ['coordinator'], delegatingRoles: SUB_WORKER_ROLES, actions: ['worker-diff'] },
  integrate_worker: { group: 'integration', scope: 'repository', permission: 'gated', roles: ['coordinator'], actions: ['worker-integrate'] },
  verify_worker: { group: 'verification', scope: 'repository', permission: 'write', roles: ['coordinator'], actions: ['verification-start'] },
  inspect_run_diff: { group: 'inspection', scope: 'run', permission: 'read', roles: ['coordinator'], actions: ['run-diff'] },
  finalize_run_integration: { group: 'integration', scope: 'repository', permission: 'gated', roles: ['coordinator'], actions: ['run-finalize'] },
} as const satisfies Record<string, McpToolPermissionEntry>;

export type McpToolName = keyof typeof MCP_TOOL_PERMISSIONS;
export const MCP_TOOL_NAMES = Object.keys(MCP_TOOL_PERMISSIONS) as McpToolName[];

function entry(name: McpToolName): McpToolPermissionEntry {
  return MCP_TOOL_PERMISSIONS[name];
}

/** The tools `role` may list and call; `canDelegate` adds the sub-Worker tools its role allows. */
export function mcpToolsForRole(role: McpToolRole, options: { canDelegate?: boolean } = {}): McpToolName[] {
  return MCP_TOOL_NAMES.filter((name) => {
    const tool = entry(name);
    if (tool.roles.includes(role)) return true;
    return options.canDelegate === true && (tool.delegatingRoles ?? []).includes(role);
  });
}

/** Tools `role` gets only because its dispatch may start sub-Workers. */
export function mcpSubWorkerTools(role: McpToolRole = 'writable-worker'): McpToolName[] {
  return MCP_TOOL_NAMES.filter((name) => !entry(name).roles.includes(role) && (entry(name).delegatingRoles ?? []).includes(role));
}

/** The caller role for a dispatch, or the Coordinator when there is none. */
export function mcpToolRoleFor(dispatch: {
  reviewOfDispatchId?: string | null; reviewOfRunId?: string | null; readOnly?: boolean; workerPolicy?: string;
} | null, isWorker: boolean): McpToolRole {
  if (!isWorker) return 'coordinator';
  if (!dispatch) return 'readonly-worker';
  if (dispatch.reviewOfDispatchId || dispatch.reviewOfRunId) return 'reviewer';
  if (dispatch.readOnly === true || dispatch.workerPolicy === 'read-only') return 'readonly-worker';
  return 'writable-worker';
}

/** Worker scoped reads and mailbox operations the `aha` CLI uses besides the MCP tools. */
export const WORKER_BASE_HTTP_ACTIONS = [
  'mcp-context', 'check', 'inbox', 'send', 'run-current', 'run-show', 'task-list', 'task-show',
  'dispatch-show', 'worker-list', 'worker-show', 'worker-read', 'worker-diff',
] as const;

/**
 * Coordinator scoped reads besides the MCP tools. Raw starts (worker-start, dispatch) and run
 * binding stay closed so every new Worker passes through delegate-task and its confirmation gate.
 */
export const COORDINATOR_BASE_HTTP_ACTIONS = [
  'mcp-context', 'facts', 'check', 'inbox', 'run-current', 'run-show', 'task-list', 'task-show',
  'dispatch-show', 'worker-list', 'worker-show', 'worker-read', 'coordinator-status',
] as const;

export function httpActionsForRole(role: McpToolRole, options: { canDelegate?: boolean } = {}): Set<string> {
  const base: readonly string[] = role === 'coordinator' ? COORDINATOR_BASE_HTTP_ACTIONS : WORKER_BASE_HTTP_ACTIONS;
  return new Set([...base, ...mcpToolsForRole(role, options).flatMap((name) => entry(name).actions)]);
}

/** Every action any Worker role may call without sub-Worker rights. */
export const WORKER_HTTP_ACTIONS: ReadonlySet<string> = new Set(
  WORKER_ROLES.flatMap((role) => [...httpActionsForRole(role)]),
);

/** Actions a Worker gains only while its dispatch may start sub-Workers. */
export const SUB_WORKER_HTTP_ACTIONS: ReadonlySet<string> = new Set(
  SUB_WORKER_ROLES.flatMap((role) => [...httpActionsForRole(role, { canDelegate: true })])
    .filter((action) => !WORKER_HTTP_ACTIONS.has(action)),
);

export const COORDINATOR_HTTP_ACTIONS: ReadonlySet<string> = httpActionsForRole('coordinator');

/** Coordinator actions behind the host's per-call gate, by the tool that calls them. */
export const GATED_COORDINATOR_ACTIONS: Readonly<Record<string, McpToolName>> = Object.fromEntries(
  mcpToolsForRole('coordinator')
    .filter((name) => entry(name).permission === 'gated')
    .flatMap((name) => entry(name).actions.map((action) => [action, name])),
);
