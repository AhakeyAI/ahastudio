/** Track the whole operation, including async preparation before its first storage call. */
export class PendingTasks {
  private readonly active = new Set<Promise<unknown>>();

  track<T>(task: Promise<T>): Promise<T> {
    this.active.add(task);
    const done = () => this.active.delete(task);
    void task.then(done, done);
    return task;
  }

  async settled() {
    while (this.active.size) await Promise.allSettled(this.active);
  }
}
