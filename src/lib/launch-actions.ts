import type { AgentDriverId, AgentPermissionState, LocalCliInfo } from '../types';
import { agentPermissionsClient } from './agent-permissions-client';
import { agentSessionClient } from './agent-session-client';
import { launcherCatalog, resolveLaunchPermission } from './launcher-catalog';
import { DRIVER_LABELS } from './session-capabilities';
import { stageWindowStore } from './stage-window-store';
import { terminalSessionStore } from './terminal-session-store';

const pendingComposerFocus = new Set<string>();

/** One-shot request: the next view of this conversation focuses its composer when it mounts. */
export const composerFocusRequests = {
  request(workerId: string): void {
    pendingComposerFocus.add(workerId);
  },
  consume(workerId: string | undefined): boolean {
    if (!workerId || !pendingComposerFocus.has(workerId)) return false;
    pendingComposerFocus.delete(workerId);
    return true;
  },
};

export type LaunchResult = { ok: true; sessionId?: string; cwd?: string } | { ok: false; error: string };

/**
 * Starts a desktop conversation with a driver and opens its tab. Without an explicit pick it starts
 * on the person's stored default for that agent; either way only on a mode the driver enforces.
 */
export async function launchDesktopSession(input: {
  provider: AgentDriverId;
  cwd?: string;
  permission?: AgentPermissionState;
  title?: string;
  focusComposer?: boolean;
}): Promise<LaunchResult> {
  const [catalog, settings] = await Promise.all([launcherCatalog.ready(), agentPermissionsClient.ready()]);
  const capabilities = catalog.drivers.find((driver) => driver.id === input.provider)?.capabilities;
  const { permission, policy } = resolveLaunchPermission(input.provider, capabilities, settings, input.permission);
  const res = await agentSessionClient.create({
    ...(input.cwd ? { cwd: input.cwd } : {}), provider: input.provider, policy, permission,
  });
  if (!res.ok) return res;
  if (input.focusComposer !== false) composerFocusRequests.request(res.session.id);
  await stageWindowStore.createWindow('agent-session', {
    cwd: res.session.cwd,
    workerId: res.session.id,
    localCliId: input.provider,
    title: input.title ?? `${DRIVER_LABELS[input.provider]} 会话`,
  });
  return { ok: true, sessionId: res.session.id, cwd: res.session.cwd };
}

/** Create the PTY first. The persistent tab attaches to the same fixed id on mount. */
export async function launchReadyTerminal(agent: { id: string; label: string } | null, cwd?: string): Promise<void> {
  const api = window.vibeMeet.shellPty;
  const terminalId = crypto.randomUUID();
  const dir = cwd ?? (await launcherCatalog.ready()).defaultCwd;
  if (!dir) throw new Error('无法确定主目录，请选择项目文件夹。');
  const target = agent ? { cliId: agent.id } : { shellId: 'default' };
  const result = await api.create({ terminalId, cwd: dir, ...target, appearance: terminalSessionStore.getAppearance() });
  if (!result.ok) throw new Error(result.error ?? '无法启动终端');
  if (result.exited) throw new Error('终端在启动时已退出，请检查程序和目录。');
  try {
    await stageWindowStore.createWindow('terminal', {
      windowId: terminalId, cwd: dir, localCliId: agent?.id ?? 'shell', title: agent?.label ?? '终端',
      ...(!agent ? { shellId: 'default' } : {}),
    });
  } catch (error) {
    await api.kill(result.ptyId);
    throw error;
  }
}

export function launchTerminalAgent(agent: { id: string; label: string }, cwd?: string): Promise<void> {
  return stageWindowStore.createWindow('terminal', { localCliId: agent.id, title: agent.label, ...(cwd ? { cwd } : {}) });
}

export function launchShell(shell: Pick<LocalCliInfo, 'id' | 'label'>, cwd?: string): Promise<void> {
  return stageWindowStore.createWindow('terminal', { localCliId: 'shell', shellId: shell.id, title: shell.label, ...(cwd ? { cwd } : {}) });
}
