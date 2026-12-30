import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { ArtifactDescriptor } from '../artifacts/surface-types.js';
import type { WorkspaceSnapshotManager } from '../snapshots/snapshot-manager.js';

function stamp(stat: BigIntStats) {
  if (!stat.isFile()) throw Error('预览目标不是普通文件');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('.');
}

async function sample(path: string) {
  if ((await realpath(path)) !== path) throw Error('预览路径已变化');
  return stamp(await lstat(path, { bigint: true }));
}

// Each mount gets its own immutable descriptor, including companion refreshes.
// A metadata hit is meaningful only after comparing this mount's frozen bytes.
export class RoomFileMonitor {
  private samples = new WeakMap<ArtifactDescriptor, { value: string; matches: boolean }>();

  constructor(private readonly snapshots: Pick<WorkspaceSnapshotManager, 'readSnapshotBuffer'>) {}

  async check(file: ArtifactDescriptor) {
    const { workspaceRoot, entry, snapshotId } = file;
    if (isAbsolute(entry) || entry.split(/[\\/]/).some((part) => !part || part === '.' || part === '..'))
      throw Error('预览路径无效');
    const path = join(workspaceRoot, entry);
    const value = await sample(path);
    const prior = this.samples.get(file);
    if (prior?.value === value) return prior.matches ? 'unchanged' : 'changed';

    const mounted = await this.snapshots.readSnapshotBuffer(workspaceRoot, snapshotId, entry);
    if ((await sample(path)) !== value) return 'pending';
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let matches = false;
    try {
      const stat = await handle.stat({ bigint: true });
      if (stamp(stat) !== value) return 'pending';
      if (stat.size === BigInt(mounted.length)) {
        let offset = 0;
        for await (const chunk of handle.createReadStream()) {
          if (!mounted.subarray(offset, offset + chunk.length).equals(chunk)) break;
          offset += chunk.length;
        }
        matches = offset === mounted.length;
      }
    } finally {
      await handle.close();
    }
    // Ignore a replacement/in-place save during the comparison. A mismatch
    // must survive a second poll before it can trigger a remount.
    if ((await sample(path)) !== value) return 'pending';
    this.samples.set(file, { value, matches });
    return matches ? 'unchanged' : 'pending';
  }
}
