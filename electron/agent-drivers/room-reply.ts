// Conversation-local replay protection for room drivers with one outstanding
// request. IDs are not account proof. Never use this to admit a recipient.
export const unboundRoomReply = '无法确认回复所属回合，已停止复用该会话。请保留草稿并重新核对。';

// Keep replay detection separate from positive proof. A new ID alone never
// proves a prompt was answered. Remember idle frames as well as both Pi aliases.
export class RoomReplies {
  private readonly seen = new Set<string>();
  private readonly current = new Set<string>();
  private unsafe = false;
  private pending = false;
  private completed = false;
  private bound = false;
  get confirmed() { return this.bound; }
  get hasHistory() { return this.completed; }

  get reusable() {
    return !this.unsafe && !this.pending && this.seen.size < 4096;
  }

  start() {
    this.pending = true;
    this.bound = false;
    this.current.clear();
  }

  old(ids: string[]) {
    return ids.some(id => this.seen.has(id) && !this.current.has(id));
  }

  idle(ids: string[]) {
    for (const id of ids) {
      if (this.seen.size >= 4096) this.unsafe = true;
      else this.seen.add(id);
    }
  }

  observe(ids: string[]) {
    const replay = this.old(ids);
    this.idle(ids);
    if (replay || !ids.length || this.unsafe) return false;
    for (const id of ids) this.current.add(id);
    return true;
  }

  confirm() {
    if (!this.unsafe) this.bound = this.completed = true;
    this.pending = false;
  }

  retire() {
    this.unsafe = true;
    this.bound = false;
  }
}
