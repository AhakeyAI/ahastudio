import { memo, useContext, useMemo, useState } from 'react';
import { ExternalLink, FileText, GitPullRequest, Link2, ListTodo, Network, UserRound } from 'lucide-react';
import { openSwarmPanel } from '../../lib/swarm-client';
import { openWorkstreamAgent, openWorkstreamDoc, openWorkstreamTask, WorkstreamScopeContext } from '../../lib/workstream-client';
import { parseDocumentHref, parseTaskToolCard, type TaskCardLink, type TaskToolItemLike } from '../../lib/workstream-ui-model';
import { openSessionFile, useAgentSession } from '../agent-session/session-context';
import './workstream.css';

function shortTime(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

const LINK_ICONS = { document: FileText, experiment: FileText, pr: GitPullRequest, url: ExternalLink, session: UserRound, swarm: Network } as const;

/**
 * Compact receipt for an Orchestrator `CreateTask` / `UpdateTask` call, or a `SpawnAgent` that opened its task: the task
 * number and title, a status pill (`in_review` highlighted), repo and time, folded notes, links that
 * open the shared doc / PR / agent, custom fields and where the task came from.
 */
export const WorkstreamTaskToolCard = memo(function WorkstreamTaskToolCard({ item }: { item: TaskToolItemLike }) {
  const session = useAgentSession();
  const scope = useContext(WorkstreamScopeContext);
  const card = useMemo(() => parseTaskToolCard(item), [item]);
  const [notesOpen, setNotesOpen] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);
  if (!card) return null;

  const openLink = (link: TaskCardLink) => {
    if (link.kind === 'document' || link.kind === 'experiment') {
      const doc = parseDocumentHref(link.target);
      if (doc) openWorkstreamDoc(doc.path, doc.heading, scope);
    } else if (link.kind === 'session') {
      openWorkstreamAgent(link.target, scope);
    } else if (link.kind === 'swarm') {
      openSwarmPanel(link.target);
    } else {
      void openSessionFile(link.target, session, scope && card.taskId ? { task: { workstreamId: scope, taskId: card.taskId } } : {});
    }
  };
  const links = linksOpen ? card.links : card.links.slice(0, 3);

  return (
    <div className="ws-ui ws-taskcard" data-asv-row role="group" aria-label={card.heading}>
      <div className="ws-taskcard-head">
        <ListTodo size={12} aria-hidden="true" />
        <span>{card.heading}{card.running ? ' · 进行中…' : ''}</span>
        {card.status && (
          <span className={`ws-status ws-tone-${card.statusTone}`}>
            <span className="ws-dot" aria-hidden="true" />{card.statusLabel}
          </span>
        )}
      </div>
      {card.taskId ? (
        <button type="button" className="ws-linkbtn ws-taskcard-title" onClick={() => openWorkstreamTask(card.taskId!, scope)}>{card.title}</button>
      ) : (
        <div className="ws-taskcard-title">{card.title}</div>
      )}
      {(card.repoId || card.updatedAt || card.stage) && (
        <div className="ws-taskcard-sub">
          {[card.repoId, card.stage ? `阶段 ${card.stage}` : null, card.updatedAt ? `更新于 ${shortTime(card.updatedAt)}` : null].filter(Boolean).join(' · ')}
        </div>
      )}
      {card.notes && (
        <>
          <div className="ws-taskcard-notes">{notesOpen ? card.notes : card.notesPreview}</div>
          {card.notesTruncated && (
            <button type="button" className="ws-linkbtn" onClick={() => setNotesOpen((v) => !v)}>{notesOpen ? '收起' : '展开全部'}</button>
          )}
        </>
      )}
      {card.fields.length > 0 && (
        <div className="ws-taskcard-row">
          {card.fields.map(([key, value]) => <span key={key}>{key}: <b>{value}</b></span>)}
        </div>
      )}
      {card.links.length > 0 && (
        <div className="ws-taskcard-links">
          {links.map((link) => {
            const Icon = LINK_ICONS[link.kind] ?? Link2;
            return (
              <button key={`${link.kind}:${link.target}`} type="button" className="ws-linkbtn" title={link.target} onClick={() => openLink(link)}>
                <Icon size={12} aria-hidden="true" /> {link.label}
              </button>
            );
          })}
          {card.links.length > 3 && (
            <button type="button" className="ws-linkbtn" onClick={() => setLinksOpen((v) => !v)}>
              {linksOpen ? '收起链接' : `展开全部 ${card.links.length} 个链接`}
            </button>
          )}
        </div>
      )}
      {card.error && <div className="ws-taskcard-error">{card.error}</div>}
      {(card.createdAt || card.createdBySessionId) && (
        <div className="ws-taskcard-meta">
          {[card.createdAt ? `创建于 ${shortTime(card.createdAt)}` : null, card.createdBySessionId ? `来源 ${card.createdBySessionId}` : null].filter(Boolean).join(' · ')}
        </div>
      )}
    </div>
  );
});
