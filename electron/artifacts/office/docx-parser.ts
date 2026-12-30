import { createHash } from 'node:crypto';
import { descendants, runs, readOffice } from './ooxml-reader.js';

// The source tree, never the layout, defines OfficeEdit's zero-based block and cell addresses.
// A row is atomic: paragraphs in its cells are not subsequent body paragraphs.
export function wordBlocks<T>(body: T, name: (n: T) => string, children: (n: T) => T[]) {
  const blocks: { node: T; cells?: T[]; path?: { table: number; row: number } }[] = [];
  let table = -1,
    row = -1;
  function walk(node: T) {
    switch (name(node)) {
      case 'p':
        blocks.push({ node });
        return;
      case 'tbl':
        table++;
        row = -1;
        break;
      case 'tr':
        blocks.push({ node, cells: children(node).filter((c) => name(c) === 'tc'), path: { table, row: ++row } });
        return;
    }
    children(node).forEach(walk);
  }
  walk(body);
  return blocks;
}

export async function parseDocx(bytes: Buffer) {
  const read = await readOffice(bytes);
  const bodies = descendants(read('word/document.xml', 'document'), 'body');
  if (bodies.length !== 1) throw Error('无法确认唯一文档正文');
  const paragraphs: string[] = [];
  const tableRows: Record<number, string[]> = {};
  const paths: Record<number, { table: number; row: number }> = {};
  for (const { node, cells, path } of wordBlocks(
    bodies[0],
    (n) => n.name,
    (n) => n.children,
  )) {
    if (cells && path) {
      const texts = cells.map((cell) => descendants(cell, 'p').map(runs).join('\n'));
      paths[paragraphs.length] = path;
      tableRows[paragraphs.length] = texts;
      paragraphs.push(texts.join('\t'));
    } else paragraphs.push(runs(node));
  }
  const wordHash = createHash('sha256').update(bytes).digest('hex');
  return { paragraphs, tableRows, paths, wordHash, word: Uint8Array.from(bytes) };
}
