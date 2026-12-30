import { createHash, randomUUID } from 'node:crypto';
import type { ArtifactDescriptor, ArtifactSurfaceAdapter, ArtifactSurfaceKind } from '../surface-types.js';
import type { ArtifactWorkspaceBinding } from '../workspace-binding.js';

const extensions: Record<string, ArtifactSurfaceKind> = {
  md: 'markdown',
  markdown: 'markdown',
  pdf: 'office-pdf',
  docx: 'office-word',
  pptx: 'office-ppt',
  xlsx: 'office-excel', csv: 'office-excel',
};
export function documentKind(entry: string): ArtifactSurfaceKind | undefined {
  const ext = entry.split('.').at(-1)?.toLowerCase() ?? '';
  if (/^(mp4|webm|mov|mp3|wav|m4a|ogg|flac)$/.test(ext)) return 'media';
  if (Object.hasOwn(extensions, ext)) return extensions[ext];
  if (/^(png|jpe?g|gif|webp|svg|bmp)$/.test(ext)) return 'image';
  if (
    /^(txt|log|ini|env|[cm]?[jt]sx?|json|css|less|scss|py|rs|go|java|sh|sql|xml|yaml|yml|toml|diff|patch|cpp|h|c|swift|vue|rb|php)$/.test(
      ext,
    )
  )
    return 'code-diff';
}
export function documentDescriptor(
  workspaceRoot: string,
  kind: ArtifactSurfaceKind,
  entry: string,
): ArtifactDescriptor {
  if (
    (documentKind(entry) ?? 'unknown') !== kind ||
    /[\\\x00-\x1f]/.test(entry) ||
    entry.split('/').some((p) => !p || p === '.' || p === '..')
  )
    throw Error('文件路径或类型不支持');
  return {
    artifactId: createHash('sha256')
      .update(JSON.stringify([workspaceRoot, kind, entry]))
      .digest('hex'),
    workspaceRoot,
    entry,
    kind,
    title: entry.split('/').at(-1)!,
    snapshotId: 'working',
    renderHost: 'renderer-dom',
    capabilities: { selectable: !['unknown','media'].includes(kind), highlightable: !['unknown','media'].includes(kind), snapshotSwitchable: true, sceneRestorable: true },
  };
}
export class CodeMediaAdapter implements ArtifactSurfaceAdapter {
  readonly id: string = 'code-media';
  readonly supportedKinds: readonly ArtifactSurfaceKind[] = ['code-diff', 'markdown', 'image', 'unknown', 'media'];
  constructor(private binding: ArtifactWorkspaceBinding) {}
  async detect({ workspaceRoot, files }: Parameters<ArtifactSurfaceAdapter['detect']>[0]) {
    return files.flatMap((entry) => {
      const kind = documentKind(entry);
      if (!kind || !this.supportedKinds.includes(kind)) return [];
      try {
        return [documentDescriptor(workspaceRoot, kind, entry)];
      } catch {
        return [];
      }
    });
  }
  async prepare(desc: ArtifactDescriptor, opts: { snapshotId: string; signal?: AbortSignal }) {
    const instanceId = randomUUID();
    try {
      const snapshotId =
        opts.snapshotId === 'working'
          ? await this.binding.snapshots.freezePreview(
              desc.workspaceRoot,
              desc.entry,
              opts.signal,
              instanceId,
            )
          : opts.snapshotId;
      this.binding.snapshots.retainPreview(desc.workspaceRoot, snapshotId, instanceId);
      opts.signal?.throwIfAborted();
      await this.binding.snapshots.readSnapshotBuffer(desc.workspaceRoot, snapshotId, desc.entry);
      return { descriptor: { ...desc, snapshotId }, instanceId, url: '' };
    } catch (e) {
      this.binding.snapshots.releasePreview(instanceId);
      throw e;
    }
  }
  async dispose(id: string) {
    this.binding.snapshots.releasePreview(id);
  }
}
