import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Check, Send } from 'lucide-react';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import {
  clearSubmittedDraft,
  docDraft,
  sentCommentStore,
  setDocDraft,
  type DocsViewState,
} from '../../lib/workstream-docs-state';
import { formatCompactRelativeTime } from '../../lib/workstream-panel-model';
import type { SharedDocComment } from '../../types';
import { Button } from '../ui';

const ORCHESTRATOR = 'orchestrator';

function CommentCard({ comment, sent, children }: { comment: SharedDocComment; sent?: boolean; children?: ReactNode }) {
  return (
    <article className={`ws-docs-comment${comment.status === 'resolved' ? ' is-resolved' : ''}`}>
      <header>
        <b>{comment.author === 'user' ? '你' : comment.author === ORCHESTRATOR ? '协调者' : `@${comment.author}`}</b>
        <time className="swarm-muted swarm-tnum" dateTime={comment.createdAt} title={new Date(comment.createdAt).toLocaleString()}>
          {formatCompactRelativeTime(comment.createdAt)}
        </time>
        <span className="swarm-spacer" />
        {sent && <span className="swarm-chip">已发送</span>}
      </header>
      {comment.anchorText && <blockquote>{comment.anchorText}</blockquote>}
      <p>{comment.body}</p>
      {children && <footer>{children}</footer>}
    </article>
  );
}

/** Comments of one document. The parent keys this by document, so nothing here outlives a switch. */
export function WorkstreamDocComments({ workstreamId, path, comments, view, readOnly, onNotify }: {
  workstreamId: string;
  path: string;
  comments: readonly SharedDocComment[];
  view: DocsViewState;
  readOnly: boolean;
  onNotify?: (message: string) => void;
}) {
  const sent = useSyncExternalStore(sentCommentStore.subscribe, sentCommentStore.get);
  const [saving, setSaving] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const draft = docDraft(view, path);
  const open = useMemo(() => comments.filter((c) => c.status === 'open'), [comments]);
  const resolved = useMemo(() => comments.filter((c) => c.status === 'resolved'), [comments]);
  // The Orchestrator does not need its own comments sent back to it.
  const unsent = open.filter((c) => !sent.has(c.id) && c.author !== ORCHESTRATOR);

  const refresh = () => {
    void workstreamClient.refreshSpace(workstreamId);
    void workstreamClient.refresh();
  };

  const submit = async (dispatch: boolean) => {
    const body = draft.body.trim();
    if (!body || readOnly || saving) return;
    const anchorText = draft.anchor.trim();
    setSaving(true);
    try {
      const res = await getWorkstreamTransport().addDocComment({ workstreamId, path, body, ...(anchorText ? { anchorText } : {}), dispatch });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      if (dispatch) sentCommentStore.mark([res.comment.id]);
      clearSubmittedDraft(workstreamId, path, draft);
      onNotify?.(dispatch ? '评论已保存并发给协调者' : '评论已保存');
      refresh();
    } finally {
      setSaving(false);
    }
  };

  const send = async (key: string, ids: string[]) => {
    if (readOnly || sendingId || ids.length === 0) return;
    setSendingId(key);
    try {
      const res = await getWorkstreamTransport().dispatchDocComment({ workstreamId, path, commentIds: ids });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      sentCommentStore.mark(res.commentIds);
      onNotify?.(`已把 ${res.dispatched} 条评论发给协调者`);
    } finally {
      setSendingId(null);
    }
  };

  const resolve = async (commentId: string) => {
    if (readOnly) return;
    const res = await getWorkstreamTransport().resolveDocComment({ workstreamId, commentId });
    if (!res.ok) onNotify?.(res.error);
    else refresh();
  };

  return (
    <section className="ws-docs-comments" aria-label="文档评论">
      {open.length > 0 && (
        <header className="ws-docs-comments-head">
          <span>{open.length} 条未解决{unsent.length > 0 ? `，${unsent.length} 条未发送` : ''}</span>
          <span className="swarm-spacer" />
          {unsent.length > 1 && (
            <Button size="sm" variant="outline" disabled={readOnly || sendingId !== null} onClick={() => void send('*', unsent.map((c) => c.id))}>
              <Send size={12} aria-hidden /> 全部发给协调者
            </Button>
          )}
        </header>
      )}
      <div className="ws-docs-comment-list scrollbar-sidebar">
        {comments.length === 0 && <p className="ws-docs-comments-empty">还没有评论。在下面写下意见，可以直接发给协调者处理。</p>}
        {open.map((c) => (
          <CommentCard key={c.id} comment={c} sent={sent.has(c.id)}>
            <button type="button" className="swarm-mini-btn" disabled={readOnly} onClick={() => void resolve(c.id)}>
              <Check size={11} aria-hidden /> 标为已解决
            </button>
            <button type="button" className="swarm-mini-btn" disabled={readOnly || sendingId !== null} onClick={() => void send(c.id, [c.id])}>
              <Send size={11} aria-hidden /> {sent.has(c.id) ? '再次发送' : '发给协调者'}
            </button>
          </CommentCard>
        ))}
        {resolved.length > 0 && (
          <details className="ws-docs-resolved">
            <summary>已解决 {resolved.length} 条</summary>
            {resolved.map((c) => <CommentCard key={c.id} comment={c} />)}
          </details>
        )}
      </div>
      {readOnly ? <p className="ws-docs-comments-empty">当前是只读快照，不能评论。</p> : (
        <form className="ws-docs-comment-form" onSubmit={(e) => { e.preventDefault(); void submit(true); }}>
          <input
            value={draft.anchor}
            maxLength={500}
            aria-label="评论针对的原文或标题"
            placeholder="针对哪段原文或标题（可选）"
            onChange={(e) => setDocDraft(workstreamId, path, { ...draft, anchor: e.target.value })}
          />
          <textarea
            rows={3}
            value={draft.body}
            maxLength={8_000}
            aria-label="评论内容"
            placeholder="写下意见或修改建议…"
            onChange={(e) => setDocDraft(workstreamId, path, { ...draft, body: e.target.value })}
          />
          <div className="ws-docs-comment-form-actions">
            <Button size="sm" variant="outline" disabled={saving || !draft.body.trim()} onClick={() => void submit(false)}>仅保存</Button>
            <Button size="sm" type="submit" disabled={saving || !draft.body.trim()}><Send size={12} aria-hidden /> 发给协调者</Button>
          </div>
        </form>
      )}
    </section>
  );
}
