import type {
  AskUserAnswers,
  AskUserQueueItem,
  Workstream,
  WorkstreamAgentView,
  WorkstreamBoardEvent,
  WorkstreamSnapshot,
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

/** The arguments of a `SpawnAgent` call that also opens its task (`taskTitle`), or null. */
function spawnedTaskArgs(item: TaskToolItemLike): Record<string, unknown> | null {
  if (item.kind !== 'tool_call' || !/(?:^|__|[./:])SpawnAgent$/.test(item.tool ?? '') || !item.args?.includes('"taskTitle"')) return null;
  const args = parseJson(item.args) as Record<string, unknown> | null;
  return typeof args?.taskTitle === 'string' ? args : null;
}

/** Reads such a call as the task it opened: the brief is the task's notes, the new agent its link. */
function spawnedTaskItem(item: TaskToolItemLike, args: Record<string, unknown>): TaskToolItemLike {
  const result = unwrapToolResult(item.output);
  const task = result && typeof result.taskId === 'string' ? {
    id: result.taskId,
    status: 'in_progress',
    links: [{ kind: 'session', sessionId: result.agentId, label: `@${String(result.handle ?? args.handle)}` }],
    fields: { ...(result.cliId ? { CLI: result.cliId } : {}), ...(result.queuedFor ? { 排队: result.queuedFor } : {}) },
  } : null;
  return {
    ...item, tool: 'CreateTask',
    args: JSON.stringify({ title: args.taskTitle, notes: args.brief, repoId: args.repoId }),
    ...(task ? { output: JSON.stringify({ task }) } : {}),
  };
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
  return item.kind === 'tool_call' && (workstreamTaskToolName(item.tool) !== null || spawnedTaskArgs(item) !== null);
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

/** Builds the compact receipt of a `CreateTask` / `UpdateTask` / task-opening `SpawnAgent` call from its arguments and result. */
export function parseTaskToolCard(item: TaskToolItemLike): TaskToolCardModel | null {
  const spawned = spawnedTaskArgs(item);
  if (spawned) item = spawnedTaskItem(item, spawned);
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

/**
 * Who is waiting on an AskUser card. Answers to a task agent's card go straight back to that agent;
 * the host falls back to the Orchestrator when the agent's workspace was deleted, so the card says
 * so up front.
 */
export type AskCardAsker =
  | { kind: 'orchestrator' }
  | { kind: 'agent'; agentId: string; handle: string; title: string; taskId: string | null; fallback: boolean };

export function askCardAsker(
  item: Pick<AskUserQueueItem, 'askedByAgentId' | 'taskId'>,
  agents: readonly Pick<WorkstreamAgentView, 'id' | 'role' | 'handle' | 'title' | 'taskId' | 'archived'>[],
): AskCardAsker {
  const agent = agents.find((a) => a.id === item.askedByAgentId);
  if (!agent || agent.role === 'orchestrator') return { kind: 'orchestrator' };
  return {
    kind: 'agent',
    agentId: agent.id,
    handle: agent.handle,
    title: agent.title,
    taskId: item.taskId ?? agent.taskId ?? null,
    fallback: agent.archived === 'computer-deleted',
  };
}

export function askCardHint(asker: AskCardAsker): string {
  if (asker.kind === 'orchestrator') return 'Orchestrator 不会等你，答复后立刻收到';
  if (asker.fallback) return `@${asker.handle} 已无法接收，答复会转交 Orchestrator`;
  return `@${asker.handle} 在等你拍板，答复直接送达它`;
}

export function askCardNotice(asker: AskCardAsker, skipped: boolean): string {
  if (asker.kind === 'orchestrator' || asker.fallback) {
    return skipped ? '已跳过，Orchestrator 会按自己的判断推进' : '已答复，Orchestrator 会立即收到';
  }
  return skipped ? `已跳过，@${asker.handle} 会按自己的判断推进` : `已答复，@${asker.handle} 会立即收到`;
}

export function askDetailToggleLabel(open: boolean): string {
  return open ? '收起详细说明' : '查看详细说明';
}

export function hasAskDetailedContext(question: { detailedContext?: string | null }): boolean {
  return typeof question.detailedContext === 'string' && question.detailedContext.trim().length > 0;
}

// RequestAttention ---------------------------------------------------------------------------------

export const ATTENTION_CHANNEL = 'attention';

export interface AttentionRequestView {
  seq: number;
  from: string;
  fromLabel: string;
  note: string;
  path: string;
  heading: string | null;
  taskId: string | null;
  createdAt: string;
}

/** A Board doc ref is a plain Shared File Space path or a `document://path#heading` link. */
export function docRefTarget(value: string): { path: string; heading: string | null } | null {
  if (value.startsWith(DOCUMENT_HREF_PREFIX)) return parseDocumentHref(value);
  const path = value.replace(/\\/g, '/').replace(/^\/+/, '');
  return path ? { path, heading: null } : null;
}

/** RequestAttention Board events, newest first; events whose doc ref cannot be parsed are skipped. */
export function attentionRequests(
  events: readonly Pick<WorkstreamBoardEvent, 'seq' | 'kind' | 'channel' | 'from' | 'summary' | 'refs' | 'taskId' | 'createdAt'>[],
): AttentionRequestView[] {
  const out: AttentionRequestView[] = [];
  for (const event of events) {
    if (event.kind !== 'ask-user' || event.channel !== ATTENTION_CHANNEL) continue;
    const ref = event.refs.find((r) => r.type === 'doc');
    const target = ref ? docRefTarget(ref.value) : null;
    if (!target) continue;
    out.push({
      seq: event.seq,
      from: event.from,
      fromLabel: event.from === 'orchestrator' ? 'Orchestrator' : `@${event.from}`,
      note: event.summary,
      path: target.path,
      heading: target.heading,
      taskId: event.taskId,
      createdAt: event.createdAt,
    });
  }
  return out.sort((a, b) => b.seq - a.seq);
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

// Sidebar: Workstream folders ----------------------------------------------------------------------------

/** Windows paths (drive letter or UNC) compare case-insensitively; POSIX paths keep their case. */
export function normPath(path: string): string {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(slashed) || slashed.startsWith('//') ? slashed.toLowerCase() : slashed;
}

export function isPathWithin(root: string, path: string): boolean {
  const r = normPath(root);
  const p = normPath(path);
  return p === r || p.startsWith(`${r}/`);
}

/**
 * Folders the sidebar shows for the active Workstream: its repos (in binding order) plus known folders
 * inside them. The built-in default Workstream also keeps every folder no other Workstream owns (D1 / I10).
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

// SendMessage / SpawnAgent cards and received inter-agent messages ------------------------------

export type WorkstreamMessageToolName = 'SendMessage' | 'SpawnAgent';

/** Same name forms as the task tools: `SendMessage`, `aha.SendMessage`, `mcp__aha__SendMessage`. */
export function workstreamMessageToolName(tool: unknown): WorkstreamMessageToolName | null {
  if (typeof tool !== 'string') return null;
  const last = tool.split(/__|[./:]/).filter(Boolean).pop() ?? '';
  return last === 'SendMessage' || last === 'SpawnAgent' ? last : null;
}

export function isWorkstreamMessageToolItem(item: TaskToolItemLike): boolean {
  return item.kind === 'tool_call' && workstreamMessageToolName(item.tool) !== null;
}

/** Tool calls the conversation shows as their own Workstream card instead of a work-log row. */
export function isWorkstreamCardToolItem(item: TaskToolItemLike): boolean {
  return isWorkstreamTaskToolItem(item) || isWorkstreamMessageToolItem(item);
}

export const ORCHESTRATOR_HANDLE = 'orchestrator';

type AgentRef = Pick<WorkstreamAgentView, 'id' | 'handle' | 'title' | 'role'> & Partial<Pick<WorkstreamAgentView, 'cliId'>>;

export interface MessageCardContext {
  /** Title of the Workstream the conversation belongs to (label of the Orchestrator pill). */
  workstreamTitle?: string | null;
  agents?: readonly AgentRef[];
}

export type MessagePartyKind = 'orchestrator' | 'agent' | 'person';

export interface MessageParty {
  kind: MessagePartyKind;
  /** Pill text: Workstream title, agent title or `@handle`. */
  label: string;
  /** Tooltip: `@handle` and what the pill opens. */
  hint: string;
  /** Agent id to open; null for the Orchestrator, the person, or an agent not in the snapshot. */
  agentId: string | null;
  handle: string | null;
}

function cleanHandle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const handle = value.trim().replace(/^@/, '');
  return handle ? handle : null;
}

/** Resolves `orchestrator`, an agent id or an `@handle` against the snapshot agents. */
export function resolveMessageParty(ref: unknown, context: MessageCardContext = {}): MessageParty {
  const raw = cleanHandle(ref);
  const agents = context.agents ?? [];
  const lower = raw?.toLowerCase() ?? null;
  const agent = raw ? agents.find((a) => a.id === raw || a.handle.toLowerCase() === lower) : undefined;
  const wsTitle = context.workstreamTitle?.trim() || 'Orchestrator';
  if (lower === 'user') return { kind: 'person', label: '你', hint: '来自你', agentId: null, handle: 'user' };
  if (lower === ORCHESTRATOR_HANDLE || agent?.role === 'orchestrator') {
    return { kind: 'orchestrator', label: wsTitle, hint: '@orchestrator · 打开主控编排对话', agentId: null, handle: ORCHESTRATOR_HANDLE };
  }
  if (agent) {
    const title = agent.title?.trim();
    const label = title && title.toLowerCase() !== agent.handle.toLowerCase() ? title : `@${agent.handle}`;
    return { kind: 'agent', label, hint: `@${agent.handle} · 打开这个 Agent`, agentId: agent.id, handle: agent.handle };
  }
  const handle = raw && !/^wsa_/.test(raw) ? raw : null;
  return { kind: 'agent', label: handle ? `@${handle}` : raw ?? 'Agent', hint: handle ? `@${handle}` : raw ?? '', agentId: raw && /^wsa_/.test(raw) ? raw : null, handle };
}

export interface MessageToolCardModel {
  action: WorkstreamMessageToolName;
  /** `回传消息给` / `发送消息给` / `启动并派发给`. */
  verb: string;
  target: MessageParty;
  taskId: string | null;
  /** Markdown body: the message, or the brief of a spawned agent. */
  body: string;
  /** Subtle facts after the pill: CLI, read-only, listener. */
  meta: string[];
  running: boolean;
  error: string | null;
}

function toolFailure(item: TaskToolItemLike, result: Record<string, unknown> | null): string | null {
  if (item.error) return item.error;
  if (!result) return null;
  if (result.ok === false) return String(result.error ?? result.message ?? result.code ?? '调用失败');
  if (result.isError === true) return String(result.message ?? result.error ?? '调用失败');
  if (result.error && typeof result.error === 'object') {
    const nested = result.error as Record<string, unknown>;
    return String(nested.message ?? nested.code ?? '调用失败');
  }
  return null;
}

/** Builds the header + body of a `SendMessage` / `SpawnAgent` call from its arguments and result. */
export function parseMessageToolCard(item: TaskToolItemLike, context: MessageCardContext = {}): MessageToolCardModel | null {
  const action = item.kind === 'tool_call' ? workstreamMessageToolName(item.tool) : null;
  if (!action) return null;
  const args = (parseJson(item.args) ?? {}) as Record<string, unknown>;
  const result = unwrapToolResult(item.output);
  const error = toolFailure(item, result);
  const str = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  if (action === 'SendMessage') {
    const ref = args.sessionId ?? args.to ?? args.recipient ?? result?.agentId ?? result?.to;
    const target = resolveMessageParty(ref, context);
    return {
      action,
      verb: target.kind === 'orchestrator' ? '回传消息给' : '发送消息给',
      target,
      taskId: str(args.taskId) ?? str(result?.taskId),
      body: typeof args.message === 'string' ? args.message.trim() : '',
      meta: [],
      running: item.status === 'running',
      error,
    };
  }
  const handle = cleanHandle(args.handle) ?? cleanHandle(result?.handle);
  const agentId = str(result?.agentId);
  const inSnapshot = (context.agents ?? []).some((a) => a.id === agentId || (handle && a.handle.toLowerCase() === handle.toLowerCase()));
  const known = resolveMessageParty(agentId ?? handle, context);
  const title = str(args.title);
  // Until the snapshot lists the new agent, label it from the call's own title / handle.
  const target: MessageParty = inSnapshot
    ? known
    : {
        kind: 'agent',
        agentId: agentId ?? known.agentId,
        handle: handle ?? known.handle,
        label: title && title.toLowerCase() !== handle?.toLowerCase() ? title : handle ? `@${handle}` : known.label,
        hint: handle ? `@${handle} · 打开这个 Agent` : known.hint,
      };
  const cli = str(result?.cliId) ?? str(args.cli);
  // The host may have changed what was asked for (a CLI that cannot enforce read-only).
  const readOnly = typeof result?.readOnly === 'boolean' ? result.readOnly : args.readOnly === true;
  const meta = [
    ...(cli ? [cli] : []),
    ...(args.role === 'listener' || result?.role === 'listener' ? ['监听'] : []),
    ...(readOnly ? ['只读'] : []),
  ];
  return {
    action,
    verb: '启动并派发给',
    target,
    taskId: str(args.taskId) ?? str(result?.taskId),
    body: typeof args.brief === 'string' ? args.brief.trim() : '',
    meta,
    running: item.status === 'running',
    error,
  };
}

export interface IncomingAgentMessage {
  /** Sender handle without `@` (`orchestrator`, `user`, or an agent handle). */
  from: string;
  taskId: string | null;
  taskTitle: string | null;
  body: string;
}

// `[from @x] ` / `[from @x] [task TASK-3: Title] ` (workstream-service.ts sendMessage).
const FROM_PREFIX_RE = /^\[from @([^\]\s]+)\]\s*(?:\[task (TASK-[1-9]\d{0,8}): ([^\]\n]*)\]\s*)?/;

function parseFromPrefixed(text: string): IncomingAgentMessage | null {
  const match = FROM_PREFIX_RE.exec(text);
  if (!match) return null;
  const body = text.slice(match[0].length).trim();
  if (!body) return null;
  return { from: match[1]!, taskId: match[2] ?? null, taskTitle: match[3]?.trim() || null, body };
}

/**
 * Messages a Workstream sub-agent turn was started with: one `[from @x] …` prompt, or several queued
 * ones joined as `(1) … \n\n(2) …` by the runner. Null when any part is not such a message.
 */
export function parseIncomingAgentMessages(prompt: string): IncomingAgentMessage[] | null {
  const text = prompt.replace(/\r\n?/g, '\n').trim();
  if (!text) return null;
  const single = parseFromPrefixed(text);
  if (single) return [single];
  if (!/^\(1\) \[from @/.test(text)) return null;
  const parts = text.split(/\n\n(?=\(\d+\) \[from @)/);
  const messages: IncomingAgentMessage[] = [];
  for (const [index, part] of parts.entries()) {
    const prefix = `(${index + 1}) `;
    if (!part.startsWith(prefix)) return null;
    const message = parseFromPrefixed(part.slice(prefix.length));
    if (!message) return null;
    messages.push(message);
  }
  return messages;
}

export interface WorkstreamWakeEvent {
  priority: string;
  kind: string;
  text: string;
}

export interface ParsedWorkstreamWake {
  title: string;
  events: WorkstreamWakeEvent[];
  /** Lines that are neither the header, an event nor the fixed footer (e.g. "另有 n 条更新在排队"). */
  notes: string[];
}

// One wake format for Workstream Orchestrators and conversations coordinating a Swarm (agent-runtime/wake-queue.ts).
const WAKE_TITLE_RE = /^\[(?:Workstream|Swarm) (.+) · system wake\]$/;
const WAKE_EVENT_RE = /^- \[(P\d)\]\[([\w-]+)\] ?(.*)$/;
/** Also the wording of wakes stored before it changed. */
const WAKE_FOOTER_RE = /^Act on what concerns you with the (?:Workstream|Swarm) tools, then (?:give the person a one-line status here|tell the person only what is new to them: the result and what it means\. If nothing is new, end the turn without a message)\.$/;
const WAKE_HOST_HEADER_RE = /^\[AhaStudio system wake-up\b[^\]]*\]$/;

/** Splits a system wake (agent-runtime/wake-queue.ts `formatSystemWake`) into its events. */
export function parseWorkstreamWake(prompt: string): ParsedWorkstreamWake | null {
  const lines = prompt.replace(/\r\n?/g, '\n').trim().split('\n');
  if (lines[0] && WAKE_HOST_HEADER_RE.test(lines[0].trim())) lines.shift();
  const head = WAKE_TITLE_RE.exec(lines[0]?.trim() ?? '');
  if (!head) return null;
  const events: WorkstreamWakeEvent[] = [];
  const notes: string[] = [];
  for (const line of lines.slice(1)) {
    const event = WAKE_EVENT_RE.exec(line);
    if (event) {
      events.push({ priority: event[1]!, kind: event[2]!, text: event[3] ?? '' });
    } else if (WAKE_FOOTER_RE.test(line.trim())) {
      continue;
    } else if (/^- …另有 \d+ 条更新/.test(line)) {
      notes.push(line.slice(2));
    } else if (events.length) {
      const last = events[events.length - 1]!;
      last.text = `${last.text}\n${line}`;
    } else if (line.trim()) {
      notes.push(line);
    }
  }
  for (const event of events) event.text = event.text.trim();
  return { title: head[1]!, events, notes };
}

// `@handle（TASK-3）：body` (sender prefix of an agent message to the Orchestrator).
const AGENT_EVENT_RE = /^@([^\s（：:]+)(?:（(TASK-[1-9]\d{0,8})）)?[：:]\s*/;

/** Reads the sender, task and body of an `agent-message` wake event; null for other text. */
export function parseAgentMessageEvent(text: string): IncomingAgentMessage | null {
  const match = AGENT_EVENT_RE.exec(text);
  if (!match) return null;
  const body = text.slice(match[0].length).trim();
  if (!body) return null;
  return { from: match[1]!, taskId: match[2] ?? null, taskTitle: null, body };
}

// Wake kinds (electron/agent-runtime/wake-queue.ts `WakeEvent.kind`): row label and summary count.
const WAKE_KIND_TEXT: Record<string, { label: string; count: (n: number) => string }> = {
  'agent-message': { label: '消息', count: (n) => `${n} 条消息` },
  notice: { label: '提示', count: (n) => `${n} 条提示` },
  'task-in-review': { label: '待验收', count: (n) => `${n} 个任务待验收` },
  'ask-user-answer': { label: '你的回答', count: (n) => `${n} 个回答` },
  'ask-user-dismissed': { label: '提问已关闭', count: (n) => `${n} 个提问已关闭` },
  'doc-comment': { label: '文档评论', count: (n) => `${n} 条文档评论` },
  'swarm-post': { label: '看板', count: (n) => `${n} 条看板消息` },
  'automation-digest': { label: '自动化摘要', count: (n) => `${n} 份自动化摘要` },
};

export interface SystemWakeRowView {
  kind: string;
  label: string;
  /** Sender of an `agent-message` event. */
  message: IncomingAgentMessage | null;
  /** First non-empty line, shown on the collapsed row. */
  head: string;
  /** Full text, shown when the row is opened; '' when the head already says everything. */
  detail: string;
}

export interface SystemWakeView {
  /** `2 条消息（@a、@b） · 1 条提示`; for an unrecognised wake, its first line. */
  summary: string;
  rows: SystemWakeRowView[];
  notes: string[];
  /** Markdown body of a wake that is not in the queue's format; null otherwise. */
  body: string | null;
}

const firstTextLine = (text: string) => text.split('\n').find((line) => line.trim())?.trim() ?? '';

/** One collapsed line for a system wake turn, plus flat rows for its events (no cards). */
export function describeSystemWake(body: string): SystemWakeView {
  const wake = parseWorkstreamWake(body);
  if (!wake) return { summary: firstTextLine(body).replace(/^[#>*\-\s]+/, ''), rows: [], notes: [], body: body.trim() || null };
  const rows = wake.events.map((event): SystemWakeRowView => {
    const message = event.kind === 'agent-message' ? parseAgentMessageEvent(event.text) : null;
    const text = message ? message.body : event.text;
    const head = firstTextLine(text);
    return {
      kind: event.kind,
      label: WAKE_KIND_TEXT[event.kind]?.label ?? event.kind,
      message,
      head,
      detail: text.trim() === head ? '' : text.trim(),
    };
  });
  const order: string[] = [];
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!counts.has(row.kind)) order.push(row.kind);
    counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
  }
  const summary = order.map((kind) => {
    const n = counts.get(kind)!;
    const text = WAKE_KIND_TEXT[kind]?.count(n) ?? `${n} 条 ${kind}`;
    if (kind !== 'agent-message') return text;
    const senders = [...new Set(rows.flatMap((row) => (row.message ? [`@${row.message.from}`] : [])))];
    if (!senders.length) return text;
    return `${text}（${senders.slice(0, 2).join('、')}${senders.length > 2 ? ` 等 ${senders.length} 位` : ''}）`;
  }).join(' · ');
  return { summary, rows, notes: wake.notes, body: null };
}

// Sidebar: flat Workstreams list -------------------------------------------------------------------

/** Compact age for sidebar rows: `刚刚`, `35m`, `2h`, `3d`, `5w`, `1y`; '' for a missing or bad time. */
export function formatRelativeTime(iso: string | number | null | undefined, now: number = Date.now()): string {
  if (iso === null || iso === undefined || iso === '') return '';
  const time = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(time)) return '';
  const seconds = Math.max(0, Math.floor((now - time) / 1000));
  if (seconds < 60) return '刚刚';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  if (days < 365) return `${Math.floor(days / 7)}w`;
  return `${Math.floor(days / 365)}y`;
}

interface SessionRoleLike {
  id: string;
  sessionRole?: string | null;
  workstreamId?: string | null;
  status?: string;
  provider?: string;
}

/** Ids of every Workstream Orchestrator conversation (listed under `Workstreams`, not under `项目`). */
export function orchestratorSessionIds(sessions: readonly SessionRoleLike[]): Set<string> {
  return new Set(sessions.filter((s) => s.sessionRole === 'orchestrator').map((s) => s.id));
}

/** Drops Orchestrator conversation tabs from the project folder lists so they never show twice. */
export function filterNonOrchestratorLineage<T extends { win: { type: string; workerId?: string | undefined } }>(
  lineage: readonly T[],
  orchestratorIds: ReadonlySet<string>,
): T[] {
  if (!orchestratorIds.size) return [...lineage];
  return lineage.filter((item) => !(item.win.type === 'agent-session' && item.win.workerId && orchestratorIds.has(item.win.workerId)));
}

export interface SidebarWorkstreamRow {
  id: string;
  title: string;
  tooltip: string;
  attention: number;
  live: boolean;
  /** The Orchestrator conversation of this Workstream is the tab on screen. */
  current: boolean;
  /** This is the active Workstream (shown while another tab is on screen). */
  active: boolean;
  sessionId: string | null;
  cliId: string | null;
  age: string;
}

/** Rows of the flat `Workstreams` sidebar list, filtered by the sidebar search text. */
export function sidebarWorkstreamRows(
  snapshot: Pick<WorkstreamSnapshot, 'workstreams' | 'summaries' | 'activeWorkstreamId' | 'agents' | 'orchestratorSessionId'>,
  sessions: readonly SessionRoleLike[],
  opts: { query?: string; activeSessionId?: string | null | undefined; now?: number } = {},
): SidebarWorkstreamRow[] {
  const query = opts.query?.trim().toLowerCase() ?? '';
  return snapshot.workstreams
    .filter((ws) => ws.status !== 'archived')
    .filter((ws) => !query || ws.title.toLowerCase().includes(query))
    .map((ws) => {
      const summary = snapshot.summaries[ws.id];
      const session = sessions.find((s) => s.sessionRole === 'orchestrator' && s.workstreamId === ws.id)
        ?? (ws.id === snapshot.activeWorkstreamId && snapshot.orchestratorSessionId
          ? sessions.find((s) => s.id === snapshot.orchestratorSessionId)
          : undefined);
      const agent = snapshot.agents.find((a) => a.id === ws.orchestratorAgentId)
        ?? snapshot.agents.find((a) => a.role === 'orchestrator' && a.workstreamId === ws.id);
      const live = session?.status === 'running' || session?.status === 'starting' || agent?.status === 'running';
      const repos = ws.repos.length;
      return {
        id: ws.id,
        title: ws.title,
        tooltip: `${ws.title} · ${repos ? `${repos} 个仓库` : '未绑定仓库'}`,
        attention: (summary?.pendingAsks ?? 0) + (summary?.waitingOnYou ?? 0) + (summary?.attention?.length ?? 0),
        live,
        current: Boolean(opts.activeSessionId && session && session.id === opts.activeSessionId),
        active: ws.id === snapshot.activeWorkstreamId,
        sessionId: session?.id ?? null,
        cliId: agent?.cliId ?? session?.provider ?? null,
        age: formatRelativeTime(ws.updatedAt, opts.now),
      };
    });
}

// Workstream lifecycle (rename / archive / restore / delete) --------------------------------------

export interface WorkstreamLifecycleActions {
  canRename: boolean;
  canArchive: boolean;
  canDelete: boolean;
  /** Why archive / delete are unavailable, shown as the disabled items' tooltip. */
  reason: string | null;
}

/** Which row-menu actions a Workstream offers: the built-in default and read-only snapshots refuse archive / delete. */
export function workstreamLifecycleActions(
  ws: Pick<Workstream, 'isDefault' | 'status'>,
  opts: { readOnly: boolean },
): WorkstreamLifecycleActions {
  if (opts.readOnly) return { canRename: false, canArchive: false, canDelete: false, reason: '当前为只读模式' };
  if (ws.isDefault) return { canRename: true, canArchive: false, canDelete: false, reason: '默认 Workstream 不能归档或删除' };
  return { canRename: ws.status !== 'archived', canArchive: ws.status !== 'archived', canDelete: true, reason: null };
}

export interface ArchivedWorkstreamRow {
  id: string;
  title: string;
  tooltip: string;
  age: string;
}

/** The collapsible 「已归档」 section of the sidebar, newest archive first. */
export function archivedWorkstreamRows(
  workstreams: readonly Pick<Workstream, 'id' | 'title' | 'status' | 'archivedAt' | 'updatedAt' | 'repos'>[],
  opts: { query?: string; now?: number } = {},
): ArchivedWorkstreamRow[] {
  const query = opts.query?.trim().toLowerCase() ?? '';
  return workstreams
    .filter((ws) => ws.status === 'archived')
    .filter((ws) => !query || ws.title.toLowerCase().includes(query))
    .sort((a, b) => Date.parse(b.archivedAt ?? b.updatedAt) - Date.parse(a.archivedAt ?? a.updatedAt))
    .map((ws) => ({
      id: ws.id,
      title: ws.title,
      tooltip: `${ws.title} · 已归档${ws.repos.length ? ` · ${ws.repos.length} 个仓库` : ''}`,
      age: formatRelativeTime(ws.archivedAt ?? ws.updatedAt, opts.now),
    }));
}

/** A delete refused because some owned worktrees still hold uncommitted changes (force may override). */
export function dirtyWorktreeRefusal(
  res: { ok: boolean; data?: { reason?: string; count?: number; paths?: string[] } | Record<string, unknown> },
): { count: number; paths: string[] } | null {
  if (res.ok || !res.data || (res.data as { reason?: unknown }).reason !== 'dirty_worktrees') return null;
  const data = res.data as { count?: unknown; paths?: unknown };
  const paths = Array.isArray(data.paths) ? data.paths.filter((p): p is string => typeof p === 'string') : [];
  return { count: typeof data.count === 'number' ? data.count : paths.length, paths };
}

/** Standalone conversations and terminals the person archived out of the project lists. */
export function partitionArchivedWindows<T extends { archived?: boolean | undefined }>(windows: readonly T[]): { live: T[]; archived: T[] } {
  const live: T[] = [];
  const archived: T[] = [];
  for (const win of windows) (win.archived ? archived : live).push(win);
  return { live, archived };
}
