// Where a reviewed file / diff selection can go: open desktop conversations (including the active
// Workstream's Orchestrator) and the project's terminal panes. Pure, so the collection rules,
// writability filter, default pick and prompt framing stay testable.

import type { AgentPaneStatus, AgentSessionInfo } from '../types';
import { agentDisplayName, fitPromptParts, isAgentStatusVisible, relativeFromDir } from './agent-status-view';
import { isPathInside, joinHostPath } from './git-panel-model';

interface PromptTargetBase {
  /** Stable identity across renders (picker value). */
  key: string;
  /** The conversation / pane title. */
  label: string;
  /** Display name of the agent behind it (`Codex`, `Claude Code`…); empty for a plain shell. */
  agentName: string;
  cwd?: string;
  cliId?: string;
  /** Launched as an agent rather than a plain shell (always true for conversations). */
  isAgent: boolean;
  /** The tab the person was working in (the last conversation / terminal tab of this project). */
  isActive: boolean;
  status: AgentPaneStatus | null;
}

export interface PtyPromptTarget extends PromptTargetBase {
  kind: 'pty';
  ptyId: string;
  windowId: string;
  leafId: string;
}

export interface SessionPromptTarget extends PromptTargetBase {
  kind: 'session';
  sessionId: string;
  /** The stage tab showing it; null when the conversation has no open tab (an Orchestrator). */
  windowId: string | null;
  role: 'orchestrator' | 'session';
  workstreamId: string | null;
  /** A turn is running: a send is queued for after it. */
  running: boolean;
}

export type AgentPromptTarget = PtyPromptTarget | SessionPromptTarget;

/** Open, editable, and not continuing in a terminal: only then can the panel write to it. */
export function isSessionWritable(
  info: Pick<AgentSessionInfo, 'status' | 'handoff' | 'providerSessionId'> | null | undefined,
): boolean {
  if (!info || info.handoff) return false;
  if (info.status === 'idle' || info.status === 'running' || info.status === 'starting') return true;
  // Suspended / failed sessions with a provider thread resume on the next message.
  return Boolean(info.providerSessionId) && (info.status === 'suspended' || info.status === 'failed');
}

export interface SessionTargetInput {
  sessions: readonly AgentSessionInfo[];
  /** Every stage tab (any project): conversations are matched to their tabs by worker id. */
  windows: readonly { id: string; type: string; workerId?: string; title: string }[];
  /** Tabs that belong to the current project folder. */
  folderWindowIds: ReadonlySet<string>;
  /** The last conversation / terminal tab the person used in this project. */
  workTabId: string | null;
  /** The current project folder and the previewed file's repository root, if known. */
  folder: string | undefined;
  repoRoot?: string | null;
  /**
   * The active Workstream. The built-in default one (`isDefault`) has no bound repos: under D1 it
   * owns every folder no other Workstream claims, so its Orchestrator manages any shown project.
   */
  workstream: { id: string; isDefault?: boolean; repos: readonly { rootPath: string }[] } | null;
  /** Workstream snapshot is read-only (newer schema): its Orchestrator takes no input from here. */
  workstreamReadOnly?: boolean;
  orchestratorSessionId?: string | null;
}

const insideEither = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b && (isPathInside(a, b) || isPathInside(b, a)));

/**
 * Writable conversations in the current project, plus the active Workstream's Orchestrator when it
 * manages the previewed repository / project folder or its tab is the one in use.
 */
export function collectSessionTargets(input: SessionTargetInput): SessionPromptTarget[] {
  const out: SessionPromptTarget[] = [];
  const ws = input.workstream;
  const orchestrator = ws
    ? input.sessions.find((s) => s.id === input.orchestratorSessionId)
      ?? input.sessions.find((s) => s.sessionRole === 'orchestrator' && s.workstreamId === ws.id)
    : undefined;
  if (ws && orchestrator && !input.workstreamReadOnly && isSessionWritable(orchestrator)) {
    const win = input.windows.find((w) => w.type === 'agent-session' && w.workerId === orchestrator.id) ?? null;
    const manages = (ws.isDefault === true && Boolean(input.folder))
      || ws.repos.some((repo) => insideEither(repo.rootPath, input.repoRoot) || insideEither(repo.rootPath, input.folder));
    const inUse = Boolean(win && (win.id === input.workTabId || input.folderWindowIds.has(win.id)));
    if (manages || inUse) out.push(sessionTarget(orchestrator, win, 'orchestrator', input.workTabId));
  }
  for (const win of input.windows) {
    if (win.type !== 'agent-session' || !win.workerId || !input.folderWindowIds.has(win.id)) continue;
    if (orchestrator && win.workerId === orchestrator.id) continue;
    const info = input.sessions.find((s) => s.id === win.workerId);
    if (!info || !isSessionWritable(info)) continue;
    out.push(sessionTarget(info, win, info.sessionRole === 'orchestrator' ? 'orchestrator' : 'session', input.workTabId));
  }
  return out;
}

function sessionTarget(
  info: AgentSessionInfo,
  win: { id: string; title: string } | null,
  role: SessionPromptTarget['role'],
  workTabId: string | null,
): SessionPromptTarget {
  return {
    kind: 'session',
    key: `session:${info.id}`,
    sessionId: info.id,
    windowId: win?.id ?? null,
    label: info.title || win?.title || (role === 'orchestrator' ? 'Orchestrator' : '桌面会话'),
    agentName: agentDisplayName(info.provider),
    cwd: info.cwd,
    cliId: info.provider,
    isAgent: true,
    isActive: Boolean(win && win.id === workTabId),
    status: null,
    role,
    workstreamId: info.workstreamId ?? null,
    running: info.status === 'running',
  };
}

/** `编排对话 · Codex` / `桌面会话 · Claude Code` / `终端 · Codex` / `Shell`. */
export function targetKindLabel(target: AgentPromptTarget): string {
  if (target.kind === 'session') return `${target.role === 'orchestrator' ? '编排对话' : '桌面会话'} · ${target.agentName}`;
  return target.isAgent ? `终端 · ${target.agentName}` : 'Shell';
}

const rank = (t: AgentPromptTarget) =>
  t.kind === 'session' ? (t.role === 'orchestrator' ? 0 : 1) : t.isAgent ? 2 : 3;

/** Picker order: Orchestrator, desktop conversations, agent terminals, shells (stable within a group). */
export function sortPromptTargets(targets: readonly AgentPromptTarget[]): AgentPromptTarget[] {
  return targets.map((t, i) => ({ t, i })).sort((a, b) => rank(a.t) - rank(b.t) || a.i - b.i).map(({ t }) => t);
}

/**
 * Default destination: the tab in use (a conversation or an agent terminal) → the Orchestrator →
 * another conversation (running first) → an agent terminal (showing status first) → a shell.
 */
export function pickDefaultTarget(targets: readonly AgentPromptTarget[]): AgentPromptTarget | undefined {
  return (
    targets.find((t) => t.isActive && (t.kind === 'session' || t.isAgent)) ??
    targets.find((t) => t.kind === 'session' && t.role === 'orchestrator') ??
    targets.find((t) => t.kind === 'session' && t.running) ??
    targets.find((t) => t.kind === 'session') ??
    targets.find((t) => t.kind === 'pty' && t.isAgent && isAgentStatusVisible(t.status)) ??
    targets.find((t) => t.kind === 'pty' && t.isAgent) ??
    targets.find((t) => t.isActive) ??
    targets[0]
  );
}

/** PTY writes are capped by the backend paste limit; conversation messages allow more context. */
export const PTY_PROMPT_MAX_BYTES = 8192;
export const SESSION_PROMPT_MAX_BYTES = 32_000;

export interface PromptContextParts {
  relativePath: string;
  startLine?: number;
  endLine?: number;
  diffSnippet?: string;
}

// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const clean = (text: string) => text.replace(/\r\n?/g, '\n').replace(UNSAFE_CONTROL_RE, '');

function lineRange(startLine?: number, endLine?: number): string {
  if (typeof startLine !== 'number' || !Number.isInteger(startLine) || startLine < 1) return '';
  return typeof endLine === 'number' && Number.isInteger(endLine) && endLine > startLine ? `#L${startLine}-L${endLine}` : `#L${startLine}`;
}

/**
 * The message a conversation receives: same sections as the PTY paste framing in
 * `electron/agent/agent-prompt-delivery.ts` (`[文件: path#Lx-Ly]`, a diff fence, the note), without
 * bracketed-paste markers.
 */
export function formatSessionPrompt(parts: { prompt: string; filePath?: string; startLine?: number; endLine?: number; diffSnippet?: string }): string {
  const sections: string[] = [];
  const path = parts.filePath ? clean(parts.filePath).replace(/\n/g, ' ').trim() : '';
  if (path) sections.push(`[文件: ${path}${lineRange(parts.startLine, parts.endLine)}]`);
  const diff = parts.diffSnippet ? clean(parts.diffSnippet).trimEnd() : '';
  if (diff.trim()) sections.push(`\`\`\`diff\n${diff}\n\`\`\``);
  const note = clean(parts.prompt).trim();
  if (note) sections.push(note);
  return sections.join('\n\n');
}

export type PreparedPrompt =
  | { ok: false; error: string }
  | { ok: true; filePath: string; diffSnippet?: string; truncated: boolean; text: string };

/**
 * Resolves the file path as the target sees it (relative to its working directory when inside it),
 * fits the snippet into the target's size limit, and frames a conversation message.
 */
export function preparePrompt(input: {
  target: AgentPromptTarget;
  rootPath: string;
  context: PromptContextParts;
  prompt: string;
}): PreparedPrompt {
  const { target, rootPath, context, prompt } = input;
  const relative = context.relativePath.replace(/\//g, rootPath.includes('\\') ? '\\' : '/');
  const absolute = joinHostPath(rootPath, relative);
  const fromCwd = target.cwd ? relativeFromDir(target.cwd, absolute) : null;
  const filePath = !relative ? '' : fromCwd && fromCwd !== '.' ? fromCwd : absolute;
  const maxBytes = target.kind === 'session' ? SESSION_PROMPT_MAX_BYTES : PTY_PROMPT_MAX_BYTES;
  const fitted = fitPromptParts({ prompt, filePath, diffSnippet: context.diffSnippet }, maxBytes);
  if (fitted.overLimit) return { ok: false, error: '说明文字过长，请缩短后再发送' };
  const text = formatSessionPrompt({
    prompt,
    filePath,
    startLine: context.startLine,
    endLine: context.endLine,
    diffSnippet: fitted.diffSnippet,
  });
  return { ok: true, filePath, ...(fitted.diffSnippet ? { diffSnippet: fitted.diffSnippet } : {}), truncated: fitted.truncated, text };
}
