import { createContext, useContext } from 'react';
import type { CodeHighlightAppearance } from '../../lib/code-syntax-highlight';
import type { NativeChatFileLinkExistence } from '../../lib/shared/native-chat/native-chat-file-link-existence';

export interface AgentSessionContextValue {
  /** Directory that relative file links and changed-file paths resolve against. */
  cwd: string | null;
  remote?: import('../../lib/stage-window-store').StageWindow['remote'];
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
export async function openSessionTarget(target: string, session: AgentSessionContextValue): Promise<void> {
  if (session.remote && !/^https?:\/\//i.test(target)) {
    const { dispatchId, attemptId, snapshotOid, projectRoot } = session.remote;
    if (!snapshotOid) return session.onNotify?.('成果尚未导入，请在回传完成后打开文件。');
    try {
      const review = await window.vibeMeet.collaboration.resolveReview({ dispatchId, attemptId, oid: snapshotOid, file: target });
      if ('error' in review) return session.onNotify?.(review.error);
      const { rootPath, relativePath } = review;
      if (!relativePath) throw new Error('无法定位成果文件。');
      const { stageWindowStore } = await import('../../lib/stage-window-store');
      const opened = await stageWindowStore.openPreview({ rootPath, target: { kind: 'file', rootPath, relativePath } }, projectRoot);
      if (!opened) throw new Error('无法打开审查文件。');
    } catch (error) {
      session.onNotify?.(error instanceof Error ? error.message : '无法打开审查文件。');
    }
    return;
  }
  const openLink = window.vibeMeet?.shellPty?.openLink;
  if (!openLink) {
    session.onNotify?.('当前环境不支持打开链接');
    return;
  }
  try {
    const res = await openLink({ target, ...(session.cwd ? { cwd: session.cwd } : {}) });
    if (!res.ok) session.onNotify?.(res.error ?? `无法打开：${target}`);
  } catch (error) {
    session.onNotify?.(error instanceof Error ? error.message : `无法打开：${target}`);
  }
}
