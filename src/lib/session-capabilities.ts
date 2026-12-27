import type {
  AgentDriverCapabilities, AgentDriverId, AgentSessionInfo, AgentSessionPolicy,
} from '../types';

/** Codex's own set, assumed for sessions a main process reported without capabilities. */
export const CODEX_CAPABILITIES: AgentDriverCapabilities = {
  supportsSteer: true,
  policies: ['workspace-write', 'read-only', 'full-auto'], policyNeedsRelaunch: false, network: true, models: true,
  efforts: true, images: true, compact: true, goal: true, feedback: true, usageLimits: true, skills: true,
  plugins: true, history: true, orchestration: true, rename: true, resume: true, terminalResume: true,
};

export const SESSION_DRIVER_IDS: readonly AgentDriverId[] = ['codex', 'claude', 'antigravity', 'grok', 'opencode', 'pi'];

export const DRIVER_LABELS: Record<AgentDriverId, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  grok: 'Grok',
  opencode: 'OpenCode',
  pi: 'Pi',
};

export function sessionCapabilities(info: Pick<AgentSessionInfo, 'capabilities'> | null | undefined): AgentDriverCapabilities {
  return info?.capabilities ?? CODEX_CAPABILITIES;
}

/** What a headless Worker of each driver can switch: its permission tiers, per-turn network access, and live steer support. */
export interface HeadlessWorkerControlCapabilities {
  policies: readonly AgentSessionPolicy[];
  network: boolean;
  supportsSteer: boolean;
}

// Mirrors the main process's driver capabilities for HEADLESS_WORKER_DRIVERS; a test keeps them equal.
const HEADLESS_WORKER_CONTROLS: Partial<Record<AgentDriverId, HeadlessWorkerControlCapabilities>> = {
  codex: { policies: ['workspace-write', 'read-only', 'full-auto'], network: true, supportsSteer: true },
  claude: { policies: ['workspace-write', 'read-only', 'full-auto'], network: false, supportsSteer: true },
  antigravity: { policies: ['workspace-write', 'full-auto'], network: false, supportsSteer: false },
  grok: { policies: ['workspace-write', 'full-auto'], network: false, supportsSteer: false },
  opencode: { policies: ['workspace-write', 'read-only', 'full-auto'], network: false, supportsSteer: false },
  pi: { policies: ['workspace-write', 'read-only', 'full-auto'], network: false, supportsSteer: true },
};

/** A driver's headless Worker controls, or null when its Workers run in a terminal. */
export function headlessWorkerControls(cliId: string | null | undefined): HeadlessWorkerControlCapabilities | null {
  return cliId ? HEADLESS_WORKER_CONTROLS[cliId as AgentDriverId] ?? null : null;
}

/** The policy picker's choices: only the tiers the driver enforces, in its own order. */
export function policyChoices(capabilities: AgentDriverCapabilities, labels: Record<AgentSessionPolicy, string>) {
  return capabilities.policies.map((value) => ({ value, label: labels[value] }));
}

/** The tier a new session of this driver starts in when the person asked for `wanted`. */
export function initialPolicy(capabilities: AgentDriverCapabilities, wanted: AgentSessionPolicy): AgentSessionPolicy {
  if (capabilities.policies.includes(wanted)) return wanted;
  if (wanted === 'read-only' && capabilities.policies.includes('workspace-write')) return 'workspace-write';
  return capabilities.policies[0] ?? wanted;
}
