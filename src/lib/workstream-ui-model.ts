import type {
  AskUserAnswers,
  AskUserQueueItem,
  Workstream,
  WorkstreamTask,
  WorkstreamTaskLink,
  WorkstreamTaskStatus,
} from '../types';

// Task status ------------------------------------------------------------------------------------

export const TASK_STATUS_LABELS: Record<WorkstreamTaskStatus, string> = {
  todo: '待办',
  in_progress: '进行中',
  in_review: '待审阅',
  done: '已完成',
  canceled: '已取消',
};

export type TaskStatusTone = 'muted' | 'active' | 'review' | 'done' | 'canceled';

export const TASK_STATUS_TONES: Record<WorkstreamTaskStatus, TaskStatusTone> = {
  todo: 'muted',
  in_progress: 'active',
  in_review: 'review',
  done: 'done',
  canceled: 'canceled',
};

export function isTaskStatus(value: unknown): value is WorkstreamTaskStatus {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TASK_STATUS_LABELS, value);
}

// CreateTask / UpdateTask receipt card --------------------------------------------------------------

export type WorkstreamTaskToolName = 'CreateTask' | 'UpdateTask';

/** MCP tool names arrive as `CreateTask`, `aha-workstream.CreateTask` or `mcp__aha-workstream__CreateTask`. */
export function workstreamTaskToolName(tool: unknown): WorkstreamTaskToolName | null {
  if (typeof tool !== 'string') return null;
  const last = tool.split(/__|[./:]/).filter(Boolean).pop() ?? '';
  return last === 'CreateTask' || last === 'UpdateTask' ? last : null;
}

export interface TaskToolItemLike {
  kind: string;
  tool?: string;
  args?: string;
  output?: string;
  error?: string | null;
  status?: string;
}

export function isWorkstreamTaskToolItem(item: TaskToolItemLike): boolean {
  return item.kind === 'tool_call' && workstreamTaskToolName(item.tool) !== null;
}

export interface TaskCardLink {
  kind: WorkstreamTaskLink['kind'];
  label: string;
  /** `document://path`, a URL, or a session / Swarm id. */
  target: string;
}

export interface TaskToolCardModel {
  action: WorkstreamTaskToolName;
  heading: string;
  taskId: string | null;
  title: string;
  status: WorkstreamTaskStatus | null;
  statusLabel: string | null;
  statusTone: TaskStatusTone | null;
  repoId: string | null;
  stage: string | null;
  notes: string;
  notesPreview: string;
  notesTruncated: boolean;
  links: TaskCardLink[];
  fields: Array<[string, string]>;
  createdAt: string | null;
  updatedAt: string | null;
  createdBySessionId: string | null;
  error: string | null;
  running: boolean;
}

const NOTES_PREVIEW_CHARS = 240;
const NOTES_PREVIEW_LINES = 4;

function parseJson(text: unknown): unknown {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Unwraps a tool result: raw JSON, an MCP `{ content: [{ type: 'text', text }] }` envelope, or `{ result }`. */
export function unwrapToolResult(output: unknown): Record<string, unknown> | null {
  let value = typeof output === 'string' ? parseJson(output) : output;
  for (let depth = 0; depth < 3 && value && typeof value === 'object'; depth += 1) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.content)) {
      const text = (record.content as Array<Record<string, unknown>>).find((part) => part?.type === 'text')?.text;
      value = parseJson(text);
      continue;
    }
    if (record.result && typeof record.result === 'object' && !('task' in record)) {
      value = record.result;
      continue;
    }
    return record;
  }
  return null;
}

function linkLabel(link: Partial<WorkstreamTaskLink> & Record<string, unknown>): TaskCardLink | null {
  const label = typeof link.label === 'string' && link.label ? link.label : null;
  switch (link.kind) {
    case 'document':
      return typeof link.path === 'string' ? { kind: 'document', label: label ?? link.path, target: `document://${link.path}` } : null;
    case 'experiment':
      return typeof link.path === 'string' ? { kind: 'experiment', label: label ?? link.path, target: `document://${link.path}` } : null;
    case 'pr':
      return typeof link.prUrl === 'string' ? { kind: 'pr', label: (typeof link.title === 'string' && link.title) || label || link.prUrl, target: link.prUrl } : null;
    case 'url':
      return typeof link.url === 'string' ? { kind: 'url', label: label ?? link.url, target: link.url } : null;
    case 'session':
      return typeof link.sessionId === 'string' ? { kind: 'session', label: label ?? link.sessionId, target: link.sessionId } : null;
    case 'swarm':
      return typeof link.swarmSessionId === 'string' ? { kind: 'swarm', label: label ?? link.swarmSessionId, target: link.swarmSessionId } : null;
    default:
      return null;
  }
}

function fieldText(value: unknown): string {
  if (value === null) return '—';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function previewNotes(notes: string): { preview: string; truncated: boolean } {
  const lines = notes.trim().split(/\r?\n/);
  let preview = lines.slice(0, NOTES_PREVIEW_LINES).join('\n');
  let truncated = lines.length > NOTES_PREVIEW_LINES;
  if (preview.length > NOTES_PREVIEW_CHARS) {
    preview = `${preview.slice(0, NOTES_PREVIEW_CHARS - 1)}…`;
    truncated = true;
  }
  return { preview, truncated };
}

/** Builds the compact receipt of a `CreateTask` / `UpdateTask` call from its arguments and result. */
export function parseTaskToolCard(item: TaskToolItemLike): TaskToolCardModel | null {
  const action = item.kind === 'tool_call' ? workstreamTaskToolName(item.tool) : null;
  if (!action) return null;
  const args = (parseJson(item.args) ?? {}) as Record<string, unknown>;
  const result = unwrapToolResult(item.output);
  const resultTask = result && typeof result.task === 'object' && result.task ? result.task as Partial<WorkstreamTask> : null;
  const failed = result && result.ok === false ? String(result.error ?? result.code ?? '调用失败') : null;
  const source: Partial<WorkstreamTask> & Record<string, unknown> = { ...(args as Partial<WorkstreamTask>), ...(resultTask ?? {}) };
  const taskId = typeof source.id === 'string' ? source.id : typeof args.taskId === 'string' ? args.taskId : null;
  const status = isTaskStatus(source.status) ? source.status : null;
  const notes = typeof source.notes === 'string' ? source.notes : typeof args.appendNotes === 'string' ? args.appendNotes : '';
  const { preview, truncated } = previewNotes(notes);
  const rawLinks = Array.isArray(source.links) ? source.links : Array.isArray(args.addLinks) ? args.addLinks : [];
  const fields = source.fields && typeof source.fields === 'object' ? Object.entries(source.fields as Record<string, unknown>) : [];
  return {
    action,
    heading: `${action === 'CreateTask' ? 'Create Task' : 'Update Task'}${taskId ? ` · ${taskId}` : ''}`,
    taskId,
    title: typeof source.title === 'string' && source.title ? source.title : taskId ?? '任务',
    status,
    statusLabel: status ? TASK_STATUS_LABELS[status] : null,
    statusTone: status ? TASK_STATUS_TONES[status] : null,
    repoId: typeof source.repoId === 'string' ? source.repoId : null,
    stage: typeof source.stage === 'string' ? source.stage : null,
    notes,
    notesPreview: preview,
    notesTruncated: truncated,
    links: (rawLinks as Array<Record<string, unknown>>).map((link) => linkLabel(link as never)).filter((l): l is TaskCardLink => l !== null),
    fields: fields.map(([key, value]) => [key, fieldText(value)]),
    createdAt: typeof source.createdAt === 'string' ? source.createdAt : null,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : null,
    createdBySessionId: typeof source.createdBySessionId === 'string' ? source.createdBySessionId : null,
    error: item.error ?? failed,
    running: item.status === 'running',
  };
}

// AskUser cards ------------------------------------------------------------------------------------

/** Pending AskUser items, oldest first (the card shows `待拍板 n/total`). */
export function pendingAskCards(queue: readonly AskUserQueueItem[]): AskUserQueueItem[] {
  return queue.filter((item) => item.status === 'pending').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function askCardCounter(index: number, total: number): string {
  return `待拍板 ${Math.min(index + 1, total)}/${total}`;
}

export function isRecommendedOption(option: { label: string; description: string }): boolean {
  return /推荐|recommended/i.test(`${option.label} ${option.description}`);
}

export interface AskDraft {
  picked: Record<number, string[]>;
  custom: Record<number, string>;
}

export function toggleAskOption(draft: AskDraft, questionIndex: number, label: string, multiSelect: boolean): AskDraft {
  const current = draft.picked[questionIndex] ?? [];
  const next = multiSelect ? (current.includes(label) ? current.filter((l) => l !== label) : [...current, label]) : [label];
  return {
    picked: { ...draft.picked, [questionIndex]: next },
    custom: multiSelect ? draft.custom : { ...draft.custom, [questionIndex]: '' },
  };
}

/** Answers keyed by question index; null until every question has a choice or custom text. */
export function buildAskAnswers(item: Pick<AskUserQueueItem, 'questions'>, draft: AskDraft): AskUserAnswers | null {
  const answers: AskUserAnswers = {};
  for (let index = 0; index < item.questions.length; index += 1) {
    const selectedLabels = draft.picked[index] ?? [];
    const customText = draft.custom[index]?.trim();
    if (!selectedLabels.length && !customText) return null;
    answers[index] = { selectedLabels, ...(customText ? { customText } : {}) };
  }
  return answers;
}

// Inline chips: TASK-N and document:// ------------------------------------------------------------

export const TASK_REF_RE = /\bTASK-[1-9]\d{0,8}\b/g;
export const TASK_HREF_PREFIX = 'task://';
export const DOCUMENT_HREF_PREFIX = 'document://';

export type TextSegment = { type: 'text'; value: string } | { type: 'task'; taskId: string };

export function splitTaskRefs(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(TASK_REF_RE)) {
    const index = match.index ?? 0;
    if (index > last) segments.push({ type: 'text', value: text.slice(last, index) });
    segments.push({ type: 'task', taskId: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) segments.push({ type: 'text', value: text.slice(last) });
  return segments;
}

export function parseTaskHref(href: string | undefined | null): string | null {
  if (!href?.startsWith(TASK_HREF_PREFIX)) return null;
  const id = href.slice(TASK_HREF_PREFIX.length);
  return /^TASK-[1-9]\d{0,8}$/.test(id) ? id : null;
}

/** `document://setup-notes/env.md#windows` → `{ path, heading }`; refuses absolute paths and `..`. */
export function parseDocumentHref(href: string | undefined | null): { path: string; heading: string | null } | null {
  if (!href?.startsWith(DOCUMENT_HREF_PREFIX)) return null;
  const rest = href.slice(DOCUMENT_HREF_PREFIX.length);
  const hash = rest.indexOf('#');
  let path = hash >= 0 ? rest.slice(0, hash) : rest;
  const heading = hash >= 0 ? rest.slice(hash + 1) : '';
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  path = path.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!path || /^[A-Za-z]:/.test(path) || path.split('/').some((segment) => segment === '..' || segment === '')) return null;
  let decodedHeading = heading;
  try {
    decodedHeading = decodeURIComponent(heading);
  } catch {
    // Keep the raw anchor.
  }
  return { path, heading: decodedHeading || null };
}

export function isWorkstreamHref(href: string | undefined | null): boolean {
  return parseTaskHref(href) !== null || parseDocumentHref(href) !== null;
}

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

const SKIP_CHIP_PARENTS = new Set(['link', 'linkReference', 'inlineCode', 'code', 'definition', 'html']);

/** Turns `TASK-N` in plain Markdown text into `task://` links (never inside links or code). */
export function linkTaskRefs(tree: MdNode): void {
  const walk = (node: MdNode) => {
    if (!node.children || SKIP_CHIP_PARENTS.has(node.type)) return;
    const next: MdNode[] = [];
    for (const child of node.children) {
      if (child.type === 'text' && child.value && TASK_REF_RE.test(child.value)) {
        TASK_REF_RE.lastIndex = 0;
        for (const segment of splitTaskRefs(child.value)) {
          next.push(segment.type === 'text'
            ? { type: 'text', value: segment.value }
            : { type: 'link', url: `${TASK_HREF_PREFIX}${segment.taskId}`, children: [{ type: 'text', value: segment.taskId }] });
        }
        continue;
      }
      TASK_REF_RE.lastIndex = 0;
      walk(child);
      next.push(child);
    }
    node.children = next;
  };
  walk(tree);
}

// Nested Swarm of a Workstream conversation ------------------------------------------------------------

/** The single unfinished nested Swarm of a Workstream (its /teamwork blueprint dock), or null when none or several. */
export function activeNestedSwarmId(swarms: Readonly<Record<string, { phase: string }>> | null | undefined): string | null {
  const live = Object.entries(swarms ?? {}).filter(([, summary]) => summary.phase !== 'completed').map(([id]) => id);
  return live.length === 1 ? live[0]! : null;
}

// Sidebar: Workstream folders and the legacy import ---------------------------------------------------

/** Windows paths (drive letter or UNC) compare case-insensitively; POSIX paths keep their case. */
export function normPath(path: string): string {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(slashed) || slashed.startsWith('//') ? slashed.toLowerCase() : slashed;
}

export const LEGACY_IMPORT_BATCH = 50;

/** Splits the legacy folders into IPC-sized batches (the host accepts at most 50 per call). */
export function legacyImportBatches(directories: readonly string[], size = LEGACY_IMPORT_BATCH): string[][] {
  const batches: string[][] = [];
  for (let i = 0; i < directories.length; i += size) batches.push(directories.slice(i, i + size));
  return batches;
}

export function isPathWithin(root: string, path: string): boolean {
  const r = normPath(root);
  const p = normPath(path);
  return p === r || p.startsWith(`${r}/`);
}

/**
 * Folders the sidebar shows for the active Workstream: its repos (in binding order) plus known folders
 * inside them. The built-in default Workstream also keeps every folder no other Workstream owns, so
 * legacy directories stay visible without changing their data (D1 / I10).
 */
export function workstreamFolders(folders: readonly string[], active: Workstream | null, all: readonly Workstream[]): string[] {
  if (!active) return [...folders];
  const add = (list: string[], path: string) => (list.some((p) => normPath(p) === normPath(path)) ? list : [...list, path]);
  let result = active.repos.reduce<string[]>((list, repo) => add(list, repo.rootPath), []);
  const owned = (path: string, ws: Workstream) => ws.repos.some((repo) => isPathWithin(repo.rootPath, path));
  for (const folder of folders) {
    if (owned(folder, active)) result = add(result, folder);
    else if (active.isDefault && !all.some((ws) => !ws.isDefault && ws.id !== active.id && owned(folder, ws))) result = add(result, folder);
  }
  return result;
}

export const LEGACY_DIRECTORIES_KEY = 'aha.terminal.directories';
export const LEGACY_IMPORT_MARKER_KEY = 'aha.workstreams.legacyImported';

/** Parses `localStorage['aha.terminal.directories']` (absolute paths, de-duplicated, order kept). */
export function readLegacyDirectories(raw: string | null | undefined): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(entry)) continue;
    const key = normPath(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

/** Directories the one-time import still has to bind into the default Workstream. */
export function planLegacyImport(directories: readonly string[], defaultWorkstream: Workstream | null): string[] {
  if (!defaultWorkstream) return [];
  return directories.filter((dir) => !defaultWorkstream.repos.some((repo) => normPath(repo.rootPath) === normPath(dir)));
}

/**
 * Guards automatic legacy-directory import so a failed IPC never triggers an endless re-render
 * retry loop (N-4): automatic import runs at most once per startup; retries are explicit user clicks.
 */
export function shouldAutoAttemptLegacyImport(input: {
  hasDefaultWorkstream: boolean;
  readOnly: boolean;
  inFlight: boolean;
  attemptedThisLaunch: boolean;
  markerPresent: boolean;
}): boolean {
  return (
    input.hasDefaultWorkstream &&
    !input.readOnly &&
    !input.inFlight &&
    !input.attemptedThisLaunch &&
    !input.markerPresent
  );
}
