import { ZipFile } from 'yazl';
import { buffer } from 'node:stream/consumers';
export function archive(parts) {
  const zip = new ZipFile();
  for (const [name, value] of Object.entries(parts)) zip.addBuffer(Buffer.from(value), name);
  zip.end();
  return buffer(zip.outputStream);
}
export const word = (label = '你好') =>
  archive({
    'word/document.xml':
      '<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>' + label + '</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:t>甲</w:t></w:p></w:tc><w:tc><w:p><w:t>乙</w:t></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
  });
export const slides = (label = '开场') =>
  archive({
    'ppt/presentation.xml':
      '<presentation xmlns:r="r"><sldIdLst><sldId r:id="b"/><sldId r:id="a"/></sldIdLst></presentation>',
    'ppt/_rels/presentation.xml.rels':
      '<Relationships><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<sld><p><t>结束</t></p></sld>',
    'ppt/slides/slide2.xml': '<sld><p><t>' + label + '</t></p></sld>',
  });
export const book = (label = '销售额') =>
  archive({
    'xl/workbook.xml':
      '<workbook xmlns:r="r"><sheets><sheet name="一月" r:id="a"/><sheet name="二月" r:id="b"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<Relationships><Relationship Id="a" Target="worksheets/sheet1.xml"/><Relationship Id="b" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>' + label + '</t></si></sst>',
    'xl/worksheets/sheet1.xml':
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="3"><c r="C3"><f>1+2</f><v>3</v></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml':
      '<worksheet><sheetData><row r="1"><c r="Z1" t="inlineStr"><is><t>合计</t></is></c></row></sheetData></worksheet>',
  });
