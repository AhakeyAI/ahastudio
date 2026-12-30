import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, realpath, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docx, pptx, xlsx, sharedBook, wordSample, para } from './fixtures/office-r8.mjs';
import { archive } from './fixtures/office.mjs';
import { editOffice } from '../dist-electron/artifacts/office/office-edit.js';
import { parseXlsx, parseCsv } from '../dist-electron/artifacts/office/xlsx-parser.js';
import { parseDocx } from '../dist-electron/artifacts/office/docx-parser.js';
import { parsePptx } from '../dist-electron/artifacts/office/pptx-parser.js';
import { readOffice } from '../dist-electron/artifacts/office/ooxml-reader.js';
import { officeTarget } from '../dist-electron/artifact-host/office-writer.js';
test('OfficeEdit preserves structure, formats, cached values and shape identities', async () => {
  const w = await parseDocx(
    await editOffice(await docx(), {
      path: 'a.docx',
      edits: [
        { blockIndex: 0, text: 'New', bold: true, fontSize: 14 },
        { blockIndex: 1, cell: 1, text: '99', color: '112233' },
      ],
    }),
  );
  assert.equal(w.paragraphs[0], 'New');
  assert.deepEqual(w.tableRows[1], ['单价', '99']);
  const p = await parsePptx(
    await editOffice(await pptx(), {
      path: 'p.pptx',
      edits: [{ page: 2, shapeId: '7', text: 'Changed', color: '#bb3311' }],
    }),
  );
  assert.equal(p.pagesData[1].shapes[0].text, 'Changed');
  assert.equal(p.pagesData[0].shapes[0].shapeId, '7');
  const b = await parseXlsx(
    await editOffice(await xlsx(), {
      path: 'e.xlsx',
      edits: [
        { sheet: 'Data', cell: 'A1', value: 88 },
        { sheet: 'Data', cell: 'C1', formula: '=SUM(A1:B1)' },
      ],
    }),
  );
  assert.deepEqual(b.sheets[0].merges, ['A2:B2']);
  assert.deepEqual(b.sheets[0].freeze, { x: 1, y: 1 });
  assert.equal(b.sheets[0].cells.A1, '1/1/24');
  assert.equal(b.formats[1].background, '#AADDFF');
  assert.equal(b.sheets[0].cells.B1, '3');
  assert.equal(b.sheets[1].cells.A1, '88');
  assert.equal(b.sheets[1].formulas.C1, '=SUM(A1:B1)');
  await assert.rejects(
    editOffice(await xlsx(), {
      path: 'e.xlsx',
      edits: [{ sheet: 'Data', cell: 'B1', formula: '=WEBSERVICE(B2)' }],
    }),
  );
  assert.equal(parseCsv(Buffer.from('甲;乙\n"a;b";=123')).sheets[0].cells.A2, 'a;b');
  assert.equal(parseCsv(Buffer.from('\ufeff甲,乙\n1,2', 'utf16le')).sheets[0].cells.B1, '乙');
});
test('OfficeEdit restricts actual write root, links, lock files and metadata', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'office-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'a.docx');
  await writeFile(file, await docx());
  assert.equal(officeTarget(dir, 'a.docx').target, file);
  await symlink(file, join(dir, 'b.docx'));
  for (const path of ['b.docx', '../a.docx', '.git/a.docx', 'a.xls', '~$a.docx', file])
    assert.throws(() => officeTarget(dir, path));
  await link(file, join(dir, 'c.docx'));
  assert.throws(() => officeTarget(dir, 'a.docx'));
});
test('Conversion preflight accepts links, page fields and embedded charts while refusing automatic loads', async () => {
  await readOffice(await docx(), true);
  await readOffice(
    await archive({
      'word/document.xml': '<doc><instrText> TOC </instrText></doc>',
      'word/embeddings/chart.xlsx': await xlsx(),
    }),
    true,
  );
  for (const parts of [
    { 'word/vbaProject.bin': 'x' },
    { 'word/activeX/control.xml': '<part/>' },
    {
      'word/_rels/document.xml.rels':
        '<Relationships><Relationship Id="1" Type="image" Target="https://example.invalid" TargetMode="External"/></Relationships>',
    },
  ])
    await assert.rejects(readOffice(await archive(parts), true));
});

test(
  'Converter PATH discovery, non-PDF diagnostics and cache budget',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { prunePdfCache, conversionTools, convertDocument } =
      await import('../dist-electron/artifacts/office/high-fidelity-converter.js');
    const { utimes, readdir } = await import('node:fs/promises');
    const dir = await mkdtemp(join(tmpdir(), 'office-cache-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'soffice');
    await writeFile(path, '#!/bin/sh\necho html > source.pdf\n', { mode: 0o700 });
    const tool = conversionTools(dir).find((t) => t.path === path);
    assert.equal(tool.engine, 'soffice');
    const res = await convertDocument(await docx(), 'docx', dir, new AbortController().signal, [tool]);
    assert.equal(res.engine, 'none');
    assert.match(res.fallbackReason, /soffice.*有效 PDF/);
    for (const [n, i] of ['a', 'b', 'c'].entries()) {
      const file = join(dir, i.repeat(64) + '.pdf');
      await writeFile(file, 'pdf');
      await utimes(file, 10 + n, 10 + n);
    }
    await prunePdfCache(dir, 6);
    assert.deepEqual((await readdir(dir)).sort(), ['b'.repeat(64) + '.pdf', 'c'.repeat(64) + '.pdf', 'soffice']);
  },
);

test('MCP listing and execution reject stale, dispatch, unrelated and historical room authority', async (t) => {
  const { identity } = await import('../dist-electron/artifact-host/room-relocate.js');
  const { randomUUID } = await import('node:crypto');
  const { RoomCoordination } = await import('../dist-electron/artifact-host/room-coordination.js');
  const { WorkstreamService } = await import('../dist-electron/workstream/workstream-service.js');
  const { dispatchWorkstreamTool } = await import('../dist-electron/workstream/workstream-http.js');
  const { roomToolAllowed } = await import('../dist-electron/agent-drivers/room-tools.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'office-auth-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const roomId = randomUUID(),
    id = 'ws',
    artifact = 'report.md';
  const route = { root, proof: identity(root), artifact, roomId, state: 'ready', unknown: false };
  await writeFile(join(root, 'coordination.json'), JSON.stringify([[id, route]]));
  let writable = true,
    readOnly = false,
    mode = 'direct',
    active = true;
  const store = {
    getActiveWorkstreamId: () => id,
    getWorkstream: () => ({ repos: [{ rootPath: root }] }),
    isWorkstreamReadOnly: () => readOnly,
  };
  const service = {
    store,
    isDeleting: () => false,
    wakeQueue: { notifySessionIdle() {} },
    restoreOrchestratorSession() {},
    revokeCoordinator() {},
    officeCaller: WorkstreamService.prototype.officeCaller,
    context: WorkstreamService.prototype.context,
  };
  const ctrl = new RoomCoordination(
    root,
    service,
    {},
    { roomCoordinator: () => mode, roomOfficeTurn: () => (active ? 'turn' : undefined) },
  );
  ctrl.office = {
    run() {
      throw Error('unexpected file write');
    },
  };
  t.after(await ctrl.load());
  const endpoint = { roomId, root, writable: () => writable, artifact: () => artifact };
  const bound = ctrl.attach(endpoint, false);
  ctrl.bind(id, 'main');
  const main = { workstreamId: id, role: 'orchestrator', sessionId: 'main' };
  const reject = async (c = main) => {
    assert.ok(!service.context(c).tools.includes('OfficeEdit'));
    await assert.rejects(
      dispatchWorkstreamTool(service, c, 'OfficeEdit', {}),
      (e) => e.code === 'permission_denied',
    );
    await assert.rejects(ctrl.officeEdit({ id, session: c.sessionId }, {}), /无 Office/);
  };
  assert.ok(service.context(main).tools.includes('OfficeEdit'));
  await reject({ ...main, sessionId: 'other' });
  mode = 'dispatch';
  await reject();
  mode = 'direct';
  readOnly = true;
  await reject();
  readOnly = false;
  writable = false;
  await reject();
  writable = true;
  ctrl.attach({ ...endpoint, roomId: randomUUID() }, false);
  await reject();
  bound.focus();
  active = false;
  await assert.rejects(dispatchWorkstreamTool(service, main, 'OfficeEdit', {}), /无 Office/);
  for (const driver of ['claude', 'pi'])
    assert.equal(
      roomToolAllowed(
        driver,
        'read-only',
        root,
        root,
        'mcp__aha__OfficeEdit',
        {},
        { path: root, valid: () => true, invalidated: new AbortController().signal },
        ['OfficeEdit'],
      ),
      false,
    );
});

for (const epoch of ['0', 'false', '1', 'true', undefined]) {
  test('B4 date1904 ' + epoch, async (t) => {
    const values = [];
    const original = await sharedBook(epoch);
    const updated = await editOffice(original, {
      path: 'ledger.xlsx',
      edits: [{ sheet: 'Summary', cell: 'D8', value: 77 }],
    });
    for (const bytes of [original, updated]) {
      const {
        sheets: [sheet],
      } = await parseXlsx(bytes);
      const read = await readOffice(bytes);
      const serial = read(sheet.file, 'worksheet').children.find((n) => n.name === 'sheetData').children[0]
        .children[0].children[0].text;
      values.push([sheet.cells.A1, serial, sheet.cells.D8]);
    }
    t.diagnostic(JSON.stringify({ epoch, values }));
    const expected = epoch === '1' || epoch === 'true' ? '1/2/28' : '1/1/24';
    assert.deepEqual(values, [
      [expected, '45292', '8'],
      [expected, '45292', '77'],
    ]);
  });
}
test('B5 shared formula references, cached results and unresolved groups', async (t) => {
  const rows =
    '<row r="4"><c r="D4"><f t="shared" ref="D4:E5" si="1">A1+$B1+C$2+$D$3+SUM(B1:C2)+&quot;A1&quot;+\'Data 1\'!B2</f><v>8</v></c><c r="E4"><f t="shared" si="1"/><v>10</v></c></row>' +
    '<row r="5"><c r="E5"><f t="shared" si="1"/><v>15</v></c></row><row r="6"><c r="A6"><f t="shared" si="8"/><v>9</v></c><c r="B6"><f t="shared" si="0"/><v>5</v></c></row>';
  const bytes = await sharedBook('true', rows);
  const {
    sheets: [s],
  } = await parseXlsx(bytes);
  t.diagnostic(JSON.stringify({ formulas: s.formulas, cells: s.cells }));
  assert.equal(s.formulas.B2, '=C2+2');
  assert.equal(s.cells.B2, '4');
  assert.equal(s.formulas.E4, '=B1+$B1+D$2+$D$3+SUM(C1:D2)+"A1"+\'Data 1\'!C2');
  assert.equal(s.formulas.E5, '=B2+$B2+D$2+$D$3+SUM(C2:D3)+"A1"+\'Data 1\'!C3');
  assert.match(s.formulas.A6, /无法解析/);
  assert.match(s.formulas.B6, /无法解析/);
  assert.equal(s.cells.A6, '9');
  await assert.rejects(
    editOffice(bytes, { path: 'a.xlsx', edits: [{ sheet: 'Summary', cell: 'B2', value: 11 }] }),
    /共享/,
  );
});
const field = (parts) =>
  '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
  parts.map((t) => '<w:r><w:instrText>' + t + '</w:instrText></w:r>').join('') +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>';
for (const href of [
  'https://example.invalid/word',
  'https://example.invalid/hidden',
  'https://example.invalid/report',
  'mailto:info@example.invalid',
]) {
  test('B6 quoted hyperlink ' + href, async (t) => {
    const source = await wordSample(
      para('Before') +
        '<w:p><w:fldSimple w:instr=" HYPERLINK &quot;' +
        href +
        '&quot; "><w:r><w:t>Details</w:t></w:r></w:fldSimple></w:p>' +
        field([' HYPER', 'LINK "' + href + '" ']) +
        field(['TOC \\o "1-3"']) +
        field(['PAGE']),
    );
    await readOffice(source, true);
    const updated = await editOffice(source, { path: 'link.docx', edits: [{ blockIndex: 0, text: 'After' }] });
    await readOffice(updated, true);
    const doc = await parseDocx(updated);
    t.diagnostic(href + ' ' + JSON.stringify(doc.paragraphs));
    assert.deepEqual(doc.paragraphs.slice(0, 2), ['After', 'Details']);
  });
}
test('B6 complex fields retain automatic-load restrictions', async () => {
  for (const verb of [
    'RD',
    'LINK',
    'DDE',
    'DDEAUTO',
    'INCLUDEPICTURE',
    'INCLUDETEXT',
    'IMPORT',
    'MACROBUTTON',
    'DATABASE',
    'SUBSCRIBER',
  ]) {
    const source = await wordSample(field(['PAGE']) + field([verb.slice(0, 1), verb.slice(1) + ' "sample"']));
    await assert.rejects(readOffice(source, true), /禁止/);
  }
});
