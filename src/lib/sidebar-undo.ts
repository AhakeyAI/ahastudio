// In-place sidebar undo queue for reversible actions (archive, unpin, remove folder).
// Adapted from T3 Code (apps/web/src/components/sidebar/SidebarThreadUndoNotice.tsx, MIT,
// Copyright (c) 2026 T3 Tools Inc.).

export const SIDEBAR_UNDO_TTL_MS = 8_000;

export interface SidebarUndoNotice {
  id: string;
  /** Short phrase shown in the footer bar, e.g. 「已归档」 or 「已取消置顶」. */
  label: string;
  /** Screen-reader / tooltip sentence. */
  detail: string;
  undo: () => void | Promise<void>;
  createdAt: number;
}

class SidebarUndoStore {
  private current: SidebarUndoNotice | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  private seq = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): SidebarUndoNotice | null => this.current;

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  push(
    input: { label: string; detail: string; undo: () => void | Promise<void> },
    ttlMs: number = SIDEBAR_UNDO_TTL_MS,
  ): string {
    this.clearTimer();
    const id = `undo-${++this.seq}`;
    this.current = { ...input, id, createdAt: Date.now() };
    if (ttlMs > 0) {
      this.timer = setTimeout(() => {
        if (this.current?.id === id) {
          this.current = null;
          this.timer = null;
          this.emit();
        }
      }, ttlMs);
    }
    this.emit();
    return id;
  }

  undoLatest(): boolean {
    const notice = this.current;
    if (!notice) return false;
    this.clearTimer();
    this.current = null;
    this.emit();
    void Promise.resolve(notice.undo()).catch(() => {});
    return true;
  }

  dismiss(): void {
    if (!this.current) return;
    this.clearTimer();
    this.current = null;
    this.emit();
  }
}

export const sidebarUndoStore = new SidebarUndoStore();
