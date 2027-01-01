// Acknowledging an unknown outcome never grants a lease or fabricates a process exit.
export class RoomWatch {
  private timer?: ReturnType<typeof setTimeout>;
  private deadline = 0;
  private expired = false;
  private pausedAt?: number;
  waiting(pending: boolean) {
    if (this.expired || pending === (this.pausedAt !== undefined)) return;
    if (pending) {
      this.pausedAt = Date.now();
      clearTimeout(this.timer);
    } else {
      this.deadline += Date.now() - this.pausedAt!;
      this.pausedAt = undefined;
      this.renew();
    }
  }
  constructor(
    private timeout: () => void,
    private idleMs = 300000,
    private maxMs = 600000,
  ) {}
  renew() {
    if (this.expired || this.pausedAt !== undefined) return;
    this.deadline ||= Date.now() + this.maxMs;
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.expired = true;
        this.timeout();
      },
      Math.min(this.idleMs, Math.max(0, this.deadline - Date.now())),
    );
  }
  stop() {
    this.expired = true;
    clearTimeout(this.timer);
  }
}
