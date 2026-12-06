import { useEffect, useState, useSyncExternalStore } from 'react';
import { FileText, ListTodo, UserRound, X } from 'lucide-react';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { TASK_STATUS_LABELS, TASK_STATUS_TONES } from '../../lib/workstream-ui-model';
import './workstream.css';

export type WorkstreamPeekRequest =
  | { kind: 'task'; workstreamId: string | null; taskId: string }
  | { kind: 'doc'; workstreamId: string | null; path: string; heading: string | null }
  | { kind: 'agent'; workstreamId: string | null; agentId: string };

/**
 * Read-only peek at what a chip or card points to, in the Workstream it came from (until the W2b
 * task / doc tabs): a task summary, a Shared File Space document, or an agent's status.
 */
export function WorkstreamPeekDrawer({ request, onClose }: { request: WorkstreamPeekRequest; onClose: () => void }) {
  useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const [doc, setDoc] = useState<{ text?: string; version?: number; error?: string } | null>(null);
  const workstreamId = request.workstreamId;
  useEffect(() => (workstreamId ? workstreamClient.watchSpace(workstreamId) : undefined), [workstreamId]);
  const docPath = request.kind === 'doc' ? request.path : null;
  useEffect(() => {
    if (!docPath || !workstreamId) return;
    let cancelled = false;
    setDoc(null);
    void getWorkstreamTransport().readDoc({ workstreamId, path: docPath }).then((res) => {
      if (cancelled) return;
      setDoc(res.ok ? { ...(res.text !== undefined ? { text: res.text } : {}), version: res.doc.version } : { error: res.error });
    });
    return () => { cancelled = true; };
  }, [docPath, workstreamId]);

  const space = workstreamClient.spaceSnapshot(workstreamId);
  let body: JSX.Element;
  if (!workstreamId) {
    body = <p className="ws-ask-context">这条链接没有所属 Workstream，无法定位。</p>;
  } else if (request.kind === 'task') {
    const task = workstreamClient.findTask(request.taskId, workstreamId);
    body = task ? (
      <>
        <div className="ws-taskcard-head">
          <ListTodo size={12} aria-hidden="true" /><span>{task.id}</span>
          <span className={`ws-status ws-tone-${TASK_STATUS_TONES[task.status]}`}><span className="ws-dot" aria-hidden="true" />{TASK_STATUS_LABELS[task.status]}</span>
        </div>
        <div className="ws-taskcard-title">{task.title}</div>
        <div className="ws-taskcard-sub">{[task.repoId, task.stage, `更新于 ${new Date(task.updatedAt).toLocaleString()}`].filter(Boolean).join(' · ')}</div>
        {task.notes && <div className="ws-taskcard-notes">{task.notes}</div>}
      </>
    ) : <p className="ws-ask-context">{space ? `${request.taskId} 不在这个 Workstream（或已删除）。` : '正在加载…'}</p>;
  } else if (request.kind === 'doc') {
    body = (
      <>
        <div className="ws-taskcard-head"><FileText size={12} aria-hidden="true" /><span>{request.path}{request.heading ? `#${request.heading}` : ''}{doc?.version ? ` · v${doc.version}` : ''}</span></div>
        {doc?.error ? <div className="ws-taskcard-error">{doc.error}</div>
          : doc ? <div className="ws-taskcard-notes">{doc.text ?? '（二进制文档，W2b 提供预览）'}</div>
            : <p className="ws-ask-context">正在读取…</p>}
      </>
    );
  } else {
    const agent = space?.agents.find((a) => a.id === request.agentId);
    body = agent ? (
      <>
        <div className="ws-taskcard-head"><UserRound size={12} aria-hidden="true" /><span>@{agent.handle} · {agent.role}</span></div>
        <div className="ws-taskcard-title">{agent.title}</div>
        <div className="ws-taskcard-sub">{[agent.status, agent.cliId, agent.taskId, agent.lastOutcomeUnknown ? '结果未知，待核对' : null].filter(Boolean).join(' · ')}</div>
        {agent.lastTurnText && <div className="ws-taskcard-notes">{agent.lastTurnText}</div>}
      </>
    ) : <p className="ws-ask-context">{space ? '这个 Agent 不在这个 Workstream。' : '正在加载…'}</p>;
  }
  return (
    <aside className="ws-ui ws-peek" role="dialog" aria-label="Workstream 预览">
      <button type="button" className="ws-btn is-ghost ws-peek-close" aria-label="关闭预览" onClick={onClose}><X size={14} /></button>
      {body}
    </aside>
  );
}
