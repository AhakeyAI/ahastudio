import SSF from 'ssf';
import { parse } from 'csv-parse/sync';
import { type Part, descendants, runs, readOffice, relationships } from './ooxml-reader.js';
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
function blank(name: string) {
  return {
    name,
    cells: {} as Record<string, string>,
    formulas: {} as Record<string, string>,
    styles: {} as Record<string, number>,
    widths: {} as Record<number, number>,
    heights: {} as Record<number, number>,
    merges: [] as string[],
    freeze: { x: 0, y: 0 },
    rows: 0,
    cols: 0,
    file: '',
  };
}

export function parseCsv(bytes: Buffer) {
  if (bytes.length > 8 * 1024 * 1024) throw Error('CSV 文件过大');
  const encoding =
    bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf8';
  let text;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
  if (text.includes('\0')) throw Error('无效 CSV');
  const first = text.split(/\r?\n/, 1)[0].replace(/"(?:[^"]|"")*"/g, '');
  const delimiter = [',', '\t', ';', '|'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const sheet = blank('CSV');
  let count = 0;
  parse(text, {
    delimiter,
    relax_column_count: true,
    max_record_size: 1024 * 1024,
    on_record(row: string[]) {
      if ((count += row.length) > 200000 || row.length > 16384) throw Error('CSV 超出预览上限');
      sheet.rows++;
      sheet.cols = Math.max(sheet.cols, row.length);
      row.forEach((v, i) => {
        sheet.cells[columnName(i + 1) + sheet.rows] = v;
      });
      return null;
    },
  });
  return { sheets: [sheet], formats: [] };
}

function styleTable(root?: Part) {
  const list = (name: string) => root?.children.find((c) => c.name === name)?.children ?? [];
  const child = (p: Part | undefined, key: string) => p?.children.find((c) => c.name === key);
  const rgb = (c?: Part) => {
    const value = c?.attrs.rgb?.slice(-6);
    return value && /^[a-f0-9]{6}$/i.test(value) ? '#' + value : undefined;
  };
  const custom = new Map(list('numFmts').map((f) => [f.attrs.numFmtId, f.attrs.formatCode]));
  return list('cellXfs').map((xf) => {
    const font = list('fonts')[+xf.attrs.fontId],
      fill = list('fills')[+xf.attrs.fillId],
      border = list('borders')[+xf.attrs.borderId];
    return {
      format: custom.get(xf.attrs.numFmtId) ?? (Number(xf.attrs.numFmtId) || 0),
      color: rgb(child(font, 'color')),
      background: rgb(child(child(fill, 'patternFill'), 'fgColor')),
      bold: !!child(font, 'b'),
      italic: !!child(font, 'i'),
      size: Number(child(font, 'sz')?.attrs.val) || 11,
      family: child(font, 'name')?.attrs.val,
      align: child(xf, 'alignment')?.attrs.horizontal,
      borders: ['top', 'bottom', 'left', 'right'].map((side) => {
        const edge = child(border, side);
        return edge?.attrs.style
          ? { color: rgb(child(edge, 'color')) ?? '#222222', style: edge.attrs.style }
          : undefined;
      }),
    };
  });
}

type Point = ReturnType<typeof cellPoint>;
type Shared = { origin: Point; start: Point; end: Point; expression: string };
const unresolved = '共享公式无法解析';

// Translate only A1 references, never string literals, worksheet names,
// function names, or structured references. No expression is evaluated.
function sharedExpression(group: Shared | undefined, cell: Point) {
  if (!group) return unresolved;
  const { start, end, origin, expression } = group;
  if ([cell, origin].some((p) => p.row < start.row || p.col < start.col || p.row > end.row || p.col > end.col))
    return unresolved;
  const dy = cell.row - origin.row,
    dx = cell.col - origin.col;
  if (!dx && !dy) return '=' + expression;
  if (expression.length > 8192) return unresolved;
  let valid = true;
  const tokens =
    /"(?:[^"]|"")*"|'(?:[^']|'')*'|["'\[\]]|(?<![\p{L}\p{N}_.])(?:\$?[a-z]{1,3}:\$?[a-z]{1,3}|\$?\d+:\$?\d+)(?![\p{L}\p{N}_.])|(?<![\p{L}\p{N}_.])(\$?)([a-z]{1,3})(\$?)([1-9]\d*)(?![\p{L}\p{N}_.!]|\s*\()/giu;
  const translated = expression.replace(tokens, (token, fixedCol, letters, fixedRow, digits) => {
    if (!letters) {
      if (token.length < 2 || !/^["']/.test(token)) valid = false;
      return token;
    }
    try {
      const p = cellPoint(letters.toUpperCase() + digits);
      const col = columnName(p.col + (fixedCol ? 0 : dx));
      const row = p.row + (fixedRow ? 0 : dy);
      if (row < 1 || row > 1048576) valid = false;
      return fixedCol + col + fixedRow + row;
    } catch {
      valid = false;
      return token;
    }
  });
  return valid ? '=' + translated : unresolved;
}

export async function parseXlsx(bytes: Buffer) {
  const read = await readOffice(bytes);
  const formats = styleTable(read.parts.get('xl/styles.xml'));
  const epoch = descendants(read('xl/workbook.xml', 'workbook'), 'workbookPr')[0]?.attrs.date1904;
  const date1904 = epoch === '1' || epoch === 'true';
  const rels = relationships(read, 'xl/_rels/workbook.xml.rels');
  let strings: string[] | undefined;
  let size = 0;
  const seen = new Set<string>();
  const sheets = descendants(read('xl/workbook.xml', 'workbook'), 'sheet').map(({ attrs }) => {
    const key = rels.get(attrs['r:id'])?.replace(/^\/xl\//, '');
    if (!key || !/^worksheets\/[^/]+\.xml$/.test(key) || seen.has(key) || !attrs.name)
      throw Error('工作表引用无效');
    seen.add(key);
    const sheet = blank(attrs.name);
    sheet.file = 'xl/' + key;
    const xml = read(sheet.file, 'worksheet');
    const pane = descendants(xml, 'pane')[0]?.attrs;
    if (pane?.state?.startsWith('frozen')) sheet.freeze = { x: +pane.xSplit || 0, y: +pane.ySplit || 0 };
    for (const { attrs: a } of descendants(xml, 'col')) {
      if (
        !Number.isInteger(+a.min) ||
        !Number.isInteger(+a.max) ||
        +a.min > +a.max ||
        +a.min < 1 ||
        +a.max > 16384 ||
        (size += +a.max - +a.min + 1) > 8 * 1024 * 1024
      )
        throw Error('列宽越界');
      if (+a.width)
        for (let c = +a.min; c <= +a.max; c++) sheet.widths[c] = Math.min(2048, Math.round(+a.width * 7 + 5));
    }
    for (const { attrs: a } of descendants(xml, 'row'))
      if (+a.ht) sheet.heights[+a.r] = Math.min(1024, (+a.ht * 4) / 3);
    let { rows, cols } = sheet;
    for (const { attrs: a } of descendants(xml, 'mergeCell')) {
      const [start, end] = a.ref.split(':').map(cellPoint);
      if (end && end.row >= start.row && end.col >= start.col) {
        rows = Math.max(rows, end.row);
        cols = Math.max(cols, end.col);
        sheet.merges.push(a.ref);
      }
    }
    const groups = new Map<string, Shared | undefined>();
    const members = new Map<string, string>();
    for (const cell of descendants(xml, 'c')) {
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
      const style = Number(cell.attrs.s) || 0;
      sheet.styles[r] = style;
      const formula = cell.children.find((c) => c.name === 'f');
      if (formula?.attrs.t === 'shared') {
        const { si, ref } = formula.attrs;
        members.set(r, si);
        if (formula.text.trim() && /^\d+$/.test(si)) {
          const range = ref?.split(':');
          if (groups.has(si) || range?.length !== 2) groups.set(si, undefined);
          else {
            try {
              groups.set(si, {
                origin: { row, col },
                start: cellPoint(range[0]),
                end: cellPoint(range[1]),
                expression: formula.text,
              });
            } catch {
              groups.set(si, undefined);
            }
          }
        }
      } else if (formula?.text) sheet.formulas[r] = '=' + formula.text;
      const fmt = formats[style]?.format;
      if ((!t || t === 'n') && value && fmt && Number.isFinite(+value)) {
        try {
          value = SSF.format(fmt, +value, { date1904 });
        } catch {
          /* Unknown locale-specific masks retain the cached value. */
        }
      }
      size += value.length;
      if (size > 8 * 1024 * 1024) throw Error('工作表文本超限');
      sheet.cells[r] = value;
    }
    // Followers may precede their anchor in the source file.
    for (const [address, group] of members) {
      const formula = sharedExpression(groups.get(group), cellPoint(address));
      size += formula.length;
      if (size > 8 * 1024 * 1024) throw Error('工作表文本超限');
      sheet.formulas[address] = formula;
    }
    return { ...sheet, rows, cols };
  });
  if (!sheets.length) throw Error('工作簿没有可用工作表');
  return { sheets, formats };
}
