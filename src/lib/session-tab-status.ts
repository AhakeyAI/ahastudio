import type { AgentSessionInfo } from '../types';

export type SessionTabTone = 'running' | 'starting' | 'waiting' | 'error' | 'exited';

/**
 * The dot on a desktop conversation's tab: the conversation's real run state, or nothing while it
 * idles. A question waiting on the person outranks a running turn.
 */
export function sessionTabStatus(
  info: Pick<AgentSessionInfo, 'status' | 'pendingQuestions' | 'error'> | null | undefined,
): { tone: SessionTabTone; label: string } | null {
  if (!info) return null;
  if (info.pendingQuestions?.length) return { tone: 'waiting', label: '等待你回答' };
  switch (info.status) {
    case 'running': return { tone: 'running', label: '运行中' };
    case 'starting': return { tone: 'starting', label: '启动中' };
    case 'failed': return { tone: 'error', label: info.error ? `错误：${info.error}` : '错误' };
    case 'suspended': return { tone: 'exited', label: '已暂停' };
    case 'closed': return { tone: 'exited', label: '已结束' };
    default: return null;
  }
}
