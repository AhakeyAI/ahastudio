import { DOMParser, XMLSerializer, type Element } from '@xmldom/xmldom';
import JSZip from 'jszip';
import { z } from 'zod';
import { parseDocx, wordBlocks } from './docx-parser.js';
import { parsePptx } from './pptx-parser.js';
import { cellPoint, parseXlsx } from './xlsx-parser.js';
import { readOffice } from './ooxml-reader.js';

const index = z.int().nonnegative();
const text = z
  .string()
  .max(32000)
  .regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f]*$/);
const style = {
  text: text.optional(),
  bold: z.boolean().optional(),
  color: z
    .string()
    .regex(/^#?[0-9a-f]{6}$/i)
    .optional(),
  fontSize: z.number().min(1).max(400).optional(),
};
const word = z.strictObject({ blockIndex: index, cell: index.optional(), ...style });
const slide = z.strictObject({ page: index.positive(), shapeId: z.string().regex(/^\d+$/), ...style });
const sheet = z.strictObject({
  sheet: z.string().min(1).max(64),
  cell: z.string().regex(/^[A-Z]{1,3}[1-9]\d{0,6}$/),
  value: z.union([text, z.number().finite(), z.boolean()]).optional(),
  formula: z
    .string()
    .max(1024)
    .regex(/^=[ A-Z0-9.$():,+*/^%-]+$/i)
    .optional(),
});
export const editRequest = z.strictObject({
  path: z.string().min(1).max(1024),
  edits: z
    .array(z.union([word, slide, sheet]))
    .min(1)
    .max(100),
});

const all = (node: Element, name: string) => Array.from(node.getElementsByTagNameNS('*', name));
const children = (node: Element, name: string) =>
  Array.from(node.childNodes).filter((n): n is Element => n.nodeType === 1 && (n as Element).localName === name);
function requireTarget<T>(v: T | undefined | null): T {
  if (v == null) throw Error('没有找到对应的 Office 对象，请核对选区');
  return v;
}
function add(owner: Element, name: string, before: NodeLike = null) {
  const prefix = owner.prefix ? owner.prefix + ':' : '';
  const el = owner.ownerDocument!.createElementNS(owner.namespaceURI, prefix + name);
  owner.insertBefore(el, before);
  return el;
}
type NodeLike = Parameters<Element['insertBefore']>[1];
function ensure(owner: Element, name: string) {
  return children(owner, name)[0] ?? add(owner, name, owner.firstChild);
}
function writeText(target: Element, edit: z.infer<typeof word> | z.infer<typeof slide>, isWord: boolean) {
  if ([edit.text, edit.color, edit.bold, edit.fontSize].every((x) => x === undefined))
    throw Error('请提供文字或样式');
  const paragraphs = target.localName === 'p' ? [target] : all(target, 'p');
  const paragraph = requireTarget(paragraphs[0]);
  const runs = paragraphs.flatMap((p) => all(p, 'r'));
  if (!runs.length) runs.push(add(paragraph, 'r'));
  if (edit.text !== undefined) {
    const nodes = runs.flatMap((r) => all(r, 't'));
    if (!nodes.length) nodes.push(add(runs[0], 't'));
    nodes.forEach((t, i) => {
      t.textContent = i ? '' : edit.text!;
    });
    nodes[0].setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
  }
  for (const run of runs) {
    const props = ensure(run, 'rPr');
    if (isWord) {
      const set = (key: string, value: string) =>
        ensure(props, key).setAttributeNS(run.namespaceURI, (run.prefix ? run.prefix + ':' : '') + 'val', value);
      if (edit.bold !== undefined) set('b', edit.bold ? '1' : '0');
      if (edit.fontSize) set('sz', String(Math.round(edit.fontSize * 2)));
      if (edit.color) set('color', edit.color.replace('#', ''));
    } else {
      if (edit.bold !== undefined) props.setAttribute('b', edit.bold ? '1' : '0');
      if (edit.fontSize) props.setAttribute('sz', String(Math.round(edit.fontSize * 100)));
      if (edit.color) {
        for (const key of ['solidFill', 'noFill', 'gradFill', 'pattFill'])
          for (const c of children(props, key)) props.removeChild(c);
        add(ensure(props, 'solidFill'), 'srgbClr').setAttribute('val', edit.color.replace('#', ''));
      }
    }
  }
}
function writeCell(xml: Element, edit: z.infer<typeof sheet>) {
  if ((edit.formula === undefined) === (edit.value === undefined)) throw Error('请只指定一个值或公式');
  if (edit.formula) {
    const identifiers = edit.formula.toUpperCase().match(/[A-Z]+[A-Z0-9.]*/g) ?? [];
    if (
      identifiers.some((v) => !/^([A-Z]{1,3}\d*|SUM|AVERAGE|MIN|MAX|COUNT|ROUND|ABS|PRODUCT|COUNTA)$/.test(v)) ||
      [...edit.formula.matchAll(/([A-Za-z0-9.]+)\s*\(/g)].some(
        (m) => !/^(SUM|AVERAGE|MIN|MAX|COUNT|ROUND|ABS|PRODUCT|COUNTA)$/i.test(m[1]),
      )
    )
      throw Error('只支持基础算术和本表聚合公式');
  }
  const { row, col } = cellPoint(edit.cell);
  const data = requireTarget(all(xml, 'sheetData')[0]);
  const rows = children(data, 'row');
  let line = rows.find((r) => Number(r.getAttribute('r')) === row);
  if (!line) {
    line = add(data, 'row', rows.find((r) => Number(r.getAttribute('r')) > row) ?? null);
    line.setAttribute('r', String(row));
  }
  const cells = children(line, 'c');
  let cell = cells.find((c) => c.getAttribute('r') === edit.cell);
  if (!cell) {
    cell = add(line, 'c', cells.find((c) => cellPoint(c.getAttribute('r')!).col > col) ?? null);
    cell.setAttribute('r', edit.cell);
    // The existing dimension may not cover the inserted cell. It is optional.
    for (const d of children(xml, 'dimension')) xml.removeChild(d);
  }
  for (const f of children(cell, 'f'))
    if (f.hasAttribute('t') && f.getAttribute('t') !== 'normal') throw Error('不能拆分共享或数组公式');
  for (const key of ['f', 'v', 'is']) for (const c of children(cell, key)) cell.removeChild(c);
  cell.removeAttribute('t');
  const before = children(cell, 'extLst')[0] ?? null;
  if (edit.formula) add(cell, 'f', before).textContent = edit.formula.slice(1);
  else if (typeof edit.value === 'string') {
    cell.setAttribute('t', 'inlineStr');
    const t = add(add(cell, 'is', before), 't');
    t.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
    t.textContent = edit.value;
  } else {
    if (typeof edit.value === 'boolean') cell.setAttribute('t', 'b');
    add(cell, 'v', before).textContent = String(Number(edit.value));
  }
}

export async function editOffice(bytes: Buffer, raw: unknown) {
  const { path, edits } = editRequest.parse(raw);
  const ext = path.split('.').at(-1)?.toLowerCase();
  if (!['docx', 'pptx', 'xlsx'].includes(ext ?? '')) throw Error('仅支持 docx、pptx、xlsx');
  await readOffice(bytes, true);
  const slides = ext === 'pptx' ? await parsePptx(bytes) : undefined;
  const book = ext === 'xlsx' ? await parseXlsx(bytes) : undefined;
  const zip = await JSZip.loadAsync(bytes);
  const docs = new Map<string, Element>();
  async function part(key: string) {
    if (!docs.has(key)) {
      const xml = await requireTarget(zip.file(key)).async('string');
      const doc = new DOMParser({
        onError: (level, msg) => {
          if (level !== 'warning') throw Error(msg);
        },
      }).parseFromString(xml, 'application/xml');
      docs.set(key, requireTarget(doc.documentElement));
    }
    return docs.get(key)!;
  }
  for (const edit of edits) {
    if (ext === 'docx' && 'blockIndex' in edit) {
      const bodies = all(await part('word/document.xml'), 'body');
      if (bodies.length !== 1) throw Error('无法确认正文，请重新圈选');
      const block = wordBlocks(
        bodies[0],
        (n) => n.localName!,
        (n) => Array.from(n.childNodes).filter((c): c is Element => c.nodeType === 1),
      )[edit.blockIndex];
      const target =
        edit.cell === undefined ? (block?.cells ? undefined : block?.node) : block?.cells?.[edit.cell];
      if (!target || all(target, 'tbl').length || all(target, 'txbxContent').length)
        throw Error('段落或表格单元格无法唯一定位，请重新圈选');
      writeText(target, edit, true);
    } else if (slides && 'page' in edit) {
      const page = await part(requireTarget(slides.pagesData[edit.page - 1]).file);
      const targets = all(page, 'sp').filter((s) => all(s, 'cNvPr')[0]?.getAttribute('id') === edit.shapeId);
      if (targets.length !== 1) throw Error('请指定唯一文本框 shapeId');
      writeText(targets[0], edit, false);
    } else if (book && 'sheet' in edit) {
      const target = requireTarget(book.sheets.find((s) => s.name === edit.sheet));
      writeCell(await part(target.file), edit);
    } else throw Error('修改对象与文件类型不匹配');
  }
  for (const [path, element] of docs)
    zip.file(path, new XMLSerializer().serializeToString(element.ownerDocument!));
  const result = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  await (ext === 'docx' ? parseDocx(result) : slides ? parsePptx(result) : parseXlsx(result));
  return result;
}
