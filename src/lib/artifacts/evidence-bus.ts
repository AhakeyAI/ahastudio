import type { ArtifactEvidencePacket } from '../../types';
import { stageWindowStore } from '../stage-window-store';
import { artifactStore } from './artifact-store';

const windows = () => stageWindowStore.getSnapshot().windows;
const byPacket = (id: string) =>
  windows().find((w) => w.instanceId && artifactStore.state(w.instanceId)?.packet?.packetId === id);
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
  async recallEvidence(packet: ArtifactEvidencePacket) {
    const win = windows().find((w) => w.instanceId && w.artifact?.artifactId === packet.artifact.artifactId);
    const s = packet.selection;
    if (!win?.instanceId) return false;
    if (win.artifact?.snapshotId !== packet.snapshotId)
      await artifactStore.switchVersion(win, packet.snapshotId);
    await stageWindowStore.setActiveWindow(win.id);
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
                    normRect: s.normRect,
                    converted: packet.sceneState?.converted === true,
                  };
      const res = await window.vibeMeet.artifacts.buildSelectionPacket({
        instanceId: win.instanceId,
        snapshotId: packet.snapshotId,
        selection,
      });
      return res.ok;
    }
    const res = await window.vibeMeet.artifactView.command({
      instanceId: win.instanceId,
      op: 'recall',
      scene: typeof packet.sceneState?.left==='number'&&typeof packet.sceneState?.top==='number'?{left:packet.sceneState.left,top:packet.sceneState.top}:undefined,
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
