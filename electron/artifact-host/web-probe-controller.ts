import { nativeImage, type WebContents } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  bounded,
  captureRect,
  confirmCapture,
  parseReply,
  poll,
  captureMessage,
  ProbeError,
  recallTarget,
  selection,
} from '../artifacts/probe-guard.js';
import type { ArtifactDescriptor } from '../artifacts/surface-types.js';
import type { ArtifactEvidencePacket } from '../artifacts/evidence-types.js';
import type { z } from 'zod';

const source =
  '(() => {\n' +
  readFileSync(new URL('./probe.js', import.meta.url), 'utf8') +
  '\ninstallArtifactProbe(' +
  JSON.stringify(captureMessage) +
  '); return true; })()';
type Mode = 'operate' | 'area';
type Pick = z.infer<typeof selection>;
export type ProbeState = {
  ready: boolean;
  mode: Mode;
  packet: ArtifactEvidencePacket | null;
  note: string;
  error?: string;
};
type Scene = { left: number; top: number };

export class WebProbeController {
  private epoch = 0;
  // Unique to this mount and user gesture. A replacement drag still holds
  // the previous packet until it succeeds, even if the old send is accepted.
  private gesture = Symbol();
  get selectionGesture() {
    return this.state.mode === 'operate' ? this.gesture : undefined;
  }
  private timer?: ReturnType<typeof setTimeout>;
  private state: ProbeState = { ready: false, mode: 'operate', packet: null, note: '' };
  private documentUrl: string;
  // An unfrozen preview has no durable snapshot identity. Reuse evidence
  // only within this mount, against its original, actually served document.
  private readonly sources = new Map<string, string>();
  constructor(
    private wc: WebContents,
    private descriptor: ArtifactDescriptor,
    private workspace: ArtifactEvidencePacket['workspace'],
    private emit: (state: ProbeState) => void,
    private entryUrl: string,
    private verifyPage?: (url: string) => Promise<string>,
  ) {
    this.documentUrl = entryUrl;
  }
  private publish(patch: Partial<ProbeState>) {
    this.state = { ...this.state, error: undefined, ...patch };
    this.emit(this.state);
  }
  private async execute(code: string) {
    return bounded(this.wc.executeJavaScriptInIsolatedWorld(1012, [{ code }]));
  }
  private async call(op: string, data: unknown = null) {
    return parseReply(op, await this.execute('globalThis.ahaFocus(...' + JSON.stringify([op, data]) + ')'));
  }
  sameOrigin(url: string) {
    try {
      const page = new URL(url);
      return page.protocol === 'http:' && page.origin === new URL(this.entryUrl).origin &&
        !page.username && !page.password;
    } catch {
      return false;
    }
  }
  reset({ preservePacket = false, error }: { preservePacket?: boolean; error?: string } = {}) {
    this.epoch++;
    clearTimeout(this.timer);
    if (!preservePacket) this.sources.clear();
    this.publish({ ready: false, packet: preservePacket ? this.state.packet : null, mode: 'operate', note: '', error });
  }
  async attach(documentUrl = this.wc.getURL()) {
    const epoch = this.epoch;
    if (!this.sameOrigin(documentUrl) || !this.sameOrigin(this.wc.getURL())) return this.reset();
    this.documentUrl = documentUrl;
    try {
      await this.verifyPage?.(documentUrl);
      if (epoch !== this.epoch) return;
      await this.execute(source);
      if (epoch !== this.epoch) return;
      await this.call('clear');
      if (!(await this.call('ready'))) throw new ProbeError('页面未就绪');
      if (epoch === this.epoch) {
        this.publish({ ready: true });
        this.watchBuild();
      }
    } catch (error) {
      if (epoch === this.epoch) {
        this.publish({
          ready: false,
          error: error instanceof ProbeError ? error.message : '无法连接页面探针',
        });
      }
    }
  }
  private fail(epoch: number, error: unknown, invalidate = false) {
    if (epoch !== this.epoch) return;
    this.epoch++;
    clearTimeout(this.timer);
    console.debug('[web-probe]', { reasonCode: error instanceof ProbeError ? error.reasonCode : 'capture' });
    const packet = invalidate ? null : this.state.packet;
    void this.clearOverlay(packet);
    this.publish({
      packet,
      mode: 'operate',
      note: '',
      error: error instanceof ProbeError ? error.message : captureMessage,
    });
    this.watchBuild();
  }
  private async clearOverlay(restore: ArtifactEvidencePacket | null) {
    const epoch = this.epoch;
    try {
      if (restore) await this.call('mode', 'operate');
      else await this.call('clear');
      if (restore && epoch === this.epoch) await this.highlight(restore.token);
      return true;
    } catch {
      return false;
    }
  }
  async setMode(mode: Mode) {
    if (!this.state.ready) return false;
    if (mode === 'area') this.gesture = Symbol();
    const epoch = ++this.epoch;
    clearTimeout(this.timer);
    this.publish({ mode, note: mode === 'area' ? '拖动框选 · Esc 取消' : '' });
    try {
      if (mode === 'area') {
        await this.call('mode', mode);
        if (epoch !== this.epoch) return false;
        this.wc.focus();
        void this.pollSelection(epoch);
      } else {
        this.watchBuild();
        return this.clearOverlay(this.state.packet);
      }
      return true;
    } catch (e) {
      this.fail(epoch, e);
      return false;
    }
  }
  cancel() {
    // A send during same-origin navigation must not abort the incoming attach.
    if (this.state.ready) this.epoch++;
    clearTimeout(this.timer);
    this.publish({ packet: null, mode: 'operate', note: '' });
    return this.state.ready ? this.clearOverlay(null) : Promise.resolve(true);
  }
  async validateSnapshot(p: ArtifactEvidencePacket) {
    const d = this.descriptor;
    if (p.selection?.type !== 'dom-area' || p.workspace?.rootPath !== d.workspaceRoot ||
        p.workspace.workspaceId !== this.workspace.workspaceId ||
        p.artifact.artifactId !== d.artifactId || p.artifact.entry !== d.entry || p.artifact.kind !== d.kind ||
        p.snapshotId !== d.snapshotId || p.buildPreview !== d.buildPreview || p.sourceMode !== d.sourceMode ||
        p.frozen !== d.frozen || this.wc.isDestroyed() || !this.sameOrigin(this.wc.getURL())) return false;
    if (d.frozen && !this.verifyPage) return true;
    const url = this.sources.get(p.token);
    if (!url) return false;
    try {
      if (this.verifyPage && (await this.verifyPage(url)) !== p.sceneState?.pagePath) return false;
      return this.sources.get(p.token) === url && !this.wc.isDestroyed() && this.sameOrigin(this.wc.getURL());
    } catch {
      return false;
    }
  }
  async validate(token: string) {
    const p = this.state.packet;
    return !!p && token === p.token && await this.validateSnapshot(p) && this.state.packet === p;
  }
  private watchBuild() {
    const packet = this.state.packet;
    if (!packet || !this.verifyPage) return;
    const epoch = this.epoch;
    this.timer = setTimeout(async () => {
      const valid = await this.validate(packet.token);
      if (epoch !== this.epoch) return;
      if (valid) this.watchBuild();
      else this.fail(epoch, new ProbeError('构建已变化，请刷新预览', 'changed'), true);
    }, 1000);
  }
  async highlight(token: string, opts: { targetId?: string; agent?: boolean; badgeName?: string } = {}) {
    const epoch = this.epoch;
    if (!this.state.ready || this.state.mode !== 'operate' || !(await this.validate(token)) || epoch !== this.epoch)
      return false;
    try {
      const p = this.state.packet!;
      const target = recallTarget({ ...p.selection, label: p.label });
      return !!(await this.call('highlight', { id: opts.targetId, agent: opts.agent, name: opts.badgeName, target }));
    } catch {
      return false;
    }
  }
  async readScene() {
    return (await this.call('scroll')) as Scene;
  }
  async restoreScene(scene: Scene) {
    return !!(await this.call('scrollTo', scene));
  }
  async recall(value: unknown, scene?: Scene) {
    const target = recallTarget(value);
    if (!this.state.ready) return false;
    this.gesture = Symbol();
    const epoch = ++this.epoch;
    clearTimeout(this.timer);
    try {
      if (scene) await this.restoreScene(scene);
      if (epoch !== this.epoch) return false;
      const picked = (await this.call('resolve', target)) as Pick | null;
      if (!picked) throw new ProbeError('未找到历史选区，请重新框选', 'selection');
      return await this.capture(epoch, picked);
    } catch (e) {
      this.fail(epoch, e);
      return false;
    }
  }
  private async pollSelection(epoch: number) {
    try {
      const picked = poll.nullable().parse(await this.call('poll'));
      if (epoch !== this.epoch) return;
      if (!picked) {
        this.timer = setTimeout(() => void this.pollSelection(epoch), 70);
        return;
      }
      if ('cancelled' in picked) {
        await this.setMode('operate');
        return;
      }
      if ('error' in picked) throw new ProbeError(picked.error, 'selection');
      await this.capture(epoch, picked);
    } catch (e) {
      this.fail(epoch, e);
    }
  }
  private async capture(epoch: number, picked: Pick) {
    if (epoch !== this.epoch) return false;
    const currentUrl = this.wc.getURL();
    const page = new URL(currentUrl);
    if (!this.sameOrigin(currentUrl))
      throw new ProbeError('网页来源已变化，请重新打开预览', 'origin');
    const location =
      this.descriptor.kind === 'web-static'
        ? ((await this.verifyPage?.(this.documentUrl)) ?? decodeURIComponent(new URL(this.documentUrl).pathname).slice(1))
        : page.origin + page.pathname;
    if (location.length > 2048 || /[\x00-\x1f]/.test(location)) throw new ProbeError(captureMessage);
    const sceneState = { ...(await this.readScene()), pagePath: location };
    const before = await this.call('measure');
    const scale = this.wc.getZoomFactor();
    const rect = captureRect(before, scale);
    if (epoch !== this.epoch) return false;
    const image = await bounded(this.wc.capturePage(rect));
    if (epoch !== this.epoch) return false;
    if (this.wc.getURL() !== currentUrl) throw new ProbeError('网页来源已变化，请重新框选', 'origin');
    confirmCapture(before, await this.call('measure'), scale, this.wc.getZoomFactor());
    if (image.isEmpty()) throw new ProbeError(captureMessage);
    // Normalize Retina captures to a 1x representation before constraining physical PNG pixels.
    const pixels = nativeImage.createFromBuffer(image.toPNG());
    const size = pixels.getSize();
    const factor = Math.min(1, 800 / size.width, 600 / size.height);
    const thumbnail = pixels.resize({
      width: Math.max(1, Math.floor(size.width * factor)),
      height: Math.max(1, Math.floor(size.height * factor)),
    });
    const bytes = thumbnail.toPNG({ scaleFactor: 1 });
    const { artifactId, kind, title, entry, snapshotId } = this.descriptor;
    const packet: ArtifactEvidencePacket = {
      schemaVersion: 1,
      sourceMode: this.descriptor.sourceMode,
      frozen: this.descriptor.frozen,
      ...(this.descriptor.buildPreview && { buildPreview: this.descriptor.buildPreview }),
      packetId: randomUUID(),
      token: randomUUID(),
      createdAt: Date.now(),
      workspace: this.workspace,
      artifact: { artifactId, kind, title, entry },
      snapshotId,
      label: picked.label,
      sceneState,
      selection: {
        type: 'dom-area',
        kind: picked.kind,
        anchor: picked.anchor,
        offset: picked.offset,
        tracking: picked.tracking,
        rect: (before as { r: Pick['r'] }).r,
        items: picked.items.map(({ id, key, role, label, classes, x, y }) => ({
          id,
          key,
          role,
          label,
          classes,
          x,
          y,
        })),
      },
      screenshot: {
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,' + bytes.toString('base64'),
        sha256: createHash('sha256').update(bytes).digest('hex'),
        width: bytes.readUInt32BE(16),
        height: bytes.readUInt32BE(20),
      },
      excerpts: [],
    };
    if (epoch !== this.epoch) return false;
    if (!(await this.call('highlight', { id: 'selection' }))) throw new ProbeError(captureMessage);
    await this.verifyPage?.(this.documentUrl);
    if (this.wc.getURL() !== currentUrl || epoch !== this.epoch) throw new ProbeError(captureMessage);
    if (!this.descriptor.frozen || this.verifyPage) {
      this.sources.set(packet.token, this.documentUrl);
      if (this.sources.size > 200) this.sources.delete(this.sources.keys().next().value!);
    }
    this.publish({ packet, mode: 'operate', note: '讨论室发送时会附上选区截图和元素定位' });
    this.watchBuild();
    return true;
  }
}
