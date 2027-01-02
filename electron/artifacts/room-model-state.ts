// Serializable fields only. The available drivers and flags are host decisions.
export type RoomProvider = 'codex' | 'claude' | 'pi' | 'opencode';
export type RoomEngineIssue = { code: 'engine-missing' | 'engine-auth'; provider: RoomProvider };
export interface RoomModel {
  mode: 'global' | 'custom';
  provider: RoomProvider;
  model: string | null;
  effort: string | null;
  error: string | null;
  blockedSource?: 'antigravity' | 'grok';
  disabled?: boolean;
  checking?: boolean;
  images: boolean;
  efforts: boolean;
  supportsSteer: boolean;
  network: boolean;
  readOnly: boolean;
  drivers: { id: RoomProvider; installed: boolean; connected?: boolean; efforts: boolean }[];
}
