export type OrchestrationRemoteDispatchState =
  | 'offered'
  | 'running'
  | 'stop_pending'
  | 'stopped'
  | 'awaiting_pull'
  | 'delivered'
  | 'needs_reconciliation';

export interface OrchestrationDispatchLocationFields {
  executionLocation: 'local' | 'remote';
  targetDeviceId?: string;
  requestId?: string;
  hubTaskId?: string;
  attemptId?: string;
  remoteDispatchId?: string;
  remoteState?: OrchestrationRemoteDispatchState;
  remoteSyncStale?: boolean;
}

export function remoteDispatchHandle(targetDeviceId: string, requestId: string): string {
  return `remote:${targetDeviceId}/${requestId}`;
}
