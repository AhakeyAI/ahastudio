import { useState } from 'react';
import { useRemoteTasks } from '../hooks/useStageWindows';
import { deriveSessionStageBadge } from '../lib/worker-timeline-model';
import { remotePathLabels } from './RemoteTerminalStage';
import { stageWindowStore } from '../lib/stage-window-store';

type Tasks = Awaited<ReturnType<Window['vibeMeet']['collaboration']['listRemoteTasks']>>;
function remoteInfo(task: Tasks[number]) {
  return {
    path: task.path, offline: task.offline, pending: task.pending, attention: task.attention,
    stopping: task.stopping, tooLarge: task.tooLarge, snapshotOid: task.snapshotOid,
    availability: task.revoked ? 'revoked' as const : undefined,
    dispatchId: task.dispatchId, attemptId: task.attemptId, taskId: task.taskId, projectRoot: task.projectRoot,
    deviceId: task.deviceId, deviceName: task.name, mode: task.mode, ended: task.ended,
    status: task.status, released: task.released,
  };
}

function openTask(task: Tasks[number]) {
  return stageWindowStore.openRemoteWorker(task.title, remoteInfo(task));
}

export function RemoteLocation({ id, svg }: { id?: string; svg?: boolean }) {
  const task = useRemoteTasks(Boolean(id)).find(row => row.taskId === id);
  if (!id) return null;
  if (!task) return svg ? <title>等待重连</title> : <small className="remote-location">等待重连</small>;
  const label = deriveSessionStageBadge({ remote: remoteInfo(task) }).stageLabel;
  const path = !task.ended && !task.revoked && !task.offline && task.path && remotePathLabels[task.path];
  const detail = [task.name, path, label, task.retained && '仅执行端保全',
    task.result?.status === 'imported' && '已导入', task.result?.status === 'failed' && '导入失败'].filter(Boolean).join(' · ');
  if (svg) return <title>{detail}</title>;
  return <small className="remote-location" title={task.error || detail}>{detail}</small>;
}

export async function openRemoteMember(taskId: string, onNotify?: (message: string) => void) {
  try {
    const rows = await window.vibeMeet.collaboration.listRemoteTasks();
    if (!Array.isArray(rows)) throw new Error('远端任务列表不可用');
    const task = rows.find(row => row.taskId === taskId);
    if (task && !task.revoked) await openTask(task);
    else onNotify?.('远端工作区尚未就绪。');
  } catch {
    onNotify?.('无法打开远端页签。');
  }
}

export function RemoteTaskList({ onNotify, onReview }: {
  cwd?: string; onNotify(message: string): void; onReview(path: string): void;
}) {
  const [history, setHistory] = useState(false);
  const tasks = useRemoteTasks(true);
  const recover = async (task: Tasks[number]) => {
    if (!task.recovery) return;
    const { token, label } = task.recovery;
    try {
      const result = await window.vibeMeet.collaboration.controlRemoteWorker({
        dispatchId: task.dispatchId, attemptId: task.attemptId, operation: 'recover', token,
      });
      onNotify(result.ok ? (task.pending ? '已请求重传' : '本机导入成功') : result.error ?? label + '失败');
    } catch {
      onNotify(label + '失败，请检查连接和授权。');
    }
  };
  const visible = tasks.filter(task => history || task.occupied || task.protectedResult || task.result?.error ||
    (task.status === 'stopped' && (task.canRelease || task.releaseRequested)));
  if (!tasks.length) return <small className="remote-location">暂无远端任务</small>;
  return <section aria-label="远端成员" className="remote-task-list">
    <label><input type="checkbox" checked={history} onChange={e => setHistory(e.target.checked)} /> 显示已结束记录</label>
    {visible.map(task => <div key={task.taskId} className="remote-task-row">
      <div className="remote-task-summary">
        <button type="button" disabled={task.revoked} onClick={() => void openTask(task).catch(() => onNotify('无法打开远端页签。'))}>{task.title} · {task.taskId.slice(-8)} · {task.name}</button>
        <small title={task.projectRoot}>{task.projectRoot.split(/[\\/]/).pop()} · 本机发起
          {task.status === 'snapshot-ready' && !task.stopping && ' · 保留会话占位'}</small>
        <RemoteLocation id={task.taskId} />
        {task.releaseRequested && <small>已申请释放，请在执行设备核对保全状态</small>}
        {task.recovery && <button type="button" onClick={() => void recover(task)}>{task.recovery.label}</button>}
        {task.result?.status === 'importing' && <small>正在导入成果</small>}
        {task.result?.branch && task.snapshotOid && !task.revoked && !task.released &&
          <button type="button" title={task.result.branch} onClick={async () => {
            try {
              const result = await window.vibeMeet.collaboration.resolveReview({
                dispatchId: task.dispatchId, attemptId: task.attemptId, oid: task.snapshotOid!,
              });
              if ('error' in result) onNotify(result.error);
              else onReview(result.rootPath);
            } catch { onNotify('无法打开审查工作树。'); }
          }}>打开审查工作树</button>}
        {task.hasOlderReviews && task.result?.branch && task.snapshotOid && <button type="button" onClick={async () => {
          try {
            const result = await window.vibeMeet.collaboration.cleanReviews({
              dispatchId: task.dispatchId, attemptId: task.attemptId, oid: task.snapshotOid!,
            });
            if (result) onNotify('error' in result ? result.error :
              '已清理 ' + result.removed + ' 个旧目录，保留 ' + result.kept + ' 个占用或未通过核验的目录。');
          } catch { onNotify('清理失败，请检查工作树和授权。'); }
        }}>清理旧审查目录</button>}
        {task.error && <small title={task.error}>{task.error}</small>}
        {task.result?.error && task.result.error !== task.error && <small title={task.result.error}>{task.result.error}</small>}
      </div>
      {(task.canStop || task.canRelease) && <button type="button" onClick={() => {
        void window.vibeMeet.collaboration.controlRemoteWorker({
          dispatchId: task.dispatchId, attemptId: task.attemptId, operation: task.canRelease ? 'release' : 'stop',
        }).then(result => { if (!result.ok) onNotify(result.error ?? '远端操作失败'); })
          .catch(() => onNotify('远端操作失败，请检查连接。'));
      }}>{task.canRelease ? '释放' : '停止'}</button>}
    </div>)}
  </section>;
}
