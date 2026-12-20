import { useMemo, useState } from 'react';
import { BellRing, FileText, ListTodo } from 'lucide-react';
import { attentionRequests } from '../../lib/workstream-ui-model';
import type { WorkstreamBoardEvent } from '../../types';
import './workstream.css';

const COLLAPSED_LIMIT = 3;

function formatAttentionTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return at.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** Documents agents asked the person to look at (RequestAttention), newest first; a click opens the doc at the heading. */
export function WorkstreamAttentionList({
  events,
  onOpenDoc,
  onOpenTask,
}: {
  events: readonly WorkstreamBoardEvent[];
  onOpenDoc: (path: string, heading: string | null) => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const requests = useMemo(() => attentionRequests(events), [events]);
  const [expanded, setExpanded] = useState(false);
  if (requests.length === 0) return null;
  const shown = expanded ? requests : requests.slice(0, COLLAPSED_LIMIT);
  return (
    <section className="ws-ui ws-attention" aria-label="请你查看的文档">
      <div className="ws-attention-head">
        <BellRing size={13} aria-hidden="true" />
        <strong>请你查看</strong>
        <span>{requests.length} 条</span>
        {requests.length > COLLAPSED_LIMIT && (
          <button type="button" className="ws-btn is-ghost" onClick={() => setExpanded((v) => !v)}>
            {expanded ? '收起' : `显示全部 ${requests.length} 条`}
          </button>
        )}
      </div>
      <ul className="ws-attention-list">
        {shown.map((request) => (
          <li key={request.seq} className="ws-attention-row">
            <button
              type="button"
              className="ws-attention-item"
              title="打开文档"
              onClick={() => onOpenDoc(request.path, request.heading)}
            >
              <span className="ws-attention-meta">
                <b>{request.fromLabel}</b>
                <span>{formatAttentionTime(request.createdAt)}</span>
              </span>
              <span className="ws-attention-note">{request.note}</span>
              <span className="ws-attention-target">
                <FileText size={11} aria-hidden="true" />
                {request.path}{request.heading ? ` › #${request.heading}` : ''}
              </span>
            </button>
            {request.taskId && onOpenTask && (
              <button type="button" className="ws-attention-task" onClick={() => onOpenTask(request.taskId!)}>
                <ListTodo size={10} aria-hidden="true" /> {request.taskId}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
