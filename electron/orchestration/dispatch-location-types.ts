export type OrchestrationRemoteDispatchState =
  | 'offered'
  | 'running'
  | 'stop_pending'
  | 'stopped'
  | 'awaiting_pull'
  | 'delivered'
  | 'needs_reconciliation';

export type ExecutionTarget =
  | { kind: 'local'; pane: string }
  | { kind: 'remote'; deviceId: string; agentId: string; projectId: string };

export type RemoteTarget = Extract<ExecutionTarget, { kind: 'remote' }>;
export type RemoteAgentSelection = Pick<RemoteTarget, 'deviceId' | 'agentId'>;

export function parseRemoteAgent(handle?: string): RemoteAgentSelection | undefined {
  const match = /^remote:([^/]+)\/([^/]+)$/.exec(handle ?? '');
  return match ? { deviceId: match[1], agentId: match[2] } : undefined;
}

export interface RemoteProposalFields {
  targetDeviceId?: string;
  projectId?: string;
  agentId?: string;
  taskVersion?: number;
}

export interface OrchestrationDispatchLocationFields {
  executionLocation: 'local' | 'remote';
  targetDeviceId?: string;
  requestId?: string;
  hubTaskId?: string;
  attemptId?: string;
  remoteDispatchId?: string;
  remoteState?: OrchestrationRemoteDispatchState;
  remoteSyncStale?: boolean;
  remoteAccount?: string;
  remoteRevision?: number;
}

export function remoteDispatchHandle(targetDeviceId: string, requestId: string): string {
  return `remote:${targetDeviceId}/${requestId}`;
}
