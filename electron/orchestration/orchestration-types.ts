/**
 * Shared error type of the golden kernel. The v1 orchestration runtime and its record types
 * are retired (W4b / ADR D7); Swarm and Workstream modules use this error for HTTP-compatible
 * rejections.
 */
export type OrchestrationErrorCode =
  | 'invalid_argument'
  | 'not_found'
  | 'run_not_found'
  | 'duplicate_run'
  | 'task_not_found'
  | 'duplicate_task'
  | 'request_mismatch'
  | 'request_outcome_unknown'
  | 'task_not_ready'
  | 'task_cycle'
  | 'cyclic_dependency'
  | 'dispatch_not_found'
  | 'dispatch_inactive'
  | 'dispatch_fenced'
  | 'circuit_broken'
  | 'worker_busy'
  | 'worker_limit_reached'
  | 'consumer_fenced'
  | 'answer_conflict'
  | 'stale_delivery'
  | 'delivery_not_found'
  | 'gate_not_found'
  | 'gate_already_resolved'
  | 'approval_not_found'
  | 'approval_already_resolved'
  | 'proposal_not_found'
  | 'proposal_already_resolved'
  | 'worktree_failed'
  | 'folder_no_git_worktree'
  | 'git_unborn_head'
  | 'git_capability_unavailable'
  | 'dubious-ownership'
  | 'permission-denied'
  | 'git-corrupt'
  | 'git-error'
  | 'not-found'
  | 'not-directory'
  | 'invalid-path'
  | 'symlink-unsafe'
  | 'restricted-path'
  | 'coordinator_already_running'
  | 'no_agent_detected'
  | 'terminal_is_coordinator'
  | 'terminal_unavailable'
  | 'prompt_delivery_failed'
  | 'invalid_transition'
  | 'request_aborted'
  | 'operation_rejected'
  | 'state_read_only';

export class OrchestrationError extends Error {
  readonly code: OrchestrationErrorCode;
  readonly data?: Record<string, unknown>;

  constructor(code: OrchestrationErrorCode, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = 'OrchestrationError';
    this.code = code;
    this.data = data;
  }
}
