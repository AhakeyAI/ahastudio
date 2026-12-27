import { createHash, randomUUID } from 'node:crypto';
import type { ArtifactDescriptor, ArtifactSurfaceAdapter, PreparedArtifact } from '../surface-types.js';
import type { ArtifactWorkspaceBinding } from '../workspace-binding.js';
import { buildReader, buildNotice, historyNotice, outputs } from '../build-preview.js';
import { serveStatic, serveSnapshot } from '../static-snapshot-server.js';

export function localUrl(input: string) {
  try {
    if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(input)) return null;
    const url = new URL(input);
    if (
      url.protocol === 'http:' &&
      !url.username &&
      !url.password &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    )
      return url;
  } catch {
    /* reject invalid URLs */
  }
  return null;
}

export function webDescriptor(
  workspaceRoot: string,
  kind: 'web-static' | 'web-local-server',
  entry: string,
): ArtifactDescriptor {
  const frozen = kind === 'web-static';
  if (frozen) {
    if (
      !/\.html?$/i.test(entry) ||
      /[\\\x00-\x1f]/.test(entry) ||
      entry.split('/').some((p) => !p || p === '.' || p === '..')
    )
      throw new Error('请选择工作区内的 HTML 文件');
  } else {
    const url = localUrl(entry);
    if (!url)
      throw new Error('仅支持不含凭据的本机 HTTP 服务');
    decodeURIComponent(url.href); // Reject malformed URL encoding without interpreting route text.
    entry = url.href;
    if (entry.length > 2048) throw new Error('本地服务地址过长');
  }
  return {
    artifactId: createHash('sha256')
      .update(JSON.stringify([workspaceRoot, kind, entry]))
      .digest('hex'),
    workspaceRoot,
    kind,
    entry,
    title: (frozen ? entry.split('/').at(-1)! : new URL(entry).host).slice(0, 256),
    renderHost: 'web-contents-view',
    snapshotId: 'working',
    capabilities: {
      selectable: true,
      highlightable: true,
      snapshotSwitchable: frozen,
      sceneRestorable: true,
    },
  };
}

export class WebSurfaceAdapter implements ArtifactSurfaceAdapter {
  readonly id = 'web';
  readonly supportedKinds = ['web-static', 'web-local-server'] as const;
  private servers = new Map<string, () => void>();
  constructor(private binding: ArtifactWorkspaceBinding) {}
  async detect({ workspaceRoot, files, localUrls = [] }: Parameters<ArtifactSurfaceAdapter['detect']>[0]) {
    return [
      ...files.filter((p) => /\.html?$/i.test(p)).map((p) => webDescriptor(workspaceRoot, 'web-static', p)),
      ...localUrls.map((url) => webDescriptor(workspaceRoot, 'web-local-server', url)),
    ];
  }
  async prepare(
    desc: ArtifactDescriptor,
    opts: { snapshotId: string; signal?: AbortSignal; demo?:Buffer;authorized?: () => boolean },
  ): Promise<PreparedArtifact> {
    const instanceId = randomUUID();
    opts.signal?.throwIfAborted();
    if(opts.demo){
      const data=opts.demo;
      const server=await serveStatic(desc.entry,async name=>{
        if(name!==desc.entry)throw Error('只读演示房');
        return data;
      });
      this.servers.set(instanceId,server.close);
      return {instanceId,descriptor:{...desc,title:'只读演示房 · 潮汐音乐节',snapshotId:opts.snapshotId,frozen:true,capabilities:{...desc.capabilities,snapshotSwitchable:false}},url:server.url,accessKey:server.accessKey};
    }
    if (desc.kind === 'web-local-server') {
      if (opts.snapshotId !== 'working' || !localUrl(desc.entry)) throw new Error('本地服务仅支持实时预览');
      return { instanceId, descriptor: {...desc,sourceMode:'local-server',frozen:false}, url: desc.entry };
    }
    const working = opts.snapshotId === 'working';
    const build = outputs.includes(desc.entry.split('/')[0]);
    const authorized = () => !opts.signal?.aborted && (opts.authorized?.() ?? false);
    try {
      const snapshotId =
        opts.snapshotId === 'working'
          ? await this.binding.snapshots
              .freezePreview(desc.workspaceRoot, desc.entry, opts.signal, instanceId)
              .catch((error) => {
                if (build && error instanceof Error && error.message === 'snapshot_file_missing') return null;
                throw error;
              })
          : opts.snapshotId;
      if (snapshotId === null) {
        const root = desc.workspaceRoot;
        if (!authorized() || (await this.binding.inspect(root)).rootPath !== root)
          throw Error('工作区未授权');
        const reader = await buildReader(root, desc.entry, authorized);
        const server = await serveStatic(reader.page, reader.read);
        this.servers.set(instanceId, server.close);
        return {
          instanceId,
          descriptor: {
            ...desc,
            snapshotId: 'working',
            buildPreview: buildNotice,
            sourceMode: 'workspace-build-readonly',
            frozen: false,
          },
          url: server.url,
          accessKey: server.accessKey,
          verifyPage: async (url: string) => {
            if (localUrl(url)?.origin !== new URL(server.url).origin) throw Error('网页来源已变化');
            return reader.verify(url);
          },
        };
      }
      this.binding.snapshots.retainPreview(desc.workspaceRoot, snapshotId, instanceId);
      opts.signal?.throwIfAborted();
      const server = await serveSnapshot(this.binding.snapshots, desc.workspaceRoot, snapshotId, desc.entry);
      this.servers.set(instanceId, server.close);
      return {
        instanceId,
        descriptor: { ...desc, snapshotId, sourceMode: 'snapshot', frozen: true },
        url: server.url,
        accessKey: server.accessKey,
      };
    } catch (e) {
      this.binding.snapshots.releasePreview(instanceId);
      if (!working && build) throw Error(historyNotice);
      throw e;
    }
  }
  async dispose(id: string) {
    this.servers.get(id)?.();
    this.servers.delete(id);
    this.binding.snapshots.releasePreview(id);
  }
}
