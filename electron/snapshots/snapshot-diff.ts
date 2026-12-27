export type SnapshotEntry = { sha256: string; size: number; mode: number };
export type SnapshotManifest = {
  entries: Record<string, SnapshotEntry>;
  skippedLarge?: string[];
  ruleProof?: string;
  rulePaths?: Record<string, string>;
  rulesVersion?: number;
};
export type SnapshotChangeEntry = {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  binary?: boolean;
};

export function changedEntries(from: SnapshotManifest, to: SnapshotManifest): SnapshotChangeEntry[] {
  return [...new Set([...Object.keys(from.entries), ...Object.keys(to.entries)])].sort().flatMap((path) => {
    if (from.skippedLarge?.includes(path) || to.skippedLarge?.includes(path)) return [];
    const a = from.entries[path],
      b = to.entries[path];
    return a?.sha256 === b?.sha256 && a?.mode === b?.mode
      ? []
      : [{ path, status: !a ? ('added' as const) : !b ? ('deleted' as const) : ('modified' as const) }];
  });
}

export function isBinary(data: Buffer) {
  return data.includes(0);
}

export function unifiedFileDiff(
  path: string,
  oldData: Buffer | null,
  newData: Buffer | null,
  contextLines = 3,
) {
  if ((oldData && isBinary(oldData)) || (newData && isBinary(newData)))
    return { diff: `Binary files a/${path} and b/${path} differ\n`, binary: true };
  const before = oldData?.toString('utf8').split('\n') ?? [];
  const after = newData?.toString('utf8').split('\n') ?? [];
  if (oldData && before.at(-1) === '') before.pop();
  if (newData && after.at(-1) === '') after.pop();
  const prefix = `diff --git a/${path} b/${path}\n--- ${oldData ? `a/${path}` : '/dev/null'}\n+++ ${newData ? `b/${path}` : '/dev/null'}\n`;
  if (before.join('\n') === after.join('\n')) return { diff: '', binary: false };
  let prefixLines = 0;
  while (
    prefixLines < before.length &&
    prefixLines < after.length &&
    before[prefixLines] === after[prefixLines]
  )
    prefixLines++;
  let suffixLines = 0;
  while (
    suffixLines < before.length - prefixLines &&
    suffixLines < after.length - prefixLines &&
    before[before.length - 1 - suffixLines] === after[after.length - 1 - suffixLines]
  )
    suffixLines++;
  const context = Math.max(0, Math.min(50, contextLines));
  const from = Math.max(0, prefixLines - context);
  const oldTo = Math.min(before.length, before.length - suffixLines + context);
  const newTo = Math.min(after.length, after.length - suffixLines + context);
  const leading = before.slice(from, prefixLines).map((line) => ` ${line}`);
  const removed = before.slice(prefixLines, before.length - suffixLines).map((line) => `-${line}`);
  const added = after.slice(prefixLines, after.length - suffixLines).map((line) => `+${line}`);
  const trailing = before.slice(before.length - suffixLines, oldTo).map((line) => ` ${line}`);
  const hunk = `@@ -${oldTo > from ? from + 1 : from},${oldTo - from} +${newTo > from ? from + 1 : from},${newTo - from} @@\n`;
  return {
    diff: prefix + hunk + [...leading, ...removed, ...added, ...trailing].join('\n') + '\n',
    binary: false,
  };
}
