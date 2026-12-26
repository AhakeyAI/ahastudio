export type PersistenceStatus = 'ok' | 'recovered_from_backup' | 'write_failed' | 'read_only' | 'state_unreadable';

/** What the renderer's persistence banner shows for a durable store. */
export interface PersistenceHealth {
  status: PersistenceStatus;
  detail: string | null;
  supportedVersion: number;
  since: string | null;
}
