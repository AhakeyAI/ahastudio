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
  descriptor: ArtifactDescriptor;
  workspace: ArtifactEvidencePacket['workspace'];
  controller: AbortController;
  converted?: Buffer;
  sequence: number;
  mode: 'area' | 'operate';
};
export class DocumentHost {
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
    this.rows.set(id, {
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
  async convert(id: string, version: string) {
    const row = this.lease(id, version);
    const kind = row.descriptor.kind;
    if (kind !== 'office-word' && kind !== 'office-ppt') throw Error('不支持转换');
    const bytes = await this.bytes(row);
    try {
      await documentJob(
        { descriptor: row.descriptor, source: bytes, checkConversion: true },
        row.controller.signal,
      );
    } catch {
      return { engine: 'none', fallbackReason: '无法安全转换此文档，已保留轻量预览' };
    }
    const result = await convertDocument(
      bytes,
      kind === 'office-word' ? 'docx' : 'pptx',
      this.cache,
      row.controller.signal,
    );
    row.controller.signal.throwIfAborted();
    if (!('bytes' in result)) return result;
    row.converted = result.bytes;
    return { engine: result.engine, pdf: Uint8Array.from(result.bytes) };
  }
  publish(id: string, row: Lease, packet: ArtifactEvidencePacket | null, note = '') {
    this.evidence.publish(id, packet);
    this.win.webContents.send('artifact-probe:state', {
      instanceId: id,
      ready: true,
      packet,
      note,
      mode: row.mode,
    });
  }
  async select(id: string, version: string, selection: unknown) {
    const row = this.lease(id, version);
    const seq = ++row.sequence;
    this.publish(id, row, null);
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
    row.controller.signal.throwIfAborted();
    if (!packet.excerpts.length) packet.label += ' · 仅发送定位信息';
    if (row.sequence !== seq) throw Error('选区已变更');
    this.publish(id, row, packet);
    return { packet };
  }
  async command(id: string, op: string, token?: string, value?: unknown) {
    const row = this.rows.get(id)!;
    if (op === 'validate' || op === 'highlight') {
      const packet = this.evidence.getActivePacket(id);
      if (!packet || packet.token !== token) return false;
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
        );
      }
      return true;
    }
    if (op === 'recall') return false;
    row.sequence++;
    if (op === 'cancel') row.mode = 'operate';
    if (op === 'mode') row.mode = value === 'area' ? 'area' : 'operate';
    this.publish(id, row, null);
    return true;
  }
}
