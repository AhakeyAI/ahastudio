import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

export interface WriteLease {
  readonly scopeKey: string;
  readonly holderId: string;
  readonly holderLabel: string;
  readonly acquiredAt: number;
  release(): void;
}

interface Waiter {
  holderId: string;
  holderLabel: string;
  since: number;
  priority: number;
  onAvailable: () => void;
}

/** One process-local writer per canonical directory, shared by both agent runtimes and restores. */
export function writeScopeKey(rootPath: string): string {
  const real = realpathSync.native(rootPath);
  const normalized = resolve(real).split(sep).join('/');
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalized.toLowerCase()
    : normalized;
}

function overlap(a: string, b: string) {
  return a === b || a.startsWith(b.replace(/\/$/, '') + '/') || b.startsWith(a.replace(/\/$/, '') + '/');
}
export class WorkspaceWriteMutex {
  private conflicting(key: string) {
    return this.held.get(key) ?? [...this.held.values()].find((l) => overlap(l.scopeKey, key));
  }
  private retained = new Map<WriteLease,{count:number;closing:boolean}>();
  // An authenticated nested operation may outlive a transport. Keep the original
  // writer fenced until the last operation has finished its post-write snapshot.
  retainHeld(scopeKey:string,holderId:string) {
    const lease=this.held.get(scopeKey);
    if(!lease || lease.holderId!==holderId)return;
    const state=this.retained.get(lease) ?? {count:0,closing:false};
    if(state.closing)return;
    state.count++;
    this.retained.set(lease,state);
    let done=false;
    return ()=>{
      if(done)return;
      done=true;
      if(--state.count===0){
        this.retained.delete(lease);
        if(state.closing)lease.release();
      }
    };
  }
  private readonly held = new Map<string, WriteLease>();
  private readonly waiting = new Map<string, Waiter[]>();

  tryAcquire(
    scopeKey: string,
    holderId: string,
    holderLabel: string,
    onAvailable: () => void,
    priority = 2,
  ): WriteLease | null {
    const current = this.conflicting(scopeKey);
    if (current?.scopeKey === scopeKey && current.holderId === holderId) return current;
    const queued = (this.waiting.get(scopeKey) ?? []).sort(
      (a, b) => a.priority - b.priority || a.since - b.since,
    );
    if (current || (queued.length > 0 && queued[0]?.holderId !== holderId)) {
      const list = queued;
      const prior = list.find((item) => item.holderId === holderId);
      if (prior) {
        prior.onAvailable = onAvailable;
        prior.priority = priority;
      } else list.push({ holderId, holderLabel, since: Date.now(), priority, onAvailable });
      this.waiting.set(scopeKey, list);
      return null;
    }
    if (queued.length > 1) this.waiting.set(scopeKey, queued.slice(1));
    else this.waiting.delete(scopeKey);
    let released = false;
    const lease: WriteLease = {
      scopeKey,
      holderId,
      holderLabel,
      acquiredAt: Date.now(),
      release: () => {
        if (released) return;
        const retained=this.retained.get(lease);
        if(retained){retained.closing=true;return;}
        released = true;
        if (this.held.get(scopeKey) !== lease) return;
        this.held.delete(scopeKey);
        for (const [key, queue] of this.waiting) {
          if (!overlap(key, scopeKey) || this.conflicting(key)) continue;
          const next = queue.sort((a, b) => a.priority - b.priority || a.since - b.since)[0];
          if (next) setImmediate(next.onAvailable);
        }
      },
    };
    this.held.set(scopeKey, lease);
    return lease;
  }

  holderOf(scopeKey: string): Pick<WriteLease, 'holderId' | 'holderLabel' | 'acquiredAt'> | null {
    const lease = this.conflicting(scopeKey);
    return lease
      ? { holderId: lease.holderId, holderLabel: lease.holderLabel, acquiredAt: lease.acquiredAt }
      : null;
  }
  waitingOf(scopeKey: string): Array<{ holderId: string; holderLabel: string; since: number }> {
    return (this.waiting.get(scopeKey) ?? []).map(({ holderId, holderLabel, since }) => ({
      holderId,
      holderLabel,
      since,
    }));
  }
  forget(holderId: string): void {
    for (const [scope, list] of this.waiting) {
      const index = list.findIndex((item) => item.holderId === holderId);
      if (index < 0) continue;
      list.splice(index, 1);
      if (!list.length) this.waiting.delete(scope);
      else if (!this.held.has(scope))
        setImmediate(list.sort((a, b) => a.priority - b.priority || a.since - b.since)[0]!.onAvailable);
    }
  }
  forceReleaseByHolder(holderId: string): void {
    this.forget(holderId);
    for (const lease of this.held.values()) if (lease.holderId === holderId) lease.release();
  }
  // Snapshot serialization already owns its queue. Waiting here could block a writer's post-turn capture.
  async snapshotExclusive<T>(root: string, run: () => Promise<T>): Promise<T> {
    const key = writeScopeKey(root);
    const id = `snapshot:${randomUUID()}`;
    const lease = this.tryAcquire(key, id, '快照回滚或回收', () => {});
    if (!lease) {
      this.forget(id);
      const label = this.holderOf(key)?.holderLabel ?? '排队中的写者';
      throw Object.assign(new Error(`等待 ${label} 结束后再回滚或回收快照。`), {
        code: 'workspace_write_locked',
      });
    }
    try {
      return await run();
    } finally {
      lease.release();
    }
  }
  async runExclusive<T>(
    scopeKey: string,
    holderId: string,
    holderLabel: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const acquire = (): Promise<WriteLease> =>
      new Promise((resolve) => {
        const attempt = () => {
          const lease = this.tryAcquire(scopeKey, holderId, holderLabel, attempt, 0);
          if (lease) resolve(lease);
        };
        attempt();
      });
    const lease = await acquire();
    try {
      return await run();
    } finally {
      lease.release();
    }
  }
}
