import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { archive } from './fixtures/office.mjs';
import { inkHits } from '../dist-electron/artifacts/office/pptx-compat.js';
import { parsePptx } from '../dist-electron/artifacts/office/pptx-parser.js';
import { buildDocumentPacket } from '../dist-electron/artifacts/document-evidence.js';
import { editOffice } from '../dist-electron/artifacts/office/office-edit.js';

function png({ width = 16, height = 8, bounds = [8, 2, 12, 6], headerWidth = width } = {}) {
  const uint = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    return Buffer.concat([uint(data.length), body, uint(crc32(body))]);
  };
  const [left, top, right, bottom] = bounds;
  const stride = 1 + 4 * width;
  const raw = Buffer.alloc(height * stride);
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) raw[stride * y + 4 * (x + 1)] = 255;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([uint(headerWidth), uint(height), Buffer.from([8, 6, 0, 0, 0])])),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}
const shape = (id, text, fill = '<noFill/>') =>
  '<sp><nvSpPr><cNvPr id="' + id + '"/></nvSpPr><spPr><xfrm><off x="100" y="200"/>' +
  '<ext cx="600" cy="400"/></xfrm><prstGeom prst="rect"/>' + fill + '</spPr><txBody>' + text + '</txBody></sp>';
const sub = (base, index) => '<m:sSub><m:e><m:r><m:t>' + base + '</m:t></m:r></m:e><m:sub>' + index + '</m:sub></m:sSub>';
const run = s => '<r><t>' + s + '</t></r>';
const math = '<a14:m><m:oMath>' + sub('x', sub('i', run('j'))) + run(' + ') + sub('z', run('k')) + '</m:oMath></a14:m>';
const choice = shape(51, '<p>' + run('保留 ') + math + run('。') + '</p><p>' + run('下一行') + '</p>');
const text = '保留 x_{i_{j}} + z_{k}。\n下一行';
const backup = shape(51, '<p>' + run('备用') + '</p>', '<blipFill><blip r:embed="image1"><alphaModFix amt="75000"/>' +
  '</blip><srcRect l="25000"/><stretch><fillRect l="-25000" t="12500" b="12500"/></stretch></blipFill>');
const alt = (fallback = backup, main = choice) => '<mc:AlternateContent><mc:Choice Requires="a14">' + main +
  '</mc:Choice><mc:Fallback>' + fallback + '</mc:Fallback></mc:AlternateContent>';
const relation = '<Relationship Id="image1" Type="urn:test/image" Target="../media/ink.png"/>';
const deck = (content, rel = relation, bytes = png(), size = 1000) => archive({
  'ppt/presentation.xml': '<presentation xmlns:r="r"><sldId r:id="a"/><sldSz cx="' + size + '" cy="' + size + '"/></presentation>',
  'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="a" Target="slides/page.xml"/></Relationships>',
  'ppt/slides/page.xml': '<sld xmlns="p" xmlns:r="r" xmlns:mc="mc" xmlns:a14="a14" xmlns:m="m"><spTree>' +
    content + '</spTree></sld>',
  'ppt/slides/_rels/page.xml.rels': '<Relationships>' + rel + '</Relationships>',
  'ppt/media/ink.png': bytes,
});
const pick = (bytes, x, y) => buildDocumentPacket({ entry: 'test.pptx', kind: 'office-ppt' }, {}, bytes,
  { type: 'doc-page-rect', page: 1, normRect: { x: x / 1000, y: y / 1000, width: 0.01, height: 0.01 } });

test('PPT uses one paired PNG in paint order and only Choice paragraphs for text and selection', async () => {
  const bytes = await deck(shape(50, '') + alt() + shape(52, '<p>' + run('末段') + '</p>'));
  const doc = await parsePptx(bytes);
  const shapes = doc.pagesData[0].shapes, obj = shapes[1];
  assert.deepEqual(shapes.map(s => s.shapeId), ['50', '51', '52']);
  assert.equal(doc.slides[0], text + '\n末段');
  assert.equal(obj.text, text);
  assert.equal(obj.image, 'ppt/media/ink.png');
  assert.equal(obj.picture.opacity, 0.75);
  assert.deepEqual(obj.picture.dst, { x: -0.25, y: 0.125, w: 1.25, h: 0.75 });
  assert.deepEqual(obj.picture.src, { x: 0.25, y: 0, w: 0.75, h: 1 });
  assert.equal((await pick(bytes, 210, 400)).excerpts[0].content, text + '\n末段');
  const blank = await pick(bytes, 550, 400);
  assert.deepEqual(blank.selection.objects.map(o => o.shapeId), ['50', '52']);
  assert.equal(blank.excerpts[0].content, '末段');
  assert.deepEqual((await pick(await deck(alt()), 220, 210)).excerpts, []);
});

test('PPT distinguishes a compound base from a recursive index in standalone math', async () => {
  const expression = '<m:sSub><m:e>' + sub('q', run('t')) + run(' − w') + '</m:e><m:sub>' + run('p') + '</m:sub></m:sSub>';
  const body = '<p><a14:m><m:oMathPara><m:oMath>' + expression + '</m:oMath></m:oMathPara></a14:m></p>';
  const bytes = await deck(alt(backup, shape(51, body)));
  assert.deepEqual((await parsePptx(bytes)).slides, ['{q_{t} − w}_{p}']);
  assert.equal((await pick(bytes, 210, 400)).excerpts[0].content, '{q_{t} − w}_{p}');
});

test('PPT nested group rotations and flips retain image coordinates and exclude transparent regions', async () => {
  const group = (attrs, body) => '<grpSp><grpSpPr><xfrm ' + attrs + '><off x="0" y="0"/><ext cx="1000" cy="1000"/>' +
    '<chOff x="0" y="0"/><chExt cx="1000" cy="1000"/></xfrm></grpSpPr>' + body + '</grpSp>';
  const bytes = await deck(group('rot="5400000"', group('flipH="1"', alt())));
  assert.equal((await pick(bytes, 580, 740)).excerpts[0].content, text);
  assert.deepEqual((await pick(bytes, 580, 410)).selection.objects, []);
});

test('PPT cannot borrow an unconfirmed picture from another branch, position or relationship', async () => {
  for (const [body, rel, image] of [
    [alt('')], [alt(backup.replace('51', '53'))], [alt(backup.replace('x="100"', 'x="101"'))],
    [alt(backup.replace('<xfrm>', '<xfrm flipH="true">'))], [alt(backup + backup)],
    [alt(backup.replace('<ext cx="600" cy="400"/>', ''))], [alt(), ''], [alt(), relation + relation],
    [alt(), relation.replace('test/image', 'test/theme')], [alt(), relation.replace('/>', ' TargetMode="External"/>')],
    [alt(), relation.replace('../media', '../../../ppt/media')], [alt(), relation.replace('ink.png', 'missing.png')], [alt(), relation, png({ headerWidth: 4000000 })], [alt(), relation, png().subarray(0, 50)],
  ]) {
    const doc = await parsePptx(await deck(body, rel, image));
    assert.deepEqual(doc.slides, [text]);
    const [obj] = doc.pagesData[0].shapes;
    assert.equal(obj.image, undefined);
    assert.equal(obj.paragraphs.map(p => p.spans.map(r => r.text).join('')).join('\n'), text);
  }
  const orphan = await parsePptx(await deck(alt(backup, '')));
  assert.deepEqual(orphan.pagesData[0].shapes, []);
  assert.deepEqual(orphan.slides, ['']);
});

test('PPT paired identifiers remain uneditable, unrelated slide text remains editable', async () => {
  const bytes = await deck(alt() + shape(60, '<p>' + run('单独') + '</p>'));
  const edit = shapeId => editOffice(bytes, { path: 'test.pptx', edits: [{ page: 1, shapeId, text: '已更新' }] });
  await assert.rejects(edit('51'), /唯一文本框/);
  const changed = await parsePptx(await edit('60'));
  assert.equal(changed.slides[0], text + '\n已更新');
  assert.equal(changed.pagesData[0].shapes[0].image, 'ppt/media/ink.png');
});

test('PPT transparent contacts exclude all four ink edges but retain even one EMU of overlap', async () => {
  const size = 10000000;
  const frame = '<xfrm><off x="2000000" y="1500000"/><ext cx="4000000" cy="5000000"/></xfrm>';
  const rectangle = (fill, body) => '<sp><nvSpPr><cNvPr id="82"/></nvSpPr><spPr>' + frame +
    '<prstGeom prst="rect"/>' + fill + '</spPr>' + body + '</sp>';
  const fill = '<blipFill><blip r:embed="image1"/><stretch><fillRect t="20000" b="20000"/></stretch></blipFill>';
  const pair = alt(rectangle(fill, ''), rectangle('<noFill/>', '<txBody><p>' + run('Boundary sample') + '</p></txBody>'));
  const bytes = await deck(pair, relation, png({ width: 480, height: 360, bounds: [180, 72, 300, 252] }), size);
  // At 600 CSS px the visible rectangle is [210,270) x [186,276).
  // Positive offsets are outside. The bottom contact starts at source row 252.
  for (const delta of [0, -1, 1, -size / 600, size / 600]) {
    for (const [x, y, cx, cy] of [
      [3900000, 4600000 + delta, 500000, 750000 - delta],
      [3900000, 2600000, 500000, 500000 - delta],
      [3000000, 3500000, 500000 - delta, 500000],
      [4500000 + delta, 3500000, 500000 - delta, 500000],
    ]) {
      const normRect = { x: x / size, y: y / size, width: cx / size, height: cy / size };
      const p = await buildDocumentPacket({ entry: 'test.pptx', kind: 'office-ppt' }, {}, bytes,
        { type: 'doc-page-rect', page: 1, normRect });
      assert.equal(p.selection.page, 1);
      assert.deepEqual(p.selection.normRect, normRect);
      assert.deepEqual(p.selection.emu, { x: Math.round(x), y: Math.round(y), cx: Math.round(cx), cy: Math.round(cy) });
      assert.deepEqual(p.selection.objects.map(o => o.shapeId), delta < 0 ? ['82'] : []);
      assert.deepEqual(p.excerpts.map(e => e.content), delta < 0 ? ['Boundary sample'] : []);
    }
  }
});

test('PPT edge contact stays empty after source and destination clipping, mirroring and rotation', async () => {
  // The cropped 16x8 source maps its ink to [200,450) x [325,475) in local EMU.
  const bytes = await deck(alt().replaceAll('<xfrm>', '<xfrm flipH="1" rot="5400000">'));
  // Reflect then rotate around (400,400): (x,y) -> (800-y,800-x).
  for (const [x, y] of [[315, 400], [475, 400], [370, 340], [370, 600]]) {
    assert.deepEqual((await pick(bytes, x, y)).selection.objects, []);
  }
  for (const [x, y] of [[316, 400], [474, 400], [370, 341], [370, 599]]) {
    assert.equal((await pick(bytes, x, y)).excerpts[0].content, text);
  }
  // A destination clip may end in the middle of an opaque source pixel.
  const cropped = await deck(alt(backup.replace('l="25000"', 't="33000" b="33000"')
    .replace('t="12500" b="12500"', 't="20000" b="20000"')));
  assert.deepEqual((await pick(cropped, 400, 520)).selection.objects, []);
  assert.equal((await pick(cropped, 400, 519)).excerpts[0].content, text);
});

test('PPT offset cancellation and oblique corner contact exclude only the boundary', () => {
  const unit = { x: 0, y: 0, w: 1, h: 1 };
  const picture = { src: unit, dst: unit, opacity: 1 };
  const shape = { x: 0, y: 0, content: { left: 0, top: 0, w: 16000, h: 10000, basis: [1, 0, 0, 1] } };
  const mask = { width: 16, height: 1, data: new Uint8Array(16) };
  mask.data[0] = 255;
  const inset = { ...picture, dst: { ...unit, x: 0.625, w: 1 - 0.625 - 0.339 } };
  const contact = { x: 10036, y: 100, cx: 50, cy: 60 };
  assert.equal(inkHits(shape, inset, mask, contact), false);
  assert.equal(inkHits(shape, inset, mask, { ...contact, x: contact.x - 1e-7 }), true);

  // A 3-4-5 rotation puts the rightmost corner of pixel (0,5) at (4600,3800).
  const rotated = { ...shape, x: 8000, content: { ...shape.content, w: 10000, basis: [0.6, 0.8, -0.8, 0.6] } };
  const dot = { width: 10, height: 10, data: new Uint8Array(100) };
  dot.data[50] = 255;
  const tangent = { x: 4600, y: 3770, cx: 50, cy: 60 };
  assert.equal(inkHits(rotated, picture, dot, tangent), false);
  assert.equal(inkHits(rotated, picture, dot, { ...tangent, x: tangent.x - 1e-7 }), true);
});
