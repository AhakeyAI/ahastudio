import type { LiveCommandOutputs } from '../orchestration/worker-timeline.js';
import type { BrowserWindow } from 'electron';
import type { AgentStatusStore } from '../agent/agent-status-store.js';
import type { PtyWriteFn } from '../agent/agent-prompt-delivery.js';
import type { DaemonSessionConfig } from '../daemon-terminal-sessions.js';
import type { OrchestrationCliId } from '../local-cli.js';
import type { TerminalRuntimeTracker } from '../terminal-runtime-tracker.js';
import type { WorkstreamService } from '../workstream/workstream-service.js';

export interface IpcContext {
  liveCommandOutputs?: LiveCommandOutputs;
  /** Active detail views in the main window. Without a registry, send all (standalone hosts). */
  timelineWatches?: Set<string>;
  /** Visible terminal PTYs in the main window. Without a registry, send all (still coalesced). */
  ptyWatches?: Set<string>;
  liveWindow: () => BrowserWindow | null;
  getCurrentCwd: () => string | undefined;
  daemon?: DaemonSessionConfig;
  userDataDir?: () => string;
  agentStatusStore?: AgentStatusStore;
  agentHookEnv?: (ptyId: string, cliId?: OrchestrationCliId) => Record<string, string>;
  sendPtyInput?: PtyWriteFn;
  terminalTracker?: TerminalRuntimeTracker;
  /** Workstreams runtime; populated during desktop startup. */
  workstreamService?: WorkstreamService;
}
