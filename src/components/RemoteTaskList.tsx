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
    dispatchId: task.dispatchId, taskId: task.taskId, projectRoot: task.projectRoot,
    deviceId: task.deviceId, deviceName: task.name, mode: task.mode, ended: task.ended,
  });
}

export async function openRemoteMember(taskId: string, onNotify?: (message: string) => void) {
  try {
    const rows = await window.vibeMeet.collaboration.listRemoteTasks();
    const task = rows.find(row => row.taskId === taskId);
    if (task) await openTask(task);
    else onNotify?.('远端工作区尚未就绪。');
  } catch {
    onNotify?.('无法打开远端页签。');
  }
}

export function RemoteTaskList({ cwd, onNotify }: { cwd?: string; onNotify(message: string): void }) {
  const [tasks, setTasks] = useState<Tasks>([]);
  useEffect(() => {
    if (!cwd) return;
    let active = true;
    const refresh = () => void window.vibeMeet?.collaboration?.listRemoteTasks().then(rows => {
      if (!active || !Array.isArray(rows)) return;
      setTasks(rows.filter(row => isSamePath(row.projectRoot, cwd)));
    }).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 800);
    return () => { active = false; clearInterval(timer); };
  }, [cwd]);
  const visible = tasks.filter(task => cwd && isSamePath(task.projectRoot, cwd));
  if (!visible.length) return null;
  return <section aria-label="远端成员" className="remote-task-list">
    {visible.map(task => <div key={task.taskId} className="remote-task-row">
      <div className="remote-task-summary">
        <button type="button" onClick={() => void openTask(task)}>{task.title} · {task.name}</button>
        <small>{taskStatus[task.status] ?? '等待处理'}</small>
        {task.result?.status === 'importing' && <small>正在导入成果</small>}
        {task.result?.branch && <small title={task.result.branch}>{task.result.branch}</small>}
        {(task.error || task.result?.error) && <small title={task.error || task.result?.error}>{task.error || task.result?.error}</small>}
      </div>
      {task.canRelease && !task.released && <button type="button" onClick={() => {
        void window.vibeMeet.collaboration.controlRemoteWorker({
          dispatchId: task.dispatchId, operation: 'release',
        }).then(result => { if (!result.ok) onNotify(result.error ?? '远端释放失败'); });
      }}>释放</button>}
    </div>)}
  </section>;
}
