import type { ArtifactEvidencePacket } from '../../types';
import { stageWindowStore } from '../stage-window-store';
import { artifactStore } from './artifact-store';

const windows = () => stageWindowStore.getSnapshot().windows;
const byPacket = (id: string) =>
  windows().find((w) => w.instanceId && artifactStore.state(w.instanceId)?.packet?.packetId === id);
// Let the original renderer finish mounting after a version change before locating a page.
// A failed conversion must never project a PDF rectangle onto a slide or a Word block.
async function restoreMode(instance: string, converted: boolean) {
  const deadline = Date.now() + 65000;
  let requested = false;
  while (Date.now() < deadline) {
    const stage = document.querySelector<HTMLElement>('[data-instance="' + CSS.escape(instance) + '"]');
    if (!stage?.getClientRects().length) return false;
    const control = stage.querySelector<HTMLButtonElement>('[data-convert]');
    if (control && !control.disabled) {
      if (control.dataset.convert === String(converted)) return true;
      if (requested) break;
      requested = true;
      control.click();
    } else if (!control && deadline - Date.now() < 60000) break;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw Error(
    converted ? '引用来自本机转 PDF 精看。请检查转换程序，切到精看后重试。' : '请返回默认排版后重试定位。',
  );
}
export const artifactEvidenceBus = {
  getActiveEvidence(windowId: string) {
    const id = windows().find((w) => w.id === windowId)?.instanceId;
    return id ? (artifactStore.state(id)?.packet ?? null) : null;
  },
  subscribeSelection: artifactStore.subscribe,
  async validateEvidence(packetId: string, token: string) {
    const instanceId = byPacket(packetId)?.instanceId;
    if (!instanceId) return false;
    const res = await window.vibeMeet.artifactView.command({ instanceId, op: 'validate', token });
    return res.ok && res.result && !!byPacket(packetId);
  },
  async highlightEvidence(packetId: string, opts: { targetId?: string; agentName?: string } = {}) {
    const instanceId = byPacket(packetId)?.instanceId;
    if (!instanceId) return false;
    const token = artifactStore.state(instanceId)?.packet?.token;
    const res = await window.vibeMeet.artifactView.command({
      instanceId,
      op: 'highlight',
      token,
      value: { targetId: opts.targetId, agent: !!opts.agentName, badgeName: opts.agentName },
    });
    return res.ok && res.result;
  },
  async recallEvidence(packet: ArtifactEvidencePacket, instance?: string) {
    const win = windows().find(
      (w) =>
        w.instanceId &&
        (!instance || w.instanceId === instance) &&
        w.artifact?.artifactId === packet.artifact.artifactId,
    );
    const s = packet.selection;
    if (!win?.instanceId) return false;
    if (win.artifact?.snapshotId !== packet.snapshotId) await artifactStore.switchVersion(win, packet.snapshotId);
    if (!instance) await stageWindowStore.setActiveWindow(win.id);
    if (
      s.type === 'doc-page-rect' &&
      /\.(docx|pptx)$/i.test(packet.artifact.entry) &&
      !(await restoreMode(win.instanceId, packet.sceneState?.converted === true))
    )
      return false;
    const word =
      s.type === 'doc-page-rect' && packet.artifact.kind === 'office-word' && !packet.sceneState?.converted;
    if (word && (!s.wordSource || s.blockIndex !== s.page - 1))
      throw Error('旧 Word 引用无法核对源段，请重新圈选');
    if (s.type !== 'dom-area') {
      const selection =
        s.type === 'terminal-range'
          ? { type: s.type, startRow: s.startRow, endRow: s.endRow, revision: packet.sceneState?.revision }
          : s.type === 'code-range'
            ? { type: s.type, startLine: s.startLine, endLine: s.endLine }
            : s.type === 'sheet-cells'
              ? { type: s.type, sheet: s.sheet, rangeA1: s.rangeA1 }
              : s.type === 'image-rect'
                ? { type: s.type, normRect: s.normRect }
                : {
                    type: s.type,
                    page: s.page,
                    cell: s.tablePath?.cell,
                    wordSource: s.wordSource,
                    wordFragment: s.wordFragment,
                    wordText: word ? (packet.excerpts[0]?.content ?? '') : undefined,
                    pixels: packet.screenshot?.dataUrl,
                    pdfText: packet.excerpts[0]?.content,
                    normRect: s.normRect,
                    converted: packet.sceneState?.converted === true,
                  };
      const res = await window.vibeMeet.artifacts.buildSelectionPacket({
        instanceId: win.instanceId,
        snapshotId: packet.snapshotId,
        selection,
      });
      if (word && !res.ok) throw Error('Word 原文无法核对，请重新圈选');
      return res.ok;
    }
    const res = await window.vibeMeet.artifactView.command({
      instanceId: win.instanceId,
      op: 'recall',
      scene:
        typeof packet.sceneState?.left === 'number' && typeof packet.sceneState?.top === 'number'
          ? { left: packet.sceneState.left, top: packet.sceneState.top }
          : undefined,
      value: {
        kind: s.kind,
        label: packet.label,
        anchor: s.anchor,
        offset: s.offset,
        tracking: s.tracking,
        items: s.items.map(({ id, key, role }) => ({ id, key, role })),
      },
    });
    return res.ok && res.result;
  },
};
