import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { lstat } from 'node:fs/promises';
import type { AppState } from '../persistence/sqlite/client.js';
import { setTimeout as delay } from 'node:timers/promises';
import { DeviceMetricsTransport } from './device-metrics-transport.js';
import { sampleProcessTree, SystemMetricsSampler } from '../system-metrics.js';
import { SmartPeerChannel } from './smart-peer-channel.js';
import type { DevicePeerManager } from './device-peer-manager.js';
import type { DirectTransportProvider, TransportPathKind } from './peer-data-channel.js';
import { HubConnection, HubHttpError, hubRequest, normalizeHubUrl, WEBRTC_FEATURE, type HubLink, type StreamNotice } from './connection.js';
import { encryptDeviceCredential, decryptDeviceCredential, LocalCredentialError } from './device-credential.js';
import { DEVICE_METRICS_MAX_BYTES, validDeviceMetrics, assertHubCommand, assertHubSnapshot, commandContent, isSupplementCommand, PEER_CONTROL_FEATURE, type EncryptedSignal, type PeerSignal,
  type HubCommand, type HubEntity, type HubSnapshot } from './protocol.js';
import { CollaborationState, type DeviceConfig, type DispatchCancellation } from './state.js';
import { CollaborationConfiguration } from './configuration.js';
import { runGitHubCli, type GitHubCli } from './github-cli.js';
import { RepositoryPreparer } from './repository-preparer.js';
import { cloneRepository, type RepositoryClone } from './repository-preparation.js';
import { PeerControlTransport, peerTaskScope, type PeerControlContext } from './peer-control-transport.js';
import { applyPeerDispatch, getPeerDispatch, pendingDelivery, peerSupplement, peerTaskSlots, queuePeerDispatch } from './peer-dispatch-state.js';
import { applyPeerWorkerRuntime, runtimeTarget, type RuntimeKind } from './peer-worker-runtime.js';
import { GIT_BUNDLE_FEATURE, HUB_BUNDLE_CHUNK, type BundleSpec, type GitBundleManifest } from './git-bundle-sync.js';
import { GitBundleTransport, hubBundlePartCount } from './git-bundle-transport.js';
import { assertOutgoingSupplement, outgoingTask } from './remote-task-view.js';
import { inspectProjectMount } from './local-project-access.js';
import type { StableRepositoryIdentity } from './project-identity.js';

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

interface DirectTransportOptions {
  provider: DirectTransportProvider;
  seal(sessionId: string, peerDeviceId: string, signal: Uint8Array): Promise<EncryptedSignal>;
  open(sessionId: string, peerDeviceId: string, envelope: EncryptedSignal): Promise<Uint8Array>;
}

interface ServiceOptions {
  ownsDispatch?(task: HubEntity, origin: string): boolean;
  canForgetTask?(task: HubEntity, origin: string): Promise<boolean>;
  remotePermissionRevoked?(memberId: string): boolean;
  remoteMetricsPid?: (peer: string, taskId: string) => number | undefined;
  directTransport?: DirectTransportOptions;
  devicePeers?: DevicePeerManager;
  peerControl?: boolean;
  db: Pick<AppState, 'readCollaboration' | 'saveCollaboration'>;
  fetch?: typeof fetch;
  allowLoopback?: boolean;
  onStatus?(status: CollaborationStatus): void;
  listAgents?(): DeviceConfig['agents'];
  workstreamWorker?: boolean;
  github?: GitHubCli;
  repositoryClone?: RepositoryClone;
  bundleRoot?: string;
  storage?: import('./storage.js').CollaborationStorage;
}

type BundleResultTarget = (peer: string, spec: BundleSpec) => Promise<{ path: string; current(): boolean; validate(): Promise<void> } | undefined>;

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
  private readonly peerControl?: PeerControlTransport;
  private readonly gitBundles?: GitBundleTransport;
  private bundleResultTarget?: BundleResultTarget;
  private readonly peerAnnouncements = new Map<string, string>();
  private readonly stopPeerAnnouncements?: () => void;
  private announceTimer?: ReturnType<typeof setTimeout>;
  private stationReadyAt = 0;
  private localPeerWorkers?: () => number;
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
  readonly deviceMetrics: DeviceMetricsTransport;
  private readonly stopDirectMetrics?: () => void;
  private pendingOpen: Promise<void> = Promise.resolve();

  constructor(private readonly options: ServiceOptions) {
    this.state = new CollaborationState(options.db);
    this.configuration = new CollaborationConfiguration(this.state, () => this.key && this.connection ? {
      key: this.key, snapshot: this.projected, connection: this.connection, link: this.connection.connectedLink,
    } : undefined, options.listAgents ?? (() => []), () => this.notifyChange(), options.github, options.bundleRoot, options.storage);
    this.repositoryPreparer = new RepositoryPreparer(this.state, this.configuration, () =>
      this.key && this.projected ? {
        key: this.key, snapshot: this.projected, connected: this.status.connected, generation: this.status.generation,
        canReceiveBundle: project => this.projected?.entities.binding.some(binding =>
          binding.projectId === project.id && binding.state === 'ready' && typeof binding.deviceId === 'string' &&
          binding.deviceId !== this.status.deviceId && this.supportsGitBundle(binding.deviceId)) === true,
      } : undefined,
      options.github ?? runGitHubCli, options.repositoryClone ?? cloneRepository);
    this.fetcher = options.fetch ?? fetch;
    this.loaded = this.state.load();
    void this.loaded.catch(() => {});
    options.devicePeers?.start(this);
    this.deviceMetrics = new DeviceMetricsTransport({
      taskMetrics: (peer, taskId, signal) => sampleProcessTree(options.remoteMetricsPid?.(peer, taskId), signal),
      online: id => this.projected?.entities.device.some(row =>
        row.id === id && id !== this.status.deviceId && row.online === true && !row.revoked) === true,
      route: id => this.getPeerPath(id) !== 'hub-ws-relay' ? 'direct' :
        this.connection?.connectedLink?.deviceMetrics ? 'relay' : undefined,
      send: async (peer, route, frame) => {
        if (route === 'direct' && options.devicePeers) {
          const bytes = Buffer.from(JSON.stringify(frame));
          if (bytes.length <= DEVICE_METRICS_MAX_BYTES) await options.devicePeers.sendControl(peer, bytes);
          return;
        }
        const connection = this.connection;
        const link = connection?.connectedLink;
        if (!link?.deviceMetrics || !connection) throw new Error('Hub 未协商设备遥测');
        await connection.command({ protocol: 2, action: 'device.metrics', requestId: randomUUID(),
          payload: { toDeviceId: peer, frame } }, link);
      },
    }, new SystemMetricsSampler(() => []));
    this.stopDirectMetrics = options.devicePeers?.onControl((peer, bytes) => {
      if (bytes.byteLength > DEVICE_METRICS_MAX_BYTES) return;
      try {
        const frame: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
        if (validDeviceMetrics(frame)) this.deviceMetrics.receive(peer, 'direct', frame);
      } catch { /* Other control frames are handled by their own subscribers. */ }
    });
    if (options.devicePeers && options.peerControl !== false && process.env.AHA_DISABLE_P2P_CONTROL !== '1') {
      const transport = this.peerControl = new PeerControlTransport(this.state, options.devicePeers,
        () => this.peerContext(), () => this.notifyChange());
      this.peerControl.onEnvelope(applyPeerDispatch);
      this.peerControl.onEnvelope(applyPeerWorkerRuntime);
      this.stopPeerAnnouncements = options.devicePeers.onPeerPathChange((peer, path) => {
        this.announcePeerCapacity();
        if (path === 'hub-ws-relay') return;
        for (const task of Object.values(transport.data?.tasks ?? {})) {
          if (task.targetDeviceId === peer && task.sourceDeviceId === this.status.deviceId &&
              task.status === 'running' && this.getPeerWorkerRuntime(task.id)?.summary &&
              this.configuration.getProjectGrant(String(task.projectId))?.authorized) {
            void this.sendPeerWorkerRuntime(task.id, String(task.attemptId), 'worker.timeline.sync',
              { format: 'sync', afterSeq: 0 }).catch(() => {});
          }
        }
      });
      const bundles = this.gitBundles = new GitBundleTransport({
        send: (peer, projectId, kind, payload) => {
          if (!this.supportsGitBundle(peer)) throw new Error('对端尚未启用 Git bundle 协作。');
          return transport.sendEnvelope(peer, 'project:' + projectId, kind, payload);
        },
        connect: (peer, id) => this.connectPeerTerminal(peer, id),
        direct: peer => this.getPeerPath(peer) !== 'hub-ws-relay',
        target: (peer, spec) => this.resolveBundleTarget(peer, spec),
        upload: (peer, manifest, bytes, signal, sent) => this.uploadBundle(peer, manifest, bytes, signal, sent),
        download: (manifest, signal) => this.downloadBundle(manifest, signal),
        burn: async id => {
          const { connection, link } = this.bundleLink();
          await connection.bundleCommand(link, id + '/ack', {});
        },
      });
      transport.onCommittedEnvelope(envelope => {
        if (this.supportsGitBundle(envelope.fromDeviceId)) bundles.accept(envelope);
      });
    }
  }

  dispatchOrigin(): string {
    const { account, deviceId, connected } = this.status;
    if (!connected || !account?.hubUrl || !account.ownerId || !deviceId) throw new Error('请先连接协作账号。');
    return createHash('sha256').update(JSON.stringify([account.hubUrl, account.ownerId, deviceId])).digest('hex');
  }

  ownsDispatch(task: HubEntity): boolean {
    if (!this.options.ownsDispatch || task.transport !== 'peer') return true;
    return !!this.status.connected && this.options.ownsDispatch(task, this.dispatchOrigin());
  }

  getStatus(): CollaborationStatus {
    return structuredClone(this.status);
  }

  getSnapshot(): HubSnapshot | undefined {
    const snapshot = structuredClone(this.projected);
    const peer = this.peerControl?.data;
    if (!snapshot || !peer) return snapshot;
    snapshot.entities.task.push(...Object.values(peer.tasks));
    snapshot.entities.approval.push(...Object.values(peer.approvals));
    return snapshot;
  }

  getTask(taskId: string): HubEntity | undefined {
    const tasks = this.peerControl?.data?.tasks;
    const task = tasks && Object.hasOwn(tasks, taskId) ? tasks[taskId] :
      this.projected?.entities.task.find(row => row.id === taskId);
    return task && structuredClone(task);
  }

  supportsStream() { return this.projected?.capabilities?.includes('stream-ws-v1') === true; }

  supportsWebRtc() {
    return process.env.AHA_DISABLE_WEBRTC !== '1' && this.connection?.connectedLink?.iceServers !== undefined &&
      this.projected?.capabilities?.includes(WEBRTC_FEATURE) === true;
  }

  getWebRtcTransportDetail(peerId: string, path: TransportPathKind) {
    if (path === 'hub-ws-relay' && !this.supportsWebRtc()) return 'Hub 中继（当前连接未启用 WebRTC）';
    return this.options.devicePeers?.getTransportDetail(peerId, path);
  }

  onWebRtcDiagnostics(listener: (peerId: string) => void) {
    return this.options.devicePeers?.onDiagnostics(listener) ?? (() => {});
  }

  supportsPeerControl(deviceId: string) {
    return this.connection?.connectedLink?.peerControl === true &&
      this.projected?.entities.device.some(row => row.id === deviceId && row.peerControl === true && !row.revoked);
  }

  getPeerCapacity(device: HubEntity, tasks: HubEntity[]) {
    if (!device.peerControl || !this.connection?.connectedLink?.peerControl) return;
    const data = this.peerControl?.data;
    const cap = data && Object.hasOwn(data.capabilities, device.id) ? data.capabilities[device.id] : undefined;
    const observed = peerTaskSlots(tasks.filter(task => task.transport === 'peer'), device.id);
    const availableSlots = cap ? Math.min(cap.availableSlots, cap.maxSlots - observed) :
      Number(device.maxConcurrency) - Number(device.activeTasks) - observed;
    return { acceptingTasks: cap?.acceptingTasks ?? device.acceptingTasks === true,
      maxSlots: cap?.maxSlots ?? Number(device.maxConcurrency),
      availableSlots: Math.max(0, availableSlots) };
  }

  supportsRemoteHeadless(deviceId: string) {
    return this.supportsPeerControl(deviceId) && this.peerControl?.data?.capabilities[deviceId]?.headlessWorkers === true;
  }

  supportsWorkstreamWorker(deviceId: string) {
    const peer = this.peerControl?.data?.capabilities[deviceId];
    return this.supportsPeerControl(deviceId) && peer?.workstreamWorker === true && peer.localToolsOnly === true;
  }

  supportsResultRetry(peer: string) {
    return !!this.supportsPeerControl(peer) && this.peerControl?.data?.capabilities[peer]?.resultRetry === true;
  }

  onResultPathChange(listener: (peer: string, path: TransportPathKind) => void) {
    return this.options.devicePeers?.onPeerPathChange(listener);
  }

  async requestResult(taskId: string, attemptId: string, resultRetry: string, revision: number) {
    if (!this.peerControl) throw new Error('对端不支持请求重传。');
    await this.peerControl.transaction((draft, ctx, enqueue) => {
      const task = draft.tasks[taskId];
      const peer = String(task?.targetDeviceId);
      const grant = this.configuration.getProjectGrant(String(task?.projectId));
      if (!this.status.connected || !grant?.authorized || grant.revision !== revision || !this.supportsResultRetry(peer) ||
          task?.sourceDeviceId !== ctx.deviceId || task.attemptId !== attemptId || pendingDelivery(task) !== resultRetry) {
        throw new Error('重传任务、连接或授权已变化。');
      }
      const scope = peerTaskScope(taskId, attemptId);
      if (!draft.peerOutbox.some(item => item.scope === scope && item.payload?.resultRetry === resultRetry)) {
        enqueue(peer, scope, 'dispatch.control', { taskId, attemptId, resultRetry, revision });
      }
    });
  }

  assertRemotePermission(requestId: unknown) {
    if (typeof requestId === 'string' && this.options.remotePermissionRevoked?.(requestId)) {
      throw new Error('远端权限已降低，请重新派发。');
    }
  }

  getPeerWorkerRuntime(taskId: string) {
    const state = this.peerControl?.data?.workerRuntime;
    return state && Object.hasOwn(state, taskId) ? state[taskId] : undefined;
  }

  sendPeerWorkerRuntime(taskId: string, attemptId: string, kind: RuntimeKind, payload: Record<string, unknown>) {
    if (!this.peerControl) throw new Error('设备不支持远端无头会话。');
    return this.peerControl.transaction((draft, ctx, enqueue) => {
      const task = draft.tasks[taskId];
      const to = task?.attemptId === attemptId ? runtimeTarget(task, ctx.deviceId, kind, payload) : undefined;
      if (!to) throw new Error('远端无头会话身份已改变。');
      if (kind === 'worker.runtime.reply') assertOutgoingSupplement(this, task);
      return enqueue(to, peerTaskScope(taskId, attemptId), kind, { ...payload, taskId, attemptId });
    });
  }

  getTransferStats() {
    return { control: { ...this.peerControl?.traffic }, bundles: { ...this.gitBundles?.traffic } };
  }

  getPeerPath(deviceId: string): TransportPathKind {
    return this.options.devicePeers?.getPeerPath(deviceId) ?? 'hub-ws-relay';
  }

  getDeviceMetricsName(deviceId: string): string | undefined {
    const name = this.projected?.entities.device.find(row => row.id === deviceId)?.name;
    return typeof name === 'string' ? name : undefined;
  }

  supportsGitBundle(deviceId: string) {
    return this.connection?.connectedLink?.gitBundle === true && this.supportsPeerControl(deviceId) &&
      this.projected?.capabilities?.includes(GIT_BUNDLE_FEATURE) === true &&
      this.projected.entities.device.some(row => row.id === deviceId && row.gitBundle === true && !row.revoked);
  }

  findLocalDispatch(memberId: string, target: string) {
    const saved = this.state.dispatchOwner(memberId, target);
    if (!this.key || !this.connection || (saved && saved.key !== this.key)) return null;
    const local = this.state.device(this.key);
    if (!local?.deviceId || (this.status && local.deviceId !== this.status.deviceId)) return null;
    if (!saved && (!local.peerControl || Object.values(local.peerControl.tasks).some(task => task.requestId === memberId))) return null;
    return saved?.id;
  }

  getDispatchSource(requestId: unknown) {
    const sources = this.key ? this.state.device(this.key)?.dispatchSources : undefined;
    return typeof requestId === 'string' && sources && Object.hasOwn(sources, requestId) ? sources[requestId] : undefined;
  }

  async recordDispatchSource(requestId: string, source: NonNullable<ReturnType<CollaborationService['getDispatchSource']>>) {
    const key = this.key;
    if (!key || !this.connection?.connectedLink) throw new Error('跨设备协作连接已变化。');
    await this.state.updateDevice(key, device => {
      const sources = device!.dispatchSources;
      const prior = sources && Object.hasOwn(sources, requestId) ? sources[requestId] : undefined;
      if (prior && JSON.stringify(prior) !== JSON.stringify(source)) throw new Error('派发源目录已变化。');
      return { ...device!, dispatchSources: { ...sources, [requestId]: source } };
    });
  }

  setBundleResultTarget(target: BundleResultTarget) {
    this.bundleResultTarget = target;
    return () => { if (this.bundleResultTarget === target) this.bundleResultTarget = undefined; };
  }

  async transferGitBundle(
    peer: string, cwd: string, spec: BundleSpec, provider: StableRepositoryIdentity['provider'], current: () => boolean, directOnly = false,
  ) {
    if (!current()) throw new Error('Git bundle 项目授权已变化。');
    if (!this.gitBundles || !this.supportsGitBundle(peer)) {
      if (provider === 'github') return false;
      throw new Error('纯本地仓库需要两端和 Hub 均支持 Git bundle 协作。');
    }
    const controller = new AbortController();
    const unsubscribe = this.subscribe(() => {
      if (!current()) controller.abort(new Error('Git bundle 项目授权已变化。'));
    });
    try {
      return await this.gitBundles.transfer(peer, cwd, spec, provider, controller.signal, directOnly);
    } finally {
      unsubscribe();
    }
  }

  private async resolveBundleTarget(peer: string, spec: BundleSpec) {
    const key = this.key;
    const project = this.projected?.entities.project.find(row => row.id === spec.projectId);
    const identity = project?.repositoryIdentity as StableRepositoryIdentity | undefined;
    if (!key || !project || !identity || !this.supportsGitBundle(peer)) return;
    const connected = () => this.key === key && Boolean(this.supportsGitBundle(peer)) &&
      this.projected?.entities.project.some(row => row.id === project.id && row.revision === project.revision) === true;
    if (spec.purpose === 'result') {
      const result = await this.bundleResultTarget?.(peer, spec);
      if (!result?.current() || !connected()) return;
      return { identity, path: result.path, mounted: true, validate: result.validate,
        current: () => connected() && result.current() };
    }
    const grant = this.configuration.getProjectGrant(spec.projectId);
    const current = () => {
      const live = this.configuration.getProjectGrant(spec.projectId);
      return connected() && live?.authorized === true && live.revision === spec.bindingRevision;
    };
    if (!grant || !current()) return;
    const path = grant.mount.path;
    if (grant.managed) this.configuration.storage?.checkManaged(spec.projectId, path);
    const entry = await lstat(path).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!entry && grant.managed && identity.provider === 'none') {
      const check = () => this.configuration.storage?.checkManaged(spec.projectId, path);
      return { identity, path, mounted: false, current, validate: async () => check(), mountedNow: check };
    }
    await this.configuration.resolveProject(spec.projectId);
    return { identity, path, mounted: true, current };
  }

  private bundleLink() {
    const connection = this.connection;
    const link = connection?.connectedLink;
    if (!connection || !link?.gitBundle || !link.current()) throw new Error('Hub Git bundle 连接已变化。');
    return { connection, link };
  }

  private async uploadBundle(peer: string, manifest: GitBundleManifest, bytes: Uint8Array, signal: AbortSignal,
    sent: (size: number) => void) {
    const { connection, link } = this.bundleLink();
    const { id, projectId, bindingRevision, purpose, byteLength, sha256 } = manifest;
    signal.throwIfAborted();
    await connection.bundleCommand(link, '', { id, projectId, bindingRevision, purpose, byteLength, sha256, toDeviceId: peer }, signal);
    for (let part = 0; part < hubBundlePartCount(byteLength); part++) {
      signal.throwIfAborted();
      const offset = part * HUB_BUNDLE_CHUNK;
      const chunk = bytes.subarray(offset, offset + HUB_BUNDLE_CHUNK);
      await connection.bundleChunk(link, id, part, chunk, signal);
      sent(chunk.byteLength);
    }
    signal.throwIfAborted();
    await connection.bundleCommand(link, id + '/complete', {}, signal);
  }

  private async downloadBundle(manifest: GitBundleManifest, signal: AbortSignal) {
    const { connection, link } = this.bundleLink();
    const bytes = Buffer.alloc(manifest.byteLength);
    for (let part = 0; part < hubBundlePartCount(bytes.length); part++) {
      signal.throwIfAborted();
      const chunk = await connection.bundleChunk(link, manifest.id, part, undefined, signal);
      const offset = part * HUB_BUNDLE_CHUNK;
      if (chunk?.length !== Math.min(HUB_BUNDLE_CHUNK, bytes.length - offset)) throw new Error('Hub Git bundle 分片长度不符。');
      chunk.copy(bytes, offset);
    }
    return bytes;
  }

  setPeerLocalWorkerCount(count: () => number) {
    this.localPeerWorkers = count;
    this.announcePeerCapacity();
    return () => { if (this.localPeerWorkers === count) this.localPeerWorkers = undefined; };
  }

  getPeerTerminalWatches() {
    return Object.values(this.peerControl?.data?.terminalWatches ?? {});
  }

  connectPeerTerminal(peerId: string, streamId: string) {
    const peers = this.options.devicePeers;
    if (!peers || peers.getPeerPath(peerId) === 'hub-ws-relay') return Promise.resolve(null);
    return peers.connect({ streamId, peerDeviceId: peerId, signal: AbortSignal.timeout(2_000) });
  }

  async watchPeerTerminal(taskId: string, attemptId: string, terminalId: string, streamId: string, enabled: boolean) {
    const task = this.getTask(taskId);
    if (!this.peerControl || task?.transport !== 'peer' || task.sourceDeviceId !== this.status.deviceId ||
        task.attemptId !== attemptId || task.dispatchTerminalId !== terminalId) throw new Error('远端终端身份已改变');
    await this.peerControl.sendEnvelope(String(task.targetDeviceId), 'task:' + taskId + ':' + attemptId,
      'dispatch.control', { terminalWatch: true, taskId, attemptId, terminalId, streamId, enabled });
  }

  private peerContext(): PeerControlContext | undefined {
    const { key, connection, account, status } = this;
    if (!key || !account || !status.deviceId || !connection) return;
    const link = connection.connectedLink;
    const generation = link?.peerControl ? link.generation : undefined;
    const requireLink = () => {
      if (this.connection !== connection || !link?.peerControl || !link.current()) throw new Error('Hub 信箱连接已变化');
      return link;
    };
    return {
      key, deviceId: status.deviceId, generation,
      canForgetTask: async task => {
        if (!this.options.canForgetTask) return true;
        if (this.key !== key || !this.status.connected || task.sourceDeviceId !== this.status.deviceId) return false;
        return this.options.canForgetTask(task, this.dispatchOrigin());
      },
      accountScope: createHash('sha256').update(JSON.stringify([account.hubUrl, account.ownerId])).digest('hex'),
      acceptsPeer: id => this.key === key && this.projected?.entities.device.some(row =>
        row.id === id && row.peerControl === true && !row.revoked) === true,
      isRevoked: id => this.key === key && this.projected?.entities.device.some(row =>
        row.id === id && row.revoked === true) === true,
      canSend: envelope => {
        // Retired envelopes must still advance the peer's ordered cursor.
        if (envelope.payload && !Object.keys(envelope.payload).length) return true;
        if (envelope.kind === 'dispatch.control' && envelope.payload?.resultRetry !== undefined) {
          const task = outgoingTask(this, String(envelope.payload.taskId));
          const grant = this.configuration.getProjectGrant(String(task?.projectId));
          return !!task && task.targetDeviceId === envelope.toDeviceId && task.attemptId === envelope.payload.attemptId &&
            !!grant?.authorized && grant.revision === envelope.payload.revision &&
            this.supportsResultRetry(envelope.toDeviceId) && pendingDelivery(task) === envelope.payload.resultRetry;
        }
        if (envelope.kind === 'worker.runtime.reply' || envelope.kind === 'dispatch.offer') {
          const task = outgoingTask(this, String(envelope.payload?.taskId));
          if (!task || task.attemptId !== envelope.payload?.attemptId || task.targetDeviceId !== envelope.toDeviceId) return false;
          try {
            if (envelope.kind === 'worker.runtime.reply') assertOutgoingSupplement(this, task);
            else {
              if (!this.configuration.getProjectGrant(String(task.projectId))?.authorized || task.stopRequested || task.releaseRequested ||
                  !this.supportsWorkstreamWorker(envelope.toDeviceId) || task.agentId !== 'codex') return false;
              this.assertRemotePermission(task.requestId);
            }
            return true;
          } catch { return false; }
        }
        const supplement = peerSupplement(envelope);
        if (!supplement) return true;
        const task = outgoingTask(this, supplement.taskId);
        if (!task || envelope.fromDeviceId !== status.deviceId || task.targetDeviceId !== envelope.toDeviceId ||
            task.attemptId !== supplement.attemptId || task.attemptId !== supplement.command.payload.attemptId ||
            task.id !== supplement.command.payload.taskId || envelope.scope !== peerTaskScope(task.id, supplement.attemptId)) return false;
        try { assertOutgoingSupplement(this, task); return true; }
        catch { return false; }
      },
      sendMailbox: envelope => connection.sendMailbox(requireLink(), envelope),
      pollMailbox: after => connection.pollMailbox(requireLink(), after),
      acknowledgeMailbox: cursors => connection.acknowledgeMailbox(requireLink(), cursors),
    };
  }

  announcePeerCapacity() {
    const transport = this.peerControl;
    const ctx = this.peerContext();
    const config = this.configuration.getDeviceConfig();
    if (!transport || ctx?.generation === undefined || !config) return;
    const peerTasks = Object.values(transport.data?.tasks ?? {});
    const legacyBusy = Number(this.projected?.entities.device.find(row => row.id === ctx.deviceId)?.activeTasks ?? 0);
    const maxSlots = config.maxConcurrency;
    const payload = { acceptingTasks: config.acceptingTasks, maxSlots, headlessWorkers: this.options.workstreamWorker === true,
      localToolsOnly: this.options.workstreamWorker === true,
      workstreamWorker: this.options.workstreamWorker === true, resultRetry: this.options.workstreamWorker === true,
      availableSlots: Math.max(0, maxSlots - (this.localPeerWorkers?.() ?? 0) - legacyBusy -
        peerTaskSlots(peerTasks, ctx.deviceId)) };
    for (const row of this.projected?.entities.device ?? []) {
      if (row.id === ctx.deviceId || row.online !== true || !ctx.acceptsPeer(row.id)) {
        this.peerAnnouncements.delete(row.id);
        continue;
      }
      // Initial capability publication waits for the direct route when it exists. Offline
      // devices are still discovered by their last negotiated station feature.
      const direct = this.options.devicePeers?.getPeerPath(row.id) !== 'hub-ws-relay';
      const wait = this.stationReadyAt + 8_000 - Date.now();
      if (!direct && wait > 0 && !peerTasks.some(task => task.targetDeviceId === ctx.deviceId && task.sourceDeviceId === row.id)) {
        this.announceTimer ??= setTimeout(() => { this.announceTimer = undefined; this.announcePeerCapacity(); }, wait);
        this.announceTimer.unref();
        continue;
      }
      const value = JSON.stringify([ctx.key, ctx.generation, row.connectionGeneration, payload]);
      if (this.peerAnnouncements.get(row.id) === value) continue;
      this.peerAnnouncements.set(row.id, value);
      void transport.sendEnvelope(row.id, 'device', 'device.capabilities', payload).catch(() => {
        if (this.peerAnnouncements.get(row.id) === value) this.peerAnnouncements.delete(row.id);
      });
    }
  }

  getWebRtcContext() {
    const { deviceId, connected, generation } = this.status;
    const iceServers = this.connection?.connectedLink?.iceServers;
    if (!connected || !deviceId || generation === undefined || !this.key || !iceServers || !this.supportsWebRtc()) return;
    const peers = (this.projected?.entities.device ?? []).flatMap(row =>
      row.id !== deviceId && row.online === true && !row.revoked && typeof row.connectionGeneration === 'number'
        ? [{ id: row.id, generation: row.connectionGeneration }] : []);
    return { key: this.key, deviceId, generation, iceServers, peers };
  }

  async sendPeerSignal(sessionId: string, toDeviceId: string, providerId: string, bytes: Uint8Array, lifetime?: AbortSignal) {
    const connection = this.connection;
    const link = connection?.connectedLink;
    if (!connection || !link) throw new HubHttpError(409, 'CONNECTION_GENERATION_CHANGED');
    const codec = this.options.directTransport;
    const body = codec?.provider.id === providerId
      ? { encryptedSignal: await codec.seal(sessionId, toDeviceId, bytes) }
      : { signal: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') };
    lifetime?.throwIfAborted();
    return connection.command({ protocol: 2, requestId: randomUUID(), action: 'peer.signal',
      payload: { sessionId, toDeviceId, providerId, ...body } }, link, lifetime);
  }

  async openPeerSignal(notice: PeerSignal & { fromDeviceId: string }) {
    const codec = this.options.directTransport;
    if (codec?.provider.id === notice.providerId) {
      if (!notice.encryptedSignal) throw new Error('Hub peer signal encryption required');
      return codec.open(notice.sessionId, notice.fromDeviceId, notice.encryptedSignal);
    }
    if (!notice.signal) throw new Error('Hub peer signal encryption unsupported');
    return Buffer.from(notice.signal, 'base64');
  }

  streamCommand(action: 'stream.subscribe' | 'stream.unsubscribe' | 'peer.signal', payload: Record<string, unknown>) {
    const connection = this.connection;
    if (!connection?.connectedLink) return Promise.reject(new HubHttpError(409, 'CONNECTION_GENERATION_CHANGED'));
    return connection.command({ protocol: 2, requestId: randomUUID(), action, payload });
  }

  openPeerChannel(streamId: string, peerDeviceId: string, role: 'initiator' | 'responder', received = 0n) {
    if (!this.connection) throw new HubHttpError(409, 'CONNECTION_GENERATION_CHANGED');
    const relay = this.connection.acquireStream(streamId);
    const provider = (this.supportsWebRtc() ? this.options.devicePeers : undefined) ?? this.options.directTransport?.provider;
    const channel = new SmartPeerChannel(relay, provider && {
      provider, peerDeviceId, role,
      sendSignal: async signal => { await this.sendPeerSignal(streamId, peerDeviceId, provider.id, signal); },
      onSignal: handler => {
        let subscribed = true;
        const stop = this.onStreamNotice(notice => {
          if (notice.type !== 'peer_signal' || notice.sessionId !== streamId ||
              notice.fromDeviceId !== peerDeviceId || notice.providerId !== provider.id) return;
          void this.openPeerSignal(notice).then(signal => {
            if (subscribed) handler(signal);
          }).catch(() => {});
        });
        return () => { subscribed = false; stop(); };
      },
    }, received);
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
    const task = Object.values(device.peerControl?.tasks ?? {}).find(row => row.requestId === requestId &&
      row.sourceDeviceId === this.status.deviceId);
    if (task?.stopRequested && !task.receivedAt) return { status: 'cancelled', requestId, task };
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
      return this.coalesce(key, command, async () => {
        if (key !== this.key) throw new Error('协作身份已改变');
        if (action === 'dispatch.create') this.assertRemotePermission(requestId);
        const supplement = isSupplementCommand(command);
        const transport = this.peerControl;
        const legacy = action === 'dispatch.create' && (this.getDispatchCancellation(requestId) ||
          this.projected?.entities.task.some(task => task.requestId === requestId && task.sourceDeviceId === this.status.deviceId));
        if (transport && (getPeerDispatch(transport.data, command) ||
            (action === 'dispatch.create' && typeof payload.targetDeviceId === 'string' &&
              (Object.values(transport.data?.tasks ?? {}).some(task => task.requestId === requestId) ||
                !legacy && this.supportsPeerControl(payload.targetDeviceId))))) {
          if (action === 'task.receipt' && this.receiptGuard && !await this.receiptGuard(command)) {
            return { status: 'queued' };
          }
          if (this.key !== key) throw new Error('协作身份已改变');
          const value = await queuePeerDispatch(transport, command, supplement ? task => assertOutgoingSupplement(this, task) : undefined);
          if (action === 'dispatch.cancel' && !value.receivedAt) return { status: 'cancelled', requestId: String(payload.requestId) };
          return { status: 'sent', value };
        }
        if (action === 'dispatch.create') {
          if (transport && !legacy) throw new Error('对端控制通道不可用，请重连后重新派发。');
          return this.sendDispatch(key, command);
        }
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
    const data = this.peerControl?.data;
    const local = data?.commands[JSON.stringify([this.status.deviceId, command.requestId])];
    if (local) {
      if (local.digest !== createHash('sha256').update(commandContent(command)).digest('hex')) {
        throw new HubHttpError(409, 'REQUEST_ID_CONTENT_CONFLICT');
      }
      return data?.tasks[local.entityId] ?? data?.approvals[local.entityId];
    }
    const connection = this.connection;
    const link = connection?.connectedLink;
    if (!connection || !link) throw new Error('Hub 尚未连接');
    return this.readReceipt(connection, link, command);
  }

  async signIn(hubUrl: string, login: string, password: string): Promise<CollaborationStatus> {
    await this.loaded;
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
    await this.loaded;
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
    this.deviceMetrics.reset();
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
    clearTimeout(this.announceTimer);
    this.stopPeerAnnouncements?.();
    this.stopDirectMetrics?.();
    this.gitBundles?.close();
    const peerClose = this.peerControl?.close();
    const diagnosticsFlushed = this.options.devicePeers?.close();
    this.disconnect();
    await this.pendingOpen;
    await Promise.allSettled([...this.inFlight.values()].map(value => value.job));
    await this.draining;
    await this.repositoryPreparer.close();
    await this.configuration.waitForPending();
    await this.state.flush();
    await diagnosticsFlushed;
    await peerClose;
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
    signal.throwIfAborted();
    const connection: HubConnection = new HubConnection({
      url: account.hubUrl, token, deviceId: device.deviceId, fetch: this.fetcher,
      peerControl: this.peerControl !== undefined,
      onReady: link => this.synchronize(key, connection, link),
      onChanged: link => this.synchronize(key, connection, link),
      onStreamNotice: notice => {
        if (connection === this.connection) for (const listener of this.streamListeners) listener(notice);
      },
      onMetrics: ({ fromDeviceId, frame }) => {
        if (connection === this.connection) this.deviceMetrics.receive(fromDeviceId, 'relay', frame);
      },
      onMailbox: entry => { if (connection === this.connection) this.peerControl?.receiveMailbox(entry); },
      onStatus: (connected, generation, rejected) => {
        if (connection === this.connection) {
          if (connected) this.stationReadyAt = Date.now();
          diagnostic(connected ? 'socket-connected' : 'socket-disconnected');
          this.setStatus(connected, generation, rejected ? 'sign-in' : undefined, rejected, !connected && !rejected);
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
    try { if (snapshot) assertHubSnapshot(snapshot); }
    catch { snapshot = undefined; }
    if (snapshot && link.streamWs === (snapshot.capabilities?.includes('stream-ws-v1') === true) &&
        Boolean(link.gitBundle) === (snapshot.capabilities?.includes(GIT_BUNDLE_FEATURE) === true) &&
        Boolean(link.peerControl) === (snapshot.capabilities?.includes(PEER_CONTROL_FEATURE) === true) &&
        (link.iceServers !== undefined) === (snapshot.capabilities?.includes(WEBRTC_FEATURE) === true) &&
        JSON.stringify(link.iceServers) === JSON.stringify(snapshot.iceServers)) {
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

  private assertLegacySupplement(command: HubCommand) {
    const task = outgoingTask(this, String(command.payload.taskId));
    if (!task || task.attemptId !== command.payload.attemptId) throw new HubHttpError(409, 'OBSOLETE_ATTEMPT');
    assertOutgoingSupplement(this, task);
    return String(task.projectId);
  }

  private persistCommand(key: string, command: HubCommand): Promise<void> {
    return this.state.updateDevice(key, device => {
      if (command.action !== 'dispatch.cancel' && (key !== this.key || this.closed)) throw new Error('协作身份已改变');
      const supplementProjectId = isSupplementCommand(command) ? this.assertLegacySupplement(command) : undefined;
      const outbox = device!.outbox ??= [];
      const existing = outbox.find(item => item.command.requestId === command.requestId);
      if (existing && commandContent(command) !== commandContent(existing.command)) {
        throw new HubHttpError(409, 'REQUEST_ID_CONTENT_CONFLICT');
      }
      if (!existing) outbox.push({ command, attempted: false, supplementProjectId });
      return device!;
    });
  }

  private async deliver(key: string, command: HubCommand): Promise<CollaborationSendResult> {
    const connection = this.connection;
    const link = connection?.connectedLink;
    if (key !== this.key || !connection || !link) return { status: 'queued' };
    const content = commandContent(command);
    const currentEntry = () => {
      if (key !== this.key || connection !== this.connection || link !== connection.connectedLink) return;
      return this.state.device(key)?.outbox?.find(item =>
        item.command.requestId === command.requestId && commandContent(item.command) === content);
    };
    const pending = currentEntry();
    if (!pending) return { status: 'queued' };
    const supplement = isSupplementCommand(command);
    const assertSupplement = () => {
      try { this.assertLegacySupplement(command); }
      catch { throw new HubHttpError(403, 'DISPATCH_SUPPLEMENT_FORBIDDEN'); }
    };
    try {
      const cancelTimeout = command.action === 'dispatch.cancel' ? AbortSignal.timeout(2_500) : undefined;
      if (supplement && pending.attempted) assertSupplement();
      let value = pending.attempted ? await this.readReceipt(connection, link, command, cancelTimeout) : undefined;
      if (supplement && !currentEntry()) return { status: 'queued' };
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
        if (supplement) {
          if (!currentEntry()) return { status: 'queued' };
          assertSupplement();
        }
        const result = await connection.command(command, link, cancelTimeout) as { value?: unknown };
        if (supplement && !currentEntry()) return { status: 'queued' };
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
      if (command.action === 'dispatch.cancel' || !isPermanent(error) || (supplement && !currentEntry())) {
        return { status: 'queued' };
      }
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
    this.peerControl?.kick();
    this.announcePeerCapacity();
    for (const listener of this.changeListeners) {
      try { listener(); }
      catch (error) { console.warn('[collaboration] Listener failed:', error); }
    }
  }
}
