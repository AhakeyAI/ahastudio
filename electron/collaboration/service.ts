import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { HubConnection, hubRequest, normalizeHubUrl, type HubLink } from './connection.js';
import { encryptDeviceCredential, decryptDeviceCredential } from './device-credential.js';
import { assertHubCommand, type HubCommand, type HubEntity, type HubSnapshot } from './protocol.js';
import { CollaborationState, type DeviceConfig } from './state.js';

export interface CollaborationAccount {
  hubUrl: string;
  ownerId: string;
}

export interface CollaborationStatus {
  account?: CollaborationAccount;
  deviceId?: string;
  connected: boolean;
  generation?: number;
}

interface ServiceOptions {
  userData: string;
  fetch?: typeof fetch;
  allowLoopback?: boolean;
  onStatus?(status: CollaborationStatus): void;
}

function registrationConfig(): DeviceConfig {
  return {
    name: hostname().slice(0, 80) || 'AhaStudio',
    platform: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
    acceptingTasks: false,
    maxConcurrency: 1,
    agents: [],
  };
}

export class CollaborationService {
  private readonly state: CollaborationState;
  private readonly fetcher: typeof fetch;
  private readonly loaded: Promise<void>;
  private connection?: HubConnection;
  private account?: CollaborationAccount;
  private key?: string;
  private status: CollaborationStatus = { connected: false };
  private projected?: HubSnapshot;
  private opening?: AbortController;
  private closed = false;
  private pendingOpen: Promise<void> = Promise.resolve();

  constructor(private readonly options: ServiceOptions) {
    this.state = new CollaborationState(join(options.userData, 'collaboration', 'connection.json'));
    this.fetcher = options.fetch ?? fetch;
    this.loaded = this.state.load();
    void this.loaded.catch(() => {});
  }

  getStatus(): CollaborationStatus {
    return structuredClone(this.status);
  }

  getSnapshot(): HubSnapshot | undefined {
    return structuredClone(this.projected);
  }

  async signIn(hubUrl: string, login: string, password: string): Promise<CollaborationStatus> {
    const url = normalizeHubUrl(hubUrl, this.options.allowLoopback);
    const value = await hubRequest(url, '/v2/auth/login', this.fetcher, { body: { login, password } }) as {
      owner_id?: unknown; control_token?: unknown;
    };
    if (typeof value?.owner_id !== 'string' || typeof value.control_token !== 'string') {
      throw new Error('Hub 登录响应无法识别');
    }
    return this.connect({ hubUrl: url, ownerId: value.owner_id }, value.control_token);
  }

  connect(account: CollaborationAccount, controlToken?: string): Promise<CollaborationStatus> {
    if (this.closed) return Promise.reject(new Error('协作服务已关闭'));
    const normalized = {
      hubUrl: normalizeHubUrl(account.hubUrl, this.options.allowLoopback),
      ownerId: account.ownerId,
    };
    if (!normalized.ownerId) return Promise.reject(new Error('缺少 Hub 账号'));
    this.disconnect();
    const controller = new AbortController();
    this.opening = controller;
    const job = this.pendingOpen.then(() => this.open(normalized, controller.signal, controlToken));
    this.pendingOpen = job.then(() => {}, () => {});
    return job;
  }

  disconnect(): void {
    this.opening?.abort();
    const connection = this.connection;
    this.connection = undefined;
    connection?.stop();
    this.account = undefined;
    this.key = undefined;
    this.projected = undefined;
    this.setStatus(false);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.disconnect();
    await this.pendingOpen;
    await this.state.flush();
  }

  private async open(account: CollaborationAccount, signal: AbortSignal, controlToken?: string): Promise<CollaborationStatus> {
    await this.loaded;
    signal.throwIfAborted();
    const key = JSON.stringify([account.hubUrl, account.ownerId]);
    let device = this.state.device(key);
    if (!device) {
      if (!controlToken) throw new Error('请先登录以注册本机设备');
      await this.state.updateDevice(key, () => ({
        deviceId: randomUUID(), registrationRequestId: randomUUID(), config: registrationConfig(),
      }));
      device = this.state.device(key)!;
    }
    const binding = { ...account, serviceUrl: account.hubUrl, deviceId: device.deviceId };
    let token: string;
    if (device.credential) {
      if (!device.credential.metadata) throw new Error('缺少设备凭据绑定信息');
      token = await decryptDeviceCredential(device.credential.cipher, binding, device.credential.metadata);
    } else {
      if (!controlToken) throw new Error('请先登录以完成本机注册');
      const command: HubCommand = {
        protocol: 2, requestId: device.registrationRequestId, action: 'device.register',
        payload: { deviceId: device.deviceId, config: device.config },
      };
      assertHubCommand(command);
      const result = await hubRequest(account.hubUrl, '/api/collaboration/v2/commands', this.fetcher, {
        token: controlToken, body: command, signal,
      }) as { value?: { deviceToken?: unknown; device?: { id?: unknown } } };
      if (typeof result?.value?.deviceToken !== 'string' || result.value.device?.id !== device.deviceId) {
        throw new Error('Hub 注册响应与本机设备不一致');
      }
      token = result.value.deviceToken;
      signal.throwIfAborted();
      const credential = await encryptDeviceCredential(token, binding);
      signal.throwIfAborted();
      await this.state.updateDevice(key, current => ({ ...current!, credential }));
    }
    const identity = await hubRequest(account.hubUrl, '/api/collaboration/v2/identity', this.fetcher, { token, signal }) as {
      ownerId?: unknown; deviceId?: unknown;
    };
    if (identity?.ownerId !== account.ownerId || identity.deviceId !== device.deviceId) {
      throw new Error('Hub 凭据身份与本机设备不一致');
    }
    signal.throwIfAborted();
    const connection: HubConnection = new HubConnection({
      url: account.hubUrl, token, deviceId: device.deviceId, fetch: this.fetcher,
      onReady: link => this.refresh(connection, link),
      onChanged: link => this.pull(connection, link),
      onStatus: (connected, generation) => {
        if (connection === this.connection) this.setStatus(connected, generation);
      },
    });
    this.account = account;
    this.key = key;
    this.connection = connection;
    connection.start();
    return this.getStatus();
  }

  private async refresh(connection: HubConnection, link: HubLink): Promise<void> {
    const snapshot = await connection.snapshot(link);
    if (!link.current()) return;
    this.projected = snapshot;
    await this.pull(connection, link);
  }

  private async pull(connection: HubConnection, link: HubLink): Promise<void> {
    while (this.projected && link.current()) {
      const page = await connection.events(link, this.projected.cursor);
      if (!link.current()) return;
      for (const event of page.events) {
        if (event.seq <= this.projected.cursor) continue;
        if (event.seq !== this.projected.cursor + 1) throw new Error('Hub 事件游标出现缺口');
        const rows: HubEntity[] = this.projected.entities[event.kind] ??= [];
        const index = rows.findIndex(row => row.id === event.id);
        if (index < 0) rows.push(event.value);
        else {
          if (rows[index].revision >= event.revision) throw new Error('Hub 记录修订号未递增');
          rows[index] = event.value;
        }
        this.projected.cursor = event.seq;
      }
      if (this.projected.cursor >= page.cursor) return;
      if (!page.events.length) throw new Error('Hub 补拉返回空页');
    }
  }

  private setStatus(connected: boolean, generation?: number): void {
    this.status = {
      account: this.account, deviceId: this.key ? this.state.device(this.key)?.deviceId : undefined,
      connected, generation,
    };
    this.options.onStatus?.(this.getStatus());
  }
}
