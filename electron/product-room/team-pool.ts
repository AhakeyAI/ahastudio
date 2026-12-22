// Only idle, healthy, read-only pilots enter this cache. An active runner is
// owned solely by Team.live and is never evicted or borrowed concurrently.
interface PilotOwner { close(): Promise<void> }
type Scope = {
  workstream: string; product: string; topic: string; member: string;
  thread: string; build: string; withCode: boolean;
};
type Slot<T> = { runner: T; timer: NodeJS.Timeout };

function key(scope: Scope): string {
  return JSON.stringify([scope.workstream, scope.product, scope.topic, scope.member,
    scope.thread, scope.build, scope.withCode]);
}

export class TeamPool<T extends PilotOwner> {
  private readonly idle = new Map<string, Slot<T>>();
  private closed = false;
  constructor(private readonly capacity = 2, private readonly ttlMs = 60_000) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 6 || !Number.isFinite(ttlMs) || ttlMs <= 0)
      throw Error('无效的资源池配置');
  }
  take(scope: Scope): T | undefined {
    const id = key(scope);
    const slot = this.idle.get(id);
    if (slot) {
      clearTimeout(slot.timer);
      this.idle.delete(id);
    }
    return slot?.runner;
  }
  private evict(id: string): void {
    const slot = this.idle.get(id);
    if (!slot) return;
    this.idle.delete(id);
    clearTimeout(slot.timer);
    void slot.runner.close();
  }
  release(scope: Scope, runner: T): void {
    if (this.closed) { void runner.close(); return; }
    const id = key(scope);
    this.evict(id);
    const oldest = this.idle.keys().next().value;
    if (this.idle.size >= this.capacity && oldest !== undefined) this.evict(oldest);
    const timer = setTimeout(() => this.evict(id), this.ttlMs);
    timer.unref();
    this.idle.set(id, { runner, timer });
  }
  close(): void {
    this.closed = true;
    for (const id of this.idle.keys()) this.evict(id);
  }
}
