import type { AgentModelSetting, ArtifactDescriptor, LocalToolChecks, LocalToolSummary, VibeMeetApi, Workstream } from '../types';
import type { RoomProvider } from '../../electron/artifacts/room-model-state';
import type { LauncherPrefs } from './launcher-catalog';

// Keep the room recommendation order independent of the workbench's orchestrator capabilities.
export const ROOM_ENGINES = ['codex', 'claude', 'pi', 'opencode'] as const satisfies readonly RoomProvider[];
export const ROOM_ENGINE_NAMES = { codex: 'Codex', claude: 'Claude Code', pi: 'Pi', opencode: 'OpenCode' };
export type RoomEngine = (typeof ROOM_ENGINES)[number];
export type RoomFolder = {
  root: string;
  name: string;
  kind: string;
  existing?: Workstream;
  overlap?: string;
  products: ArtifactDescriptor[];
};

export function roomEngineChoices(
  tools: readonly LocalToolSummary[],
  checks: Readonly<Record<string, LocalToolChecks>>,
  disabled: readonly string[] = [],
) {
  const engines = ROOM_ENGINES.map((id) => {
    const tool = tools.find((t) => t.id === id);
    const stale = !!tool?.programId && tool.programId !== checks[id]?.programId;
    const { auth, version } = stale ? {} : checks[id] ?? {};
    const installed = !!tool?.path && !!tool.launch && !tool.problem && tool.uses?.desktop.ok !== false
      && !version?.issue;
    const enabled = !disabled.includes(id);
    // While a check runs its previous finding can still be attached to the snapshot.
    const checking = tool?.problem === 'checking' || installed && (stale || version?.phase === 'checking' || auth?.phase === 'checking');
    const state = auth?.phase === 'done' && auth.supported ? auth.finding?.state : undefined;
    const ready = installed && enabled && !checking && (state === 'signed-in' || state === 'other-auth');
    const manual = installed && enabled && !checking && state !== 'signed-out' && state !== 'expired';
    const missing = !tool || tool.problem === 'not-found';
    const status = !enabled ? '已停用'
      : checking ? '正在检测…'
      : !installed ? missing ? '未检测到' : '程序异常'
      : state === 'signed-in' ? '已登录'
      : state === 'other-auth' ? '已认证'
      : state === 'signed-out' ? '未登录'
      : state === 'expired' ? '未登录（登录已过期）'
      : '登录状态未知，登录待终端确认';
    const reason = !installed && !missing && !checking ? tool?.problemText || version?.detail || '请检查程序路径。' : null;
    return { id, name: ROOM_ENGINE_NAMES[id], tool, installed, enabled, checking, ready, manual, status, reason };
  });
  // A fast lower-priority CLI must not win the one-click path while a higher
  // priority check is still pending, or change just as the person clicks Next.
  const first = engines.find((engine) => engine.ready || (engine.enabled && engine.checking));
  const recommended = first?.ready ? first : undefined;
  const codex = engines[0];
  return {
    engines,
    recommended,
    pending: !!first?.checking,
    expanded: !recommended,
    summary: recommended ? '已就绪：' + recommended.name + '（推荐，' + recommended.status + '）' : '',
    demoEnabled: codex.ready,
    demoHint: codex.ready ? '' : !codex.installed
      ? '体验内置只读演示房需先安装 Codex。已安装时请返回上一步检查路径。'
      : !codex.enabled ? '请先在设置中启用 Codex，再体验演示房。'
      : codex.checking ? '正在确认 Codex 登录状态…'
      : '体验内置只读演示房需先登录 Codex，请返回上一步登录并复检。',
  };
}

export function roomModelProblem(id: RoomEngine, model: string) {
  const value = model.trim();
  if (!value) return null;
  if (value.startsWith('-') || value.length > 128 || /\s|[\u0000-\u001f]/.test(value))
    return '请检查模型 ID，不能以短横线开头或包含空格。';
  if (id === 'pi' && !/^[^/]+\/.+/.test(value)) return 'Pi 模型 ID 需写作 provider/model。';
  return null;
}

export async function saveRoomDefaults(
  api: Pick<VibeMeetApi, 'orchestrationSettings' | 'artifacts'>,
  prefs: { update: (patch: Partial<LauncherPrefs>) => void },
  id: RoomEngine,
  input: string,
  previous?: AgentModelSetting,
  selectedEffort?: string | null,
) {
  const problem = roomModelProblem(id, input);
  if (problem) throw Error(problem);
  const model = input.trim() || null;
  const effort = selectedEffort !== undefined ? selectedEffort : id !== 'opencode' && previous?.cliId === id && previous.model === model ? previous.effort : null;
  const coordinator: AgentModelSetting = { cliId: id, model, effort, mode: 'fixed' };
  // Write only this role. Do not publish a new launcher preference when the Profile rejected it.
  const saved = await api.orchestrationSettings?.set({ agentModels: { coordinator } });
  if (!saved?.ok || saved.settings.agentModels?.coordinator?.cliId !== id ||
    saved.settings.agentModels.coordinator.model !== model || (saved.settings.agentModels.coordinator.effort ?? null) !== effort)
    throw Error('无法保存默认引擎，请检查设置后重试。');
  prefs.update({ defaultOrchestratorCli: id });
  const synced = await api.artifacts.roomAction({ op: 'preferredCli', value: id });
  if (!synced.ok) throw Error('默认设置已保存，讨论室更新失败，请重试。');
}

// Only directly previewable entries participate in first-product selection. Source files
// remain available in the regular room selector, including in otherwise empty projects.
export function roomProducts(artifacts: readonly ArtifactDescriptor[]) {
  return artifacts.filter((d) =>
    !['code-diff', 'terminal-cli', 'native-window', 'mobile-simulator', 'room-centered'].includes(d.kind),
  );
}

export function needsFolderChoice(folder: RoomFolder) {
  return !!(folder.existing || folder.overlap || folder.products.length > 1);
}

export function roomPathRelation(a: string, b: string, platform?: string) {
  const key = (path: string) => {
    const normalized = (platform === 'win32' ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '');
    return platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const left = key(a), right = key(b);
  if (left === right) return 'same';
  return left.startsWith(right + '/') || right.startsWith(left + '/') ? 'nested' : 'separate';
}
