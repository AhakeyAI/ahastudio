import type { AgentDriverId, AgentSessionPolicy, LocalCliInfo } from '../types';
import { agentSessionClient } from './agent-session-client';
import { launcherCatalog, resolveLaunchPolicy } from './launcher-catalog';
import { DRIVER_LABELS } from './session-capabilities';
import { stageWindowStore } from './stage-window-store';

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
 * Starts a desktop conversation with a driver and opens its tab. The starting tier is always one
 * the driver enforces (`initialPolicy`), so drivers without `workspace-write` still start.
 */
export async function launchDesktopSession(input: {
  provider: AgentDriverId;
  cwd?: string;
  policy?: AgentSessionPolicy;
  title?: string;
  focusComposer?: boolean;
}): Promise<LaunchResult> {
  const catalog = await launcherCatalog.ready();
  const capabilities = catalog.drivers.find((driver) => driver.id === input.provider)?.capabilities;
  const policy = resolveLaunchPolicy(input.provider, capabilities, input.policy ?? 'workspace-write');
  const res = await agentSessionClient.create({ ...(input.cwd ? { cwd: input.cwd } : {}), provider: input.provider, policy });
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

export function launchTerminalAgent(agent: { id: string; label: string }, cwd?: string): Promise<void> {
  return stageWindowStore.createWindow('terminal', { localCliId: agent.id, title: agent.label, ...(cwd ? { cwd } : {}) });
}

export function launchShell(shell: Pick<LocalCliInfo, 'id' | 'label'>, cwd?: string): Promise<void> {
  return stageWindowStore.createWindow('terminal', { localCliId: 'shell', shellId: shell.id, title: shell.label, ...(cwd ? { cwd } : {}) });
}
