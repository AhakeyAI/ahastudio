import { createContext, useContext } from 'react';
import type { CodeHighlightAppearance } from '../../lib/code-syntax-highlight';
import type { NativeChatFileLinkExistence } from '../../lib/shared/native-chat/native-chat-file-link-existence';

export interface AgentSessionContextValue {
  /** Directory that relative file links and changed-file paths resolve against. */
  cwd: string | null;
  hidden?: boolean;
  /** Picks the syntax theme for code blocks and diffs. */
  appearance: CodeHighlightAppearance;
  onNotify?: (message: string) => void;
  /** Workspace file-existence checker for inline clickable file path references in Markdown. */
  fileLinkExistence?: NativeChatFileLinkExistence | null;
  /** Set when approvals are answered somewhere other than the orchestration approval lane. */
  resolveApproval?: (approvalId: string, allow: boolean, reason?: string) => Promise<{ ok: boolean; error?: string }>;
  /** Direct sessions only: the conversation, and sending it a message the way the composer does (false: not sent). */
  sessionId?: string;
  sendMessage?: (text: string) => Promise<boolean>;
  /** Direct sessions only: puts an earlier message back in the composer so it can be edited and sent again. */
  editMessage?: (text: string) => void;
  /** Scroll a timeline row's top cleanly to the anchor offset while releasing stick-to-bottom. */
  scrollElementToTop?: (el: HTMLElement) => void;
}

export const AgentSessionContext = createContext<AgentSessionContextValue>({ cwd: null, appearance: 'light' });

export const useAgentSession = () => useContext(AgentSessionContext);

/** Same path as terminal links: the main process validates the target, then opens or reveals it. */
export async function openSessionTarget(target: string, session: AgentSessionContextValue, task?: { workstreamId: string; taskId: string }): Promise<void> {
  const openLink = window.vibeMeet?.shellPty?.openLink;
  if (!openLink) {
    session.onNotify?.('当前环境不支持打开链接');
    return;
  }
  try {
    const source = /^https?:\/\//i.test(target) && (task || session.sessionId)
      ? { ...task, ...(session.sessionId ? { targetKey: 'session:' + session.sessionId } : {}) }
      : undefined;
    const res = await openLink({ target, ...(session.cwd ? { cwd: session.cwd } : {}), ...(source ? { source } : {}) });
    if (!res.ok) session.onNotify?.(res.error ?? `无法打开：${target}`);
  } catch (error) {
    session.onNotify?.(error instanceof Error ? error.message : `无法打开：${target}`);
  }
}
