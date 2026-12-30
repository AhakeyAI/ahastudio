// The live row occupies the first slot, including when viewing a historical version.
const VERSION_PAGE_SIZE = 5;
export const FIRST_PAGE_HISTORY_COUNT = VERSION_PAGE_SIZE - 1;
export const ROOM_HISTORY_LIMIT = FIRST_PAGE_HISTORY_COUNT + VERSION_PAGE_SIZE;

type Version = { key: string; label: string; pinned: boolean; createdAt?: number };

// Rows arrive newest first. A pinned archive keeps its star and priority within
// the room's window without displacing newer versions or deleting restore points.
export function roomVersionHistory(rows: Version[], working: string, selected?: string) {
  const recent = rows.filter(v => v.key !== working).slice(0, ROOM_HISTORY_LIMIT);
  if (selected && selected !== working && !recent.some(v => v.key === selected)) {
    const active = rows.find(v => v.key === selected);
    if (active) recent.splice(ROOM_HISTORY_LIMIT - 1, 1, active);
  }
  return recent.sort((a, b) => Number(b.pinned) - Number(a.pinned));
}
