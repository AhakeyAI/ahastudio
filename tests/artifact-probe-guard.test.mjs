import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bounded,
  captureRect,
  confirmCapture,
  parseReply,
  recallTarget,
  safeSourceTitle,
} from '../dist-electron/artifacts/probe-guard.js';

const m = {
  r: { x: 2, y: 2, width: 10, height: 10 },
  viewport: { width: 40, height: 30 },
  visible: true,
  revision: 1,
};
test('window titles allow business words but reject invisible characters and invalid lengths', () => {
  for (const title of ['password', 'ｔｏｋｅｎ', '验证码', '密码 TOKEN=fixture']) assert.ok(safeSourceTitle(title));
  for (const title of [' ', 'api\u200b-key', 'x\n', 'a'.repeat(201)]) assert.equal(safeSourceTitle(title), false);
});

test('malformed web replies are rejected', () => {
  for (const value of [
    { ...m, html: 'x' },
    { ...m, r: { ...m.r, z: 1 } },
    { ...m, revision: NaN },
  ])
    assert.throws(() => parseReply('measure', value));
  assert.throws(() => parseReply('poll', { cancelled: true, items: [] }));
  assert.throws(() => parseReply('constructor', true));
});
test('web selection accepts design identifiers and visible keywords, never arbitrary fields', () => {
  const label = 'TOKEN123 · Secret';
  const anchor = 'DESK-COLLECTION:' + label;
  const item = {
    id: 't0',
    key: anchor,
    role: 'button',
    label,
    classes: ['desk-lamp-card', 'color-token'],
    path: [1, 2],
    x: 1,
    y: 0,
    selected: null,
  };
  const value = { kind: 'area', r: m.r, label, anchor, items: [item] };
  assert.deepEqual(parseReply('poll', value), value);
  assert.throws(() => parseReply('poll', { ...value, items: [{ ...item, value: 'not a label' }] }));
  assert.throws(() => parseReply('poll', { ...value, items: [{ ...item, classes: ['a'.repeat(257)] }] }));
});
test('capture timeout stays distinct from geometry errors', async () => {
  await assert.rejects(bounded(new Promise(() => {}), 5), { reasonCode: 'timeout', message: /未响应/ });
  assert.throws(() => captureRect({ ...m, visible: false }, 1), { reasonCode: 'viewport' });
});
test('capture stays within viewport, pixel budget, revision and zoom while tolerating small movement', () => {
  assert.deepEqual(captureRect(m, 2), { x: 4, y: 4, width: 20, height: 20 });
  for (const factor of [NaN, Infinity, 0, -1, 5.1]) assert.throws(() => captureRect(m, factor));
  for (const change of [
    { r: { ...m.r, width: 0 } },
    { visible: false },
    { r: { ...m.r, x: -1 } },
    { r: { ...m.r, y: 21 } },
  ])
    assert.throws(() => captureRect({ ...m, ...change }, 1));
  const huge = { width: 8000, height: 6000 };
  assert.throws(() => captureRect({ ...m, viewport: huge, r: { x: 0, y: 0, ...huge } }, 1));
  confirmCapture(m, m, 1, 1);
  confirmCapture(m, { ...m, r: { ...m.r, x: 3, y: 1.25 } }, 1, 1);
  assert.throws(() =>
    confirmCapture(m, { ...m, viewport: { ...m.viewport, width: 11 }, r: { ...m.r, x: 1 } }, 1, 1),
  );
  assert.throws(() => confirmCapture(m, m, 1, 2));
  assert.throws(() => confirmCapture(m, { ...m, revision: 2 }, 1, 1));
  assert.throws(() => confirmCapture(m, { ...m, r: { ...m.r, x: 4 } }, 1, 1));
});

test('bounded web tracking survives recall without leaking host fields or breaking legacy records', () => {
  const key = '[[1,2],"DIV"]';
  const target = { kind: 'area', label: 'DIV', anchor: key, items: [{ id: 't0', key, role: 'DIV' }] };
  const legacy = { ...target, offset: m.r };
  assert.deepEqual(recallTarget(legacy), legacy);
  const run = { child: 3, start: 8, end: 24, stamp: 12345 };
  const text = { kind: 'text', runs: [run] };
  const space = { kind: 'space', stamp: 123, rect: { x: 0.1, y: 0, width: 0.75, height: 1 } };
  const partial = { kind: 'element', stamp: 456, part: { x: 0.4, y: 0.375, width: 0.2, height: 0.25 } };
  const tracking = { margins: [0, 2.5, 4, 8], leaves: [text] };
  for (const leaf of [text, space, partial, { kind: 'element', stamp: 456 }]) {
    const value = { ...target, tracking: { ...tracking, leaves: [leaf] } };
    assert.deepEqual(
      recallTarget({ ...value, screenshot: 'ignore', items: [{ ...target.items[0], path: [1] }] }),
      value,
    );
  }
  for (const patch of [
    { margins: [0, -1, 0, 0] },
    { margins: [0, 0, 0, 9] },
    { margins: [1] },
    { leaves: [] },
    { leaves: [text, text] },
    { leaves: [{ ...text, runs: Array(97).fill(run) }] },
    ...[{ x: -1 }, { y: 0.9 }, { x: 0.9 }, { width: 0 }, { height: Infinity }, { extra: 'unexpected' }].map(
      (change) => ({ leaves: [{ ...partial, part: { ...partial.part, ...change } }] }),
    ),
    { leaves: [{ ...space, rect: { ...space.rect, x: Infinity } }] },
    { leaves: [{ ...space, rect: { ...space.rect, width: 3 } }] },
    ...[
      { child: -1 },
      { start: 24 },
      { start: 0.5 },
      { stamp: -1 },
      { end: 1e9 },
      { source: 'unrelated' },
    ].map((change) => ({ leaves: [{ ...text, runs: [{ ...run, ...change }] }] })),
  ]) {
    assert.throws(() => recallTarget({ ...target, tracking: { ...tracking, ...patch } }), {
      reasonCode: 'invalid_reply',
    });
  }
});
