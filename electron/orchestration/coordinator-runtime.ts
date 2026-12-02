import type { BuildDispatchPreambleInput } from './worker-dispatch-preamble.js';
import type { PendingRemoteProposal, RemoteAgentCandidate } from './remote-dispatch.js';
import type {
  OrchestrationAgentRosterEntry,
  OrchestrationDispatchRecord,
  OrchestrationStartObservation,
  OrchestrationTaskRecord,
} from './orchestration-types.js';

export interface WorkerPaneCandidate {
  ptyId: string;
  agentId?: string | null;
  cwd?: string;
}

export interface CoordinatorRuntime {
  buildDispatchBrief?: (input: BuildDispatchPreambleInput) => string;
  cliCommand?: string;
  maxDepth?: number;
  listWorkerCandidates: (excludePaneIds: ReadonlySet<string>, cwd?: string, cliId?: string) => WorkerPaneCandidate[];
  listLocalCodingAgents?: () => OrchestrationAgentRosterEntry[];
  listRemoteCandidates?: (cwd?: string) => Promise<RemoteAgentCandidate[]>;
  dispatchRemote?: (
    task: OrchestrationTaskRecord, candidate: RemoteAgentCandidate, from?: string, cwd?: string, selectionReason?: string,
  ) => Promise<PendingRemoteProposal | { dispatch: OrchestrationDispatchRecord }>;
  launchDependent?: (task: OrchestrationTaskRecord, cliId: string) => Promise<void>;
  verifyCodeInputs?: (task: OrchestrationTaskRecord, cwd?: string) => Promise<void>;
  spawnWorker?: (input: {
    runId: string;
    task: OrchestrationTaskRecord;
    cliId?: string;
    cwd?: string;
  }) => Promise<WorkerPaneCandidate | null>;
  isPaneAlive: (ptyId: string) => boolean;
  hasPaneExited: (ptyId: string) => boolean;
  sendTurn: (input: {
    ptyId: string;
    body: string;
    freshlySpawned?: boolean;
    submit?: boolean;
  }) => Promise<{
    ok: boolean;
    error?: string;
    startObservation?: OrchestrationStartObservation;
    observationReason?: string;
    promptDeferred?: boolean;
  }>;
  notifyStateChanged: (reason: string, runId?: string) => void;
}
