import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { RepositoryIdentity } from './types.js';

export interface HubCommand {
  protocol: 2;
  requestId: string;
  action: string;
  payload: Record<string, unknown>;
}

export interface HubEntity {
  id: string;
  revision: number;
  [field: string]: unknown;
}

export interface HubSnapshot {
  protocol: 2;
  cursor: number;
  entities: Record<string, HubEntity[]>;
  capabilities?: string[];
  iceServers?: IceServers;
}

export const DEVICE_METRICS_FEATURE = 'device-metrics-v1';
export const DEVICE_METRICS_MAX_BYTES = 4096;
export interface DeviceMetricsSnapshot {
  cpuPct: number;
  cpuThreads: number;
  memPct: number;
  memUsedBytes: number;
  memTotalBytes: number;
  gpu?: { name?: string; utilPct: number; vramUsedMb?: number; vramTotalMb?: number };
  tempC?: number;
  batteryPct?: number;
  task?: { taskId: string; cpuPct: number; memoryBytes: number };
}
export type DeviceMetricsFrame =
  | { kind: 'device.metrics.subscribe'; leaseId: string; detailActive: boolean; taskId?: string }
  | { kind: 'device.metrics.unsubscribe'; leaseId: string }
  | { kind: 'device.metrics.snapshot'; leaseId: string; snapshot: DeviceMetricsSnapshot };

export type IceServers = { urls: string[] }[];
export type EncryptedSignal = { v: 1; alg: 'chacha20-poly1305'; keyId: string; nonce: string; ct: string };
export const PEER_CONTROL_FEATURE = 'p2p-control-v1';
export type PeerEnvelopeKind = 'envelope.ack' | 'dispatch.offer' | 'dispatch.receipt' | 'dispatch.state' |
  'dispatch.control' | 'dispatch.message' | 'dispatch.approval' | 'device.capabilities' | 'worker.timeline.sync' |
  'worker.runtime.request' | 'worker.runtime.reply' | 'git.sync.negotiate' | 'git.sync.manifest' | 'git.sync.ack';
export type PeerEnvelope = {
  v: 1;
  id: string;
  fromDeviceId: string;
  toDeviceId: string;
  accountScope: string;
  sentAt: number;
  scope: string;
  seq: number;
  kind: PeerEnvelopeKind;
} & ({ payload: Record<string, unknown>; encryptedPayload?: never } |
  { payload?: never; encryptedPayload: EncryptedSignal });

export interface MailboxEntry { cursor: number; envelope: PeerEnvelope }
export type PeerSignal = { sessionId: string; toDeviceId: string; providerId: string } & (
  { signal: string; encryptedSignal?: never } | { signal?: never; encryptedSignal: EncryptedSignal }
);

export interface HubEvent {
  protocol: 2;
  seq: number;
  kind: string;
  id: string;
  revision: number;
  value: HubEntity;
}

const schema = (version: string) =>
  JSON.parse(readFileSync(new URL(version + '.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({ strict: true });
const local = schema('v1');
ajv.addSchema(local);
const shared = schema('v2');
const commandValidator = ajv.compile<HubCommand>(shared);
const snapshotValidator = ajv.compile<HubSnapshot>({ $ref: shared.$id + '#/$defs/wireSnapshot' });
const eventValidator = ajv.compile<HubEvent>({ $ref: shared.$id + '#/$defs/wireEvent' });
export const validDeviceMetrics = ajv.compile<DeviceMetricsFrame>({ $ref: shared.$id + '#/$defs/deviceMetricsFrame' });
export const validPeerSignal = ajv.compile<PeerSignal>({ $ref: shared.$id + '#/$defs/peerSignal' });
export const validIceServers = ajv.compile<IceServers>({ $ref: shared.$id + '#/$defs/iceServers' });
export const validPeerEnvelope = ajv.compile<PeerEnvelope>({ $ref: shared.$id + '#/$defs/peerEnvelopeV1' });
const projectConfigValidator = ajv.compile<{ name: string; repository: RepositoryIdentity }>({
  $ref: local.$id + '#/$defs/projectConfig',
});

export function assertHubCommand(value: unknown): asserts value is HubCommand {
  if (!commandValidator(value)) throw new Error('无效的 Hub 命令');
}

export function assertHubSnapshot(value: unknown): asserts value is HubSnapshot {
  if (!snapshotValidator(value)) throw new Error('无效的 Hub 快照');
}

export function assertHubEvent(value: unknown): asserts value is HubEvent {
  if (!eventValidator(value) || value.value.id !== value.id || value.value.revision !== value.revision) {
    throw new Error('无效的 Hub 事件');
  }
}

export function assertProjectConfig(value: unknown): asserts value is { name: string; repository: RepositoryIdentity } {
  if (!projectConfigValidator(value)) throw new Error('无效的仓库项目配置');
}

export function isSupplementCommand(command: HubCommand): boolean {
  return command.action === 'task.control' && command.payload?.operation === 'supplement';
}

export function commandContent(command: HubCommand): string {
  // Hub sorts object keys and preserves array order when hashing a command.
  return JSON.stringify(command, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
}
