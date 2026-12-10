import type { AgentQuestion } from '../orchestration/agent-session-driver.js';

export type WorkerApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface WorkerApprovalPayload {
  approvalId: string;
  dispatchId: string;
  taskId: string;
  runId: string;
  workerHandle: string;
  ptyId: string;
  provider: string;
  eventName: string;
  toolName: string;
  toolInput?: string;
  message?: string;
  status: WorkerApprovalStatus;
  createdAt: string;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  reason?: string | null;
}

export type WorkerNativeQuestionStatus = 'pending' | 'answered' | 'skipped' | 'expired';

/** A structured question a headless Worker's own agent asked through its native protocol. */
export interface WorkerNativeQuestionPayload {
  requestId: string;
  dispatchId: string;
  taskId: string;
  runId: string;
  workerHandle: string;
  /** The driver that asked (codex, claude, antigravity, grok). */
  provider: string;
  method: string;
  questions: AgentQuestion[];
  status: WorkerNativeQuestionStatus;
  createdAt: string;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  answers?: Record<string, string[]> | null;
  reason?: string | null;
}

