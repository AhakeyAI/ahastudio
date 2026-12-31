// Unified sidebar row status hierarchy and visual recession rules.
// Adapted from T3 Code (packages/client-runtime/src/state/threadStatus.ts, MIT,
// Copyright (c) 2026 T3 Tools Inc.).

import type { AgentPaneStatus, AgentSessionInfo } from '../types';

export type SidebarRowStatus =
  | 'input'
  | 'approval'
  | 'error'
  | 'running'
  | 'unread_done'
  | 'idle';

/** Lower rank is more urgent; drives collapsed project status dots and priority display. */
export const SIDEBAR_STATUS_RANK: Record<SidebarRowStatus, number> = {
  input: 0,
  approval: 1,
  error: 2,
  running: 3,
  unread_done: 4,
  idle: 5,
};

export interface SidebarStatusPresentation {
  status: SidebarRowStatus;
  /** Short Chinese status label shown in the row's status slot; null means fall back to age. */
  label: string | null;
  /** Semantic token family matching docs/UI-STYLEGUIDE.md §2.3. */
  tone: 'warning' | 'danger' | 'info' | 'success' | 'muted';
  /** Collapsed project folder dot tone; null when idle. */
  dotTone: 'warning' | 'danger' | 'info' | 'success' | null;
}

const PRESENTATIONS: Record<SidebarRowStatus, SidebarStatusPresentation> = {
  input: { status: 'input', label: '待回答', tone: 'warning', dotTone: 'warning' },
  approval: { status: 'approval', label: '待确认', tone: 'warning', dotTone: 'warning' },
  error: { status: 'error', label: '异常', tone: 'danger', dotTone: 'danger' },
  running: { status: 'running', label: '运行中', tone: 'info', dotTone: 'info' },
  unread_done: { status: 'unread_done', label: '已完成', tone: 'success', dotTone: 'success' },
  idle: { status: 'idle', label: null, tone: 'muted', dotTone: null },
};

export type SessionStatusInput = Pick<
  AgentSessionInfo,
  'status' | 'pendingQuestions' | 'autoReviewDenial' | 'queuePaused' | 'storageError'
>;

export function hasUnreadCompletion(
  completedAt: number | null | undefined,
  lastVisitedAt: number | null | undefined,
): boolean {
  if (typeof completedAt !== 'number' || !Number.isFinite(completedAt) || completedAt <= 0) {
    return false;
  }
  if (typeof lastVisitedAt !== 'number' || !Number.isFinite(lastVisitedAt)) {
    return true;
  }
  return completedAt > lastVisitedAt;
}

export function resolveSessionRowStatus(
  session: SessionStatusInput | undefined,
  opts: { lastVisitedAt?: number | null; lastCompletedAt?: number | null } = {},
): SidebarRowStatus {
  if (!session) return 'idle';
  if (session.pendingQuestions.length > 0) return 'input';
  if (session.autoReviewDenial?.approvable || session.queuePaused) return 'approval';
  if (session.status === 'failed' || Boolean(session.storageError)) return 'error';
  if (session.status === 'running' || session.status === 'starting') return 'running';
  if (hasUnreadCompletion(opts.lastCompletedAt, opts.lastVisitedAt)) return 'unread_done';
  return 'idle';
}

export interface TerminalStatusInput {
  phase?: 'starting' | 'running' | 'exited' | 'error' | 'closing';
  error?: string | null;
  agentStatus?: AgentPaneStatus | null;
  unread?: boolean;
}

export function resolveTerminalRowStatus(input: TerminalStatusInput): SidebarRowStatus {
  if (input.error || input.phase === 'error' || input.agentStatus?.state === 'error') {
    return 'error';
  }
  if (input.agentStatus?.state === 'waiting') {
    return input.agentStatus.waitKind === 'permission' ? 'approval' : 'input';
  }
  if (input.agentStatus?.state === 'working' || input.phase === 'starting') {
    return 'running';
  }
  if (input.unread || input.agentStatus?.unread) {
    return 'unread_done';
  }
  return 'idle';
}

export function presentSidebarStatus(status: SidebarRowStatus): SidebarStatusPresentation {
  return PRESENTATIONS[status];
}

/**
 * Whether a sidebar row steps back visually so actionable and unread rows stand out.
 * Running rows also recede slightly (they do not need your input yet), matching T3 Code's triage calm.
 */
export function shouldRecedeSidebarRow(input: {
  status: SidebarRowStatus;
  active: boolean;
  selected?: boolean;
}): boolean {
  if (input.active || input.selected) return false;
  if (
    input.status === 'input' ||
    input.status === 'approval' ||
    input.status === 'error' ||
    input.status === 'unread_done'
  ) {
    return false;
  }
  return true;
}

/** Returns the most urgent non-idle status among items, or null if all are idle. */
export function resolveMostUrgentStatus(
  statuses: readonly SidebarRowStatus[],
): Exclude<SidebarRowStatus, 'idle'> | null {
  let best: Exclude<SidebarRowStatus, 'idle'> | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const status of statuses) {
    if (status === 'idle') continue;
    const rank = SIDEBAR_STATUS_RANK[status];
    if (rank < bestRank) {
      bestRank = rank;
      best = status;
    }
  }
  return best;
}

/** First visible glyph for a project monogram tile (handles CJK and ASCII cleanly). */
export function projectMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  const cleaned = trimmed.replace(/^[^A-Za-z0-9\u4E00-\u9FFF]+/u, '') || trimmed;
  const first = Array.from(cleaned)[0] ?? '?';
  return /^[a-z]$/u.test(first) ? first.toUpperCase() : first;
}
