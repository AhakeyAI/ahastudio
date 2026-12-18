import { setTimeout as delay } from 'node:timers/promises';
import { FULL_GIT_OID } from '../git/git-exec.js';
import { verifyResultAncestry } from './remote-result-git.js';
import type { StableRepositoryIdentity } from './project-identity.js';
import { FrameType, FLOW_WINDOW, FRAGMENT_LIMIT, flowPayload, readFlow, type PeerDataChannel } from './peer-data-channel.js';
import type { PeerEnvelope } from './protocol.js';
import {
  BundleLimitError, HUB_BUNDLE_CHUNK, HUB_BUNDLE_LIMIT, P2P_BUNDLE_LIMIT, bundleDigest, bundleHave,
  bundleId, createGitBundle, hasBundleCommit, receiveGitBundle, type BundleSpec, type GitBundleManifest,
} from './git-bundle-sync.js';

type BundleKind = 'git.sync.negotiate' | 'git.sync.manifest' | 'git.sync.ack';
type Ack = { id: string; stage: 'have' | 'ready' | 'applied' | 'failed'; have?: string[]; present?: boolean };
type Target = { path: string; mounted: boolean; identity: StableRepositoryIdentity; current(): boolean; validate?(): Promise<void>; mountedNow?(): void };
const WAIT_MS = 20_000;
const DIRECT_GRACE_MS = 750;
export const HUB_SEND_LIMIT = 4 * 1024 * 1024;
const MAX_INFLIGHT = 4;
const ID = /^[a-f0-9]{32}$/;

export interface BundleWire {
  send(peer: string, projectId: string, kind: BundleKind, payload: Record<string, unknown>): Promise<unknown>;
  connect(peer: string, id: string): Promise<PeerDataChannel | null>;
  direct(peer: string): boolean;
  target(peer: string, spec: BundleSpec): Promise<Target | undefined>;
  upload(peer: string, manifest: GitBundleManifest, bytes: Uint8Array, signal: AbortSignal,
    sentBytes: (size: number) => void): Promise<void>;
  download(manifest: GitBundleManifest, signal: AbortSignal): Promise<Buffer>;
  burn(id: string): Promise<void>;
}

function validSpec(value: unknown): value is BundleSpec {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<BundleSpec>;
  return typeof p.projectId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(p.projectId) &&
    Number.isSafeInteger(p.bindingRevision) && p.bindingRevision! > 0 &&
    typeof p.want === 'string' && FULL_GIT_OID.test(p.want) &&
    (p.purpose === 'base' && p.base === undefined && p.taskId === undefined && p.attemptId === undefined ||
      p.purpose === 'result' && typeof p.base === 'string' && FULL_GIT_OID.test(p.base) &&
      typeof p.taskId === 'string' && p.taskId.length <= 160 &&
      typeof p.attemptId === 'string' && p.attemptId.length <= 160);
}

function validManifest(value: unknown): value is GitBundleManifest {
  if (!validSpec(value)) return false;
  const p = value as Partial<GitBundleManifest>;
  return typeof p.id === 'string' && ID.test(p.id) && Number.isSafeInteger(p.byteLength) && p.byteLength! > 0 &&
    typeof p.sha256 === 'string' && /^[a-f0-9]{64}$/.test(p.sha256) &&
    (p.route === 'direct' && p.byteLength! <= P2P_BUNDLE_LIMIT || p.route === 'relay' && p.byteLength! <= HUB_BUNDLE_LIMIT);
}

async function until<T>(read: () => T | undefined, signal: AbortSignal): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    const value = read();
    if (value !== undefined) return value;
    await delay(20, undefined, { signal });
  }
}

async function sendChunks(channel: PeerDataChannel, bytes: Uint8Array, signal: AbortSignal, sentBytes: (size: number) => void) {
  let sent = 0;
  let acked = 0;
  let offsetLimit = FLOW_WINDOW;
  let healthy = true;
  const closed = channel.onAvailability(ready => { healthy = ready; });
  const unsubscribe = channel.onFrame(frame => {
    if (frame.frameType !== FrameType.ACK_FLOW) return;
    try {
      const flow = readFlow(frame.payload);
      const next = Number(flow.acked);
      if (next < acked || next > sent) throw new Error('Invalid bundle flow ACK');
      acked = next;
      offsetLimit = next + flow.window;
    } catch { healthy = false; }
  });
  const check = () => { if (!healthy) throw new Error('Git bundle 直连已断开。'); };
  try {
    for (let offset = 0; offset < bytes.byteLength; offset += FRAGMENT_LIMIT) {
      const payload = bytes.subarray(offset, offset + FRAGMENT_LIMIT);
      await until(() => { check(); return offset + payload.byteLength <= offsetLimit ? true : undefined; }, signal);
      sent = offset + payload.byteLength;
      await channel.send({ streamId: channel.streamId, frameType: FrameType.BLOB_CHUNK,
        sequence: BigInt(offset / FRAGMENT_LIMIT + 1), payload });
      sentBytes(payload.byteLength);
    }
    await until(() => { check(); return acked === sent ? true : undefined; }, signal);
  } finally { unsubscribe(); closed(); }
}

function readChunks(channel: PeerDataChannel, length: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    let confirmed = 0;
    let sequence = 1n;
    const stop = (error?: unknown) => {
      unsubscribe();
      closed();
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(Buffer.concat(parts, size));
    };
    const abort = () => stop(signal.reason);
    let closed = () => {};
    const unsubscribe = channel.onFrame(frame => {
      if (size >= length || frame.frameType !== FrameType.BLOB_CHUNK || frame.sequence !== sequence ||
          frame.payload.byteLength !== Math.min(FRAGMENT_LIMIT, length - size)) {
        stop(new Error('Git bundle 分片顺序或长度无效。'));
        return;
      }
      sequence++;
      parts.push(Buffer.from(frame.payload));
      size += frame.payload.byteLength;
      if (size - confirmed >= 128 * 1024 || size === length) {
        const complete = size === length;
        confirmed = size;
        void channel.send({ streamId: channel.streamId, frameType: FrameType.ACK_FLOW,
          sequence: frame.sequence, payload: flowPayload(BigInt(confirmed)) }).then(() => {
          if (complete) stop();
        }, stop);
      }
    });
    closed = channel.onAvailability(ready => { if (!ready) stop(new Error('Git bundle 直连已断开。')); });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export class GitBundleTransport {
  private readonly sending = new Map<string, { peer: string; projectId: string; acks: Map<Ack['stage'], Ack> }>();
  private readonly receiving = new Map<string, object>();
  private readonly stop = new AbortController();

  constructor(private readonly wire: BundleWire) {}
  readonly traffic = { directBytes: 0, relayBytes: 0, directAttempts: 0, directSuccess: 0, relaySuccess: 0, originFallback: 0 };

  close() { this.stop.abort(); }

  /** Returns false only when a GitHub repository should use its usual origin. */
  async transfer(peer: string, cwd: string, spec: BundleSpec, provider: StableRepositoryIdentity['provider'], operation?: AbortSignal, directOnly = false): Promise<boolean> {
    const signal = operation ? AbortSignal.any([operation, this.stop.signal]) : this.stop.signal;
    signal.throwIfAborted();
    if (!validSpec(spec)) throw new Error('Git bundle 传输参数无效。');
    const deadline = Date.now() + DIRECT_GRACE_MS;
    while (!this.wire.direct(peer) && Date.now() < deadline) await delay(75, undefined, { signal });
    if (this.wire.direct(peer)) {
      try {
        this.traffic.directAttempts++;
        await this.attempt(peer, cwd, spec, 'direct', signal);
        this.traffic.directSuccess++;
        return true;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof BundleLimitError && provider === 'none') {
          throw new BundleLimitError('纯本地仓库的 Git bundle 超过直连 32 MiB 上限。可在源项目绑定私有 GitHub 仓库。', true);
        }
      }
    }
    if (directOnly) throw new BundleLimitError('成果超过 Hub 上限，请恢复直连。');
    if (provider === 'github') { this.traffic.originFallback++; return false; }
    try {
      await this.attempt(peer, cwd, spec, 'relay', signal);
      this.traffic.relaySuccess++;
      return true;
    } catch (error) {
      if (error instanceof BundleLimitError) {
        if (error.directExceeded) throw error;
        throw new BundleLimitError('纯本地仓库的 Git bundle 超过 Hub 的 4 MiB 发送上限。请连接同一局域网，或点击「新建私有 GitHub 仓库」。');
      }
      throw error;
    }
  }

  private async attempt(peer: string, cwd: string, spec: BundleSpec, route: GitBundleManifest['route'], signal: AbortSignal) {
    const id = bundleId();
    const job = { peer, projectId: spec.projectId, acks: new Map<Ack['stage'], Ack>() };
    if (this.sending.size >= MAX_INFLIGHT) throw new Error('Git bundle 传输数已达上限。');
    this.sending.set(id, job);
    let channel: PeerDataChannel | null = null;
    const wait = (stage: Ack['stage'], timeout = WAIT_MS) => until(() => {
      if (job.acks.has('failed')) throw new Error('对端拒绝 Git bundle 或项目授权已变化。');
      return job.acks.get(stage);
    }, AbortSignal.any([signal, AbortSignal.timeout(timeout)]));
    try {
      await this.wire.send(peer, spec.projectId, 'git.sync.negotiate', { ...spec, id });
      const before = await wait('have');
      if (before.present) return;
      if (spec.purpose === 'result' && spec.base) {
        await verifyResultAncestry(cwd, spec.base, spec.want);
        if (spec.base === spec.want) throw new Error('对端无法核对成果的已批准基线。');
      }
      const have = spec.purpose === 'result' ? [spec.base!] : before.have ?? [];
      // Classify a pending result once, even when the first route is relay.
      const limit = route === 'direct' || spec.purpose === 'result' ? P2P_BUNDLE_LIMIT : HUB_SEND_LIMIT;
      const bytes = await createGitBundle(cwd, id, spec.want, have, limit, signal);
      signal.throwIfAborted();
      if (route === 'relay' && bytes.length > HUB_SEND_LIMIT) throw new BundleLimitError();
      const manifest: GitBundleManifest = { ...spec, id, route, byteLength: bytes.byteLength, sha256: bundleDigest(bytes) };
      if (route === 'direct') {
        channel = await this.wire.connect(peer, id);
        if (!channel) throw new Error('Git bundle 直连不可用。');
        await this.wire.send(peer, spec.projectId, 'git.sync.manifest', { ...manifest });
        await wait('ready', 8_000);
        await sendChunks(channel, bytes, AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
          size => { this.traffic.directBytes += size; });
      } else {
        await this.wire.upload(peer, manifest, bytes, signal, size => { this.traffic.relayBytes += size; });
        signal.throwIfAborted();
        await this.wire.send(peer, spec.projectId, 'git.sync.manifest', { ...manifest });
      }
      await wait('applied', 70_000);
    } finally {
      this.sending.delete(id);
      await channel?.close();
    }
  }

  private readonly applying = new Map<string, Promise<void>>();

  accept(envelope: PeerEnvelope) {
    const { kind, payload, fromDeviceId: peer } = envelope;
    if (this.stop.signal.aborted || !envelope.scope.startsWith('project:') || !payload ||
        typeof payload.id !== 'string' || !ID.test(payload.id)) return;
    const id = payload.id;
    if (kind === 'git.sync.ack') {
      const job = this.sending.get(id);
      const stage = payload.stage;
      if (job?.peer !== peer || envelope.scope !== 'project:' + job.projectId ||
          (stage !== 'have' && stage !== 'ready' && stage !== 'applied' && stage !== 'failed')) return;
      const have = Array.isArray(payload.have)
        ? payload.have.slice(0, 4).filter(oid => typeof oid === 'string' && FULL_GIT_OID.test(oid)) : [];
      job.acks.set(stage, { id, stage, have, present: payload.present === true });
      return;
    }
    if (this.receiving.size >= MAX_INFLIGHT || this.receiving.has(id)) return;
    if (!(kind === 'git.sync.negotiate' && validSpec(payload)) && !(kind === 'git.sync.manifest' && validManifest(payload))) return;
    const spec = payload as unknown as BundleSpec;
    if (envelope.scope !== 'project:' + spec.projectId) return;
    const job = {};
    this.receiving.set(id, job);
    const ack = (stage: Ack['stage'], detail?: Omit<Ack, 'id' | 'stage'>) =>
      this.wire.send(peer, spec.projectId, 'git.sync.ack', { id, stage, ...detail });
    void (async () => {
      const target = await this.wire.target(peer, spec);
      if (!target?.current()) throw new Error('Git bundle 项目未经授权。');
      if (kind === 'git.sync.negotiate') {
        const have = await bundleHave(target.mounted ? target.path : undefined);
        if (target.mounted && !have.includes(target.identity.initialCommit)) have.push(target.identity.initialCommit);
        const present = target.mounted && await hasBundleCommit(target.path, spec.want);
        if (present && spec.base) await verifyResultAncestry(target.path, spec.base, spec.want);
        if (!target.current()) throw new Error('Git bundle 项目授权已变化。');
        this.receiving.delete(id);
        await ack('have', { have, present });
        return;
      }
      const manifest = payload as unknown as GitBundleManifest;
      let bytes: Buffer;
      if (manifest.route === 'direct') {
        const channel = await this.wire.connect(peer, id);
        if (!channel) throw new Error('Git bundle 直连不可用。');
        try {
          const pending = readChunks(channel, manifest.byteLength,
            AbortSignal.any([this.stop.signal, AbortSignal.timeout(60_000)]));
          void pending.catch(() => {});
          await ack('ready');
          bytes = await pending;
        } finally { await channel.close(); }
      } else {
        const controller = new AbortController();
        const signal = AbortSignal.any([this.stop.signal, controller.signal]);
        // A local release can change the target before it publishes a collaboration event.
        const check = () => {
          if (!target.current()) controller.abort(new Error('Git bundle 项目授权已变化。'));
        };
        const timer = setInterval(check, 25);
        timer.unref();
        try {
          check();
          signal.throwIfAborted();
          bytes = await this.wire.download(manifest, signal);
          signal.throwIfAborted();
        } finally {
          clearInterval(timer);
        }
      }
      const prior = this.applying.get(spec.projectId) ?? Promise.resolve();
      const apply = prior.catch(() => {}).then(async () => {
        const live = await this.wire.target(peer, spec);
        if (!live?.current() || live.path !== target.path || !target.current()) throw new Error('Git bundle 目标已变化。');
        if (!live.mounted) await live.validate?.();
        await receiveGitBundle(bytes, manifest, live.identity, live.path, live.mounted, live.current, live.validate);
        live.mountedNow?.();
      });
      this.applying.set(spec.projectId, apply);
      try { await apply; }
      finally { if (this.applying.get(spec.projectId) === apply) this.applying.delete(spec.projectId); }
      if (manifest.route === 'relay') await this.wire.burn(id).catch(() => {});
      await ack('applied');
    })().catch(() => ack('failed').catch(() => {})).finally(() => { if (this.receiving.get(id) === job) this.receiving.delete(id); });
  }
}

export function hubBundlePartCount(size: number) { return Math.ceil(size / HUB_BUNDLE_CHUNK); }
