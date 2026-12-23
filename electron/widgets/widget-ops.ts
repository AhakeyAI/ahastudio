// State changes of an HTML widget as small JSON ops, applied by the host and, for optimistic drawing, in the frame.
// The op shapes and their refusals follow Pi Roam's html-widgets plugin (https://github.com/earendil-works/pi,
// apps/roam/plugins/html-widgets/store.ts). Copyright (c) 2026 Earendil Inc. — MIT License. See THIRD_PARTY_NOTICES.md.

export type WidgetStateValue = Record<string, unknown>;
export type StatePath = (string | number)[];
/** `s` sets a value, `d` deletes one, `p` splices an array (at, remove, items). */
export type WidgetOp =
  | ['s', StatePath, unknown]
  | ['d', StatePath]
  | ['p', StatePath, number, number, unknown[]];

/**
 * `state` with `ops` applied in order, all or none: the given value is never changed. Its source text runs inside the
 * frame too (`widget-frame.ts`), so it must stay self-contained: no imports, no module-level names.
 */
export function applyWidgetOps(state: WidgetStateValue, ops: readonly unknown[]): WidgetStateValue {
  const refuse = (detail: string): never => { throw new Error('widget state: ' + detail); };
  const isIndex = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const next = JSON.parse(JSON.stringify(state)) as WidgetStateValue;
  const walk = (path: readonly (string | number)[]): any => {
    let here: any = next;
    for (const segment of path) {
      if (typeof here !== 'object' || here === null || (Array.isArray(here) && !isIndex(segment)) || !Object.hasOwn(here, segment)) {
        refuse('nothing at ' + JSON.stringify(path));
      }
      here = here[segment];
    }
    if (typeof here !== 'object' || here === null) refuse('nothing to change at ' + JSON.stringify(path));
    return here;
  };
  for (const op of ops as any[]) {
    if (!Array.isArray(op) || !Array.isArray(op[1])) refuse('an op is [verb, path, ...]');
    const [verb, path] = op as [unknown, unknown[]];
    for (const segment of path) {
      if (typeof segment !== 'string' && !isIndex(segment)) refuse('a path holds keys and indexes only');
      if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') refuse('that key is not allowed');
    }
    if (verb === 'p') {
      const list = walk(path as StatePath);
      const [, , at, remove, items] = op as unknown[];
      if (!Array.isArray(list)) refuse('no array at ' + JSON.stringify(path));
      if (!isIndex(at) || !isIndex(remove) || at + remove > list.length || !Array.isArray(items)) refuse('the splice does not fit');
      const tail = list.splice(at as number);
      for (const item of items as unknown[]) list.push(item);
      for (const item of tail.slice(remove as number)) list.push(item);
      continue;
    }
    if (verb !== 's' && verb !== 'd') refuse('unknown op ' + String(verb));
    if (!path.length) refuse('a change cannot replace the whole state');
    const key = path[path.length - 1] as string | number;
    const parent = walk(path.slice(0, -1) as StatePath);
    if (Array.isArray(parent) && (!isIndex(key) || key > parent.length)) refuse('no element at ' + JSON.stringify(path));
    if (verb === 's') {
      if (op.length !== 3 || op[2] === undefined) refuse('a set needs a value');
      parent[key] = op[2];
    } else if (!Array.isArray(parent)) delete parent[key];
    else if ((key as number) < parent.length) parent.splice(key as number, 1);
    else refuse('no element at ' + JSON.stringify(path));
  }
  // Values an op shares with its caller must not stay linked to the new state.
  return JSON.parse(JSON.stringify(next)) as WidgetStateValue;
}

/** The ops that turn `before` into `after` (both plain JSON). Self-contained for the same reason. */
export function diffWidgetState(before: WidgetStateValue, after: WidgetStateValue): WidgetOp[] {
  const ops: WidgetOp[] = [];
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  const same = (a: unknown, b: unknown): boolean => {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => same(item, b[index]));
    if (!isObject(a) || !isObject(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
  };
  const visit = (path: StatePath, a: unknown, b: unknown): void => {
    if (same(a, b)) return;
    if (isObject(a) && isObject(b)) {
      for (const key of Object.keys(a)) if (!Object.hasOwn(b, key)) ops.push(['d', [...path, key]]);
      for (const key of Object.keys(b)) {
        if (Object.hasOwn(a, key)) visit([...path, key], a[key], b[key]);
        else ops.push(['s', [...path, key], b[key]]);
      }
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      let head = 0;
      while (head < a.length && head < b.length && same(a[head], b[head])) head += 1;
      let tail = 0;
      while (tail < a.length - head && tail < b.length - head && same(a[a.length - 1 - tail], b[b.length - 1 - tail])) tail += 1;
      if (a.length === b.length && a.length - head - tail === 1) visit([...path, head], a[head], b[head]);
      else ops.push(['p', path, head, a.length - head - tail, b.slice(head, b.length - tail)]);
      return;
    }
    ops.push(['s', path, b]);
  };
  visit([], before, after);
  return ops;
}
