import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AppState } from '../persistence/sqlite/client.js';
import { syncDirectoryDurablySync } from '../persistence/durable-file-write.js';
import { StorageError } from '../persistence/sqlite/errors.js';
import { recoverInterruptedGuardedFileOperation } from '../persistence/atomic-file-publication.js';
import { nodeMemoryFilesystem, type MemoryFilesystem } from './memory-fs.js';
import { memoryHistoryRow, redacted, type MemoryAuthor, type MemoryHistory, type MemoryHistoryRow } from './memory-history.js';
import { isEmptyMemoryChange, type MemoryChange } from './memory-lines.js';
import { salvageSchema } from './memory-salvage-store.js';
import { TIDY_UP_FAILURES } from './tidy-up.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

async function checkedPath(root: string, name: string) {
  if (!name.endsWith('.md')) throw new Error('memory_invalid_path');
  return checkedLocalPath(root, name);
}

async function checkedLocalPath(root: string, name: string) {
  const path = resolve(root, name);
  const local = relative(root, path);
  if (isAbsolute(name) || isAbsolute(local) || local.split(sep)[0] === '..') throw new Error('memory_invalid_path');
  let part = root;
  for (const segment of ['', ...local.split(sep)]) {
    part = join(part, segment);
    try { if ((await lstat(part)).isSymbolicLink()) throw new Error('memory_link_refused'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return path;
}

// These two files were live metadata inside a SQLite Profile, never pre-Profile stores.
// Validate the whole set before committing. An unreadable record must not become an empty one.
export async function initializeMemoryState(db: AppState, root: string) {
  if (await db.readJournal() !== undefined) return;
  const optional = async <T>(read: Promise<T>) => read.catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  async function parse<T>(name: string, schema: z.ZodType<T>) {
    // The previous writer could crash between moving the original aside and linking
    // its replacement. Prefer the published name, otherwise read the held original.
    for (const suffix of ['', '.aha-guarded']) {
      const path = await checkedLocalPath(root, name + suffix);
      const stat = await optional(lstat(path));
      if (!stat) continue;
      try {
        if (!stat.isFile()) throw new Error('memory_invalid_file');
        return schema.parse(JSON.parse(await readFile(path, 'utf8')));
      } catch {
        throw new Error(`无法读取记忆状态文件 ${relative(root, path)}，请修复文件后重试，或从备份恢复。`);
      }
    }
    return null;
  }
  const journal = await parse('journal-state.json', z.object({ version: z.literal(1), since: z.int().nonnegative() }));
  const since = journal?.since ?? null;
  const folder = await checkedLocalPath(root, 'salvage');
  const files = await optional(readdir(folder)) ?? [];
  const names = new Set(files.map(name => name.replace(/\.aha-guarded$/, '')));
  const records = [];
  for (const name of names) {
    const scope = name.slice(0, -5);
    if (!name.endsWith('.json') || !z.uuid().safeParse(scope).success) continue;
    const document = await parse(join('salvage', name), salvageSchema);
    if (!document) throw new Error(`读取期间记忆状态文件 ${name} 已变化，请重试。`);
    records.push({ scope, document });
  }
  await db.initializeMemory({ since, records });
}

type Intent = Parameters<AppState['beginFile']>[0];

type ResolveConflict = (path: string, missing: boolean) => Promise<boolean>;

/** Shared by startup and live I/O failures. Never infer success from a thrown rename. */
async function reconcile(db: AppState, fs: MemoryFilesystem, root: string, op: Intent, accept?: ResolveConflict) {
  const path = await checkedPath(root, op.path);
  recoverInterruptedGuardedFileOperation(path);
  const text = await fs.readText(path);
  const actual = text === null ? null : hash(text);
  if (actual !== op.before && actual !== op.after) {
    if (!await accept?.(op.path, text === null)) return 'conflict';
    // Never discard an intent for bytes different from the ones the person accepted.
    if (await fs.readText(await checkedPath(root, op.path)) !== text) return 'conflict';
  }
  syncDirectoryDurablySync(dirname(path));
  const applied = actual === op.after;
  await db.finishFile({ id: op.id, applied });
  return applied ? 'applied' : 'unchanged';
}

/** Only acknowledge publications proven by the bytes. Never replay a write over an editor. */
export async function recoverMemory(db: AppState, root: string, accept?: ResolveConflict) {
  const conflicts: string[] = [];
  for (const op of await db.pendingFiles()) {
    if (await reconcile(db, nodeMemoryFilesystem, root, op, accept) === 'conflict') conflicts.push(op.path);
  }
  await db.recoverTidy({ now: Date.now(), message: TIDY_UP_FAILURES.unfinished });
  return conflicts;
}

export function sqliteMemory(db: AppState, root: string, raw: MemoryFilesystem, now: () => number, secrets: () => readonly string[]) {
  const undone = new Map<string, Set<string>>();
  const pending = new Map<string, Promise<void>>();
  function ordered<T>(path: string, work: () => Promise<T>) {
    const run = (pending.get(path) ?? Promise.resolve()).then(work);
    const tail = run.then(() => undefined, () => undefined);
    pending.set(path, tail);
    void tail.then(() => { if (pending.get(path) === tail) pending.delete(path); });
    return run;
  }
  function receipt(by: MemoryAuthor, change: MemoryChange): MemoryHistoryRow {
    return { id: randomUUID(), at: now(), ...redacted(by, change, secrets()) };
  }
  // A failure can also prevent the first verification read or receipt commit. Retry that
  // check before the next write in this process, without touching another writer's intent.
  const uncertain = new Map<string, Intent>();
  function completed(key: string, op: Intent, applied: boolean) {
    uncertain.delete(key);
    const by = op.row?.by;
    if (applied && by?.kind === 'undo' && by.of) undone.get(op.scope)?.add(by.of);
    return applied;
  }
  async function resolveIntent(key: string, op: Intent) {
    const result = await reconcile(db, raw, root, op);
    if (result === 'conflict') throw new StorageError('CONFLICT', 'Memory file changed outside the application');
    return completed(key, op, result === 'applied');
  }
  function publish(input: string, expected: string | null | undefined, after: string, row: MemoryHistoryRow | null, scope = '', salvage?: Intent['salvage']) {
    const name = relative(root, resolve(input));
    const key = process.platform === 'win32' ? name.toLowerCase() : name;
    return ordered(key, async () => {
      const prior = uncertain.get(key);
      if (prior) await resolveIntent(key, prior);
      const path = await checkedPath(root, name);
      const before = expected === undefined ? await raw.readText(path) : expected;
      const op = { id: randomUUID(), path: name, scope, before: before === null ? null : hash(before), after: hash(after), row, salvage };
      await db.beginFile(op);
      uncertain.set(key, op);
      let applied: boolean;
      try {
        applied = before === null ? await raw.writeText(path, after, { exclusive: true }) : await raw.replaceText(path, before, after);
      } catch (error) {
        if (!await resolveIntent(key, op)) throw error;
        return true;
      }
      if (applied) syncDirectoryDurablySync(dirname(path));
      await db.finishFile({ id: op.id, applied });
      return completed(key, op, applied);
    });
  }
  const fs: MemoryFilesystem = {
    ...raw,
    replaceText: (path, before, next) => publish(path, before, next, null),
    writeText: (path, text, options) => publish(path, options?.exclusive ? null : undefined, text, null),
  };
  const history: MemoryHistory = {
    publish: (scope, path, current, next, by, change, salvage) =>
      publish(path, current, next, isEmptyMemoryChange(change) ? null : receipt(by, change), scope, salvage),
    append: async (scope, by, change, salvage) => {
      const row = isEmptyMemoryChange(change) ? null : receipt(by, change);
      if (row || salvage) await db.appendHistory({ scope, row, salvage });
    },
    list: async scope => {
      const entries: MemoryHistoryRow[] = [];
      let before: number | undefined;
      for (;;) {
        const page = await db.history({ scope, before });
        for (const item of page) entries.push(memoryHistoryRow.parse(item.row));
        if (page.length < 100) break;
        before = page[page.length - 1].seq;
      }
      undone.set(scope, new Set(entries.flatMap(row => row.by.kind === 'undo' ? [row.by.of] : [])));
      return entries;
    },
    undoneKnown: (scope, id) => undone.get(scope)?.has(id),
    settled: async () => { while (pending.size) await Promise.all(pending.values()); },
  };
  return { fs, history };
}
