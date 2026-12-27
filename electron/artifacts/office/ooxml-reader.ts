import { fromBufferPromise } from 'yauzl';
import { crc32 } from 'node:zlib';
import { SaxesParser } from 'saxes';

const maxTotal = 64 * 1024 * 1024;
export type Part = { name: string; attrs: Record<string, string>; text: string; children: Part[] };
export function descendants(node: Part, name: string): Part[] {
  const result: Part[] = [];
  function visit(part: Part) {
    if (part.name === name) result.push(part);
    else part.children.forEach(visit);
  }
  visit(node);
  return result;
}
export function runs(node: Part) {
  return descendants(node, 't')
    .map((t) => t.text)
    .join('');
}

// Never materialize archive paths on disk. Verify even unused entries before returning.
export async function readOffice(bytes: Buffer, forConversion = false) {
  if (bytes.length > 32 * 1024 * 1024) throw Error('文档过大');
  const zip = await fromBufferPromise(bytes, { strictFileNames: true, lazyEntries: true });
  const parts = new Map<string, Part>();
  const seen = new Set<string>();
  let total = 0,
    nodes = 0;
  try {
    if (zip.entryCount > 2000) throw Error('文档条目过多');
    for await (const entry of zip.eachEntry()) {
      const key = entry.fileName;
      if (
        seen.size >= 2000 ||
        seen.has(key) ||
        /[\\:\x00]|(?:^|\/)\.{1,2}(?:\/|$)/.test(key) ||
        entry.isEncrypted() ||
        ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000
      )
        throw Error('非法文档条目');
      if (forConversion && /(?:vbaProject|embeddings\/|activeX\/|externalLinks\/)/i.test(key))
        throw Error('外部对象不可转换');
      seen.add(key);
      if (entry.uncompressedSize > maxTotal - total) throw Error('文档解压超限');
      const stream = await zip.openReadStreamPromise(entry);
      const xml = /\.(xml|rels)$/i.test(key);
      let checksum = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        total += chunk.length;
        if (total > maxTotal) throw Error('文档解压超限');
        checksum = crc32(chunk, checksum);
        if (xml) chunks.push(chunk);
      }
      if (checksum !== entry.crc32) throw Error('文档校验失败');
      if (!xml) continue;
      const parser = new SaxesParser();
      const stack: Part[] = [];
      parser.on('doctype', () => {
        throw Error('禁止文档实体');
      });
      parser.on('opentag', (tag) => {
        if (++nodes > 400000 || stack.length >= 96) throw Error('文档结构过于复杂');
        if (
          forConversion &&
          (tag.attributes.TargetMode?.toLowerCase() === 'external' ||
            /^(?:[a-z]+:|\/\/)/i.test(tag.attributes.Target ?? '') ||
            /(?:^|:)(?:instrText|fldSimple|altChunk)$/.test(tag.name))
        )
          throw Error('外部引用不可转换');
        const part: Part = {
          name: tag.name.split(':').pop()!,
          attrs: tag.attributes,
          text: '',
          children: [],
        };
        if (stack.length) stack.at(-1)!.children.push(part);
        else parts.set(key, part);
        stack.push(part);
      });
      const append = (value: string) => {
        if (stack.length) stack.at(-1)!.text += value;
      };
      parser.on('text', append);
      parser.on('cdata', append);
      parser.on('closetag', () => {
        stack.pop();
      });
      parser.write(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks))).close();
    }
    return (key: string, root: string) => {
      const part = parts.get(key);
      if (!part || part.name !== root) throw Error('文档结构不完整');
      return part;
    };
  } finally {
    zip.close();
  }
}

export function relationships(read: Awaited<ReturnType<typeof readOffice>>, path: string) {
  const rels = new Map<string, string>();
  for (const { attrs } of descendants(read(path, 'Relationships'), 'Relationship')) {
    if (attrs.TargetMode !== 'External') rels.set(attrs.Id, attrs.Target);
  }
  return rels;
}
