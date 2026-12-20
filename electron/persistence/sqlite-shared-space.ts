import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import type { BoardInput, OrchestrationState, SharedDocRecord, SharedWriteIntent } from './sqlite/client.js';
import { StorageError } from './sqlite/errors.js';
import { assertHardLinkPublicationSupported, publishFileWithoutOverwrite, recoverInterruptedGuardedFileOperation } from './atomic-file-publication.js';
import { syncDirectoryDurablySync, writeTempFileDurable } from './durable-file-write.js';
import { renameFileWithWindowsRetry } from '../shared/windows-retry-file-operations.js';
import { sharedSpacePathProblem, sharedSpaceWorkstreamProblem } from './shared-space-paths.js';

// Main-process coordinator for Shared Space document bodies under `<profile>/shared-space/<workstreamId>/`.
// runtime.db holds the document metadata and a durable write intent (expected old hash, new hash); the
// bytes are staged, fsynced and published here between two worker commands, never inside a transaction.
// The outcome of an interrupted write is decided only by the bytes on disk: the new hash finishes it, the
// old hash drops it, anything else is an outside edit that is kept while our bytes go to `.conflicts/`.

export type SharedWriteResult =
  | { ok: true; doc: SharedDocRecord }
  | { ok: false; code: 'version_conflict'; currentVersion: number }
  | { ok: false; code: 'conflict'; currentVersion: number; conflictCopy: string | null; doc: SharedDocRecord | null };

export interface SharedWriteInput {
  workstreamId: string; path: string; content: Uint8Array | string; mime: string; actor: string;
  /** Required to replace an existing document; omit or 0 to create one. */
  expectedVersion?: number;
  board?: BoardInput | null;
}

type Outcome =
  | { kind: 'applied'; doc: SharedDocRecord }
  | { kind: 'unchanged'; currentVersion: number }
  | { kind: 'conflict'; currentVersion: number; conflictCopy: string | null; doc: SharedDocRecord | null };

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function fileInfo(path: string) {
  try {
    const bytes = await readFile(path);
    return { sha256: sha256(bytes), sizeBytes: bytes.length };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function sqliteSharedSpace(db: OrchestrationState, sharedSpaceRoot: string, options: { now?: () => number } = {}) {
  const root = resolve(sharedSpaceRoot);
  const now = options.now ?? Date.now;
  const pending = new Map<string, Promise<unknown>>();

  function ordered<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (pending.get(key) ?? Promise.resolve()).then(work);
    const tail = run.then(() => undefined, () => undefined);
    pending.set(key, tail);
    void tail.then(() => { if (pending.get(key) === tail) pending.delete(key); });
    return run;
  }

  /** Absolute path of a document; refuses links anywhere between the profile asset root and the file. */
  function target(workstreamId: string, path: string) {
    const problem = sharedSpacePathProblem(path);
    if (problem) throw new StorageError('CONSTRAINT', `Invalid shared-space path (${problem})`);
    return contained(workstreamId, path.split('/'), false);
  }

  /** `segments` are already validated host or document path segments below one Workstream's folder. */
  function contained(workstreamId: string, segments: string[], create: boolean) {
    const problem = sharedSpaceWorkstreamProblem(workstreamId);
    if (problem) throw new StorageError('CONSTRAINT', `Invalid shared-space target (${problem})`);
    let part = root;
    for (const segment of [workstreamId, ...segments]) {
      noLink(part);
      part = join(part, segment);
    }
    noLink(part);
    if (create) mkdirSync(dirname(part), { recursive: true, mode: 0o700 });
    return part;
  }

  function noLink(path: string) {
    try {
      if (lstatSync(path).isSymbolicLink()) throw new StorageError('PERMISSION', 'Links are not followed inside the shared space');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  function stagingPath(op: Pick<SharedWriteIntent, 'workstreamId' | 'staging'>) {
    return contained(op.workstreamId, op.staging.split('/'), true);
  }

  /** Derived from the intent alone, so a retry or a restart finds a copy an earlier attempt already moved. */
  function conflictName(op: SharedWriteIntent) {
    const dir = posix.dirname(op.path);
    const base = posix.basename(op.path);
    const dot = base.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ''];
    return `.conflicts/${dir === '.' ? '' : `${dir}/`}${stem}.conflict-${op.createdAt}-${op.id.slice(0, 8)}${ext}`;
  }

  /** Swap the target only when its bytes still hash to `before`; false leaves any outside version in place. */
  async function publish(staging: string, file: string, before: string | null) {
    recoverInterruptedGuardedFileOperation(file);
    if (before === null) {
      if (!publishFileWithoutOverwrite(staging, file)) return false;
      syncDirectoryDurablySync(dirname(file));
      return true;
    }
    const held = `${file}.aha-guarded`;
    // Without hard links the old bytes could not be put back after the swap; fail before moving them.
    assertHardLinkPublicationSupported(staging, file);
    try {
      renameFileWithWindowsRetry(file, held);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    try {
      if ((await fileInfo(held))?.sha256 !== before) {
        recoverInterruptedGuardedFileOperation(file);
        return false;
      }
      if (!publishFileWithoutOverwrite(staging, file)) {
        rmSync(held, { force: true });
        return false;
      }
      syncDirectoryDurablySync(dirname(file));
      rmSync(held, { force: true });
      return true;
    } catch (error) {
      recoverInterruptedGuardedFileOperation(file);
      throw error;
    }
  }

  /** Settles one intent from the bytes on disk. Shared by live failures and startup recovery. */
  async function reconcile(op: SharedWriteIntent): Promise<Outcome> {
    const file = target(op.workstreamId, op.path);
    recoverInterruptedGuardedFileOperation(file);
    const disk = await fileInfo(file);
    const staging = stagingPath(op);
    // When the new bytes equal the old ones the disk cannot show whether we published; settle as unchanged.
    if (disk?.sha256 === op.after && op.after !== op.before) {
      const { doc } = await db.finishSharedWrite({ id: op.id, at: now() });
      rmSync(staging, { force: true });
      return { kind: 'applied', doc };
    }
    if ((disk?.sha256 ?? null) === op.before) {
      const { currentVersion } = await db.abortSharedWrite({ id: op.id, outcome: 'unchanged', disk: null, at: now() });
      rmSync(staging, { force: true });
      return { kind: 'unchanged', currentVersion };
    }
    let conflictCopy: string | null = null;
    const name = conflictName(op);
    const copy = contained(op.workstreamId, name.split('/'), true);
    if ((await fileInfo(staging))?.sha256 === op.after) {
      renameFileWithWindowsRetry(staging, copy);
      syncDirectoryDurablySync(dirname(copy));
      conflictCopy = name;
    } else if ((await fileInfo(copy))?.sha256 === op.after) {
      conflictCopy = name;
    }
    const result = await db.abortSharedWrite({ id: op.id, outcome: 'conflict', disk, conflictCopy, at: now() });
    rmSync(staging, { force: true });
    return { kind: 'conflict', currentVersion: result.currentVersion, conflictCopy, doc: result.doc };
  }

  function result(outcome: Outcome): SharedWriteResult {
    if (outcome.kind === 'applied') return { ok: true, doc: outcome.doc };
    if (outcome.kind === 'unchanged') return { ok: false, code: 'version_conflict', currentVersion: outcome.currentVersion };
    return { ok: false, code: 'conflict', currentVersion: outcome.currentVersion, conflictCopy: outcome.conflictCopy, doc: outcome.doc };
  }

  return {
    async write(input: SharedWriteInput): Promise<SharedWriteResult> {
      const file = target(input.workstreamId, input.path);
      const key = `${input.workstreamId}\u0000${input.path.toLowerCase()}`;
      return ordered(key, async () => {
        const bytes = typeof input.content === 'string' ? Buffer.from(input.content, 'utf8') : Buffer.from(input.content);
        const id = randomUUID().replace(/-/g, '');
        const begun = await db.beginSharedWrite({
          id, workstreamId: input.workstreamId, path: input.path, mime: input.mime, sizeBytes: bytes.length, sha256: sha256(bytes),
          actor: input.actor, expectedVersion: input.expectedVersion, newDocId: `doc_${id.slice(0, 12)}`, at: now(), board: input.board ?? null,
        });
        if (!begun.ok) return { ok: false, code: 'version_conflict', currentVersion: begun.currentVersion };
        const op = begun.intent;
        // An existing document keeps its stored spelling of the path.
        const destination = op.path === input.path ? file : target(op.workstreamId, op.path);
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
        const staging = stagingPath(op);
        // Staged bytes stay while the intent is unsettled so startup recovery can still keep them as a conflict copy.
        let settled = false;
        try {
          await writeTempFileDurable(staging, bytes, 0o600);
          if (await publish(staging, destination, op.before)) {
            const { doc } = await db.finishSharedWrite({ id, at: now() });
            settled = true;
            return { ok: true, doc };
          }
          const outcome = await reconcile(op);
          settled = true;
          return result(outcome);
        } catch (error) {
          // Never infer the outcome from a thrown step; the bytes decide, and an unknown outcome stays pending.
          let outcome: Outcome;
          try { outcome = await reconcile(op); } catch { throw error; }
          settled = true;
          if (outcome.kind === 'unchanged') throw error;
          return result(outcome);
        } finally {
          if (settled) rmSync(staging, { force: true });
        }
      });
    },

    /**
     * Deletes a document: the row goes first (authoritative), then the bytes and the UI version snapshots.
     * Runs in the same per-path order as writes so it never interleaves with a publish.
     */
    async remove(input: { workstreamId: string; path: string; expectedVersion?: number; board?: BoardInput | null }) {
      const key = `${input.workstreamId}\u0000${input.path.toLowerCase()}`;
      return ordered(key, async () => {
        const removed = await db.deleteSharedDoc({ workstreamId: input.workstreamId, path: input.path,
          ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}), at: now(), board: input.board ?? null });
        if (!removed.ok) return removed;
        try {
          const file = target(input.workstreamId, removed.doc.path);
          recoverInterruptedGuardedFileOperation(file);
          rmSync(file, { force: true });
          syncDirectoryDurablySync(dirname(file));
        } catch (error) {
          // The row is gone, so a leftover file is never listed again; keep the delete and report the leak.
          console.warn('[shared-space] removing deleted document bytes failed:', error);
        }
        try {
          rmSync(contained(input.workstreamId, ['.versions', removed.doc.id], false), { recursive: true, force: true });
        } catch { /* best-effort UI history */ }
        return removed;
      });
    },

    /** Body plus whether it still matches the committed hash (false after an outside edit or loss). */
    async read({ workstreamId, path }: { workstreamId: string; path: string }) {
      const doc = await db.getSharedDoc({ workstreamId, path });
      if (!doc) return null;
      let content: Buffer | null = null;
      try { content = await readFile(target(workstreamId, doc.path)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      return { doc, content, matches: content !== null && sha256(content) === doc.sha256 };
    },

    /** Startup: settle every pending intent by its bytes, then drop staging files no intent owns. */
    async recover() {
      const settled: Record<'applied' | 'unchanged' | 'conflict', string[]> = { applied: [], unchanged: [], conflict: [] };
      const intents = await db.pendingSharedWrites();
      for (const op of intents) {
        const outcome = await ordered(`${op.workstreamId}\u0000${op.path.toLowerCase()}`, () => reconcile(op));
        settled[outcome.kind].push(`${op.workstreamId}/${op.path}`);
      }
      const live = new Set((await db.pendingSharedWrites()).map(op => `${op.workstreamId}/${op.staging}`));
      let workstreams: string[] = [];
      try { workstreams = await readdir(root); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      for (const workstreamId of workstreams) {
        if (sharedSpaceWorkstreamProblem(workstreamId)) continue;
        const dir = contained(workstreamId, ['.staging'], false);
        if (!existsSync(dir)) continue;
        for (const name of await readdir(dir)) {
          if (!live.has(`${workstreamId}/.staging/${name}`)) rmSync(join(dir, name), { force: true });
        }
      }
      return settled;
    },

    settled: async () => { while (pending.size) await Promise.all(pending.values()); },
  };
}

export type SqliteSharedSpace = ReturnType<typeof sqliteSharedSpace>;
