import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { book, word, slides } from './fixtures/office.mjs';
import { documentDescriptor, documentKind } from '../dist-electron/artifacts/adapters/code-media-adapter.js';
import { buildDocumentPacket } from '../dist-electron/artifacts/document-evidence.js';
const workspace = { rootPath: '/tmp/item', workspaceId: 'b'.repeat(64), kind: 'folder', gitState: 'none' };
const packet = (entry, bytes, input) =>
  buildDocumentPacket(
    { ...documentDescriptor(workspace.rootPath, documentKind(entry), entry), snapshotId: 'a'.repeat(64) },
    workspace,
    bytes,
    input,
  );
const normRect = { x: 0, y: 0, width: 1, height: 1 };
test('code, diff and markdown keep frozen excerpts and refuse forged content', async () => {
  const input = { type: 'code-range', startLine: 2, endLine: 2 };
  for (const path of ['token.ts', '验证码.diff', '密码.md']) {
    const bytes = Buffer.from('zero\n正确');
    const result = await packet(path, bytes, input);
    assert.equal(result.excerpts[0].content, '正确');
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.snapshotId, 'a'.repeat(64));
    await assert.rejects(packet(path, bytes, { ...input, content: 'fake' }));
    const text = '验证码 密码 token=fixture';
    const selected = await packet(path, Buffer.from('x\n' + text), input);
    assert.equal(selected.excerpts[0].content, text);
    assert.equal('privacy' in selected, false);
    await assert.rejects(packet(path, bytes, { ...input, endLine: 3 }));
  }
});
test('sheet labels, dimensions and content reconstructed from archive', async () => {
  const bytes = await book();
  const input = { type: 'sheet-cells', sheet: '一月', rangeA1: 'A1:C3' };
  const result = await packet('demo.xlsx', bytes, input);
  assert.equal(result.label, '一月!A1:C3');
  assert.equal(result.selection.rowCount, 3);
  assert.match(result.excerpts[0].content, /销售额[\s\S]*3$/);
  await assert.rejects(packet('demo.xlsx', bytes, { ...input, rangeA1: 'A1:XFD1048576' }));
});
test('image and document bounds use parsed dimensions and page order', async () => {
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aYQAAAAASUVORK5CYII=',
    'base64',
  );
  assert.equal('privacy' in await packet('密码.png', bytes, { type: 'image-rect', normRect }), false);
  assert.equal((await packet('x.png', bytes, { type: 'image-rect', normRect })).selection.naturalWidth, 1);
  await assert.rejects(packet('x.png', bytes, { type: 'image-rect', normRect: { ...normRect, x: 1 } }));
  const input = { type: 'doc-page-rect', page: 1, normRect };
  const doc = await PDFDocument.create();
  doc.addPage();
  const pdf = Buffer.from(await doc.save());
  assert.equal((await packet('x.pdf', pdf, input)).selection.totalPages, 1);
  await assert.rejects(packet('x.pdf', pdf, { ...input, page: 2 }));
  const wordBytes=await word();
  const {wordHash}=await (await import('../dist-electron/artifacts/office/docx-parser.js')).parseDocx(wordBytes);
  const selected={...input,wordSource:wordHash+':0:p',wordText:'你好'};
  assert.equal((await packet('x.docx', wordBytes, selected)).excerpts[0].content, '你好');
  for(const value of [input,{...selected,wordText:'wrong'},{...selected,wordSource:wordHash+':1:p'}])
    await assert.rejects(packet('x.docx',wordBytes,value),/重新圈选/);
  assert.equal((await packet('x.pptx', await slides(), input)).excerpts[0].content, '开场');
});

test('worker job reads and selects frozen bytes, refuses cancelled jobs', async () => {
  const { documentJob } = await import('../dist-electron/artifacts/document-job.js');
  const descriptor = {
    ...documentDescriptor(workspace.rootPath, 'office-word', 'a.docx'),
    snapshotId: 'a'.repeat(64),
  };
  const source = await word();
  const controller = new AbortController();
  const args = { descriptor, source };
  const read = await documentJob(args, controller.signal);
  assert.equal(read.paragraphs[0], '你好');
  const selected = await documentJob(
    { ...args, workspace, selection: { type: 'doc-page-rect', page: 1, normRect, wordSource:read.wordHash+':0:p',wordText:'你好' } },
    controller.signal,
  );
  assert.equal(selected.excerpts[0].content, '你好');
  controller.abort();
  await assert.rejects(documentJob(args, controller.signal), { name: 'AbortError' });
});

test('converted page evidence has geometry only and contains no screenshot', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const d = {
    ...documentDescriptor(workspace.rootPath, 'office-word', 'report.docx'),
    snapshotId: 'b'.repeat(64),
  };
  const value = await buildDocumentPacket(
    d,
    workspace,
    await word(),
    { type: 'doc-page-rect', converted: true, page: 1, normRect },
    Buffer.from(await pdf.save()),
  );
  assert.deepEqual(value.excerpts, []);
  assert.equal('privacy' in value, false);
  assert.equal(value.screenshot, undefined);
});
