import { OrchestrationError } from './orchestration-types.js';

export type OrchestrationRemoteDispatchState =
  | 'offered'
  | 'running'
  | 'stop_pending'
  | 'stopped'
  | 'awaiting_pull'
  | 'delivered'
  | 'release_pending'
  | 'released'
  | 'needs_reconciliation';

export type ExecutionTarget =
  | { kind: 'local'; pane: string }
  | { kind: 'remote'; deviceId: string; agentId: string; projectId: string };

export type RemoteTarget = Extract<ExecutionTarget, { kind: 'remote' }>;
export type RemoteAgentSelection = Pick<RemoteTarget, 'deviceId' | 'agentId'>;

export function parseRemoteAgent(handle?: string): RemoteAgentSelection | undefined {
  if (parseRemoteDispatchHandle(handle) || handle?.startsWith('remote:')) {
    throw new OrchestrationError('invalid_argument', '远端代理句柄不能用于选人，请使用 remote-agent:<deviceId>/<agentId>。');
  }
  const match = /^remote-agent:([^/]+)\/([^/]+)$/.exec(handle ?? '');
  if (!match && handle?.startsWith('remote-agent:')) {
    throw new OrchestrationError('invalid_argument', '无效的远端 Agent 句柄。');
  }
  return match ? { deviceId: match[1], agentId: match[2] } : undefined;
}

export function parseRemoteDispatchHandle(handle?: string): { deviceId: string; requestId: string } | undefined {
  const match = /^remote:([^/]+)\/([^/]+)$/.exec(handle ?? '');
  return match ? { deviceId: match[1], requestId: match[2] } : undefined;
}

export function remoteAgentHandle(deviceId: string, agentId: string): string {
  return 'remote-agent:' + deviceId + '/' + agentId;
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
  remoteControlEpoch?: number;
  remoteTakenOver?: boolean;
  remoteInputPrompt?: string;
  remoteSnapshotOid?: string;
  remoteResultError?: string;
  remotePullFailure?: {
    attemptId: string;
    snapshotOid: string;
    failures: number;
    retryable: boolean;
    nextAt?: number;
  };
  remoteDeliveryError?: string;
  remoteReconcileError?: string;
  remoteResidualBranches?: string[];
  remoteMirrors?: { path: string; branch: string; oid: string }[];
}

export function remoteDispatchHandle(targetDeviceId: string, requestId: string): string {
  return `remote:${targetDeviceId}/${requestId}`;
}
