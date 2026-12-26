import type { AppState } from '../persistence/sqlite/client.js';
import { DEFAULT_MAX_ACTIVE_WORKERS } from './types.js';
import type { DeviceCredentialMetadata } from './device-credential.js';
import type { HubCommand, HubEntity, HubSnapshot } from './protocol.js';
import type { ProjectMount } from './local-project-access.js';
import type { PeerControlState } from './peer-control-transport.js';

export interface DeviceConfig {
  name: string;
  platform: 'windows' | 'macos' | 'linux';
  acceptingTasks: boolean;
  maxConcurrency: number;
  agents: { agentId: string; backendId: string; available: boolean; executionModes: ['worker'] }[];
}

export interface LocalDevice {
  deviceId: string;
  config: DeviceConfig;
  registrationRequestId: string;
  registrationCommand?: HubCommand;
  reportRecoveredConfig?: boolean;
  credential?: { cipher: string; metadata: DeviceCredentialMetadata };
  snapshot?: HubSnapshot;
  peerControl?: PeerControlState;
  outbox?: { command: HubCommand; attempted: boolean; supplementProjectId?: string }[];
  dispatchSources?: Record<string, { projectId: string; mount: ProjectMount }>;
  dispatchCancellations?: Record<string, DispatchCancellation>;
  reportDeviceConfig?: boolean;
  projects?: Record<string, ProjectAuthorization>;
  autoPrepare?: AutoPrepareSettings;
  preparations?: Record<string, PreparationState>;
}

export type PreparationFailure = 'CREDENTIAL_MISSING' | 'REPOSITORY_NOT_OWNED' |
  'REPOSITORY_NOT_PRIVATE' | 'TARGET_EXISTS' | 'PREPARE_FAILED';

export interface PreparationState {
  projectId: string;
  operationId: string;
  settingsRevision: number;
  bindingRevision: number;
  status: 'preparing' | 'ready' | 'failed' | 'cancelled' | 'revoked';
  failures?: number;
  retryAt?: number;
  reasonCode?: PreparationFailure;
  reason?: string;
  stageDirectory?: string;
  pendingReport?: string;
}

export interface AutoPrepareSettings {
  enabled: boolean;
  directory: string;
  allowRemotePush: boolean;
  allowOriginApproval: boolean;
  revision: number;
}

export type DispatchCancellation =
  | { requestId: string; status: 'cancelled'; task?: HubEntity }
  | { requestId: string; status: 'received'; task: HubEntity };

export interface ProjectAuthorization {
  projectId: string;
  mount: ProjectMount;
  revision: number;
  authorized: boolean;
  managed?: boolean;
  allowRemotePush: boolean;
  allowOriginApproval?: boolean;
  pendingReport?: string;
}

interface LocalState {
  version: 1;
  devices: Record<string, LocalDevice>;
}

// Never coerce persisted authorization values: even the string "false" is truthy.
function validDevice(device: LocalDevice): boolean {
  if (!device || typeof device.deviceId !== 'string' || !device.deviceId ||
      typeof device.registrationRequestId !== 'string' || !device.registrationRequestId ||
      typeof device.config?.acceptingTasks !== 'boolean' ||
      (device.credential !== undefined && typeof device.credential?.cipher !== 'string')) return false;
  const limit = device.config.maxConcurrency;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > DEFAULT_MAX_ACTIVE_WORKERS)) return false;
  const policy = device.autoPrepare;
  if (policy !== undefined && (typeof policy?.enabled !== 'boolean' || typeof policy.allowRemotePush !== 'boolean' ||
      typeof policy.allowOriginApproval !== 'boolean' || !Number.isSafeInteger(policy.revision) || policy.revision < 0)) return false;
  const grants = device.projects;
  if (grants === undefined) return true;
  return !!grants && typeof grants === 'object' && !Array.isArray(grants) &&
    Object.entries(grants).every(([id, grant]) => grant?.projectId === id &&
      typeof grant.authorized === 'boolean' && typeof grant.allowRemotePush === 'boolean' &&
      (grant.allowOriginApproval === undefined || typeof grant.allowOriginApproval === 'boolean') &&
      (grant.managed === undefined || typeof grant.managed === 'boolean') &&
      Number.isSafeInteger(grant.revision) && grant.revision > 0 && typeof grant.mount?.path === 'string');
}

export class CollaborationState {
  private state: LocalState = { version: 1, devices: {} };
  private revision = 0;
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly db: Pick<AppState, 'readCollaboration' | 'saveCollaboration'>) {}

  async load(): Promise<void> {
    const { revision, document } = await this.db.readCollaboration('devices');
    const value = (revision === 0 && document === null ? { version: 1, devices: {} } : document) as unknown as LocalState;
    if (value?.version !== 1 || !value.devices || typeof value.devices !== 'object' || Array.isArray(value.devices) ||
        !Object.values(value.devices).every(validDevice)) {
      throw new Error('协作记录损坏，已暂停连接。');
    }
    this.revision = revision;
    this.state = value;
  }

  dispatchOwner(memberId: string, target: string) {
    for (const [key, device] of Object.entries(this.state.devices)) {
      const task = Object.values(device.peerControl?.tasks ?? {}).find(row => row.requestId === memberId &&
        row.targetDeviceId === target && row.sourceDeviceId === device.deviceId);
      if (task) return { key, id: task.id };
    }
  }

  device(key: string): LocalDevice | undefined {
    return structuredClone(this.state.devices[key]);
  }

  updateDevice(key: string, change: (device?: LocalDevice) => LocalDevice | Promise<LocalDevice>): Promise<void> {
    const job = this.pending.then(async () => {
      const next = structuredClone(this.state);
      next.devices[key] = await change(next.devices[key]);
      this.revision = await this.db.saveCollaboration('devices', this.revision, { ...next });
      this.state = next;
    });
    this.pending = job.catch(() => {});
    return job;
  }

  async flush(): Promise<void> {
    await this.pending;
  }
}
