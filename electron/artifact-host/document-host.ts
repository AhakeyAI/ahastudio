import {
  terminalPacket,
  type TerminalProgramAdapter,
} from '../artifacts/adapters/terminal-program-adapter.js';
import type { BrowserWindow } from 'electron';
import type { ArtifactWorkspaceBinding } from '../artifacts/workspace-binding.js';
import type { ArtifactEvidenceService } from '../artifacts/evidence-service.js';
import type { ArtifactEvidencePacket } from '../artifacts/evidence-types.js';
import type { ArtifactDescriptor } from '../artifacts/surface-types.js';
import { documentJob } from '../artifacts/document-job.js';
import { nativeImage } from 'electron';
import { createHash } from 'node:crypto';
import { convertDocument } from '../artifacts/office/high-fidelity-converter.js';

type Lease = {
  mountId: number;
  descriptor: ArtifactDescriptor;
  workspace: ArtifactEvidencePacket['workspace'];
  controller: AbortController;
  converted?: Buffer;
  sequence: number;
  draft?: string;
  reading?: number;
  confirmed?: { token: string; gesture: number };
  mode: 'area' | 'operate';
};
export class DocumentHost {
  private nextMount = 0;
  readonly rows = new Map<string, Lease>();
  constructor(
    private win: BrowserWindow,
    private binding: ArtifactWorkspaceBinding,
    private evidence: ArtifactEvidenceService,
    private cache: string,
    private terminals: TerminalProgramAdapter,
  ) {}
  mount(id: string, descriptor: ArtifactDescriptor, workspace: Lease['workspace']) {
    this.dispose(id);
    const mountId = ++this.nextMount;
    this.rows.set(id, {
      mountId,
      descriptor,
      workspace,
      controller: new AbortController(),
      sequence: 0,
      mode: 'operate',
    });
    return {
      instanceId: id,
      descriptor,
      url: '',
      sceneRestored: false,
      state: {
        mountId,
        ready: true,
        mode: 'operate',
        packet: null,
        note: '',
        scene: this.binding.scene(descriptor.artifactId, descriptor.snapshotId),
      },
    };
  }
  dispose(id: string) {
    if (!this.rows.has(id)) return;
    this.rows.get(id)!.controller.abort();
    this.rows.delete(id);
    this.evidence.publish(id, null);
  }
  private lease(id: string, snapshotId: string) {
    const row = this.rows.get(id);
    if (!row || row.descriptor.snapshotId !== snapshotId) throw Error('文档版本已变更');
    return row;
  }
  private bytes({ descriptor: d }: Lease) {
    return this.binding.snapshots.readSnapshotBuffer(d.workspaceRoot, d.snapshotId, d.entry);
  }
  async terminal(id: string, version: string) {
    const row = this.lease(id, version);
    if (row.descriptor.kind !== 'terminal-cli') throw Error('产物类型不匹配');
    const frame = await this.terminals.frame(row.descriptor);
    row.controller.signal.throwIfAborted();
    return { frame };
  }
  async selectTerminal(
    id: string,
    version: string,
    s: { startRow: number; endRow: number; revision: string },
  ) {
    const row = this.lease(id, version);
    const seq = ++row.sequence;
    this.publish(id, row, null);
    const { frame } = await this.terminal(id, version);
    const packet = terminalPacket(row.descriptor, row.workspace, frame, s.startRow, s.endRow, s.revision);
    if (version !== 'working')
      packet.sceneState = {
        ...packet.sceneState,
        frameId: version,
        workspaceSnapshotId: this.terminals.baseVersion(row.descriptor),
      };
    if (row.sequence !== seq || row.controller.signal.aborted) throw Error('选区已过期');
    this.publish(id, row, packet);
    return { packet };
  }
  async localImage(id: string, version: string, src: string) {
    const row = this.lease(id, version);
    const {descriptor:d} = row;
    const { posix } = await import('node:path');
    const value = decodeURIComponent(src);
    if (d.kind !== 'markdown' || /[\\:\x00-\x1f?#]|^\//.test(value) || !/\.(png|gif|jpe?g|webp|bmp|svg)$/i.test(value))
      throw Error('只允许快照内的相对图片');
    const entry = posix.join(posix.dirname(d.entry), value);
    if (entry.startsWith('../')) throw Error('图片路径越界');
    const source = await this.binding.snapshots.readSnapshotBuffer(d.workspaceRoot,version,entry,8*1024*1024);
    const doc = await documentJob({descriptor:{...d,entry,kind:'image'},source},row.controller.signal);
    if (!('dataUrl' in doc)) throw Error('图片不可用');
    return { dataUrl:doc.dataUrl };
  }
  async read(id: string, version: string) {
    const row = this.lease(id, version);
    if (row.descriptor.kind === 'terminal-cli') throw Error('产物类型不匹配');
    const document = await documentJob(
      { descriptor: row.descriptor, source: await this.bytes(row) },
      row.controller.signal,
    );
    row.controller.signal.throwIfAborted();
    return { document };
  }
  private advance(row: Lease) {
    row.draft = undefined;
    row.reading = undefined;
    return ++row.sequence;
  }
  officeDrag(id: string, version: string, action: 'start' | 'cancel', drag: string) {
    const row = this.lease(id, version);
    if (!row.descriptor.kind.startsWith('office-')) return false;
    if (action === 'cancel' && row.draft !== drag) return false;
    this.advance(row);
    if (action === 'start') row.draft = drag;
    return true;
  }
  // The confirmed packet survives Escape. A receipt issued before the drag
  // still expires, even if the same packet becomes eligible again.
  officeGuard(id: string, token?: string) {
    const row = this.rows.get(id);
    if (
      !row?.descriptor.kind.startsWith('office-') || row.mode !== 'operate' ||
      row.draft || row.reading !== undefined || row.confirmed?.token !== token
    ) return;
    const { sequence, confirmed } = row;
    return {
      gesture: confirmed?.gesture,
      valid: () => this.rows.get(id) === row && row.sequence === sequence && row.confirmed === confirmed,
    };
  }
  async convert(id: string, version: string) {
    const row = this.lease(id, version);
    const kind = row.descriptor.kind;
    if (kind !== 'office-word' && kind !== 'office-ppt') throw Error('不支持转换');
    // Invalidate a pending block pick as soon as the preview switch starts.
    const seq = this.advance(row);
    const bytes = await this.bytes(row);
    try {
      await documentJob(
        { descriptor: row.descriptor, source: bytes, checkConversion: true },
        row.controller.signal,
      );
    } catch (e) {
      const fallbackReason = '无法安全转换，已保留默认排版。' + (e instanceof Error ? e.message : '预检失败');
      console.warn('[office]',fallbackReason);
      return { engine: 'none', fallbackReason };
    }
    const result = await convertDocument(
      bytes,
      kind === 'office-word' ? 'docx' : 'pptx',
      this.cache,
      row.controller.signal,
    );
    row.controller.signal.throwIfAborted();
    if (!result.bytes) return result;
    if (seq !== row.sequence) return { engine: 'none' as const };
    row.converted = result.bytes;
    this.publish(id, row, null);
    return { engine: result.engine, pdf: Uint8Array.from(result.bytes) };
  }
  publish(id: string, row: Lease, packet: ArtifactEvidencePacket | null, note = '', intent?: 'highlight') {
    if (this.rows.get(id) !== row || row.controller.signal.aborted) return;
    if (!packet) row.confirmed = undefined;
    this.evidence.publish(id, packet);
    this.win.webContents.send('artifact-probe:state', {
      instanceId: id,
      mountId: row.mountId,
      ready: true,
      packet,
      note,
      mode: row.mode,
      converted: !!row.converted,
      ...(intent === 'highlight' && row.descriptor.kind === 'office-ppt' && !row.converted && { locateSlide: true }),
    });
  }
  async select(id: string, version: string, selection: unknown, drag?: string) {
    const row = this.lease(id, version);
    if (drag !== row.draft) throw Error('选区已变更');
    // Drag selections already reserved their sequence at pointerdown.
    const seq = drag ? row.sequence : this.advance(row);
    row.draft = undefined;
    const office = row.descriptor.kind.startsWith('office-');
    if (office) row.reading = seq;
    else this.publish(id, row, null);
    try {
      const packet = await this.buildPacket(row, selection);
      row.controller.signal.throwIfAborted();
      if (row.sequence !== seq) throw Error('选区已变更');
      if (office) {
        // A page rectangle and a lightweight block can share the same page number.
        if (!!packet.sceneState?.converted !== !!row.converted) throw Error('预览模式已变更，请重新选择');
        row.reading = undefined;
        row.confirmed = { token: packet.token, gesture: seq };
        row.mode = 'operate';
      }
      this.publish(id, row, packet);
      return { packet };
    } finally {
      if (row.reading === seq) row.reading = undefined;
    }
  }
  private async buildPacket(row: Lease, selection: unknown) {
    const source = await this.bytes(row);
    const packet = await documentJob(
      { descriptor: row.descriptor, source, workspace: row.workspace, selection, converted: row.converted },
      row.controller.signal,
    );
    // Only crop immutable image pixels, never the surrounding desktop or application UI.
    if (packet.selection.type === 'image-rect' && /\.(png|jpe?g)$/i.test(row.descriptor.entry)) {
      const { normRect: r, naturalWidth: w, naturalHeight: h } = packet.selection;
      const image = nativeImage.createFromBuffer(source);
      const size = image.getSize();
      if (!image.isEmpty() && size.width === w && size.height === h) {
        const x = Math.floor(r.x * w),
          y = Math.floor(r.y * h);
        const width = Math.min(w - x, Math.ceil(r.width * w)),
          height = Math.min(h - y, Math.ceil(r.height * h));
        const scale = Math.min(1, 800 / width, 600 / height);
        const thumb = image.crop({ x, y, width, height }).resize({
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale)),
        });
        const png = thumb.toPNG();
        packet.screenshot = {
          mime: 'image/png',
          dataUrl: 'data:image/png;base64,' + png.toString('base64'),
          sha256: createHash('sha256').update(png).digest('hex'),
          ...thumb.getSize(),
        };
      }
    }
    const pixels = (selection as {pixels?:string}).pixels;
    if (!packet.screenshot && pixels && /^data:image\/png;base64,/.test(pixels)) {
      const png = Buffer.from(pixels.slice(22),'base64');
      if (png.length < 33 || png.readUInt32BE(16)>800 || png.readUInt32BE(20)>600) throw Error('选区裁片尺寸异常');
      const image = nativeImage.createFromBuffer(png);
      if (image.isEmpty()) throw Error('选区裁片不可用，请重新框选');
      const bytes = image.toPNG();
      packet.screenshot = {mime:'image/png', dataUrl:'data:image/png;base64,'+bytes.toString('base64'),
        sha256:createHash('sha256').update(bytes).digest('hex'),...image.getSize()};
    }
    if (!packet.excerpts.length && !packet.screenshot) packet.label += ' · 仅发送定位信息';
    return packet;
  }
  async command(id: string, op: string, token?: string, value?: unknown) {
    const row = this.rows.get(id)!;
    if (op === 'validate' || op === 'highlight') {
      const packet = this.evidence.getActivePacket(id);
      if (!packet || packet.token !== token || row.draft || row.reading !== undefined) return false;
      if (packet.selection.type === 'terminal-range') {
        try {
          const frame = await this.terminals.frame(row.descriptor);
          if (
            frame.revision !== packet.sceneState?.revision ||
            this.rows.get(id) !== row ||
            this.evidence.getActivePacket(id)?.token !== token
          )
            throw Error();
        } catch {
          if (this.rows.get(id) === row && this.evidence.getActivePacket(id)?.token === token)
            this.publish(id, row, null, '终端画面已变化，请重新选择');
          return false;
        }
      }
      if (op === 'highlight') {
        const badge = value as { agent?: boolean; badgeName?: string } | undefined;
        this.publish(
          id,
          row,
          packet,
          badge?.agent && badge.badgeName ? '↖ ' + badge.badgeName : '已定位选区',
          op,
        );
      }
      return true;
    }
    if (op === 'recall') return false;
    if (op === 'clear' && value === 'light') {
      if (!row.converted) return false;
      row.converted = undefined;
    }
    this.advance(row);
    if (op === 'cancel') row.mode = 'operate';
    if (op === 'mode') row.mode = value === 'area' ? 'area' : 'operate';
    const preserve = row.descriptor.kind.startsWith('office-') && (op === 'mode' || op === 'cancel');
    this.publish(id, row, preserve ? this.evidence.getActivePacket(id) : null);
    return true;
  }
}
