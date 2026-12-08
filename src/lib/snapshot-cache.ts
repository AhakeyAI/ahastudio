// Bounded LRU of the last snapshot per key, so switching back to a retained or recently viewed
// conversation paints instantly while a background refetch merges in.

export interface SnapshotCache<T> {
  /** Reads and marks the entry most recently used. */
  get(key: string): T | undefined;
  /** Reads without touching the LRU order. */
  peek(key: string): T | undefined;
  set(key: string, value: T): void;
  /** Replaces an existing entry in place (no LRU bump); returns false when `key` is not cached. */
  update(key: string, value: T): boolean;
  delete(key: string): void;
  clear(): void;
  /** Keys from least to most recently used. */
  keys(): string[];
  readonly size: number;
}

/**
 * `isPinned` keeps entries a mounted view still needs; pinned entries never count toward eviction
 * order but do count toward `limit`, so the cache may exceed it only while everything is pinned.
 * `onEvict` runs for every key the limit pushes out (not for `delete` / `clear`), so owners can
 * drop state derived from the entry.
 */
export function createSnapshotCache<T>(
  limit: number,
  isPinned: (key: string) => boolean = () => false,
  onEvict?: (key: string) => void,
): SnapshotCache<T> {
  const entries = new Map<string, T>();
  // The entry just written is the most recently used one and is never the eviction victim.
  const evict = (keep: string) => {
    if (entries.size <= Math.max(1, limit)) return;
    for (const key of [...entries.keys()]) {
      if (entries.size <= Math.max(1, limit)) return;
      if (key !== keep && !isPinned(key)) {
        entries.delete(key);
        onEvict?.(key);
      }
    }
  };
  return {
    get(key) {
      const value = entries.get(key);
      if (value === undefined) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    peek(key) {
      return entries.get(key);
    },
    set(key, value) {
      entries.delete(key);
      entries.set(key, value);
      evict(key);
    },
    update(key, value) {
      if (!entries.has(key)) return false;
      entries.set(key, value);
      return true;
    },
    delete(key) {
      entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    keys() {
      return [...entries.keys()];
    },
    get size() {
      return entries.size;
    },
  };
}
