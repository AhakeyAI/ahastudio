import { descendants, runs, readOffice } from './ooxml-reader.js';
export async function parseDocx(bytes: Buffer) {
  const read = await readOffice(bytes);
  const body = descendants(read('word/document.xml', 'document'), 'body')[0];
  if (!body) throw Error('缺少文档正文');
  const paragraphs: string[] = [];
  const tableRows: Record<number, string[]> = {};
  function walk(node: typeof body) {
    if (node.name === 'p') paragraphs.push(runs(node));
    else if (node.name === 'tr') {
      const cells = descendants(node, 'tc').map((cell) => descendants(cell, 'p').map(runs).join('\n'));
      tableRows[paragraphs.length] = cells;
      paragraphs.push(cells.join('\t'));
    } else node.children.forEach(walk);
  }
  walk(body);
  return { paragraphs, tableRows };
}
