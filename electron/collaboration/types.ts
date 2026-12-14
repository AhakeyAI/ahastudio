export interface RepositoryIdentity {
  provider: 'github';
  canonicalUrl: string;
}

export const DEFAULT_MAX_ACTIVE_WORKERS = 8;

export interface RemoteDispatchLocation {
  executionLocation: "local" | "remote";
  targetDeviceId?: string;
  hubTaskId?: string;
  attemptId?: string;
  remoteDispatchId?: string;
  remoteAccount?: string;
}
