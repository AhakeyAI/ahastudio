import { descendants, runs, readOffice, relationships } from './ooxml-reader.js';
export function columnName(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > 16384) throw Error('列号无效');
  return (n > 26 ? columnName(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));
}
export function cellPoint(key: string) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(key);
  if (!match) throw Error('单元格无效');
  const col = [...match[1]].reduce((n, c) => 26 * n + c.charCodeAt(0) - 64, 0);
  const row = Number(match[2]);
  if (col > 16384 || row > 1048576) throw Error('单元格越界');
  return { row, col };
}
export async function parseXlsx(bytes: Buffer) {
  const read = await readOffice(bytes);
  const rels = relationships(read, 'xl/_rels/workbook.xml.rels');
  let strings: string[] | undefined;
  let size = 0;
  const seen = new Set<string>();
  const sheets = descendants(read('xl/workbook.xml', 'workbook'), 'sheet').map(({ attrs }) => {
    const key = rels.get(attrs['r:id'])?.replace(/^\/xl\//, '');
    if (!key || !/^worksheets\/[^/]+\.xml$/.test(key) || seen.has(key) || !attrs.name)
      throw Error('工作表引用无效');
    seen.add(key);
    const cells: Record<string, string> = Object.create(null);
    let rows = 0,
      cols = 0;
    for (const cell of descendants(read('xl/' + key, 'worksheet'), 'c')) {
      const { r, t } = cell.attrs;
      const { row, col } = cellPoint(r);
      rows = Math.max(rows, row);
      cols = Math.max(cols, col);
      // Formula results come only from cached values. Never evaluate expressions.
      let value = cell.children.find((c) => c.name === 'v')?.text ?? '';
      if (t === 's') {
        strings ??= descendants(read('xl/sharedStrings.xml', 'sst'), 'si').map(runs);
        if (!/^\d+$/.test(value) || strings[Number(value)] === undefined) throw Error('字符串引用无效');
        value = strings[Number(value)];
      } else if (t === 'inlineStr') value = runs(cell);
      size += value.length;
      if (size > 8 * 1024 * 1024) throw Error('工作表文本超限');
      cells[r] = value;
    }
    return { name: attrs.name, cells, rows, cols };
  });
  return { sheets };
}
