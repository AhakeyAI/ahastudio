import type { ArtifactDescriptor } from '../artifacts/surface-types.js';

export function roomTarget(d: Pick<ArtifactDescriptor, 'kind' | 'entry' | 'artifactId'>) {
  return JSON.stringify([d.kind ?? '', d.artifactId, d.entry]);
}

// The visible dock can be destroyed before the old writer exits. Keep this gate per root.
export class RoomWriterGate {
  private pending = new Set<string>();
  private unknown = new Set<string>();
  blocked(root: string) {
    return this.pending.has(root) || this.unknown.has(root);
  }
  needsReview(root: string) {
    return this.unknown.has(root);
  }
  markUnknown(root: string) {
    this.unknown.add(root);
  }
  confirm(root: string) {
    if (this.pending.has(root)) throw Error('仍在等待旧进程退出和快照结算，请稍后核查');
    this.unknown.delete(root);
  }
  begin(root: string) {
    if (this.blocked(root)) throw Error('旧回合尚未结算或核查');
    this.pending.add(root);
    return (pending?: Promise<void>) => {
      if (!pending) this.pending.delete(root);
      else
        void pending.then(
          () => this.pending.delete(root),
          () => this.markUnknown(root),
        );
    };
  }
}
