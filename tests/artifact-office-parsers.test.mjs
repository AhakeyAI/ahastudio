import test from 'node:test';
import assert from 'node:assert/strict';
import { archive, book, word, slides } from './fixtures/office.mjs';
import { parseDocx } from '../dist-electron/artifacts/office/docx-parser.js';
import { parsePptx } from '../dist-electron/artifacts/office/pptx-parser.js';
import { parseXlsx, cellPoint, columnName } from '../dist-electron/artifacts/office/xlsx-parser.js';
test('office paragraphs, table and presentation order', async () => {
  assert.deepEqual((await parseDocx(await word())).paragraphs, ['你好', '甲\t乙']);
  assert.deepEqual((await parsePptx(await slides())).slides, ['开场', '结束']);
});
test('sparse sheets preserve cached formula results and strings', async () => {
  const { sheets } = await parseXlsx(await book());
  assert.deepEqual(
    sheets.map((s) => s.name),
    ['一月', '二月'],
  );
  assert.equal(sheets[0].cells.A1, '销售额');
  assert.equal(sheets[0].cells.C3, '3');
  assert.equal(sheets[1].cells.Z1, '合计');
  assert.equal(columnName(16384), 'XFD');
  assert.throws(() => cellPoint('XFE1'));
});
test('bad paths, malformed XML, entities and excessive sizes fail closed', async () => {
  const traversal = await archive({ 'aa/test': 'x' });
  await assert.rejects(
    parseDocx(Buffer.from(traversal.toString('latin1').replaceAll('aa/test', '../test'), 'latin1')),
    /invalid relative path|非法/,
  );
  for (const xml of [
    '<document><body></document>',
    '<!DOCTYPE document [<!ENTITY x SYSTEM "file:///invalid">]><document><body>&x;</body></document>',
  ]) {
    await assert.rejects(parseDocx(await archive({ 'word/document.xml': xml })), /禁止|unexpected close/);
  }
  await assert.rejects(parseDocx(await archive({ a: Buffer.alloc(64 * 1024 * 1024 + 1) })), /超限/);
  await assert.rejects(
    parseDocx(await archive(Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [i, ''])))),
    /条目过多/,
  );
});

test('external relationships block conversion without breaking lightweight reading', async () => {
  const { readOffice } = await import('../dist-electron/artifacts/office/ooxml-reader.js');
  const bytes = await archive({
    'word/document.xml': '<document><body><p><t>plain</t></p></body></document>',
    'word/_rels/document.xml.rels':
      '<Relationships><Relationship TargetMode="External" Target="https://example.invalid/"/></Relationships>',
  });
  assert.deepEqual((await parseDocx(bytes)).paragraphs, ['plain']);
  await assert.rejects(readOffice(bytes, true), /外部引用/);
});
