import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Only the bundled bytes enter the preview origin. The renderer cannot specify a path.
export async function roomDemo(runtime: string, asset = new URL('./room/tickets.html', import.meta.url)) {
  const bytes = await readFile(asset);
  const base = join(await realpath(runtime), 'room-demos');
  await mkdir(base, { recursive: true, mode: 0o700 });
  if ((await realpath(base)) !== base) throw Error('演示目录不可用');
  const root = await mkdtemp(join(base, 'tickets-'));
  if ((await realpath(root)) !== root) throw Error('演示目录不可用');
  await writeFile(join(root, 'tickets.html'), bytes, { flag: 'wx', mode: 0o400 });
  return { root, bytes, snapshotId: createHash('sha256').update(bytes).digest('hex') };
}
