// The runtime environment as the settings page shows it: Git, Node.js, the default shell and the
// MCP collaboration service, each with what a missing piece limits (and only that).
import { RUNTIME_GUIDES } from './cli-guides.js';
import type { VersionCheck } from './cli-checks.js';
import type { LocalToolStatus } from './service.js';

export type EnvironmentItemId = 'git' | 'node' | 'shell' | 'mcp';
export type EnvironmentState = 'ok' | 'missing' | 'problem';

export interface EnvironmentItem {
  id: EnvironmentItemId;
  label: string;
  state: EnvironmentState;
  version: string | null;
  versionPhase: VersionCheck['phase'] | null;
  path: string | null;
  source: 'auto' | 'chosen' | null;
  /** Why it cannot be used, in plain Chinese; null when fine. */
  problem: string | null;
  /** What still works and what does not, so a missing piece never reads as "nothing works". */
  affects: string | null;
  /** The next step for the person. */
  fix: string | null;
  /** Official download page (Git, Node.js). */
  guideUrl: string | null;
  /** The person may pick the program file (Git, Node.js), like a CLI. */
  choosable: boolean;
}

export interface EnvironmentInput {
  git: LocalToolStatus;
  node: LocalToolStatus;
  gitVersion: VersionCheck;
  nodeVersion: VersionCheck;
  shell: { path: string | null; launchable: boolean };
  controlPlaneReady: boolean;
  mcpServerReady: boolean;
}

function runtimeItem(id: 'git' | 'node', status: LocalToolStatus, version: VersionCheck): EnvironmentItem {
  const missing = !status.path;
  const affects = id === 'git'
    ? '仓库变更、工作树，以及依赖工作树的 Workstream / Swarm 任务暂不可用；普通终端和桌面对话不受影响。'
    : 'Workstream / Swarm 编排、记忆工具和需要 Node.js 的 CLI 启动脚本（如 npm 安装的 Codex）暂不可用；原生程序的桌面对话和终端不受影响。';
  return {
    id,
    label: id === 'git' ? 'Git' : 'Node.js',
    state: missing ? (status.problem === 'chosen-missing' ? 'problem' : 'missing') : 'ok',
    version: version.version,
    versionPhase: status.path ? version.phase : null,
    path: status.path ?? status.chosenPath,
    source: status.path || status.chosenPath ? status.source : null,
    problem: missing ? status.problemText : null,
    affects: missing ? affects : null,
    fix: missing
      ? status.problem === 'chosen-missing'
        ? '重新选择程序，或恢复自动查找。'
        : `安装 ${id === 'git' ? 'Git' : 'Node.js'} 后点「重新检测」，或选择已安装的程序文件。`
      : null,
    guideUrl: RUNTIME_GUIDES[id].url,
    choosable: true,
  };
}

export function summarizeEnvironment(input: EnvironmentInput): EnvironmentItem[] {
  const git = runtimeItem('git', input.git, input.gitVersion);
  const node = runtimeItem('node', input.node, input.nodeVersion);
  const shellOk = Boolean(input.shell.path && input.shell.launchable);
  const shell: EnvironmentItem = {
    id: 'shell', label: '默认终端', state: shellOk ? 'ok' : 'missing', version: null, versionPhase: null,
    path: input.shell.path, source: input.shell.path ? 'auto' : null,
    problem: shellOk ? null : '没有找到可以启动的默认 Shell。',
    affects: shellOk ? null : '内置终端无法打开默认 Shell；桌面对话和其他已安装的 Shell 不受影响。',
    fix: shellOk ? null : '在「终端」设置中选择其他 Shell，或检查系统 Shell 的安装。',
    guideUrl: null, choosable: false,
  };
  let mcpProblem: string | null = null;
  let mcpFix: string | null = null;
  if (!input.mcpServerReady) {
    mcpProblem = '协作服务组件缺失。';
    mcpFix = '重新安装 AhaStudio。';
  } else if (!input.node.path) {
    mcpProblem = '协作服务需要 Node.js，但没有找到 Node.js。';
    mcpFix = '安装或选择 Node.js 后点「重新检测」。';
  } else if (!input.controlPlaneReady) {
    mcpProblem = '协作服务没有启动。';
    mcpFix = '重启 AhaStudio 后再试；若仍失败，请导出诊断信息。';
  }
  const mcp: EnvironmentItem = {
    id: 'mcp', label: 'MCP 协作服务', state: mcpProblem ? 'problem' : 'ok', version: null, versionPhase: null,
    path: null, source: null, problem: mcpProblem,
    affects: mcpProblem ? 'Workstream / Swarm 编排、记忆工具暂不可用；单聊和终端不受影响。' : null,
    fix: mcpFix, guideUrl: null, choosable: false,
  };
  return [git, node, shell, mcp];
}
