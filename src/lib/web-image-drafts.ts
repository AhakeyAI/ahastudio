import type { WebImageDraft } from '../types';

// Session-scoped capability, deliberately outside the string composer and persisted drafts.
const rows = new Map<string, readonly WebImageDraft[]>();
const listeners = new Set<() => void>();
const empty: readonly WebImageDraft[] = [];
const reservations = new Map<string, number>();
const length = (items: readonly WebImageDraft[]) => items.reduce((n, i) => n + i.dataUrl.length + (i.summary?.length ?? 0), 0);
const capacity = () =>
  96 * 1024 * 1024 -
  [...rows.values()].reduce((n, items) => n + length(items), 0) -
  [...reservations.values()].reduce((n, v) => n + v, 0);
const publish = (id: string, next: readonly WebImageDraft[]) => {
  if (next.length) rows.set(id, next);
  else rows.delete(id);
  listeners.forEach((f) => f());
};
export const webImageDrafts = {
  subscribe(f: () => void) {
    listeners.add(f);
    return () => {
      listeners.delete(f);
    };
  },
  get(id?: string) {
    return id ? (rows.get(id) ?? empty) : empty;
  },
  reserve(id: string) {
    if (reservations.has(id)) throw Error('正在取回这条消息');
    const budget = Math.min(32 * 1024 * 1024, capacity());
    reservations.set(id, budget);
    return { budget, release: () => reservations.delete(id) };
  },
  append(id: string, items: readonly WebImageDraft[]) {
    if (reservations.has(id)) throw Error('正在取回排队消息，请稍后添加');
    const current = rows.get(id) ?? empty;
    if (!id || items.some((i) => i.sessionId !== id)) throw Error('对话已改变，请重新选择');
    const next = [...new Map([...current, ...items].map((i) => [i.id, i])).values()];
    if (next.length > 6 || length(next) > 32 * 1024 * 1024)
      throw Error('当前草稿的网页图片过多，请先发送或移除部分图片');
    if (length(next) - length(current) > capacity()) throw Error('临时图片占用过多，请先清理其他对话里的网页引用');
    publish(id, next);
  },
  remove(id: string, keys: string[]) {
    publish(
      id,
      (rows.get(id) ?? empty).filter((i) => !keys.includes(i.id)),
    );
  },
  drop(id: string) {
    if (rows.has(id)) publish(id, empty);
  },
};
