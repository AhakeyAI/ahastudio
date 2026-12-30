import { inspectWorkspaceDirectory } from '../git/workspace-inspect.js';
import type { WorkspaceSnapshotManager } from '../snapshots/snapshot-manager.js';
import { realpath } from 'node:fs/promises';

// A passive refresh can lose its right to replace the current preview while loading.
export class RefreshDeferred extends Error {}
type Switcher = (instanceId: string, snapshotId: string, canMount?: () => boolean, beforeMount?: () => Promise<void>) => Promise<unknown>;

export class ArtifactWorkspaceBinding {
  constructor(
    readonly snapshots: WorkspaceSnapshotManager,
    private userData: string,
  ) {}
  async inspect(cwd: string) {
    const result = await inspectWorkspaceDirectory(cwd, { checkSelectable: true, userData: this.userData });
    if (!result.ok) throw new Error(result.error);
    return {
      rootPath: await realpath(result.cwd), kind: result.kind, gitState: result.gitState,
      repoRoot: result.rootPath, branch: result.branch,
    };
  }
  private scenes = new Map<string, Record<string, unknown>>();
  private switcher?: Switcher;
  bindSwitcher(fn: Switcher) {
    this.switcher = fn;
  }
  switchVersion(instanceId: string, snapshotId: string, canMount?: () => boolean, beforeMount?: () => Promise<void>) {
    if (!this.switcher) throw Error('舞台已关闭');
    return this.switcher(instanceId, snapshotId, canMount, beforeMount);
  }
  saveScene(artifactId: string, snapshotId: string, scene: Record<string, unknown>) {
    if (this.scenes.size >= 256) this.scenes.delete(this.scenes.keys().next().value!);
    this.scenes.set(artifactId + snapshotId, structuredClone(scene));
  }
  scene(artifactId: string, snapshotId: string) {
    return this.scenes.get(artifactId + snapshotId);
  }
  async listVersions(cwd: string) {
    const list = await this.snapshots.list(cwd);
    const memory = this.snapshots
      .previewVersions(cwd)
      .filter((id) => !list.snapshots.some((s) => s.snapshotId === id));
    return {
      ...list,
      snapshots: [
        ...list.snapshots,
        ...memory.map((snapshotId) => ({ snapshotId, label: '临时预览', pinned: 0 })),
      ],
    };
  }
  captureCheckpoint(cwd: string, label = '网页预览') {
    return this.snapshots.capture(cwd, { label });
  }
}
