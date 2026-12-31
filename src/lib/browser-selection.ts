// Adapted from Orca 9632b2a32d1, src/renderer/src/components/browser-pane/annotate/grab/browser-multi-selection.ts
// Copyright (c) 2026 Lovecast Inc. MIT. See THIRD_PARTY_NOTICES.md.
import type { BrowserElement } from '../types';

export type SelectedElement = BrowserElement & { id: string; include: boolean; note: string };
export function elementSelectionKey(item: BrowserElement) {
  // Distinct redacted selectors must not toggle each other.
  return (
    item.source +
    '\n' +
    (item.selector.includes('[已过滤]') || item.selector.length >= 360 ? 'node:' + item.key : item.selector)
  );
}

export function toggleSelectedPayload(list: readonly SelectedElement[], item: BrowserElement, id: string) {
  const key = elementSelectionKey(item);
  const existing = list.findIndex((entry) => elementSelectionKey(entry) === key);
  if (existing !== -1) return { items: list.filter((_, i) => i !== existing), message: '已取消选择' };
  if (list.length >= 6) return { items: [...list], message: '一次最多选择 6 个元素' };
  if (list.reduce((n, i) => n + i.dataUrl.length, item.dataUrl.length) > 30 * 1024 * 1024)
    return { items: [...list], message: '选区图片过大，请先完成当前反馈' };
  return { items: [...list, { ...item, id, include: true, note: '' }], message: '' };
}

export function selectedElementChipLabel(item: BrowserElement) {
  const raw = item.name || item.text || item.selector;
  const compact = raw.replace(/\s+/g, ' ').trim();
  return compact.length > 32 ? Array.from(compact).slice(0, 29).join('') + '…' : compact;
}

export function elementSummary(item: BrowserElement, errors: string[]) {
  const { rect, viewport, styles, react } = item;
  return [
    '<' + item.tag + '> · ' + item.role,
    '选择器  ' + item.selector,
    item.name && '可访问名称  ' + item.name,
    item.text && '文本  ' + item.text,
    '视口  ' + viewport.width + ' × ' + viewport.height + ' px',
    '位置  (' +
      Math.round(rect.x) +
      ', ' +
      Math.round(rect.y) +
      ') · ' +
      Math.round(rect.width) +
      ' × ' +
      Math.round(rect.height) +
      ' px',
    '样式  ' +
      Object.entries(styles)
        .map(([k, v]) => k + '=' + v.slice(0, 64))
        .join(' · '),
    react?.components && 'React 候选  ' + react.components,
    react?.source && '源码候选  ' + react.source,
    ...errors.map((e) => '控制台错误  ' + e),
  ]
    .filter(Boolean)
    .join('\n');
}

// Notes refer to immutable picks. A visual reorder must not silently redirect [1] to another element.
export interface PageNote {
  id: string;
  elements: string[];
  question: boolean;
  text: string;
}
export function noteNumbers(note: PageNote, items: readonly SelectedElement[]) {
  return items.flatMap((item, i) => (note.elements.includes(item.id) ? ['[' + (i + 1) + ']'] : [])).join(' ');
}
export function reorderReferences(
  text: string,
  before: readonly SelectedElement[],
  after: readonly SelectedElement[],
) {
  return text.replace(/\[([1-6])\]/g, (token, n) => {
    const old = before[Number(n) - 1];
    if (!old) return token;
    const index = after.findIndex((x) => x.id === old.id);
    return index < 0 ? '[已移除]' : '[' + (index + 1) + ']';
  });
}
export function remapNotes(
  notes: readonly PageNote[],
  before: readonly SelectedElement[],
  after: readonly SelectedElement[],
) {
  return notes.flatMap((note) => {
    const elements = note.elements.filter((id) => after.some((x) => x.id === id));
    return elements.length ? [{ ...note, elements, text: reorderReferences(note.text, before, after) }] : [];
  });
}
