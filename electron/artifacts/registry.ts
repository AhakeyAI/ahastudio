import type { ArtifactSurfaceAdapter, ArtifactSurfaceKind } from './surface-types.js';

export class ArtifactSurfaceRegistry {
  private adapters = new Map<ArtifactSurfaceKind, ArtifactSurfaceAdapter>();
  register(adapter: ArtifactSurfaceAdapter) {
    for (const kind of adapter.supportedKinds) {
      if (this.adapters.has(kind)) throw new Error('重复的产物类型');
      this.adapters.set(kind, adapter);
    }
  }
  forKind(kind: ArtifactSurfaceKind) {
    const adapter = this.adapters.get(kind);
    if (!adapter) throw new Error('暂不支持此产物类型');
    return adapter;
  }
  async detect(ctx: Parameters<ArtifactSurfaceAdapter['detect']>[0]) {
    return (await Promise.all([...new Set(this.adapters.values())].map((a) => a.detect(ctx)))).flat();
  }
}
