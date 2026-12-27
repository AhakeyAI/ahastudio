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
  private timer?: ReturnType<typeof setTimeout>;
  private state: ProbeState = { ready: false, mode: 'operate', packet: null, note: '' };
  constructor(
    private wc: WebContents,
    private descriptor: ArtifactDescriptor,
    private workspace: ArtifactEvidencePacket['workspace'],
    private emit: (state: ProbeState) => void,
    private entryUrl: string,
    private verifyPage?: (url: string) => Promise<string>,
  ) {}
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
  reset() {
    this.epoch++;
    clearTimeout(this.timer);
    this.publish({ ready: false, packet: null, mode: 'operate', note: '' });
  }
  async attach() {
    const epoch = this.epoch;
    try {
      await this.verifyPage?.(this.wc.getURL());
      await this.execute(source);
      if (epoch !== this.epoch) return;
      await this.call('clear');
      if (!(await this.call('ready'))) throw new ProbeError('页面未就绪');
      if (epoch === this.epoch) this.publish({ ready: true });
    } catch (error) {
      if (epoch === this.epoch) {
        this.publish({
          ready: false,
          error: error instanceof ProbeError ? error.message : '无法连接页面探针',
        });
      }
    }
  }
  private fail(epoch: number, error: unknown) {
    if (epoch !== this.epoch) return;
    this.epoch++;
    clearTimeout(this.timer);
    console.debug('[web-probe]', { reasonCode: error instanceof ProbeError ? error.reasonCode : 'capture' });
    void this.call('clear').catch(() => {});
    this.publish({
      packet: null,
      mode: 'operate',
      note: '',
      error: error instanceof ProbeError ? error.message : captureMessage,
    });
  }
  async setMode(mode: Mode) {
    if (!this.state.ready) return false;
    const epoch = ++this.epoch;
    clearTimeout(this.timer);
    this.publish({ packet: null, mode, note: mode === 'area' ? '拖动框选 · Esc 取消' : '' });
    try {
      await this.call('clear');
      if (epoch !== this.epoch) return false;
      if (mode === 'area') {
        await this.call('mode', mode);
        if (epoch !== this.epoch) return false;
        this.wc.focus();
        void this.pollSelection(epoch);
      }
      return true;
    } catch (e) {
      this.fail(epoch, e);
      return false;
    }
  }
  cancel() {
    return this.setMode('operate');
  }
  async validate(token: string) {
    const p = this.state.packet;
    if (!p || token !== p.token) return false;
    const epoch = this.epoch;
    try {
      if (!(await this.call('valid'))) throw new ProbeError('选区已失效，请重新圈选', 'changed');
      await this.verifyPage?.(this.wc.getURL());
      return epoch === this.epoch;
    } catch (error) {
      this.fail(
        epoch,
        error instanceof ProbeError ? error : new ProbeError('选区已失效，请重新圈选', 'changed'),
      );
      return false;
    }
  }
  async highlight(token: string, opts: { targetId?: string; agent?: boolean; badgeName?: string } = {}) {
    return (
      (await this.validate(token)) &&
      this.call('highlight', { id: opts.targetId, agent: opts.agent, name: opts.badgeName })
    );
  }
  async readScene() {
    return (await this.call('scroll')) as Scene;
  }
  async restoreScene(scene: Scene) {
    return !!(await this.call('scrollTo', scene));
  }
  async recall(value: unknown, scene?: Scene) {
    const target = recallTarget(value);
    if (!(await this.cancel())) return false;
    const epoch = this.epoch;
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
        await this.cancel();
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
    if (page.origin !== new URL(this.entryUrl).origin || page.username || page.password)
      throw new ProbeError('网页来源已变化，请重新打开预览', 'origin');
    const location =
      this.descriptor.kind === 'web-static'
        ? ((await this.verifyPage?.(currentUrl)) ?? decodeURIComponent(page.pathname).slice(1))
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
      privacy: { verified: false, redacted: false },
    };
    if (epoch !== this.epoch) return false;
    if (!(await this.call('highlight', { id: 'selection' }))) throw new ProbeError(captureMessage);
    await this.verifyPage?.(currentUrl);
    if (this.wc.getURL() !== currentUrl || epoch !== this.epoch) throw new ProbeError(captureMessage);
    this.publish({ packet, mode: 'operate', note: '讨论室发送时会附上选区截图和元素定位' });
    const check = async () => {
      if (epoch === this.epoch && (await this.validate(packet.token))) this.timer = setTimeout(check, 1000);
    };
    if (this.verifyPage) this.timer = setTimeout(check, 1000);
    return true;
  }
}
