import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SmartPeerChannel } from './smart-peer-channel.js';
import type { DirectTransportProvider } from './peer-data-channel.js';
import { HubConnection, HubHttpError, hubRequest, normalizeHubUrl, type HubLink, type StreamNotice } from './connection.js';
import { encryptDeviceCredential, decryptDeviceCredential, LocalCredentialError } from './device-credential.js';
import { assertHubCommand, assertHubSnapshot, commandContent, type HubCommand, type HubEntity, type HubSnapshot } from './protocol.js';
import { CollaborationState, type DeviceConfig, type DispatchCancellation } from './state.js';
import { CollaborationConfiguration } from './configuration.js';
import { runGitHubCli, type GitHubCli } from './github-cli.js';
import { RepositoryPreparer } from './repository-preparer.js';
import { cloneRepository, type RepositoryClone } from './repository-preparation.js';

export interface CollaborationAccount {
  hubUrl: string;
  ownerId: string;
}

export interface CollaborationStatus {
  account?: CollaborationAccount;
  deviceId?: string;
  connected: boolean;
  generation?: number;
  loginRequired?: 'sign-in' | 'register';
  hubUnreachable?: boolean;
  loginReason?: string;
}

export type CollaborationSendResult =
  | { status: 'sent'; value: HubEntity }
  | { status: 'queued' }
  | { status: 'cancelled' | 'pending-check'; requestId: string };

function cancelCommand(requestId: string): HubCommand {
  const key = createHash('sha256').update(requestId).digest('hex');
  return { protocol: 2, action: 'dispatch.cancel', requestId: 'c:' + key, payload: { requestId } };
}

class SnapshotRequired extends Error {}

function isDurableCommand(command: HubCommand): boolean {
  return command.action === 'dispatch.cancel' || command.action === 'task.receipt' || command.action === 'task.event' ||
    command.action === 'task.control' && ['stop', 'release', 'supplement'].includes(String(command.payload.operation));
}

function isPermanent(error: unknown): boolean {
  if (!(error instanceof HubHttpError)) return false;
  if (error.code === 'ORIGIN_DEVICE_OFFLINE') return false;
  if (error.code === 'OBSOLETE_ATTEMPT') return true;
  return error.status >= 400 && error.status < 500 && ![401,408,429].includes(error.status)
    && !['AUTH_INVALID','CONNECTION_GENERATION_CHANGED'].includes(error.code ?? '');
}

function entity(value: unknown): HubEntity {
  const row = value as Partial<HubEntity> | null;
  if (typeof row?.id !== 'string' || !Number.isSafeInteger(row.revision)) throw new Error('无效的 Hub 命令结果');
  return row as HubEntity;
}

type PeerSignalEnvelope = Extract<StreamNotice, { type: 'peer_signal' }>['encryptedSignal'];
interface DirectTransportOptions {
  provider: DirectTransportProvider;
  seal(streamId: string, peerDeviceId: string, signal: Uint8Array): Promise<PeerSignalEnvelope>;
  open(streamId: string, peerDeviceId: string, envelope: PeerSignalEnvelope): Promise<Uint8Array>;
}

interface ServiceOptions {
  directTransport?: DirectTransportOptions;
  userData: string;
  fetch?: typeof fetch;
  allowLoopback?: boolean;
  onStatus?(status: CollaborationStatus): void;
  listAgents?(): DeviceConfig['agents'];
  github?: GitHubCli;
  repositoryClone?: RepositoryClone;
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
  readonly configuration: CollaborationConfiguration;
  private readonly repositoryPreparer: RepositoryPreparer;
  private readonly state: CollaborationState;
  private readonly fetcher: typeof fetch;
  private readonly loaded: Promise<void>;
  private connection?: HubConnection;
  private account?: CollaborationAccount;
  private key?: string;
  private status: CollaborationStatus = { connected: false };
  private projected?: HubSnapshot;
  private opening?: AbortController;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private restoreTimer?: ReturnType<typeof setTimeout>;
  private draining?: Promise<void>;
  private readonly inFlight = new Map<string, { content: string; job: Promise<CollaborationSendResult> }>();
  private closed = false;
  private readonly changeListeners = new Set<() => void>();
  private readonly streamListeners = new Set<(notice: StreamNotice) => void>();
  private receiptGuard?: (command: HubCommand) => Promise<boolean>;
  private pendingOpen: Promise<void> = Promise.resolve();

  constructor(private readonly options: ServiceOptions) {
    this.state = new CollaborationState(join(options.userData, 'collaboration', 'connection.json'));
    this.configuration = new CollaborationConfiguration(this.state, () => this.key && this.connection ? {
      key: this.key, snapshot: this.projected, connection: this.connection, link: this.connection.connectedLink,
    } : undefined, options.listAgents ?? (() => []), () => this.notifyChange(), options.github);
    this.repositoryPreparer = new RepositoryPreparer(this.state, this.configuration, () =>
      this.key && this.projected ? { key: this.key, snapshot: this.projected, connected: this.status.connected } : undefined,
      options.github ?? runGitHubCli, options.repositoryClone ?? cloneRepository);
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

  getTask(taskId: string): HubEntity | undefined {
    const task = this.projected?.entities.task.find(row => row.id === taskId);
    return task && structuredClone(task);
  }

  supportsStream() { return this.projected?.capabilities?.includes('stream-ws-v1') === true; }

  streamCommand(action: 'stream.subscribe' | 'stream.unsubscribe' | 'peer.signal', payload: Record<string, unknown>) {
    const connection = this.connection;
    if (!connection?.connectedLink) return Promise.reject(new HubHttpError(409, 'CONNECTION_GENERATION_CHANGED'));
    return connection.command({ protocol: 2, requestId: randomUUID(), action, payload });
  }

  openPeerChannel(streamId: string, peerDeviceId: string, role: 'initiator' | 'responder') {
    if (!this.connection) throw new HubHttpError(409, 'CONNECTION_GENERATION_CHANGED');
    const relay = this.connection.acquireStream(streamId);
    const direct = this.options.directTransport;
    const channel = new SmartPeerChannel(relay, direct && {
      provider: direct.provider, peerDeviceId, role,
      sendSignal: async signal => {
        const encryptedSignal = await direct.seal(streamId, peerDeviceId, signal);
        await this.streamCommand('peer.signal', {
          sessionId: streamId, toDeviceId: peerDeviceId, providerId: direct.provider.id, encryptedSignal,
        });
      },
      onSignal: handler => {
        let subscribed = true;
        const stop = this.onStreamNotice(notice => {
          if (notice.type !== 'peer_signal' || notice.sessionId !== streamId ||
              notice.fromDeviceId !== peerDeviceId || notice.providerId !== direct.provider.id) return;
          void direct.open(streamId, peerDeviceId, notice.encryptedSignal).then(signal => {
            if (subscribed) handler(signal);
          }).catch(() => {});
        });
        return () => { subscribed = false; stop(); };
      },
    });
    return { relay, channel };
  }

  onStreamNotice(listener: (notice: StreamNotice) => void) {
    this.streamListeners.add(listener);
    return () => { this.streamListeners.delete(listener); };
  }

  subscribe(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  guardTaskReceipts(check: (command: HubCommand) => Promise<boolean>): () => void {
    this.receiptGuard = check;
    return () => { if (this.receiptGuard === check) this.receiptGuard = undefined; };
  }

  async discardTaskReceipt(requestId: string): Promise<void> {
    const key = this.key;
    if (!key) return;
    await this.state.updateDevice(key, device => ({
      ...device!, outbox: device!.outbox?.filter(item =>
        item.command.action !== 'task.receipt' || item.command.requestId !== requestId),
    }));
  }

  getDispatchCancellation(requestId: string): DispatchCancellation | { requestId: string; status: 'pending' } | undefined {
    const device = this.key && this.state.device(this.key);
    if (!device) return undefined;
    const confirmed = Object.hasOwn(device.dispatchCancellations ?? {}, requestId) && device.dispatchCancellations![requestId];
    if (confirmed) return confirmed;
    if (device.outbox?.some(item => item.command.action === 'dispatch.cancel' && item.command.payload.requestId === requestId)) {
      return { status: 'pending', requestId };
    }
    return undefined;
  }

  send(action: string, payload: Record<string, unknown>, requestId: string = randomUUID()): Promise<CollaborationSendResult> {
    const key = this.key;
    if (!key || !this.connection || this.closed) return Promise.reject(new Error('未选择协作设备'));
    const command: HubCommand = { protocol: 2, requestId, action, payload: structuredClone(payload) };
    try {
      assertHubCommand(command);
      return this.coalesce(key, command, () => {
        if (key !== this.key) throw new Error('协作身份已改变');
        if (action === 'dispatch.create') return this.sendDispatch(key, command);
        if (isDurableCommand(command)) return this.enqueue(key, command);
        const connection = this.connection;
        if (!connection) throw new Error('Hub 尚未连接');
        return connection.command(command).then(result => ({
          status: 'sent', value: entity((result as { value?: unknown })?.value),
        }));
      });
    } catch (error) { return Promise.reject(error); }
  }

  async lookupReceipt(command: HubCommand): Promise<HubEntity | DispatchCancellation | undefined> {
    assertHubCommand(command);
    const connection = this.connection;
    const link = connection?.connectedLink;
    if (!connection || !link) throw new Error('Hub 尚未连接');
    return this.readReceipt(connection, link, command);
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

  async registerAccount(hubUrl: string, login: string, password: string): Promise<{
    recoveryCode: string;
    status?: CollaborationStatus;
    connectionError?: string;
  }> {
    const url = normalizeHubUrl(hubUrl, this.options.allowLoopback);
    if (!/^[a-zA-Z0-9_.-]{3,80}$/.test(login) || Array.from(password).length < 12 || Array.from(password).length > 128) {
      throw new Error('账号须为 3–80 个字母、数字或 -_.，密码须为 12–128 个字符。');
    }
    const value = await hubRequest(url, '/v2/auth/register', this.fetcher, { body: { login, password } })
      .catch((error: unknown) => {
        if (error instanceof HubHttpError) {
          if (error.status === 409) throw new Error('该账号名不可用，请换一个账号名。');
          if (error.status === 400 || error.status === 422) throw new Error('账号名或密码不符合 Hub 的注册规则。');
          if (error.status === 429) throw new Error('注册请求过于频繁，请稍后再试。');
        }
        throw error;
      }) as { owner_id?: unknown; control_token?: unknown; recovery_code?: unknown };
    if (typeof value?.recovery_code !== 'string' || !value.recovery_code) {
      throw new Error('Hub 注册响应缺少恢复码，请联系 Hub 管理员。');
    }
    const recoveryCode = value.recovery_code;
    if (typeof value.owner_id === 'string' && typeof value.control_token === 'string') {
      try {
        return { recoveryCode, status: await this.connect({ hubUrl: url, ownerId: value.owner_id }, value.control_token) };
      } catch {
        // A device connection can fail after account creation. Always return the one-time code.
      }
    }
    return { recoveryCode, connectionError: '账号已创建，但本机设备连接失败。保存恢复码后，请使用新账号登录。' };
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
    this.account = normalized;
    this.key = JSON.stringify([normalized.hubUrl, normalized.ownerId]);
    this.setStatus(false);
    const job = this.pendingOpen.then(() => this.open(normalized, controller.signal, controlToken));
    this.pendingOpen = job.then(() => {}, () => {});
    return job;
  }

  disconnect(): void {
    this.opening?.abort();
    clearTimeout(this.restoreTimer);
    this.restoreTimer = undefined;
    const connection = this.connection;
    this.connection = undefined;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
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
    await Promise.allSettled([...this.inFlight.values()].map(value => value.job));
    await this.draining;
    await this.repositoryPreparer.close();
    await this.configuration.waitForPending();
    await this.state.flush();
  }

  private async open(
    account: CollaborationAccount, signal: AbortSignal, controlToken?: string, restoreAttempt = 0,
  ): Promise<CollaborationStatus> {
    await this.loaded;
    signal.throwIfAborted();
    const key = JSON.stringify([account.hubUrl, account.ownerId]);
    let device = this.state.device(key);
    const diagnostic = (category: string, status?: number) =>
      console.info('[collaboration] connection', {
        category, status, host: new URL(account.hubUrl).host, deviceId: device?.deviceId.slice(0, 8),
      });
    diagnostic(device?.registrationCommand ? 'registration-loaded' : 'registration-missing');
    this.setStatus(false);
    if (!device?.registrationCommand) {
      if (!controlToken) {
        this.setStatus(false, undefined, 'register', 'registration-missing');
        return this.getStatus();
      }
      const deviceId = randomUUID();
      const registrationRequestId = randomUUID();
      const config = device?.config ?? { ...registrationConfig(), agents: this.options.listAgents?.() ?? [] };
      const registrationCommand: HubCommand = {
        protocol: 2, action: 'device.register', requestId: registrationRequestId, payload: { deviceId, config },
      };
      await this.state.updateDevice(key, () => ({
        deviceId, registrationRequestId, config, registrationCommand,
      }));
      device = this.state.device(key)!;
    }
    const binding = { ...account, serviceUrl: account.hubUrl, deviceId: device.deviceId };
    let token: string | undefined;
    let loginReason = device.credential ? 'credential-format' : 'credential-missing';
    if (device.credential) {
      try {
        if (device.credential.metadata) {
          token = await decryptDeviceCredential(device.credential.cipher, binding, device.credential.metadata);
        }
      } catch (error) {
        if (!(error instanceof LocalCredentialError)) throw error;
        loginReason = error.kind;
      }
      diagnostic(token ? 'credential-decrypted' : loginReason);
    }
    if (!token && !controlToken) {
      signal.throwIfAborted();
      this.setStatus(false, undefined, 'sign-in', loginReason);
      return this.getStatus();
    }
    const issueDeviceCredential = async (control: string): Promise<string> => {
      const command = device.registrationCommand!;
      assertHubCommand(command);
      const result = await hubRequest(account.hubUrl, '/api/collaboration/v2/commands', this.fetcher, {
        token: control, body: command, signal,
      }) as { value?: { deviceToken?: unknown; device?: { id?: unknown } } };
      if (typeof result?.value?.deviceToken !== 'string' || result.value.device?.id !== device.deviceId) {
        throw new Error('Hub 注册响应与本机设备不一致');
      }
      signal.throwIfAborted();
      const credential = await encryptDeviceCredential(result.value.deviceToken, binding);
      signal.throwIfAborted();
      await this.state.updateDevice(key, current => ({ ...current!, credential, reportRecoveredConfig: Boolean(device.credential) }));
      return result.value.deviceToken;
    };
    const reusedCredential = Boolean(token);
    token ??= await issueDeviceCredential(controlToken!);
    const checkIdentity = async (deviceToken: string) => {
      const identity = await hubRequest(account.hubUrl, '/api/collaboration/v2/identity', this.fetcher,
        { token: deviceToken, signal }) as { ownerId?: unknown; deviceId?: unknown };
      if (identity?.ownerId !== account.ownerId || identity.deviceId !== device.deviceId) {
        throw new HubHttpError(403, 'DEVICE_IDENTITY_MISMATCH');
      }
    };
    const denied = (error: unknown) => error instanceof HubHttpError && (error.status === 401 || error.status === 403);
    try {
      try {
        await checkIdentity(token);
      } catch (error) {
        if (!reusedCredential || !controlToken || !denied(error)) throw error;
        token = await issueDeviceCredential(controlToken);
        await checkIdentity(token);
      }
      diagnostic('identity-verified', 200);
    } catch (error) {
      signal.throwIfAborted();
      const status = error instanceof HubHttpError ? error.status : undefined;
      if (denied(error)) {
        diagnostic('identity-rejected', status);
        this.setStatus(false, undefined, 'sign-in', 'identity-rejected');
        return this.getStatus();
      }
      const transient = error instanceof TypeError ||
        error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name) ||
        status !== undefined && (status >= 500 || status === 408 || status === 429);
      if (!transient) throw error;
      diagnostic('identity-retry-scheduled', status);
      this.setStatus(false, undefined, undefined, undefined, true);
      this.restoreTimer = setTimeout(() => {
        this.restoreTimer = undefined;
        if (signal.aborted) return;
        const retry = this.pendingOpen.then(() => this.open(account, signal, undefined, restoreAttempt + 1));
        this.pendingOpen = retry.then(() => {}, () => {
          if (!signal.aborted) diagnostic('restore-failed');
        });
      }, Math.min(60_000, 500 * 2 ** Math.min(restoreAttempt, 7)));
      this.restoreTimer.unref();
      return this.getStatus();
    }
    signal.throwIfAborted();
    await this.configuration.ensureAcceptingAutoPrepare(key);
    signal.throwIfAborted();
    const connection: HubConnection = new HubConnection({
      url: account.hubUrl, token, deviceId: device.deviceId, fetch: this.fetcher,
      onReady: link => this.synchronize(key, connection, link),
      onChanged: link => this.synchronize(key, connection, link),
      onStreamNotice: notice => {
        if (connection === this.connection) for (const listener of this.streamListeners) listener(notice);
      },
      onStatus: (connected, generation) => {
        if (connection === this.connection) {
          diagnostic(connected ? 'socket-connected' : 'socket-disconnected');
          this.setStatus(connected, generation, undefined, undefined, !connected);
          if (connected) {
            this.scheduleOutbox();
            void this.configuration.flush().catch(error => console.warn('[collaboration] Device configuration could not be reported:', error));
          }
        }
      },
    });
    this.connection = connection;
    connection.start();
    return this.getStatus();
  }

  private async synchronize(key: string, connection: HubConnection, link: HubLink): Promise<void> {
    let snapshot = this.state.device(key)?.snapshot;
    if (snapshot) assertHubSnapshot(snapshot);
    if (snapshot && link.streamWs === (snapshot.capabilities?.includes('stream-ws-v1') === true)) {
      try {
        await this.pull(key, connection, link, snapshot);
        return;
      } catch (error) {
        if (!(error instanceof SnapshotRequired) && !(error instanceof HubHttpError && error.status === 410)) throw error;
      }
    }
    if (!link.current()) return;
    await this.refresh(key, connection, link);
  }

  private async refresh(key: string, connection: HubConnection, link: HubLink): Promise<void> {
    const snapshot = await connection.snapshot(link);
    if (!link.current()) return;
    await this.saveSnapshot(key, link, snapshot, true);
    await this.pull(key, connection, link, snapshot);
  }

  private async pull(key: string, connection: HubConnection, link: HubLink, snapshot: HubSnapshot): Promise<void> {
    while (link.current()) {
      const page = await connection.events(link, snapshot.cursor);
      if (!link.current()) return;
      for (const event of page.events) {
        if (event.seq <= snapshot.cursor) continue;
        if (event.seq !== snapshot.cursor + 1) throw new SnapshotRequired('Hub 事件游标出现缺口');
        const rows: HubEntity[] = snapshot.entities[event.kind] ??= [];
        const index = rows.findIndex(row => row.id === event.id);
        if (index < 0) rows.push(event.value);
        else {
          if (rows[index].revision >= event.revision) throw new SnapshotRequired('Hub 记录修订号未递增');
          rows[index] = event.value;
        }
        snapshot.cursor = event.seq;
      }
      await this.saveSnapshot(key, link, snapshot);
      if (snapshot.cursor >= page.cursor) return;
      if (!page.events.length) throw new SnapshotRequired('Hub 补拉返回空页');
    }
  }

  private async saveSnapshot(key: string, link: HubLink, snapshot: HubSnapshot, force = false): Promise<void> {
    if (!link.current()) return;
    const saved = this.state.device(key)?.snapshot;
    if (force || !saved || saved.cursor !== snapshot.cursor) {
      await this.state.updateDevice(key, current => link.current()
        ? { ...current!, snapshot: structuredClone(snapshot) } : current!);
    }
    if (link.current() && (force || this.projected?.cursor !== snapshot.cursor)) {
      this.projected = structuredClone(snapshot);
      this.notifyChange();
    }
  }

  private coalesce(
    key: string, command: HubCommand, send: () => Promise<CollaborationSendResult>,
  ): Promise<CollaborationSendResult> {
    const identity = JSON.stringify([key, command.requestId]);
    const content = commandContent(command);
    const original = this.inFlight.get(identity);
    if (original) {
      if (original.content !== content) return Promise.reject(new HubHttpError(409, 'REQUEST_ID_CONTENT_CONFLICT'));
      return original.job;
    }
    const job = Promise.resolve().then(send).finally(() => this.inFlight.delete(identity));
    this.inFlight.set(identity, { content, job });
    return job;
  }

  private async enqueue(key: string, command: HubCommand): Promise<CollaborationSendResult> {
    await this.persistCommand(key, command);
    try { return await this.deliver(key, command); }
    finally { this.scheduleOutbox(); }
  }

  private persistCommand(key: string, command: HubCommand): Promise<void> {
    return this.state.updateDevice(key, device => {
      if (command.action !== 'dispatch.cancel' && (key !== this.key || this.closed)) throw new Error('协作身份已改变');
      const outbox = device!.outbox ??= [];
      const existing = outbox.find(item => item.command.requestId === command.requestId);
      if (existing && commandContent(command) !== commandContent(existing.command)) {
        throw new HubHttpError(409, 'REQUEST_ID_CONTENT_CONFLICT');
      }
      if (!existing) outbox.push({ command, attempted: false });
      return device!;
    });
  }

  private async deliver(key: string, command: HubCommand): Promise<CollaborationSendResult> {
    const connection = this.connection;
    const link = connection?.connectedLink;
    if (key !== this.key || !connection || !link) return { status: 'queued' };
    const pending = this.state.device(key)?.outbox?.find(item => item.command.requestId === command.requestId);
    if (!pending) return { status: 'queued' };
    try {
      const cancelTimeout = command.action === 'dispatch.cancel' ? AbortSignal.timeout(2_500) : undefined;
      let value = pending.attempted ? await this.readReceipt(connection, link, command, cancelTimeout) : undefined;
      if (!value) {
        if (command.action === 'task.receipt' && this.receiptGuard && !await this.receiptGuard(command)) {
          return { status: 'queued' };
        }
        if (!pending.attempted) {
          await this.state.updateDevice(key, device => {
            const entry = device!.outbox!.find(item => item.command.requestId === command.requestId);
            if (entry) entry.attempted = true;
            return device!;
          });
        }
        const result = await connection.command(command, link, cancelTimeout) as { value?: unknown };
        value = this.commandResult(command, result?.value);
      }
      if (command.action === 'dispatch.cancel') {
        const result = value as DispatchCancellation;
        await this.state.updateDevice(key, device => ({
          ...device!, outbox: device!.outbox?.filter(item => item.command.requestId !== command.requestId),
          dispatchCancellations: { ...device!.dispatchCancellations, [result.requestId]: result },
        }));
        if (key === this.key) this.notifyChange();
        return result.status === 'received' ? { status: 'sent', value: result.task } :
          { status: 'cancelled', requestId: result.requestId };
      }
      await this.removeFromOutbox(key, command.requestId);
      return { status: 'sent', value: value as HubEntity };
    } catch (error) {
      if (command.action === 'dispatch.cancel' || !isPermanent(error)) return { status: 'queued' };
      await this.removeFromOutbox(key, command.requestId);
      throw error;
    }
  }

  private async readReceipt(connection: HubConnection, link: HubLink, command: HubCommand, signal?: AbortSignal) {
    const proof = await connection.receipt(link, command, signal) as {
      protocol?: unknown; requestId?: unknown; found?: unknown; value?: unknown;
    };
    if (proof?.protocol !== 2 || proof.requestId !== command.requestId || typeof proof.found !== 'boolean') {
      throw new Error('无效的 Hub 回执');
    }
    if (!proof.found) return undefined;
    return this.commandResult(command, proof.value);
  }

  private commandResult(command: HubCommand, value: unknown): HubEntity | DispatchCancellation {
    if (command.action === 'dispatch.cancel') {
      const proof = value as Partial<DispatchCancellation> | null;
      if (!proof || proof.requestId !== command.payload.requestId ||
          (proof.status !== 'cancelled' && proof.status !== 'received')) throw new Error('无效的派发作废回执');
      if (proof.task !== undefined || proof.status === 'received') {
        const task = entity(proof.task);
        if (task.requestId !== proof.requestId || task.sourceDeviceId !== this.status.deviceId ||
            (proof.status === 'cancelled' && task.stopRequested !== true)) throw new Error('派发作废回执与原任务不符');
      }
      return proof as DispatchCancellation;
    }
    const result = entity(value);
    if (command.action === 'dispatch.create' &&
        (result.requestId !== command.requestId || result.targetDeviceId !== command.payload.targetDeviceId ||
         result.projectId !== command.payload.projectId || result.sourceDeviceId !== this.status.deviceId)) {
      throw new Error('派发回执与原请求不一致');
    }
    if (command.action.startsWith('task.') && command.action !== 'task.create' &&
        (result.id !== command.payload.taskId ||
         (isDurableCommand(command) && result.attemptId !== command.payload.attemptId))) {
      throw new Error('任务回执与原请求不一致');
    }
    return result;
  }

  private async sendDispatch(key: string, command: HubCommand): Promise<CollaborationSendResult> {
    const prior = this.getDispatchCancellation(command.requestId);
    if (prior?.status === 'cancelled') throw new HubHttpError(409, 'REQUEST_CANCELLED');
    if (prior?.status === 'pending') return { status: 'pending-check', requestId: command.requestId };
    const signal = AbortSignal.timeout(15_000);
    let attempted = false;
    while (!signal.aborted && key === this.key && !this.closed) {
      const connection = this.connection;
      const link = connection?.connectedLink;
      if (connection && link) {
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
        try {
          if (attempted) {
            const value = await this.readReceipt(connection, link, command, requestSignal);
            if (value) return { status: 'sent', value: value as HubEntity };
          }
          attempted = true;
          const result = await connection.command(command, link, requestSignal) as { value?: unknown };
          return { status: 'sent', value: this.commandResult(command, result?.value) as HubEntity };
        } catch (error) {
          if (isPermanent(error)) throw error;
        }
      }
      await delay(250, undefined, { signal }).catch(() => {});
    }
    const cancel = cancelCommand(command.requestId);
    if (key !== this.key || this.closed) {
      // Keep the original account's cancellation even when sign-out or exit ended the dispatch.
      await this.persistCommand(key, cancel);
      return { status: 'pending-check', requestId: command.requestId };
    }
    const result = await this.coalesce(key, cancel, () => this.enqueue(key, cancel));
    if (result.status === 'cancelled') throw new HubHttpError(409, 'REQUEST_CANCELLED');
    return result.status === 'sent' ? result : { status: 'pending-check', requestId: command.requestId };
  }

  private removeFromOutbox(key: string, requestId: string): Promise<void> {
    return this.state.updateDevice(key, device => ({
      ...device!, outbox: device!.outbox?.filter(item => item.command.requestId !== requestId),
    }));
  }

  private scheduleOutbox(): void {
    const key = this.key;
    if (this.retryTimer || this.draining || !key || !this.connection?.connectedLink ||
        !this.state.device(key)?.outbox?.length) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.draining = this.drainOutbox(key).finally(() => {
        this.draining = undefined;
        this.scheduleOutbox();
      });
      void this.draining.catch(error => console.warn('[collaboration] outbox flush failed:', error));
    }, 750);
    this.retryTimer.unref();
  }

  private async drainOutbox(key: string): Promise<void> {
    for (const { command } of this.state.device(key)?.outbox ?? []) {
      if (key !== this.key || !this.connection?.connectedLink) return;
      try { await this.coalesce(key, command, () => this.deliver(key, command)); }
      catch (error) {
        if (!isPermanent(error)) throw error;
      }
    }
  }

  private setStatus(
    connected: boolean, generation?: number, loginRequired?: CollaborationStatus['loginRequired'],
    loginReason?: string, hubUnreachable?: boolean,
  ): void {
    this.status = {
      account: this.account, deviceId: this.key ? this.state.device(this.key)?.deviceId : undefined,
      connected, generation, loginRequired, loginReason, hubUnreachable,
    };
    this.options.onStatus?.(this.getStatus());
    this.notifyChange();
  }

  private notifyChange(): void {
    this.repositoryPreparer.synchronize();
    for (const listener of this.changeListeners) {
      try { listener(); }
      catch (error) { console.warn('[collaboration] Listener failed:', error); }
    }
  }
}
