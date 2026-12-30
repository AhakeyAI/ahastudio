import { randomUUID } from 'node:crypto';
import { imageSize } from 'image-size';
import { z } from 'zod';
import { parseDocx } from './office/docx-parser.js';
import { inkHits, type Alpha } from './office/pptx-compat.js';
import { shapeHits } from './office/pptx-geometry.js';
import { parsePptx } from './office/pptx-parser.js';
import { parseXlsx, parseCsv, columnName, cellPoint } from './office/xlsx-parser.js';
import type { ArtifactDescriptor } from './surface-types.js';
import type { ArtifactEvidencePacket, ArtifactSelectionGeometry } from './evidence-types.js';
const unit = z.number().min(0).max(1);
const normRect = z
  .strictObject({ x: unit, y: unit, width: unit.positive(), height: unit.positive() })
  .refine((r) => r.x + r.width <= 1.00000001 && r.y + r.height <= 1.00000001);
const index = z.int().positive();
export const selectionInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('code-range'), startLine: index, endLine: index }),
  z.strictObject({
    type: z.literal('doc-page-rect'),
    page: index,
    normRect,
    converted: z.boolean().optional(),
    cell: z.int().min(0).optional(),
    wordSource: z.string().max(100).optional(),
    wordText: z.string().max(8000).optional(),
    wordFragment: z.int().nonnegative().optional(),
    pdfText: z.string().max(16000).optional(),
    pixels: z.string().max(3000000).optional(),
  }),
  z.strictObject({ type: z.literal('image-rect'), normRect, pixels:z.string().max(3000000).optional() }),
  z.strictObject({
    type: z.literal('sheet-cells'),
    sheet: z.string().min(1).max(64),
    rangeA1: z
      .string()
      .max(30)
      .regex(/^[A-Z]{1,3}\d+:[A-Z]{1,3}\d+$/),
  }),
]);
export async function readDocument(d: ArtifactDescriptor, bytes: Buffer, masks?: Map<string, Alpha>) {
  switch (d.kind) {
    case 'unknown': return { unknown: true as const };
    case 'media': {
      const ext = d.entry.split('.').at(-1)!.toLowerCase();
      const video = ['mp4','webm','mov'].includes(ext);
      return { media: Uint8Array.from(bytes), video,
        mime: (video ? 'video/' : 'audio/') + ({mov:'quicktime',mp3:'mpeg',m4a:'mp4'}[ext] ?? ext) };
    }
    case 'office-word':
      return parseDocx(bytes);
    case 'office-ppt':
      return parsePptx(bytes, masks);
    case 'office-excel':
      return /\.csv$/i.test(d.entry) ? parseCsv(bytes) : parseXlsx(bytes);
    case 'office-pdf': {
      if (bytes.subarray(0, 5).toString() !== '%PDF-') throw Error('PDF 格式错误');
      const { PDFDocument } = await import('pdf-lib');
      const pages = (await PDFDocument.load(bytes)).getPageCount();
      if (!pages) throw Error('PDF 无页面');
      return { pdf: Uint8Array.from(bytes), pages };
    }
    case 'image': {
      const { width, height, type } = imageSize(bytes);
      if (!type || !['png', 'jpg', 'gif', 'webp', 'svg', 'bmp'].includes(type) || width * height > 64000000)
        throw Error('图片过大或格式错误');
      return {
        width,
        height,
        dataUrl:
          'data:image/' +
          (type === 'svg' ? 'svg+xml' : type === 'jpg' ? 'jpeg' : type) +
          ';base64,' +
          bytes.toString('base64'),
      };
    }
    case 'code-diff':
    case 'markdown': {
      if (bytes.length > 2 * 1024 * 1024 || bytes.includes(0)) throw Error('文本过大或包含二进制内容');
      return { text: new TextDecoder('utf8', { fatal: true }).decode(bytes) };
    }
    default:
      throw Error('文件类型错误');
  }
}
export async function buildDocumentPacket(
  d: ArtifactDescriptor,
  workspace: ArtifactEvidencePacket['workspace'],
  bytes: Buffer,
  input: unknown,
  converted?: Buffer,
): Promise<ArtifactEvidencePacket> {
  const s = selectionInput.parse(input);
  const masks = new Map<string, Alpha>();
  const doc = await readDocument(d, bytes, masks);
  const file = d.entry;
  let label: string,
    content = '',
    selection: ArtifactSelectionGeometry;
  const invalid = () => Error('选区无效，请重新选择');
  if (s.type === 'code-range' && 'text' in doc && doc.text !== undefined) {
    const lines = doc.text.split(/\r?\n/);
    if (s.endLine < s.startLine || s.endLine > lines.length || s.endLine - s.startLine >= 500)
      throw invalid();
    content = lines.slice(s.startLine - 1, s.endLine).join('\n');
    label = file + ' L' + s.startLine + '–' + s.endLine;
    selection = { ...s, file };
  } else if (s.type === 'sheet-cells' && 'sheets' in doc) {
    const sheet = doc.sheets.find((v) => v.name === s.sheet);
    const [a, b] = s.rangeA1.split(':').map(cellPoint);
    const rowCount = b.row - a.row + 1,
      colCount = b.col - a.col + 1;
    if (
      !sheet ||
      rowCount < 1 ||
      colCount < 1 ||
      rowCount * colCount > 4096 ||
      b.row > sheet.rows ||
      b.col > sheet.cols
    )
      throw invalid();
    const rows: string[] = [];
    const formulas:Record<string,string> = {};
    for (let r = a.row; r <= b.row; r++) {
      const row: string[] = [];
      for (let c = a.col; c <= b.col; c++) {
        const cell = columnName(c)+r;
        row.push(sheet.cells[cell] ?? '');
        if (sheet.formulas[cell]) formulas[cell]=sheet.formulas[cell];
      }
      rows.push(row.join('\t'));
    }
    content = rows.join('\n');
    label = s.sheet + '!' + s.rangeA1;
    selection = { ...s, file, rowCount, colCount, formulas };
  } else if (s.type === 'image-rect' && 'dataUrl' in doc && doc.dataUrl !== undefined) {
    selection = { type:s.type,normRect:s.normRect, file, naturalWidth: doc.width, naturalHeight: doc.height };
    label = file + ' 图片区域';
  } else if (s.type === 'doc-page-rect') {
    const blocks = 'paragraphs' in doc ? doc.paragraphs : 'slides' in doc ? doc.slides : null;
    let totalPages = 'pages' in doc ? (doc.pages ?? 0) : (blocks?.length ?? 0);
    if (s.converted) {
      if (!converted || !blocks) throw invalid();
      const { PDFDocument } = await import('pdf-lib');
      totalPages = (await PDFDocument.load(converted)).getPageCount();
    } else if (blocks) content = blocks[s.page - 1] ?? '';
    if (s.page > totalPages) throw invalid();
    const detail:Partial<Extract<ArtifactSelectionGeometry,{type:'doc-page-rect'}>> = {};
    if (s.converted || 'pdf' in doc) content = s.pdfText ?? '';
    else if ('paragraphs' in doc) {
      const i = detail.blockIndex = s.page-1;
      if (s.cell !== undefined) {
        const cell = doc.tableRows[i]?.[s.cell];
        if (cell === undefined) throw invalid();
        detail.tablePath = {...doc.paths[i],cell:s.cell};
        content = cell;
      }
      const source = doc.wordHash + ':' + i + ':' + (s.cell ?? 'p');
      if (source !== s.wordSource || s.wordText !== content.slice(0, 8000) ||
          !!doc.paths[i] !== (s.cell !== undefined))
        throw Error('Word 来源或原文已变化，请重新圈选');
      detail.wordSource = source;
      detail.wordFragment = s.wordFragment ?? 0;
    } else if ('pagesData' in doc) {
      const page = doc.pagesData[s.page-1];
      const {normRect:r}=s;
      const x = Math.round(r.x*doc.width), y = Math.round(r.y*doc.height);
      const cx = Math.round(r.width*doc.width), cy = Math.round(r.height*doc.height);
      const region = detail.emu = { x, y, cx, cy };
      const hits = page.shapes.filter(v => {
        if (v.layer !== 'slide' || !shapeHits(v, region)) return false;
        if (!v.picture) return true;
        const mask = v.image && masks.get(v.image);
        return !!mask && inkHits(v, v.picture, mask, region);
      });
      detail.objects = hits.map(({ shapeId, type, x, y, cx, cy }) => ({ shapeId, type, x, y, cx, cy }));
      // An unpositioned text fallback is only evidence for an entire slide.
      content = !page.shapes.length && r.width === 1 && r.height === 1
        ? page.text : hits.map(v => v.text).filter(Boolean).join('\n');
    }
    label =
      file +
      ('paragraphs' in doc && !s.converted ? ' 段落 ' : ' 第 ') +
      s.page +
      ('paragraphs' in doc && !s.converted ? '' : ' 页');
    selection = { type: s.type, page: s.page, file, normRect: s.normRect, totalPages, ...detail };
  } else throw invalid();
  const { artifactId, kind, title, entry, snapshotId } = d;
  return {
    schemaVersion: 1,
    sourceMode:'snapshot',frozen:true,
    packetId: randomUUID(),
    token: randomUUID(),
    createdAt: Date.now(),
    workspace,
    artifact: { artifactId, kind, title, entry },
    snapshotId,
    selection,
    label,
    sceneState:
      s.type === 'doc-page-rect'
        ? { page: s.page, converted: !!s.converted }
        : s.type === 'sheet-cells'
          ? { sheet: s.sheet }
          : undefined,
    excerpts: content
      ? [
          {
            id: 'e1',
            file,
            content: content.slice(0, 8000),
            truncated: content.length > 8000,
            ...(s.type === 'sheet-cells'
              ? { sheet: s.sheet, rangeA1: s.rangeA1 }
              : s.type === 'code-range'
                ? { startLine: s.startLine, endLine: s.endLine }
                : s.type === 'doc-page-rect'
                  ? { page: s.page }
                  : {}),
          },
        ]
      : [],
  };
}
