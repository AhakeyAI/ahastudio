import { useEffect, useState } from 'react';
import { isSamePath } from '../lib/git-panel-model';
import { stageWindowStore } from '../lib/stage-window-store';

type Tasks = Awaited<ReturnType<Window['vibeMeet']['collaboration']['listRemoteTasks']>>;
const taskStatus: Record<string, string> = {
  received: '已接单', running: '运行中', 'snapshot-ready': '成果已回传', stopped: '已停止',
  'stop-unconfirmed': '退出待确认', released: '已释放', failed: '失败', rejected: '已拒绝', reconcile: '待核对',
};

function openTask(task: Tasks[number]) {
  return stageWindowStore.openRemoteWorker(task.title, {
    dispatchId: task.dispatchId, attemptId: task.attemptId, taskId: task.taskId, projectRoot: task.projectRoot,
    deviceId: task.deviceId, deviceName: task.name, mode: task.mode, ended: task.ended,
    status: task.status, released: task.released,
  });
}

export async function openRemoteMember(taskId: string, onNotify?: (message: string) => void) {
  try {
    const rows = await window.vibeMeet.collaboration.listRemoteTasks();
    const task = rows.find(row => row.taskId === taskId);
    if (task && !task.revoked) await openTask(task);
    else onNotify?.('远端工作区尚未就绪。');
  } catch {
    onNotify?.('无法打开远端页签。');
  }
}

export function RemoteTaskList({ cwd, onNotify }: { cwd?: string; onNotify(message: string): void }) {
  const [tasks, setTasks] = useState<Tasks>([]);
  useEffect(() => {
    const api = window.vibeMeet?.collaboration;
    if (!cwd || !api) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const rows = await api.listRemoteTasks().catch(() => []);
      if (!active) return;
      const scoped = Array.isArray(rows) ? rows.filter(row => isSamePath(row.projectRoot, cwd)) : [];
      setTasks(scoped);
      timer = setTimeout(() => void refresh(), scoped.some(task => !task.revoked && !task.released) ? 800 : 3_000);
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [cwd]);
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
  const visible = tasks.filter(task => cwd && isSamePath(task.projectRoot, cwd));
  if (!visible.length) return null;
  return <section aria-label="远端成员" className="remote-task-list">
    {visible.map(task => <div key={task.taskId} className="remote-task-row">
      <div className="remote-task-summary">
        <button type="button" disabled={task.revoked} onClick={() => void openTask(task)}>{task.title} · {task.name}</button>
        <small>{task.retained ? '已停止 · 仅执行端本地保全' :
          task.pending ? '执行完成 · 待回传' : taskStatus[task.status] ?? '等待处理'}</small>
        {task.recovery && <button type="button" onClick={() => void recover(task)}>{task.recovery.label}</button>}
        {task.result?.status === 'importing' && <small>正在导入成果</small>}
        {task.result?.branch && <small title={task.result.branch}>{task.result.branch}</small>}
        {task.error && <small title={task.error}>{task.error}</small>}
        {task.result?.error && task.result.error !== task.error && <small title={task.result.error}>{task.result.error}</small>}
      </div>
      {(task.canStop || task.canRelease) && <button type="button" onClick={() => {
        void window.vibeMeet.collaboration.controlRemoteWorker({
          dispatchId: task.dispatchId, attemptId: task.attemptId, operation: task.canRelease ? 'release' : 'stop',
        }).then(result => { if (!result.ok) onNotify(result.error ?? '远端操作失败'); });
      }}>{task.canRelease ? '释放' : '停止'}</button>}
    </div>)}
  </section>;
}
