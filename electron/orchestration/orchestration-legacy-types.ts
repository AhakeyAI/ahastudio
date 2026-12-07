/**
 * Pure type declarations of the read-only v1 legacy archive (W4b). Kept free of runtime imports
 * so the renderer can reference them without dragging Node builtins into its compilation.
 */

export interface LegacyOrchestrationRunSummary {
  id: string;
  objective: string;
  status: string;
  createdAt: string | null;
  updatedAt: string | null;
  endedAt: string | null;
  taskCount: number;
  completedTaskCount: number;
  failedTaskCount: number;
}

export interface LegacyOrchestrationTaskSummary {
  id: string;
  runId: string;
  title: string;
  status: string;
  createdAt: string | null;
}

export interface LegacyOrchestrationBoardEntry {
  id: string;
  runId: string;
  seq: number;
  type: string;
  fromHandle: string;
  toHandle: string;
  subject: string;
  body: string;
  createdAt: string | null;
}

export interface LegacyOrchestrationArchive {
  /** `ok` when the file parsed, `missing` when absent, `unreadable` when present but unparseable. */
  status: 'ok' | 'missing' | 'unreadable';
  /** Human-readable diagnostic in Chinese for `missing` / `unreadable`. */
  diagnostic: string | null;
  version: number | null;
  runs: LegacyOrchestrationRunSummary[];
  tasks: LegacyOrchestrationTaskSummary[];
  board: LegacyOrchestrationBoardEntry[];
}
