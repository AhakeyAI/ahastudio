import { archive } from './office.mjs';
import { PDFDocument } from 'pdf-lib';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const rels = (items) =>
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  items
    .map(
      ([id, type, target, extra = '']) =>
        '<Relationship Id="' +
        id +
        '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' +
        type +
        '" Target="' +
        target +
        '" ' +
        extra +
        '/>',
    )
    .join('') +
  '</Relationships>';
const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const ns = 'http://schemas.openxmlformats.org/';
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const init = (type, path) => ({
  '[Content_Types].xml':
    '<Types xmlns="' +
    ns +
    'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/' +
    path +
    '" ContentType="application/vnd.openxmlformats-officedocument.' +
    type +
    '.main+xml"/></Types>',
  '_rels/.rels': rels([['id1', 'officeDocument', path]]),
});
export const docx = (title = 'R8Word') =>
  archive({
    ...init('wordprocessingml.document', 'word/document.xml'),
    'word/_rels/document.xml.rels': rels([
      ['id1', 'hyperlink', 'http://example.invalid', 'TargetMode="External"'],
      ['id2', 'image', 'media/pixel.png'],
    ]),
    'word/media/pixel.png': image,
    'word/document.xml':
      '<w:document xmlns:w="' +
      ns +
      'wordprocessingml/2006/main" xmlns:r="' +
      r +
      '" xmlns:a="' +
      ns +
      'drawingml/2006/main" xmlns:wp="' +
      ns +
      'drawingml/2006/wordprocessingDrawing" xmlns:pic="' +
      ns +
      'drawingml/2006/picture"><w:body>' +
      '<w:p><w:r><w:rPr><w:b/><w:sz w:val="40"/><w:color w:val="1068A5"/></w:rPr><w:t>' +
      title +
      '</w:t></w:r></w:p>' +
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>单价</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>88</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
      '<w:p><w:hyperlink r:id="id1"><w:r><w:t>网址</w:t></w:r></w:hyperlink><w:fldSimple w:instr=" PAGE "/></w:p>' +
      '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="450000" cy="250000"/><a:graphic><a:graphicData uri="' +
      ns +
      'drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="id2"/></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="450000" cy="250000"/></a:xfrm></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' +
      '<w:sectPr><w:pgSz w:w="9400" w:h="13800"/><w:pgMar w:top="720" w:bottom="720" w:left="720" w:right="720"/></w:sectPr></w:body></w:document>',
  });
const slide = (i, title) =>
  '<p:sld xmlns:p="' +
  ns +
  'presentationml/2006/main" xmlns:a="' +
  ns +
  'drawingml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="EFF6FF"/></a:solidFill></p:bgPr></p:bg><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="7" name="Title"/></p:nvSpPr><p:spPr><a:xfrm><a:off x="900000" y="700000"/><a:ext cx="5000000" cy="1400000"/></a:xfrm><a:prstGeom prst="roundRect"/><a:solidFill><a:srgbClr val="164A99"/></a:solidFill></p:spPr><p:txBody><a:p><a:r><a:rPr sz="3600"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>' +
  (title ?? 'R8Slide' + i) +
  '</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>';
export const pptx = (title) =>
  archive({
    ...init('presentationml.presentation', 'ppt/presentation.xml'),
    'ppt/presentation.xml':
      '<p:presentation xmlns:p="' +
      ns +
      'presentationml/2006/main" xmlns:r="' +
      r +
      '"><p:sldIdLst><p:sldId id="256" r:id="a"/><p:sldId id="257" r:id="b"/></p:sldIdLst><p:sldSz cx="10000000" cy="6000000"/></p:presentation>',
    'ppt/_rels/presentation.xml.rels': rels([
      ['a', 'slide', 'slides/slide1.xml'],
      ['b', 'slide', 'slides/slide2.xml'],
    ]),
    'ppt/slides/slide1.xml': slide(1, title),
    'ppt/slides/slide2.xml': slide(2),
  });
export const xlsx = () =>
  archive({
    ...init('spreadsheetml.sheet', 'xl/workbook.xml'),
    'xl/workbook.xml':
      '<workbook xmlns="' +
      ns +
      'spreadsheetml/2006/main" xmlns:r="' +
      r +
      '"><sheets><sheet name="Summary" sheetId="1" r:id="a"/><sheet name="Data" sheetId="2" r:id="b"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': rels([
      ['a', 'worksheet', 'worksheets/sheet1.xml'],
      ['b', 'worksheet', 'worksheets/sheet2.xml'],
      ['c', 'styles', 'styles.xml'],
    ]),
    'xl/styles.xml':
      '<styleSheet xmlns="' +
      ns +
      'spreadsheetml/2006/main"><fonts><font/><font><b/><color rgb="FF123456"/></font></fonts><fills><fill/><fill><patternFill patternType="solid"><fgColor rgb="FFAADDFF"/></patternFill></fill></fills><borders><border/><border><bottom style="thin"><color rgb="FF123456"/></bottom></border></borders><cellXfs><xf numFmtId="0"/><xf numFmtId="14" fontId="1" fillId="1" borderId="1"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml':
      '<worksheet xmlns="' +
      ns +
      'spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="1" width="22" customWidth="1"/></cols><sheetData><row r="1" ht="24" customHeight="1"><c r="A1" s="1"><v>45292</v></c><c r="B1"><f>1+2</f><v>3</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>合并标题</t></is></c></row><row r="8"><c r="D8"><v>8</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="A2:B2"/></mergeCells></worksheet>',
    'xl/worksheets/sheet2.xml':
      '<worksheet xmlns="' +
      ns +
      'spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>R8Data</t></is></c></row></sheetData></worksheet>',
  });
export async function fixtures(root) {
  const pdf = await PDFDocument.create();
  for (let i = 1; i <= 3; i++)
    pdf.addPage([500, 600]).drawText('Section' + i + ' Evidence', { x: 45, y: 502, size: 24 });
  for (const [name, value] of Object.entries({
    'index.html': '<body>R8Primary</body>',
    'read.pdf': await pdf.save(),
    'draft.docx': await docx(),
    'deck.pptx': await pptx(),
    'ledger.xlsx': await xlsx(),
    'grid.csv': '名称,值\n白云,30',
    'pixel.png': image,
    'notes.md': '# R8Notes\n\n![图片](pixel.png)\n\n![远程](https://example.invalid/pixel.png)\n\n<b>raw</b>',
    'app.log': 'R8Log secret=ABCD',
    'test.ini': '[settings]\ntext=R8Ini',
    'test.env': 'R8_ENV=hello',
    'other.tsv': 'name\tvalue\nR8\t1',
  }))
    writeFileSync(join(root, name), value);
  const audio = Buffer.alloc(16044);
  audio.write('RIFF');
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24);
  audio.writeUInt32LE(16000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(16000, 40);
  writeFileSync(join(root, 'silence.wav'), audio);
}

export async function wordSample(body, wide = false) {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(await docx());
  const key = 'word/document.xml';
  const xml = await zip.file(key).async('string');
  const dims = wide ? 'w:w="16838" w:h="11906" w:orient="landscape"' : 'w:w="11906" w:h="16838"';
  zip.file(
    key,
    xml.replace(
      /<w:body>[\s\S]*<\/w:body>/,
      '<w:body>' +
        body +
        '<w:sectPr><w:pgSz ' +
        dims +
        '/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body>',
    ),
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}
export const para = (text, right = false) =>
  '<w:p>' + (right ? '<w:pPr><w:jc w:val="right"/></w:pPr>' : '') + '<w:r><w:t>' + text + '</w:t></w:r></w:p>';
export const splitPara =
  '<w:p><w:r><w:t>Lead</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>Continued</w:t></w:r></w:p>';

export async function sharedBook(epoch, extra = '') {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(await xlsx());
  const wk = 'xl/workbook.xml',
    sheet = 'xl/worksheets/sheet1.xml';
  if (epoch !== undefined)
    zip.file(
      wk,
      (await zip.file(wk).async('string')).replace('<sheets>', '<workbookPr date1904="' + epoch + '"/><sheets>'),
    );
  zip.file(
    sheet,
    (await zip.file(sheet).async('string'))
      .replace('<f>1+2</f><v>3</v>', '<f t="shared" ref="B1:B2" si="0">C1+2</f><v>3</v></c><c r="C1"><v>1</v>')
      .replace(
        '</row><row r="8">',
        '<c r="B2"><f t="shared" si="0"/><v>4</v></c><c r="C2"><v>2</v></c></row>' + extra + '<row r="8">',
      )
      .replace('ref="A2:B2"', 'ref="A3:B3"'),
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}
