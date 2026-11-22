export type OrchestrationRemoteDispatchState =
  | 'offered'
  | 'running'
  | 'pending_sync'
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
}
