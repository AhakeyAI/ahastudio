import type { BrowserWindow } from 'electron';
import type { AgentStatusStore } from '../agent/agent-status-store.js';
import type { PtyWriteFn } from '../agent/agent-prompt-delivery.js';
import type { DaemonSessionConfig } from '../daemon-terminal-sessions.js';
import type { OrchestrationCliId } from '../local-cli.js';
import type { TerminalRuntimeTracker } from '../terminal-runtime-tracker.js';
import type { WorkstreamService } from '../workstream/workstream-service.js';

export interface IpcContext {
  // The workbench renderer may be a child view of the native frame.
  liveWindow: () => Pick<BrowserWindow, 'webContents' | 'isDestroyed' | 'isFocused' | 'isMinimized' | 'restore' | 'focus'> | null;
  getCurrentCwd: () => string | undefined;
  daemon?: DaemonSessionConfig;
  userDataDir?: () => string;
  agentStatusStore?: AgentStatusStore;
  agentHookEnv?: (ptyId: string, cliId?: OrchestrationCliId) => Record<string, string>;
  sendPtyInput?: PtyWriteFn;
  terminalTracker?: TerminalRuntimeTracker;
  /** Workstreams runtime (W2a); absent when `workstreamsEnabled` is off. */
  workstreamService?: WorkstreamService;
}
