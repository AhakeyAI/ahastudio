// A host-created snapshot, never supplied by a renderer or the search index.
export interface BoardScope {
  workstreamId?: string;
  tasks: Set<string>;
  asks: Set<string>;
}

export interface SearchScope extends BoardScope {
  turns: Map<string, string>;
  overflow: Set<string>;
}

interface BoardOrigin {
  workstreamId: string;
  kind: string;
  channel: string;
  from: string;
  summary: string;
  taskId: string | null;
  refs: { type: string; value: string }[];
}

// Live tail, history and search all read the same persisted provenance. Explicit
// publications (including RequestAttention) are project-wide. A system copy of
// a question is not a publication, even when its apparent sender is "user".
export function boardVisible(scope: BoardScope, event: BoardOrigin) {
  if (event.workstreamId !== scope.workstreamId) return false;
  const requests = event.refs.filter(r => r.type === 'ask');
  // Legacy deliverToAsker and routeAskUserOutcome reused ordinary task events.
  // Their fixed host envelopes can only veto absent or conflicting refs. Never
  // use an ID in the text to look up a room or grant access to a row.
  const transfer = event.kind === 'agent-message' && event.from === 'user'
    ? /^(?:（复活）)?\[from @user\] \[AskUser ([^\]]*)\]/.exec(event.summary)
    : event.kind === 'agent-outcome' && event.from === 'host'
      ? /^未能把问题 (\S*) 的(?:答复|跳过)结果送回 @/.exec(event.summary)
      : null;
  if (transfer && (requests.length !== 1 || requests[0]!.value !== transfer[1])) return false;
  if (requests.length) {
    return requests.every(r => scope.asks.has(r.value)) &&
      (event.taskId === null || scope.tasks.has(event.taskId)) &&
      event.refs.every(r => r.type !== 'task' || scope.tasks.has(r.value));
  }
  switch (event.kind) {
    case 'swarm-post':
    case 'doc-published':
    case 'automation-run':
      return true;
    case 'ask-user':
      return event.channel === 'attention' && event.refs.some(r => r.type === 'doc' && r.value.startsWith('document://'));
    case 'task-transition':
    case 'agent-message':
    case 'agent-outcome':
      return !!event.taskId && scope.tasks.has(event.taskId) &&
        event.refs.every(r => r.type !== 'task' || scope.tasks.has(r.value));
    default:
      return false;
  }
}
