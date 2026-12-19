import type { AppState } from './sqlite/client.js';

export type WorkspaceSnapshotData = Record<string, unknown>;

/** The window layout, kept in the Profile's app-state.db. */
export class WorkspaceStateStore {
  private revision = 0;
  private pending = Promise.resolve();
  private latestState: WorkspaceSnapshotData | null = null;

  private constructor(private readonly db: AppState) {}

  static async open(db: AppState) {
    const store = new WorkspaceStateStore(db);
    const { revision, state } = await db.readWorkspace();
    store.revision = revision;
    store.latestState = state;
    return store;
  }

  read(): WorkspaceSnapshotData | null {
    return structuredClone(this.latestState);
  }

  async write(state: WorkspaceSnapshotData): Promise<{ ok: true }> {
    const snapshot = structuredClone(state);
    const { windows, ...document } = snapshot;
    if (!Array.isArray(windows)) throw new Error('保存的工作区布局格式无效');
    const run = this.pending.then(async () => {
      this.revision = await this.db.saveWorkspace({ revision: this.revision, document, windows });
      this.latestState = snapshot;
    });
    this.pending = run.catch(() => undefined);
    await run;
    return { ok: true };
  }

  waitForPendingWrite(): Promise<void> {
    return this.pending;
  }
}

let defaultStore: WorkspaceStateStore | null = null;

export async function installWorkspaceState(db: AppState) {
  defaultStore = await WorkspaceStateStore.open(db);
  return defaultStore;
}

/** The installed store; null until the Profile is open. */
export function workspaceStateStore(): WorkspaceStateStore | null {
  return defaultStore;
}
