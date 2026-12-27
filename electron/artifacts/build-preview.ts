import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { workspaceIgnore } from '../snapshots/ignore-rules.js';
import { sensitiveText } from './probe-guard.js';
import { requestPath } from './static-snapshot-server.js';

export const buildNotice = '当前构建预览（未纳入快照版本冻结）';
export const historyNotice =
  '构建目录不随历史快照回滚，无法直接回看历史构建态。请切回源码文件查看历史快照，或选择工作区最新。';
export const outputs = ['dist', 'build', 'out'];
function deny(): never {
  throw Error('构建文件不可用或授权已失效，请刷新预览');
}
function segments(path: string) {
  const parts = path.split('/');
  for (const part of parts) {
    const name = part.normalize('NFKC');
    if (
      !name ||
      /^[. ]|[. ]$|[\\/%:?#\x00-\x1f\x7f~]/.test(name) ||
      /^(?:node_modules|target|__pycache__|venv|con|aux|nul|prn|com\d|lpt\d)(?:\.|$)/i.test(name) ||
      /credential|id_(?:rsa|dsa|ed25519|ecdsa)|(?:^|[._-])(?:env|keys?|pem|p12|pfx|jks|kdbx|keystore|auth|cookies?|sessions?|passwd|config\.local)(?:[._-]|$)/i.test(
        name,
      ) ||
      sensitiveText(name)
    )
      deny();
  }
  return parts;
}
function identity(s: BigIntStats) {
  if (!s.ino) deny();
  return [s.dev, s.ino, s.birthtimeNs].join(':');
}
function stamp(s: BigIntStats) {
  if (!s.isFile() || s.nlink !== 1n || s.size > 32n * 1024n * 1024n) deny();
  return [identity(s), s.size, s.ctimeNs, s.mtimeNs].join(':');
}
async function inspect(path: string, dir: boolean) {
  const info = await lstat(path, { bigint: true });
  if ((dir ? !info.isDirectory() : !info.isFile()) || (await realpath(path)) !== path) deny();
  return dir ? identity(info) : stamp(info);
}

// Metadata only. Never open the page before the room has an active binding.
export async function inspectBuildIndex(workspace: string, output: string) {
  if (!outputs.includes(output)) deny();
  const dir = join(workspace, output);
  const rootId = await inspect(workspace, true);
  const dirId = await inspect(dir, true);
  await inspect(join(dir, 'index.html'), false);
  if (dirId !== (await inspect(dir, true)) || rootId !== (await inspect(workspace, true))) deny();
}

// The HTTP origin starts at the selected output, including root-relative asset URLs.
export async function buildReader(workspace: string, entry: string, authorized: () => boolean) {
  const parts = segments(entry);
  if (!outputs.includes(parts[0]) || parts.length < 2 || !/\.html?$/i.test(entry) || !authorized()) deny();
  const prefix = parts.slice(0, 1);
  const page = parts.slice(1).join('/');
  const dirs = new Map<string, string>();
  const served = new Map<string, string>();
  async function root() {
    if (!authorized()) deny();
    let path = workspace;
    for (const part of ['', ...prefix]) {
      if (part) path = join(path, part);
      const id = await inspect(path, true);
      if (dirs.has(path) && dirs.get(path) !== id) deny();
      dirs.set(path, id);
    }
    return path;
  }
  await root();
  const ignore = await workspaceIgnore(workspace);
  if (!(await ignore(prefix.join('/'), true))) deny();
  await root();

  async function file(path: string, bytes: boolean) {
    const names = segments(path);
    async function chain() {
      let target = await root();
      const ids = [];
      for (const name of names.slice(0, -1)) {
        target = join(target, name);
        ids.push(await inspect(target, true));
      }
      target = join(target, names.at(-1)!);
      const version = await inspect(target, false);
      return { target, version, proof: [...ids, version].join('/') };
    }
    const before = await chain();
    const handle = await open(
      before.target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const check = async () => {
        if (
          stamp(await handle.stat({ bigint: true })) !== before.version ||
          (await chain()).proof !== before.proof ||
          !authorized()
        )
          deny();
      };
      await check();
      if (!bytes) {
        if (served.get(path) !== before.proof) deny();
        return Buffer.alloc(0);
      }
      const info = await handle.stat({ bigint: true });
      if (stamp(info) !== before.version) deny();
      const data = Buffer.alloc(Number(info.size));
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) deny();
        offset += bytesRead;
      }
      await check();
      if (!served.has(path) && served.size >= 1024) deny();
      // A changed dependency can only be attested after an explicit stage refresh.
      if (!served.has(path)) served.set(path, before.proof);
      return data;
    } finally {
      await handle.close();
    }
  }
  return {
    page,
    read: (path: string) => file(path, true),
    async verify(url: string) {
      const path = requestPath(new URL(url).pathname);
      if (!/\.html?$/i.test(path) || !served.has(path)) deny();
      for (const resource of served.keys()) await file(resource, false);
      return [...prefix, path].join('/');
    },
  };
}
