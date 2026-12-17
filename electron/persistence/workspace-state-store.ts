import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AtomicSnapshotWriter } from './atomic-snapshot-writer.js';
import type { AppState } from './sqlite/client.js';

export type WorkspaceSnapshotData = Record<string, unknown>;

export class WorkspaceStateStore {
  private readonly writer?: AtomicSnapshotWriter;
  private readonly db?: AppState;
  private revision = 0;
  private pending = Promise.resolve();
  private latestState: WorkspaceSnapshotData | null = null;
  private dirty = false;
  private writeGeneration = 0;

  constructor(private readonly resolvePath: () => string, db?: AppState) {
    if (db) this.db = db;
    else this.writer = new AtomicSnapshotWriter(resolvePath, { skipUnchanged: true });
  }

  static async open(db: AppState) {
    const store = new WorkspaceStateStore(() => { throw new Error('No file backend'); }, db);
    const { revision, state } = await db.readWorkspace();
    store.revision = revision;
    store.latestState = state;
    return store;
  }

  read(): WorkspaceSnapshotData | null {
    if (this.db) return structuredClone(this.latestState);
    if (this.latestState !== null) return this.latestState;
    try {
      const raw = readFileSync(this.resolvePath(), 'utf8');
      this.writer!.primeCommittedContent(raw);
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as WorkspaceSnapshotData;
      }
      throw new Error('保存的工作区布局格式无效');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async write(state: WorkspaceSnapshotData): Promise<{ ok: true }> {
    if (this.db) {
      const db = this.db;
      const snapshot = structuredClone(state);
      const { windows, ...document } = snapshot;
      if (!Array.isArray(windows)) throw new Error('保存的工作区布局格式无效');
      const run = this.pending.then(async () => {
        this.revision = await db.saveWorkspace({ revision: this.revision, document, windows });
        this.latestState = snapshot;
      });
      this.pending = run.catch(() => undefined);
      await run;
      return { ok: true };
    }
    this.latestState = state;
    this.dirty = true;
    const generation = ++this.writeGeneration;
    const serialized = JSON.stringify(state);
    await this.writer!.write(() => serialized);
    // An older write finishing must not hide a newer state that has not reached disk yet.
    if (generation === this.writeGeneration) this.dirty = false;
    return { ok: true };
  }

  flushSync(): void {
    if (!this.writer) return;
    this.writer.close();
    if (!this.dirty || this.latestState === null) return;
    const serialized = JSON.stringify(this.latestState);
    try {
      this.writer.writeSync(() => serialized);
      this.dirty = false;
    } catch (error) {
      // Quit must not be blocked by a failed save, but the loss should be diagnosable.
      console.error('[workspace-state] synchronous flush failed:', error);
    }
  }

  waitForPendingWrite(): Promise<void> {
    return this.writer?.waitForPendingWrite() ?? this.pending;
  }
}

let defaultStore: WorkspaceStateStore | null = null;

export async function installWorkspaceState(db: AppState) {
  defaultStore = await WorkspaceStateStore.open(db);
  return defaultStore;
}

export function getDefaultWorkspaceStateStore(getUserDataDir: () => string): WorkspaceStateStore {
  if (!defaultStore) {
    defaultStore = new WorkspaceStateStore(() => join(getUserDataDir(), 'workspace-state.json'));
  }
  return defaultStore;
}
