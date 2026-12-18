import { readFile } from 'node:fs/promises';
import { AtomicSnapshotWriter } from '../persistence/atomic-snapshot-writer.js';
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

export class CollaborationState {
  private state: LocalState = { version: 1, devices: {} };
  private readonly writer: AtomicSnapshotWriter;
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {
    this.writer = new AtomicSnapshotWriter(() => file, { fileMode: 0o600, directoryMode: 0o700 });
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.file, 'utf8');
      const value = JSON.parse(raw) as LocalState;
      if (value?.version !== 1 || !value.devices || typeof value.devices !== 'object' || Array.isArray(value.devices)) {
        throw new Error('协作状态文件格式无效');
      }
      this.state = value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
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

  updateDevice(key: string, change: (device?: LocalDevice) => LocalDevice): Promise<void> {
    const job = this.pending.then(async () => {
      const next = structuredClone(this.state);
      next.devices[key] = change(next.devices[key]);
      await this.writer.write(() => JSON.stringify(next));
      this.state = next;
    });
    this.pending = job.catch(() => {});
    return job;
  }

  async flush(): Promise<void> {
    await this.pending;
  }
}
