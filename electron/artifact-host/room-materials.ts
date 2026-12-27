import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sensitiveText } from '../artifacts/probe-guard.js';

export type Upload = { name: string; bytes: Uint8Array };
export type Material = { name: string; ext: string; raw?: Buffer; text?: string };
const textTypes = new Set(
  'txt md markdown csv json yaml yml html css js jsx ts tsx vue py swift java go rs sql xml log'.split(' '),
);
export function readMaterials(items: Upload[] = []): Material[] {
  if (!Array.isArray(items) || items.length > 4) throw Error('每轮最多添加 4 个附件');
  let size = 0;
  return items.map(({ name, bytes }) => {
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 255 ||
      /[\\/\p{Cc}]/u.test(name) ||
      !(bytes instanceof Uint8Array) ||
      !bytes.length
    )
      throw Error('附件为空或文件名无效');
    if (bytes.length > 5 * 1024 * 1024) throw Error('单个附件不能超过 5 MB');
    const ext = name
      .split('.')
      .pop()!
      .toLowerCase()
      .replace(/^jpeg$/, 'jpg');
    const raw = Buffer.from(bytes);
    if (
      (ext === 'png' && raw.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) ||
      (ext === 'jpg' && raw[0] === 255 && raw[1] === 216 && raw[2] === 255) ||
      (ext === 'webp' && raw.toString('latin1', 0, 4) === 'RIFF' && raw.toString('latin1', 8, 12) === 'WEBP')
    )
      return { name, ext, raw };
    if (!textTypes.has(ext) || raw.includes(0)) throw Error('支持 PNG、JPEG、WebP 和 UTF-8 文本、代码文件');
    size += raw.length;
    if (size > 32768) throw Error('每轮文本附件合计不能超过 32 KB');
    let text: string;
    try {
      text = new TextDecoder('utf8', { fatal: true }).decode(raw);
    } catch {
      throw Error('请将文本保存为 UTF-8 后重新添加');
    }
    if (sensitiveText(text)) throw Error('文本附件可能包含敏感数据');
    return { name, ext, text };
  });
}
export async function temporaryMaterials(items: Material[]) {
  const dir = await mkdtemp(join(tmpdir(), 'aha-mat-'));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const images: { type: 'localImage'; path: string }[] = [];
  try {
    for (const item of items)
      if (item.raw) {
        const path = join(dir, String(images.length) + '.' + item.ext);
        await writeFile(path, item.raw, { mode: 0o600, flag: 'wx' });
        images.push({ type: 'localImage', path });
      }
    return { cleanup, images };
  } catch (e) {
    await cleanup();
    throw e;
  }
}
