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
}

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

export function commandContent(command: HubCommand): string {
  // Hub sorts object keys and preserves array order when hashing a command.
  return JSON.stringify(command, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
}
