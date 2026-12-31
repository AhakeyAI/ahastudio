// What a widget may read of its Workstream (`aha.workspace`): the shape, the limit and the port the host fills.
// There is no write and no command here on purpose; a widget suggests one with `aha.send`, which the person confirms.

/** The largest shared document a widget reads in one call, in UTF-8 bytes. */
export const WIDGET_DOC_MAX = 64 * 1024;
export const WIDGET_DOC_PATH_MAX = 512;

export interface WidgetWorkspaceSnapshot {
  workstream: { id: string; title: string; goal: string; status: string };
  /** The budget counts the host's automatic follow-ups. */
  objective: { status: string; budgetUsed: number; budgetLimit: number; criteriaCount: number } | null;
  /** What waits for the person, counted like the Activity Center: permissions, questions, unknown outcomes and decisions. */
  needsPerson: number;
  tasks: { id: string; title: string; status: string; priority: string; blockedBy: string[]; assigneeHandle: string | null }[];
  agents: {
    id: string; handle: string; role: string; status: string; waitingOn: string | null; paused: boolean; cli: string; model: string | null;
  }[];
  docs: { path: string; title: string; mime: string; updatedAt: string; commentCount: number }[];
}

/** `seq` grows with every snapshot taken, so an answer that arrives late never replaces a newer push. */
export interface WidgetWorkspaceValue { seq: number; snapshot: WidgetWorkspaceSnapshot }
export interface WidgetWorkspaceDoc { path: string; revision: number; content: string }

export interface WidgetWorkspacePort {
  /** Null once the Workstream is gone. */
  snapshot(workstreamId: string): Promise<WidgetWorkspaceSnapshot | null>;
  /** The document, or why it cannot be read. */
  readDoc(workstreamId: string, path: string): Promise<WidgetWorkspaceDoc | string>;
}
