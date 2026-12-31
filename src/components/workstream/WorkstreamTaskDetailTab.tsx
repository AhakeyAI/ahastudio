import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { SelectBox } from '../ui';
import {
  AlertTriangle,
  Bot,
  ExternalLink,
  FileText,
  FlaskConical,
  GitPullRequest,
  Link2,
  ListTodo,
  Network,
  Trash2,
} from 'lucide-react';
import { openWorkstreamDoc, workstreamClient, WorkstreamScopeContext } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import {
  isAgentWaitingOnYou,
  taskAssociatedAgents,
  taskWorktreeRefs,
} from '../../lib/workstream-panel-model';
import { TASK_STATUS_LABELS, TASK_STATUS_TONES } from '../../lib/workstream-ui-model';
import type { WorkstreamAgentView, WorkstreamTask, WorkstreamTaskStatus } from '../../types';
import { SessionMarkdown } from '../agent-session/SessionMarkdown';
import { SwarmAvatar } from '../swarm/SwarmAvatar';
import { WorkstreamWorktreeLinks, type GitViewTarget } from './WorkstreamWorktreeLinks';
import '../swarm/swarm-panel.css';
import './workstream.css';

const ALL_STATUSES: readonly WorkstreamTaskStatus[] = ['todo', 'in_progress', 'in_review', 'done', 'canceled'];

const DELIVERY_LABELS: Record<WorkstreamTask['deliveryTarget'], string> = {
  'local-main': '本地主线 (local-main)',
  'pr-only': '仅 PR 交付 (pr-only)',
  none: '无代码合入 (none)',
};

const MODE_LABELS: Record<WorkstreamTask['executionMode'], string> = {
  standalone: '独立 Agent (星型)',
  swarm: '嵌套 Swarm (网状)',
};

const AGENT_STATUS_LABELS: Record<WorkstreamAgentView['status'], string> = {
  running: '运行中',
  pending: '排队中',
  idle: '空闲',
};

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function WorkstreamTaskDetailTab({
  workstreamId,
  taskId,
  onOpenAgent,
  onOpenDoc,
  onOpenSwarm,
  onOpenGitTarget,
  onBackToWorkstream,
  onClose,
  onNotify,
}: {
  workstreamId: string;
  taskId: string;
  onOpenAgent: (workstreamId: string, agent: WorkstreamAgentView) => void;
  onOpenDoc?: (workstreamId: string, path: string, heading: string | null) => void;
  onOpenSwarm?: (swarmId: string) => void;
  /** Shows one worktree of this task in the right panel's Changes / Worktrees tab. */
  onOpenGitTarget?: (target: GitViewTarget) => void;
  onBackToWorkstream: () => void;
  onClose: () => void;
  onNotify?: (message: string) => void;
}) {
  const subscribeSpace = useCallback((listener: () => void) => workstreamClient.subscribeSpace(workstreamId, listener), [workstreamId]);
  const space = useSyncExternalStore(subscribeSpace, () => workstreamClient.spaceSnapshot(workstreamId));
  useEffect(() => workstreamClient.watchSpace(workstreamId), [workstreamId]);

  const workstream = space?.workstreams.find((w) => w.id === workstreamId) ?? null;
  const task = space?.tasks.find((t) => t.id === taskId) ?? null;
  const agents = space?.agents ?? [];
  const readOnly = Boolean(space?.readOnly);

  const [busyStatus, setBusyStatus] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const associatedAgents = useMemo(
    () => (task ? taskAssociatedAgents(task, agents) : []),
    [task, agents],
  );
  const waitingAgents = useMemo(
    () => associatedAgents.filter(isAgentWaitingOnYou),
    [associatedAgents],
  );
  const worktreeRefs = useMemo(() => (task ? taskWorktreeRefs(task, agents, workstream?.repos) : []), [task, agents, workstream]);

  if (!space) {
    return (
      <div className="swarm-panel ws-task-detail">
        <div className="swarm-empty">正在加载任务 {taskId}…</div>
      </div>
    );
  }

  if (!task) {
    return (
      <div className="swarm-panel ws-task-detail">
        <header className="ws-td-head">
          <ListTodo size={14} />
          <b>{taskId}</b>
          <span className="swarm-spacer" />
          <button type="button" className="swarm-mini-btn" onClick={onBackToWorkstream}>
            <Network size={12} /> 返回工作流
          </button>
        </header>
        <div className="swarm-empty">{taskId} 不存在于当前 Workstream（或已被删除）。</div>
      </div>
    );
  }

  const repo = workstream?.repos.find((r) => r.repoId === task.repoId) ?? null;
  const fieldEntries = Object.entries(task.fields ?? {});

  const handleStatusChange = async (status: WorkstreamTaskStatus) => {
    if (readOnly || busyStatus || status === task.status) return;
    setBusyStatus(true);
    try {
      const res = await getWorkstreamTransport().updateTaskStatus({ workstreamId, taskId: task.id, status });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.(`${task.id} 状态已切换为「${TASK_STATUS_LABELS[status]}」`);
        void workstreamClient.refreshSpace(workstreamId);
        void workstreamClient.refresh();
      }
    } finally {
      setBusyStatus(false);
    }
  };

  const handleDelete = async () => {
    if (readOnly || deleting) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setDeleting(true);
    try {
      const res = await getWorkstreamTransport().deleteTask({ workstreamId, taskId: task.id });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.(`已软删除 ${task.id}（编号不会复用）`);
        void workstreamClient.refreshSpace(workstreamId);
        void workstreamClient.refresh();
        onClose();
      }
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  const openDocument = (path: string) => {
    if (onOpenDoc) onOpenDoc(workstreamId, path, null);
    else openWorkstreamDoc(path, null, workstreamId);
  };

  const openExternal = (url: string) => {
    void window.vibeMeet?.shellPty?.openLink?.({ target: url, source: { workstreamId, taskId: task.id } });
  };

  return (
    <WorkstreamScopeContext.Provider value={workstreamId}>
      <div className="swarm-panel ws-task-detail">
        <header className="ws-td-head">
          <ListTodo size={14} />
          <span className="ws-td-id swarm-tnum">{task.id}</span>
          <span className={`ws-status ws-tone-${TASK_STATUS_TONES[task.status]}`}>
            <span className="ws-dot" aria-hidden="true" />
            {TASK_STATUS_LABELS[task.status]}
          </span>
          <span className="swarm-spacer" />
          <button type="button" className="swarm-mini-btn" onClick={onBackToWorkstream} title="返回工作流面板">
            <Network size={12} /> 工作流
          </button>
        </header>

        {readOnly && (
          <div className="swarm-banner">当前 Workstream 快照来自更新版本，任务处于只读模式，写操作已禁用。</div>
        )}

        <div className="ws-td-body">
          <h2 className="ws-td-title">{task.title}</h2>

          {/* Waiting-on-you quick jump banner */}
          {waitingAgents.length > 0 && (
            <div className="ws-td-waiting-banner" role="status">
              <AlertTriangle size={14} />
              <div className="ws-td-waiting-copy">
                <b>{waitingAgents.length} 个关联 Agent 正在等待你处理</b>
                <span>
                  {waitingAgents.map((a) => `@${a.handle}`).join('、')}
                </span>
              </div>
              <button
                type="button"
                className="swarm-btn is-primary"
                onClick={() => onOpenAgent(workstreamId, waitingAgents[0]!)}
              >
                前往 @{waitingAgents[0]!.handle}
              </button>
            </div>
          )}

          {/* Status transition bar */}
          <section className="ws-td-section">
            <div className="ws-td-bar">
              <label className="ws-td-status-picker">
                <span>状态</span>
                <SelectBox
                  aria-label="切换任务状态"
                  value={task.status}
                  disabled={readOnly || busyStatus}
                  onChange={(e) => void handleStatusChange(e.target.value as WorkstreamTaskStatus)}
                >
                  {ALL_STATUSES.map((st) => (
                    <option key={st} value={st}>{TASK_STATUS_LABELS[st]}</option>
                  ))}
                </SelectBox>
              </label>
              <span className="swarm-spacer" />
              <button
                type="button"
                className={`swarm-mini-btn is-danger${confirmDelete ? ' is-armed' : ''}`}
                disabled={readOnly || deleting}
                onClick={() => void handleDelete()}
                onBlur={() => setConfirmDelete(false)}
                title="仅用于删除误建/重复任务（软删除，编号不复用）"
              >
                <Trash2 size={11} /> {confirmDelete ? '确认删除' : '删除'}
              </button>
            </div>
          </section>

          {/* Metadata attributes grid */}
          <section className="ws-td-section">
            <dl className="ws-td-props">
              <div>
                <dt>绑定仓库</dt>
                <dd title={repo?.rootPath ?? task.repoId ?? ''}>{repo ? `${repo.label} (${repo.defaultBranch})` : task.repoId ?? '未绑定'}</dd>
              </div>
              <div>
                <dt>执行模式</dt>
                <dd>{MODE_LABELS[task.executionMode]}</dd>
              </div>
              <div>
                <dt>交付目标</dt>
                <dd>{DELIVERY_LABELS[task.deliveryTarget]}</dd>
              </div>
              {task.stage && (
                <div>
                  <dt>阶段</dt>
                  <dd><code>{task.stage}</code></dd>
                </div>
              )}
              <div>
                <dt>更新时间</dt>
                <dd className="swarm-tnum">{formatTime(task.updatedAt)}</dd>
              </div>
              <div>
                <dt>创建时间</dt>
                <dd className="swarm-tnum">{formatTime(task.createdAt)}</dd>
              </div>
              {task.completedAt && (
                <div>
                  <dt>完成时间</dt>
                  <dd className="swarm-tnum">{formatTime(task.completedAt)}</dd>
                </div>
              )}
            </dl>

            {fieldEntries.length > 0 && (
              <div className="ws-td-fields">
                {fieldEntries.map(([key, value]) => (
                  <span key={key} className="swarm-chip">
                    <b>{key}:</b> {value === null ? '—' : String(value)}
                  </span>
                ))}
              </div>
            )}
          </section>

          {/* Associated Agents */}
          <section className="ws-td-section">
            <h4 className="swarm-section-title">关联 Agent ({associatedAgents.length})</h4>
            {associatedAgents.length === 0 ? (
              <p className="swarm-muted ws-td-hint">尚未分配子 Agent；可在主对话让 Orchestrator 派发。</p>
            ) : (
              <ul className="ws-td-agents">
                {associatedAgents.map((agent) => {
                  const waiting = isAgentWaitingOnYou(agent);
                  return (
                    <li key={agent.id} className={waiting ? 'is-waiting' : ''}>
                      <SwarmAvatar
                        name={agent.handle}
                        size={26}
                        activity={waiting ? 'attention' : agent.status === 'running' ? 'working' : 'waiting'}
                        retired={Boolean(agent.archived)}
                      />
                      <div className="ws-td-agent-info">
                        <div>
                          <b>@{agent.handle}</b>
                          <span className="swarm-muted"> · {agent.title}</span>
                        </div>
                        <span className="ws-td-agent-meta">
                          {agent.archived ? '已归档' : AGENT_STATUS_LABELS[agent.status]}
                          {' · '}{agent.cliId}
                          {waiting && (
                            <span className="swarm-chip is-warn">
                              {agent.waitingOn === 'permission' || agent.pendingPermissions.length > 0
                                ? '等待权限审批'
                                : agent.lastOutcomeUnknown
                                  ? '结果未知待确认'
                                  : '等待你处理'}
                            </span>
                          )}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="swarm-mini-btn"
                        onClick={() => onOpenAgent(workstreamId, agent)}
                      >
                        <Bot size={11} /> 查看会话
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {worktreeRefs.length > 0 && (
            <section className="ws-td-section">
              <h4 className="swarm-section-title">分支与工作树 ({worktreeRefs.length})</h4>
              <WorkstreamWorktreeLinks refs={worktreeRefs} taskId={task.id} onOpenGitTarget={onOpenGitTarget} />
            </section>
          )}

          {/* Linked PRs / Docs / Experiments / URLs / Swarms */}
          {task.links.length > 0 && (
            <section className="ws-td-section">
              <h4 className="swarm-section-title">关联交付物与链接 ({task.links.length})</h4>
              <ul className="ws-td-links">
                {task.links.map((link, idx) => {
                  if (link.kind === 'document' || link.kind === 'experiment') {
                    return (
                      <li key={`${link.kind}-${link.path}-${idx}`}>
                        {link.kind === 'experiment' ? <FlaskConical size={12} /> : <FileText size={12} />}
                        <button type="button" className="swarm-link" onClick={() => openDocument(link.path)}>
                          {link.label || link.path}
                        </button>
                        <span className="swarm-muted ws-td-link-sub">{link.path}</span>
                      </li>
                    );
                  }
                  if (link.kind === 'pr') {
                    return (
                      <li key={`pr-${link.prUrl}-${idx}`}>
                        <GitPullRequest size={12} />
                        <button type="button" className="swarm-link" onClick={() => openExternal(link.prUrl)}>
                          {link.title || link.prUrl}
                        </button>
                        {link.state && <span className={`swarm-chip${link.state === 'merged' ? ' is-auto' : ''}`}>{link.state}</span>}
                      </li>
                    );
                  }
                  if (link.kind === 'url') {
                    return (
                      <li key={`url-${link.url}-${idx}`}>
                        <ExternalLink size={12} />
                        <button type="button" className="swarm-link" onClick={() => openExternal(link.url)}>
                          {link.label || link.url}
                        </button>
                      </li>
                    );
                  }
                  if (link.kind === 'swarm') {
                    return (
                      <li key={`swarm-${link.swarmSessionId}-${idx}`}>
                        <Network size={12} />
                        <button type="button" className="swarm-link" onClick={() => onOpenSwarm?.(link.swarmSessionId)}>
                          {link.label || `Swarm ${link.swarmSessionId}`}
                        </button>
                      </li>
                    );
                  }
                  const targetAgent = agents.find((a) => a.id === link.sessionId);
                  return (
                    <li key={`session-${link.sessionId}-${idx}`}>
                      <Link2 size={12} />
                      {targetAgent ? (
                        <button type="button" className="swarm-link" onClick={() => onOpenAgent(workstreamId, targetAgent)}>
                          {link.label || `@${targetAgent.handle}`}
                        </button>
                      ) : (
                        <span className="swarm-muted">{link.label || link.sessionId}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {/* Full Markdown Notes */}
          <section className="ws-td-section">
            <h4 className="swarm-section-title">任务说明 · Notes</h4>
            {task.notes.trim() ? (
              <div className="ws-td-notes">
                <SessionMarkdown text={task.notes} variant="prose" />
              </div>
            ) : (
              <p className="swarm-muted ws-td-hint">暂无详细说明。</p>
            )}
          </section>
        </div>
      </div>
    </WorkstreamScopeContext.Provider>
  );
}
