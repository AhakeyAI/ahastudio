import test from 'node:test';
import assert from 'node:assert/strict';
import { archive, slides } from './fixtures/office.mjs';
import { parsePptx } from '../dist-electron/artifacts/office/pptx-parser.js';
import { buildDocumentPacket } from '../dist-electron/artifacts/document-evidence.js';

const rel = (type, target) =>
  '<Relationships><Relationship Id="a" Type="urn:test/' + type + '" Target="' + target + '"/></Relationships>';
const deck = (body, decoration = '') => archive({
  'ppt/presentation.xml': '<presentation xmlns:r="r"><sldId r:id="a"/><sldSz cx="1000" cy="1000"/></presentation>',
  'ppt/_rels/presentation.xml.rels': rel('slide', 'slides/s.xml'),
  'ppt/slides/s.xml': '<sld xmlns:r="r"><spTree>' + body + '</spTree></sld>',
  'ppt/slides/_rels/s.xml.rels': rel('slideLayout', '../layouts/l.xml').replace('</Relationships>',
    '<Relationship Id="b" Type="urn:test/image" Target="../media/icon.png"/></Relationships>'),
  'ppt/media/icon.png': Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aYQAAAAASUVORK5CYII=', 'base64',
  ),
  'ppt/layouts/l.xml': '<layout><spTree>' + decoration + '</spTree></layout>',
  'ppt/layouts/_rels/l.xml.rels': rel('slideMaster', '../masters/m.xml'),
  'ppt/masters/m.xml': '<master><spTree>' + decoration + '</spTree></master>',
  'ppt/masters/_rels/m.xml.rels': rel('theme', '../theme/t.xml'),
  'ppt/theme/t.xml': '<theme><clrScheme><accent1><srgbClr val="4472C4"/></accent1></clrScheme>' +
    '<fmtScheme><fillStyleLst><solidFill><schemeClr val="phClr"/></solidFill></fillStyleLst>' +
    '<lnStyleLst><ln w="4"><solidFill><schemeClr val="phClr"/></solidFill></ln></lnStyleLst></fmtScheme></theme>',
});
const pick = (bytes, x, y, w, h) => buildDocumentPacket(
  { entry: 'flow.pptx', kind: 'office-ppt' }, {}, bytes,
  { type: 'doc-page-rect', page: 1, normRect: { x: x / 1000, y: y / 1000, width: w / 1000, height: h / 1000 } },
);
const shape = (id, props = '', font = '') =>
  '<sp><cNvPr id="' + id + '"/><spPr><xfrm><off x="15" y="15"/><ext cx="40" cy="20"/></xfrm>' +
  '<prstGeom prst="flowChartDecision"/>' + props + '</spPr><style>' +
  '<fillRef idx="1"><schemeClr val="accent1"/></fillRef><lnRef idx="1"><schemeClr val="accent1"/></lnRef>' +
  '<fontRef idx="minor"><schemeClr val="lt1"/></fontRef></style><txBody><bodyPr anchor="ctr"/>' +
  '<p><r><rPr>' + font + '</rPr><t>决定</t></r></p></txBody></sp>';
const line = (type, w, h, attributes = '', style = '') =>
  '<cxnSp><cNvPr id="15"/><spPr><xfrm ' + attributes + '><off x="15" y="15"/><ext cx="' + w +
  '" cy="' + h + '"/></xfrm><prstGeom prst="' + type + '"/><ln w="4">' +
  '<solidFill><srgbClr val="112233"/></solidFill>' + style + '<tailEnd type="triangle"/></ln></spPr></cxnSp>';

test('PPT composes nested child origins, non-uniform scale, both flips and rotation in paint order', async () => {
  const bytes = await deck(
    '<grpSp><grpSpPr><xfrm rot="5400000" flipH="1"><off x="40" y="60"/><ext cx="200" cy="160"/>' +
    '<chOff x="10" y="20"/><chExt cx="100" cy="80"/></xfrm></grpSpPr>' +
    '<grpSp><grpSpPr><xfrm flipV="true"><off x="20" y="30"/><ext cx="60" cy="40"/>' +
    '<chOff x="5" y="5"/><chExt cx="120" cy="40"/></xfrm></grpSpPr>' +
    shape(12) + line('straightConnector1', 40, 0) + '</grpSp></grpSp>' + shape(13), shape(12),
  );
  const { shapes } = (await parsePptx(bytes)).pagesData[0];
  assert.deepEqual(shapes.map(v => v.layer + v.shapeId), ['master12', 'layout12', 'slide12', 'slide15', 'slide13']);
  // Local (x,y) maps to (110+2y,225-x).
  assert.deepEqual(shapes.slice(2, 4).map(v => [v.x, v.y, v.cx, v.cy]), [[140, 170, 40, 40], [140, 170, 0, 40]]);
  assert.deepEqual(shapes[3].arrows[0][0].map(Math.round), [140, 170]);
  const center = await pick(bytes, 157, 187, 6, 6);
  assert.deepEqual(center.selection.objects, [{ shapeId: '12', type: 'flowChartDecision', x: 140, y: 170, cx: 40, cy: 40 }]);
  assert.equal(center.excerpts[0].content, '决定');
  assert.deepEqual((await pick(bytes, 173, 172, 3, 3)).selection.objects, []);
  assert.deepEqual((await pick(bytes, 34, 24, 2, 2)).selection.objects.map(o => o.shapeId), ['13']);
});

test('PPT theme references, explicit paint, noFill and run formatting resolve independently', async () => {
  const red = '<solidFill><srgbClr val="EE0000"/></solidFill>';
  const bytes = await deck(shape(10) + shape(11, red + '<ln w="6"/>', red) + shape(12, '<noFill/><ln><noFill/></ln>'));
  const [a, b, c] = (await parsePptx(bytes)).pagesData[0].shapes;
  assert.deepEqual([a.fill, a.stroke, a.strokeWidth, a.paragraphs[0].spans[0].color, a.anchor],
    ['#4472C4', '#4472C4', 4, '#ffffff', 'ctr']);
  assert.deepEqual([b.fill, b.stroke, b.strokeWidth, b.paragraphs[0].spans[0].color], ['#EE0000', '#4472C4', 6, '#EE0000']);
  assert.deepEqual([c.fill, c.stroke], [undefined, undefined]);
});

test('PPT matches actual shafts, dashes and arrowheads, excluding elbow interiors and off-line boxes', async () => {
  const bent = await deck(line('bentConnector2', 200, 120, 'flipH="1" flipV="1"', '<prstDash val="dash"/>'));
  const hit = async (bytes, x, y) => (await pick(bytes, x, y, 1, 1)).selection.objects.map(o => o.shapeId);
  assert.deepEqual(await hit(bent, 100, 70), []);
  assert.deepEqual(await hit(bent, 210, 15), []);
  assert.deepEqual(await hit(bent, 210, 134), ['15']);
  assert.deepEqual(await hit(bent, 194, 134), []);
  assert.deepEqual(await hit(bent, 16, 105), ['15']);
  assert.deepEqual(await hit(bent, 18, 25), ['15']);
  for (const [w, h, x, y] of [[0, 120, 16, 60], [120, 0, 60, 16]]) {
    const bytes = await deck(line('straightConnector1', w, h));
    const packet = await pick(bytes, x, y, 1, 1);
    assert.equal(packet.selection.objects.length, 1);
    assert.deepEqual(packet.excerpts, []);
    assert.deepEqual(await hit(bytes, x + 6, y + 6), []);
  }
  // A tip or shaft tangent to the crop has no painted area inside the PNG.
  const vertical = await deck(line('straightConnector1', 0, 120));
  assert.deepEqual(await hit(vertical, 15, 135), []);
  assert.deepEqual(await hit(vertical, 15, 134), ['15']);
  assert.deepEqual(await hit(vertical, 17, 60), []);
  assert.deepEqual(await hit(bent, 198, 134), []);
  const diagonal = await deck(line('straightConnector1', 120, 120, '', '<headEnd type="triangle"/>'));
  assert.deepEqual(await hit(diagonal, 20, 110), []);
  assert.deepEqual(await hit(diagonal, 85, 85), ['15']);
  assert.equal((await parsePptx(diagonal)).pagesData[0].shapes[0].arrows.length, 2);
});

test('PPT partial selection never substitutes unpositioned whole-page text', async () => {
  const bytes = await slides();
  assert.deepEqual((await pick(bytes, 100, 100, 80, 80)).excerpts, []);
  assert.equal((await pick(bytes, 0, 0, 1000, 1000)).excerpts[0].content, '开场');
});

test('PPT keeps the embedded picture identity and handles a zero group child extent without division', async () => {
  const bytes = await deck(
    '<grpSp><grpSpPr><xfrm flipH="1"><off x="300" y="100"/><ext cx="200" cy="80"/>' +
    '<chOff x="10" y="15"/><chExt cx="0" cy="40"/></xfrm></grpSpPr>' +
    '<pic><cNvPr id="14"/><blipFill><blip r:embed="b"/></blipFill><spPr>' +
    '<xfrm><off x="30" y="25"/><ext cx="20" cy="10"/></xfrm><prstGeom prst="rect"/></spPr></pic></grpSp>',
  );
  const doc = await parsePptx(bytes);
  const icon = doc.pagesData[0].shapes[0];
  assert.match(doc.images[icon.image], /^data:image\/png;base64,/);
  assert.deepEqual(icon.content.basis, [-1, 0, 0, 1]);
  const result = await pick(bytes, 466, 122, 5, 6);
  assert.deepEqual(result.selection.objects, [{ shapeId: '14', type: 'pic', x: 460, y: 120, cx: 20, cy: 20 }]);
  assert.deepEqual(result.excerpts, []);
});
