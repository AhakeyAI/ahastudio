// Shared File Space tab memory: per-document drafts, selection across unmounts, sent-comment marks.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/workstream-docs-state.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const s = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

test('docs view state: selection, folding and drafts are kept per Workstream', () => {
  let notified = 0;
  const off = s.docsViewStore.subscribe(() => { notified += 1; });
  assert.equal(s.docsViewStore.get('ws_1'), s.docsViewStore.get('ws_2'), 'an untouched Workstream returns one stable snapshot');
  s.docsViewStore.update('ws_1', { selectedPath: 'plan.md' });
  s.docsViewStore.setCollapsed('ws_1', 'system/overflow', false);
  assert.equal(notified, 2);
  off();
  assert.equal(s.docsViewStore.get('ws_1').selectedPath, 'plan.md');
  assert.deepEqual(s.docsViewStore.get('ws_1').collapsed, { 'system/overflow': false });
  assert.equal(s.docsViewStore.get('ws_2').selectedPath, null);
});

test('comment drafts belong to the document they were typed on', () => {
  const draft = (path) => s.docDraft(s.docsViewStore.get('ws_d'), path);
  s.setDocDraft('ws_d', 'plan.md', { body: 'about the plan', anchor: 'Risks' });
  assert.deepEqual(draft('setup-notes/env.md'), { body: '', anchor: '' });
  assert.equal(draft('PLAN.md').body, 'about the plan');

  // Text typed while the comment was being saved survives; an unchanged draft is cleared.
  const submitted = draft('plan.md');
  s.setDocDraft('ws_d', 'plan.md', { body: 'about the plan, and more', anchor: 'Risks' });
  s.clearSubmittedDraft('ws_d', 'plan.md', submitted);
  assert.equal(draft('plan.md').body, 'about the plan, and more');
  s.clearSubmittedDraft('ws_d', 'plan.md', draft('plan.md'));
  assert.deepEqual(s.docsViewStore.get('ws_d').drafts, {});
});

test('sent comments: survive a restart, merge with other windows, stay bounded, tolerate bad storage', () => {
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  s.mergeSentCommentIds(storage, new Set(), ['c1']);
  const merged = s.mergeSentCommentIds(storage, new Set(), ['c2']);
  assert.deepEqual([...merged], ['c1', 'c2']);
  assert.deepEqual(s.loadSentCommentIds(storage), ['c1', 'c2']);
  const many = s.mergeSentCommentIds(storage, merged, Array.from({ length: 2_500 }, (_, i) => `n${i}`));
  assert.equal(many.size, 2_000);
  assert.ok(many.has('n2499') && !many.has('c1'));

  values.set(s.SENT_COMMENTS_STORAGE_KEY, '{broken');
  assert.deepEqual(s.loadSentCommentIds(storage), []);
  const full = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
  assert.deepEqual([...s.mergeSentCommentIds(full, new Set(['c1']), ['c2'])], ['c1', 'c2']);
});
