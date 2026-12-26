import type {
  AgentDriverCapabilities, AgentPermissionsSettings, EnvironmentItem, GitInspectResult, LocalToolChecks, LocalToolSummary,
} from '../types';
import {
  PERMISSION_CHOICE_LABELS, READ_ONLY_LABEL, clampPermissionChoice, isPermissionAgentId, resolveAgentPermission,
  terminalPermissionSupport, type AgentPermissionState,
} from './agent-permissions';
import { authView, cliRow, type AuthViewState, type CliRowModel, type Tone } from './cli-management-model';
import { canLaunchAgent, resolveLaunchPermission, type LauncherAgent } from './launcher-catalog';

/**
 * Quick start (B3): which coding tool to start with, what the project folder is, and whether a
 * conversation, a Workstream or a terminal can start right now. Pure: every fact comes from the B1
 * discovery list, the B2 checks and the launcher catalog; nothing here searches or checks anything.
 */

/** The ten CLIs in the order the guide lists them. */
export const QUICK_START_CLI_ORDER = ['codex', 'claude', 'antigravity', 'grok', 'opencode', 'pi', 'gemini', 'kimi', 'qwen', 'qoder'] as const;

export type AgentReadiness = 'ready' | 'auth-unknown' | 'needs-login' | 'needs-repair' | 'missing';
export type AgentSurface = 'desktop' | 'terminal';

export interface QuickStartAgent {
  id: string;
  label: string;
  readiness: AgentReadiness;
  /** How a conversation opens: a desktop conversation when the driver can, else the CLI in a terminal. */
  surface: AgentSurface | null;
  /** AhaStudio can use it as a Workstream Orchestrator at all, and right now. */
  orchestration: boolean;
  orchestrationReady: boolean;
  auth: AuthViewState;
  /** An automatic sign-in check is still on its way, so the readiness may still change. */
  authPending: boolean;
  status: { label: string; tone: Tone };
  /** Why it cannot start, or what the person should know; null when nothing to add. */
  detail: string | null;
  tool: LocalToolSummary | null;
  row: CliRowModel | null;
  launcher: LauncherAgent | null;
}

const STARTABLE: readonly AgentReadiness[] = ['ready', 'auth-unknown'];

export function isStartable(agent: Pick<QuickStartAgent, 'readiness' | 'surface'> | null | undefined): boolean {
  return Boolean(agent && agent.surface && STARTABLE.includes(agent.readiness));
}

function readinessOf(tool: LocalToolSummary | null, launcher: LauncherAgent | null, auth: AuthViewState): AgentReadiness {
  if (tool) {
    if (!tool.path && tool.problem !== 'chosen-missing') return 'missing';
    if (tool.problem === 'not-found') return 'missing';
    if (tool.problem && !(tool.problem === 'launcher-unsupported' && launcher?.terminal)) return 'needs-repair';
  } else if (!launcher?.installed) {
    return 'missing';
  }
  if (launcher && !launcher.installed) return 'needs-repair';
  if (auth === 'signed-out' || auth === 'expired') return 'needs-login';
  if (auth === 'signed-in' || auth === 'other-auth') return 'ready';
  return 'auth-unknown';
}

const STATUS: Record<AgentReadiness, { label: string; tone: Tone }> = {
  ready: { label: '可以使用', tone: 'ok' },
  'auth-unknown': { label: '已安装 · 登录状态未确认', tone: 'info' },
  'needs-login': { label: '需要登录', tone: 'warn' },
  'needs-repair': { label: '需要修复', tone: 'bad' },
  missing: { label: '未安装', tone: 'muted' },
};

/** True while an automatic (local, offline) sign-in check has not reported yet for a found CLI. */
function authPendingOf(tool: LocalToolSummary | null, checks: LocalToolChecks | null | undefined, checksLoaded: boolean): boolean {
  if (!tool?.path || tool.problem) return false;
  if (!checks) return !checksLoaded;
  const auth = checks.auth;
  if (!auth || !auth.supported || !auth.auto) return false;
  return auth.phase === 'checking' || (!auth.finding && auth.phase !== 'done');
}

export interface QuickStartAgentsInput {
  tools: readonly LocalToolSummary[];
  checks: Readonly<Record<string, LocalToolChecks>>;
  /** The B2 store finished its first check request (a missing entry then means "no check"). */
  checksLoaded: boolean;
  /** `launcherAgents(state, 'session')` and `'orchestrator'` with the same tool list. */
  sessionAgents: readonly LauncherAgent[];
  orchestratorAgents: readonly LauncherAgent[];
}

/** One row per CLI in the fixed order; CLIs the host does not know about are left out. */
export function quickStartAgents(input: QuickStartAgentsInput): QuickStartAgent[] {
  const toolById = new Map(input.tools.filter((tool) => tool.kind === 'cli').map((tool) => [tool.id, tool]));
  const sessionById = new Map(input.sessionAgents.map((agent) => [agent.id, agent]));
  const orchestratorById = new Map(input.orchestratorAgents.map((agent) => [agent.id, agent]));
  const ids = [...QUICK_START_CLI_ORDER, ...[...toolById.keys()].filter((id) => !(QUICK_START_CLI_ORDER as readonly string[]).includes(id))];
  const rows: QuickStartAgent[] = [];
  for (const id of ids) {
    const tool = toolById.get(id) ?? null;
    const launcher = sessionById.get(id) ?? null;
    if (!tool && !launcher) continue;
    const checks = input.checks[id];
    const auth = tool ? authView(tool, checks?.auth).state : launcher?.installed ? 'unsupported' : 'not-installed';
    const previous = checks?.auth?.finding?.state;
    const readiness = readinessOf(tool, launcher,
      auth === 'checking' && (previous === 'signed-out' || previous === 'expired') ? previous : auth);
    const surface: AgentSurface | null = launcher?.desktop ? 'desktop' : launcher?.terminal ? 'terminal' : null;
    const orchestrator = orchestratorById.get(id) ?? null;
    const authPending = authPendingOf(tool, checks, input.checksLoaded);
    const status = readiness === 'auth-unknown' && authPending ? { label: '已安装 · 正在确认登录', tone: 'info' as Tone } : STATUS[readiness];
    let detail: string | null = null;
    if (readiness === 'needs-repair') detail = tool?.problemText ?? launcher?.reasons?.terminal ?? '这个程序暂时无法启动。';
    else if (readiness === 'needs-login') detail = auth === 'expired' ? '登录已失效，重新登录后即可使用。' : '还没有登录，登录后即可使用。';
    else if (readiness === 'auth-unknown' && !authPending && tool) {
      const view = authView(tool, checks?.auth);
      detail = view.state === 'unknown'
        ? `暂时无法确认登录状态${view.label.replace(/^暂无法确认/, '')}，可以直接开始；如果对话提示未登录，再去登录。`
        : view.state === 'unsupported' ? '这个工具不支持自动检测登录状态，可以直接开始。' : null;
    }
    if (readiness !== 'missing' && readiness !== 'needs-repair' && surface === 'terminal') {
      detail = [detail, `AhaStudio 暂不支持 ${tool?.label ?? launcher?.label ?? id} 的桌面对话，会在终端中打开。`].filter(Boolean).join(' ');
    }
    rows.push({
      id,
      label: tool?.label ?? launcher?.label ?? id,
      readiness,
      surface,
      orchestration: Boolean(orchestrator?.orchestration),
      orchestrationReady: Boolean(orchestrator && STARTABLE.includes(readiness) && canLaunchAgent(orchestrator, 'orchestrator')),
      auth,
      authPending,
      status,
      detail,
      tool,
      row: tool ? cliRow(tool, checks) : null,
      launcher,
    });
  }
  return rows;
}

// ------------------------------------------------------------ Recommendation

export type RecommendationReason = 'default' | 'signed-in' | 'installed' | 'terminal' | 'needs-login';

export interface Recommendation {
  id: string | null;
  reason: RecommendationReason | null;
}

const rank = (agent: QuickStartAgent): number => {
  if (!agent.surface) return -1;
  const desktop = agent.surface === 'desktop';
  if (agent.readiness === 'ready') return desktop ? 50 : 30;
  if (agent.readiness === 'auth-unknown') return desktop ? 40 : 20;
  if (agent.readiness === 'needs-login') return desktop ? 10 : 5;
  return -1;
};

/**
 * The person's saved default when it can start; otherwise a desktop tool with a confirmed sign-in,
 * then an installed desktop tool whose sign-in is unknown, then a terminal-only tool, then one that
 * only needs a login. Ties keep the fixed list order.
 */
export function recommendAgent(agents: readonly QuickStartAgent[], preferred: string | null): Recommendation {
  const saved = preferred ? agents.find((agent) => agent.id === preferred) : undefined;
  if (saved && isStartable(saved)) return { id: saved.id, reason: 'default' };
  let best: QuickStartAgent | null = null;
  for (const agent of agents) if (rank(agent) >= 0 && (!best || rank(agent) > rank(best))) best = agent;
  if (!best) return { id: null, reason: null };
  const reason: RecommendationReason = best.readiness === 'needs-login' ? 'needs-login'
    : best.surface === 'terminal' ? 'terminal' : best.readiness === 'ready' ? 'signed-in' : 'installed';
  return { id: best.id, reason };
}

/** How long the guide waits for automatic sign-in checks before it settles on a recommendation. */
export const RECOMMENDATION_WAIT_MS = 2_500;

/**
 * The recommendation may be adopted (and then kept) once it can no longer move: discovery arrived and
 * either a valid saved default exists, no automatic check is pending, or the wait ran out.
 */
export function recommendationSettled(input: {
  loaded: boolean;
  agents: readonly QuickStartAgent[];
  preferred: string | null;
  waitedMs: number;
}): boolean {
  if (!input.loaded) return false;
  const saved = input.preferred ? input.agents.find((agent) => agent.id === input.preferred) : undefined;
  if (saved && isStartable(saved)) return true;
  if (input.waitedMs >= RECOMMENDATION_WAIT_MS) return true;
  return !input.agents.some((agent) => agent.authPending);
}

/** The picked agent wins over any recommendation; an automatic pick is frozen once settled. */
export function selectedAgentId(input: {
  draft: { agentId: string | null; byUser: boolean };
  recommendation: Recommendation;
  settled: boolean;
}): string | null {
  if (input.draft.agentId) return input.draft.agentId;
  return input.settled ? input.recommendation.id : null;
}

// --------------------------------------------------------------- Environment

export interface Headline {
  title: string;
  tone: Tone;
  notes: { id: string; text: string; tone: Tone }[];
}

const envItem = (environment: readonly EnvironmentItem[] | null, id: EnvironmentItem['id']) =>
  environment?.find((item) => item.id === id) ?? null;

export function environmentHeadline(input: {
  loaded: boolean;
  agents: readonly QuickStartAgent[];
  environment: readonly EnvironmentItem[] | null;
}): Headline {
  const notes: Headline['notes'] = [];
  const node = envItem(input.environment, 'node');
  const git = envItem(input.environment, 'git');
  const shell = envItem(input.environment, 'shell');
  const mcp = envItem(input.environment, 'mcp');
  if (node && node.state !== 'ok') notes.push({ id: 'node', tone: 'warn', text: '暂未找到 Node.js，你仍可使用普通对话，安装后即可使用多 Agent 协作。' });
  if (git && git.state !== 'ok') notes.push({ id: 'git', tone: 'warn', text: '暂未找到 Git。普通文件夹里的对话不受影响，Workstream 和 Git 面板需要 Git。' });
  if (shell && shell.state !== 'ok') notes.push({ id: 'shell', tone: 'warn', text: shell.problem ?? '没有找到可用的终端 Shell，终端功能暂时无法使用。' });
  if (mcp && mcp.state !== 'ok' && node?.state === 'ok') notes.push({ id: 'mcp', tone: 'warn', text: mcp.problem ?? '协作服务暂不可用，多 Agent 协作需要它。' });
  if (!input.loaded) return { title: '正在查找本机编程工具…', tone: 'info', notes };
  const startable = input.agents.filter(isStartable).length;
  const loginOnly = input.agents.filter((agent) => agent.readiness === 'needs-login').length;
  const repair = input.agents.filter((agent) => agent.readiness === 'needs-repair').length;
  if (startable > 0) return { title: `已找到 ${startable} 个编程工具，可以开始工作。`, tone: 'ok', notes };
  if (loginOnly > 0) return { title: `找到 ${loginOnly} 个编程工具，登录后即可开始对话。`, tone: 'warn', notes };
  if (repair > 0) return { title: `找到 ${repair} 个编程工具，但需要修复后才能启动。`, tone: 'warn', notes };
  return { title: '还没有找到编程工具。可以先打开本地终端，或按官方说明安装一个。', tone: 'warn', notes };
}

// ------------------------------------------------------------------- Project

export type ProjectKind = 'checking' | 'git' | 'folder' | 'inaccessible';

export interface QuickStartProject {
  path: string;
  name: string;
  kind: ProjectKind;
  /** Repository root when the folder is inside a Git repository. */
  root: string | null;
  error: string | null;
}

export const projectName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;

export function projectFromInspect(path: string, result: GitInspectResult | null | undefined): QuickStartProject {
  const base = { path, name: projectName(path) };
  if (!result) return { ...base, kind: 'folder', root: null, error: null };
  if (!result.ok && result.code === 'git-unavailable') return { ...base, kind: 'folder', root: null, error: result.error };
  if (!result.ok) return { ...base, kind: 'inaccessible', root: null, error: result.error || '无法访问这个文件夹。' };
  return result.isGitRepo
    ? { ...base, kind: 'git', root: result.rootPath, error: null }
    : { ...base, kind: 'folder', root: null, error: null };
}

export const PROJECT_KIND_LABELS: Record<ProjectKind, string> = {
  checking: '正在检查…',
  git: 'Git 仓库',
  folder: '普通文件夹',
  inaccessible: '无法访问',
};

// ----------------------------------------------------------------------- Gates

export interface Gate {
  ok: boolean;
  /** The first reason it cannot start, in the person's words. */
  reason: string | null;
}

const blocked = (reason: string): Gate => ({ ok: false, reason });
const OPEN: Gate = { ok: true, reason: null };

export function chatGate(agent: QuickStartAgent | null, project: QuickStartProject | null): Gate {
  if (!agent) return blocked('先选择一个编程工具。');
  if (project?.kind === 'checking') return blocked('正在检查项目文件夹…');
  if (project?.kind === 'inaccessible') return blocked(`无法访问「${project.name}」，请换一个文件夹。`);
  switch (agent.readiness) {
    case 'missing': return blocked(`${agent.label} 还没有安装。`);
    case 'needs-repair': return blocked(agent.detail ?? `${agent.label} 需要修复后才能启动。`);
    case 'needs-login': return blocked(`请先登录 ${agent.label}。`);
    default:
      if (!project && agent.surface === 'desktop') return blocked('请选择项目文件夹后再开始对话。');
      return agent.surface ? OPEN : blocked(`${agent.label} 暂时无法启动。`);
  }
}

export function workstreamGate(input: {
  available: boolean;
  readOnly: boolean;
  project: QuickStartProject | null;
  environment: readonly EnvironmentItem[] | null;
  orchestrators: readonly QuickStartAgent[];
}): Gate {
  if (!input.available) return blocked('Workstream 当前未启用。');
  if (input.readOnly) return blocked('Workstream 数据来自更新版本，当前只读。');
  const git = envItem(input.environment, 'git');
  const node = envItem(input.environment, 'node');
  const mcp = envItem(input.environment, 'mcp');
  if (git && git.state !== 'ok') return blocked('Workstream 需要 Git，安装后点「重新检测」。');
  if (node && node.state !== 'ok') return blocked('多 Agent 协作需要 Node.js，安装后点「重新检测」。');
  if (mcp && mcp.state !== 'ok') return blocked(mcp.problem ?? '协作服务暂不可用。');
  if (!input.orchestrators.some(agent => workstreamOrchestrator(agent))) {
    if (input.orchestrators.some(agent => agent.orchestration && agent.readiness === 'needs-login')) {
      return blocked('请先登录一个支持编排的工具。');
    }
    return blocked('需要 Codex、Claude Code、Antigravity 或 Grok 中的一个才能编排。');
  }
  if (!input.project) return blocked('先选择一个 Git 仓库。');
  if (input.project.kind === 'checking') return blocked('正在检查项目文件夹…');
  if (input.project.kind !== 'git') return blocked(`「${input.project.name}」不是 Git 仓库，Workstream 需要 Git 仓库。`);
  return OPEN;
}

export function terminalGate(environment: readonly EnvironmentItem[] | null, project: QuickStartProject | null): Gate {
  const shell = envItem(environment, 'shell');
  if (project?.kind === 'checking') return blocked('正在检查项目文件夹…');
  if (shell && shell.state !== 'ok') return blocked(shell.problem ?? '没有找到可用的终端 Shell。');
  if (project?.kind === 'inaccessible') return blocked(`无法访问「${project.name}」，请换一个文件夹。`);
  return OPEN;
}

/** The Orchestrator the Workstream form starts on: the chosen tool when it can orchestrate. */
export function workstreamOrchestrator(agent: QuickStartAgent | null): string | null {
  return agent?.orchestrationReady && isStartable(agent) ? agent.id : null;
}

// ---------------------------------------------------------------- Permission

export interface PermissionLine {
  label: string;
  readOnly: boolean;
  state: AgentPermissionState | null;
}

/**
 * What a conversation started from the guide runs with: the stored permission for the agent, clamped
 * to what its surface enforces. The guide never passes a permission of its own, so this only reports.
 */
export function permissionLine(
  agent: Pick<QuickStartAgent, 'id' | 'surface' | 'launcher'> | null,
  settings: AgentPermissionsSettings | null | undefined,
  capabilities?: AgentDriverCapabilities | null,
): PermissionLine | null {
  if (!agent?.surface) return null;
  let state: AgentPermissionState | null = null;
  if (agent.surface === 'desktop' && agent.launcher?.driverId) {
    state = resolveLaunchPermission(agent.launcher.driverId, capabilities ?? agent.launcher.capabilities, settings).permission;
  } else if (isPermissionAgentId(agent.id)) {
    const support = terminalPermissionSupport(agent.id);
    const requested = { permissionMode: resolveAgentPermission(agent.id, settings, support.permissionModes.includes('auto')).choice, readOnly: false };
    state = clampPermissionChoice(support, requested).state;
  }
  if (!state) return { label: PERMISSION_CHOICE_LABELS.own, readOnly: false, state: null };
  const label = `${PERMISSION_CHOICE_LABELS[state.permissionMode]}${state.readOnly ? ` · ${READ_ONLY_LABEL}` : ''}`;
  return { label, readOnly: state.readOnly, state };
}

export function costNote(agent: Pick<QuickStartAgent, 'label'> | null): string | null {
  return agent ? `对话将使用你本机 ${agent.label} 的账号和额度。` : null;
}

// --------------------------------------------------------------------- Draft

export interface QuickStartDraft {
  /** The tool the person picked, or the recommendation once it settled. */
  agentId: string | null;
  /** The person picked it: no recommendation may replace it. */
  byUser: boolean;
  project: QuickStartProject | null;
  /** The project was chosen in the guide (null keeps following the workspace's selected folder). */
  projectChosen: boolean;
}

/** In-memory only: survives the settings round-trip and reopening the guide, never a restart. */
export function createQuickStartDraft() {
  let draft: QuickStartDraft = { agentId: null, byUser: false, project: null, projectChosen: false };
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => draft,
    update(patch: Partial<QuickStartDraft>) {
      draft = { ...draft, ...patch };
      for (const listener of [...listeners]) listener();
    },
    /** An automatic pick only fills an empty slot; it never replaces the person's choice. */
    adoptRecommendation(id: string | null) {
      if (draft.agentId || !id) return;
      draft = { ...draft, agentId: id, byUser: false };
      for (const listener of [...listeners]) listener();
    },
    pick(id: string) {
      draft = { ...draft, agentId: id, byUser: true };
      for (const listener of [...listeners]) listener();
    },
  };
}

export type QuickStartDraftStore = ReturnType<typeof createQuickStartDraft>;
export const quickStartDraft: QuickStartDraftStore = createQuickStartDraft();

/** Guards one start at a time: a second click while one runs is ignored, not queued. */
export function createStartGuard() {
  let running: string | null = null;
  return {
    get running() { return running; },
    async run<T>(kind: string, task: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
      if (running) return { ran: false };
      running = kind;
      try {
        return { ran: true, value: await task() };
      } finally {
        running = null;
      }
    },
  };
}
