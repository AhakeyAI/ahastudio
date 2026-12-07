import { useEffect, useState } from 'react';
import type { LegacyOrchestrationArchive } from '../../electron/orchestration/orchestration-legacy-types';

/**
 * Read-only viewer of the retired v1 orchestration history (W4b / invariant I10).
 * The snapshot file is never written, migrated, or renamed — this panel only reads it
 * through the `orchestration:legacy-archive` IPC and renders what is already there.
 */
export function LegacyOrchestrationArchivePanel() {
  const [archive, setArchive] = useState<LegacyOrchestrationArchive | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    void window.vibeMeet.orchestration.legacyArchive().then((result) => {
      if (cancelled) return;
      setArchive(result.ok ? result.archive : null);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) return null;
  if (!archive || archive.status === 'missing') return null;

  if (archive.status === 'unreadable') {
    return (
      <section className="settings-section">
        <h3>旧版协作历史</h3>
        <p className="settings-hint">{archive.diagnostic ?? '旧版编排历史文件无法读取。'}</p>
      </section>
    );
  }

  return (
    <section className="settings-section">
      <h3>旧版协作历史（只读）</h3>
      <p className="settings-hint">
        旧版工单运行时已退场。以下是其历史快照的只读视图，共 {archive.runs.length} 次运行、
        {archive.tasks.length} 个任务、{archive.board.length} 条看板消息；原文件不会被修改。
      </p>
      {archive.runs.length === 0 ? (
        <p className="settings-hint">历史快照中没有运行记录。</p>
      ) : (
        <ul className="legacy-archive-runs">
          {archive.runs.map((run) => {
            const expanded = expandedRunId === run.id;
            const runTasks = archive.tasks.filter((task) => task.runId === run.id);
            const runBoard = archive.board.filter((entry) => entry.runId === run.id);
            return (
              <li key={run.id} className="legacy-archive-run">
                <button
                  type="button"
                  className="legacy-archive-run-toggle"
                  onClick={() => setExpandedRunId(expanded ? null : run.id)}
                >
                  <span className="legacy-archive-run-objective">{run.objective}</span>
                  <span className="legacy-archive-run-meta">
                    {run.status} · {run.completedTaskCount}/{run.taskCount} 完成
                    {run.failedTaskCount > 0 ? ` · ${run.failedTaskCount} 失败` : ''}
                    {run.createdAt ? ` · ${run.createdAt.slice(0, 10)}` : ''}
                  </span>
                </button>
                {expanded ? (
                  <div className="legacy-archive-run-detail">
                    {runTasks.length > 0 ? (
                      <ul className="legacy-archive-tasks">
                        {runTasks.map((task) => (
                          <li key={task.id}>
                            <span className="legacy-archive-task-title">{task.title}</span>
                            <span className="legacy-archive-task-status">{task.status}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="settings-hint">该运行没有任务记录。</p>
                    )}
                    {runBoard.length > 0 ? (
                      <ul className="legacy-archive-board">
                        {runBoard.slice(0, 50).map((entry) => (
                          <li key={entry.id}>
                            <span className="legacy-archive-board-head">
                              #{entry.seq} {entry.fromHandle || '?'} → {entry.toHandle || '全员'}
                              {entry.subject ? ` · ${entry.subject}` : ''}
                            </span>
                            {entry.body ? (
                              <span className="legacy-archive-board-body">{entry.body.slice(0, 200)}</span>
                            ) : null}
                          </li>
                        ))}
                        {runBoard.length > 50 ? (
                          <li className="settings-hint">… 其余 {runBoard.length - 50} 条从略</li>
                        ) : null}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
