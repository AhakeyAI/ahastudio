// Tracks last-visited timestamps and running -> idle completions for standalone Agent sessions
// so the sidebar can mark finished sessions as unread until the user opens them.
// Adapted from T3 Code (apps/web/src/components/Sidebar.logic.ts, MIT, Copyright (c) 2026 T3 Tools Inc.).

const STORAGE_KEY = 'aha.sidebar.visits';
const MAX_ENTRIES = 300;

export interface SidebarVisitRecord {
  visitedAt: number;
  completedAt?: number;
}

type VisitMap = Record<string, SidebarVisitRecord>;

function readStored(): VisitMap {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: VisitMap = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.visitedAt !== 'number' || !Number.isFinite(rec.visitedAt)) continue;
      out[id] = {
        visitedAt: rec.visitedAt,
        ...(typeof rec.completedAt === 'number' && Number.isFinite(rec.completedAt)
          ? { completedAt: rec.completedAt }
          : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

function pruneMap(map: VisitMap): VisitMap {
  const entries = Object.entries(map);
  if (entries.length <= MAX_ENTRIES) return map;
  entries.sort((a, b) => Math.max(b[1].visitedAt, b[1].completedAt ?? 0) - Math.max(a[1].visitedAt, a[1].completedAt ?? 0));
  return Object.fromEntries(entries.slice(0, MAX_ENTRIES));
}

function writeStored(map: VisitMap): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(pruneMap(map)));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

class SidebarVisitsStore {
  private map: VisitMap = readStored();
  private prevStatuses = new Map<string, string>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): Readonly<VisitMap> => this.map;

  private emit(): void {
    writeStored(this.map);
    for (const listener of this.listeners) listener();
  }

  markVisited(sessionId: string, at: number = Date.now()): void {
    if (!sessionId) return;
    const prev = this.map[sessionId];
    if (prev && prev.visitedAt >= at && (prev.completedAt === undefined || prev.completedAt <= prev.visitedAt)) {
      return;
    }
    this.map = {
      ...this.map,
      [sessionId]: {
        ...(prev ?? { visitedAt: at }),
        visitedAt: at,
      },
    };
    this.emit();
  }

  /**
   * Observes session status transitions (`running`/`starting` -> `idle`) and stamps `completedAt`.
   * If that session is currently active on screen, advances `visitedAt` instead so it never shows unread.
   */
  syncSessions(
    sessions: readonly { id: string; status: string }[],
    activeSessionId: string | null | undefined,
    now: number = Date.now(),
  ): void {
    let changed = false;
    const nextMap = { ...this.map };
    const seen = new Set<string>();
    for (const session of sessions) {
      seen.add(session.id);
      const prevStatus = this.prevStatuses.get(session.id);
      this.prevStatuses.set(session.id, session.status);
      const wasRunning = prevStatus === 'running' || prevStatus === 'starting';
      if (wasRunning && session.status === 'idle') {
        const current = nextMap[session.id] ?? { visitedAt: now - 1 };
        if (activeSessionId === session.id) {
          nextMap[session.id] = { visitedAt: now, completedAt: now };
        } else {
          nextMap[session.id] = {
            visitedAt: Math.min(current.visitedAt, now - 1),
            completedAt: now,
          };
        }
        changed = true;
      }
    }
    for (const id of this.prevStatuses.keys()) {
      if (!seen.has(id)) this.prevStatuses.delete(id);
    }
    if (changed) {
      this.map = nextMap;
      this.emit();
    }
  }

  resetForTest(initial: VisitMap = {}): void {
    this.map = { ...initial };
    this.prevStatuses.clear();
    for (const listener of this.listeners) listener();
  }
}

export const sidebarVisitsStore = new SidebarVisitsStore();
