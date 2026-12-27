import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bounded,
  captureRect,
  confirmCapture,
  parseReply,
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
