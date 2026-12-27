import { createHash } from 'node:crypto';
import type { ArtifactDescriptor } from '../artifacts/surface-types.js';

export function centeredRoom(root: string): ArtifactDescriptor {
  return {
    kind: 'room-centered',
    entry: 'room',
    title: '讨论室',
    workspaceRoot: root,
    artifactId: createHash('sha256')
      .update(JSON.stringify([root, 'room']))
      .digest('hex'),
    snapshotId: 'working',
    renderHost: 'renderer-dom',
    capabilities: {
      selectable: false,
      highlightable: false,
      snapshotSwitchable: false,
      sceneRestorable: false,
    },
  };
}
export function firstSurface(files: ArtifactDescriptor[]) {
  const visible = files.filter(
    (d) => !['native-window', 'mobile-simulator', 'terminal-cli', 'code-diff'].includes(d.kind),
  );
  return (
    visible.find((d) => /^index\.html?$/i.test(d.entry)) ??
    visible.find((d) => d.kind === 'web-static') ??
    visible[0]
  );
}
