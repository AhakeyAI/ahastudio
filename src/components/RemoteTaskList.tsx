import { createContext, useContext, useEffect, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui';
import { isSamePath } from '../lib/git-panel-model';
import { useRemoteTasks } from '../hooks/useStageWindows';
import { deriveSessionStageBadge } from '../lib/worker-timeline-model';
import { remotePathLabels } from './RemoteTerminalStage';
import { stageWindowStore, type StageWindow } from '../lib/stage-window-store';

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

function openTask(task: Tasks[number], owner?: NonNullable<StageWindow['remote']>['owner']) {
  return stageWindowStore.openRemoteWorker(task.title, { ...remoteInfo(task), owner });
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

export async function openRemoteMember(
  taskId: string, onNotify?: (message: string) => void, select?: (path: string) => void,
  owner?: NonNullable<StageWindow['remote']>['owner'], attempt?: string,
) {
  try {
    const rows = await window.vibeMeet.collaboration.listRemoteTasks();
    if (!Array.isArray(rows)) throw new Error('远端任务列表不可用');
    const task = rows.find(row => row.taskId === taskId && (!attempt || row.attemptId === attempt));
    if (task && !task.revoked) {
      select?.(task.projectRoot);
      await openTask(task, owner);
    }
    else onNotify?.('远端工作区尚未就绪。');
  } catch {
    onNotify?.('无法打开远端页签。');
  }
}

export const ReviewContext = createContext<((path: string) => void) | undefined>(undefined);

export function finished(task: Tasks[number]) {
  return task.ended && !task.occupied && !task.protectedResult && !task.pending && !task.result?.error &&
    !task.canRelease && !task.releaseRequested && !task.recovery && !task.canStop && (task.released || task.status === 'failed' || task.status === 'rejected');
}

export function historyKey(taskId: string) {
  return 'remote:' + taskId;
}

// Presentation only. A non-terminal or protected task always wins over a saved preference.
export function useAgentHistory() {
  const failures = new Set(useRemoteTasks().filter(task => task.status === 'failed' || task.status === 'rejected')
    .map(task => historyKey(task.taskId)));
  const [history, setHistory] = useState(false);
  const [, refresh] = useState(0);
  useEffect(() => {
    const update = () => refresh(n => n + 1);
    window.addEventListener('storage', update);
    return () => window.removeEventListener('storage', update);
  }, []);
  const state = (key: string) => localStorage.getItem('aha.agent-history:' + key);
  const visible = (key: string) => (!state(key) && key.startsWith('remote:') && failures.has(key)) || state(key) === 'shown' || (history && state(key) !== 'deleted');
  const set = (key: string, value: 'shown' | 'hidden' | 'deleted') => {
    if (value === 'deleted' && !window.confirm('删除本机列表中的这条历史？协议记录、成果和分支均保留。')) return;
    localStorage.setItem('aha.agent-history:' + key, value);
    window.dispatchEvent(new Event('storage'));
    if (value === 'hidden') setHistory(false);
  };
  const toggle = <label className="remote-history"><input type="checkbox" checked={history}
    onChange={e => setHistory(e.target.checked)} /> 显示已结束记录</label>;
  return { visible, state, set, toggle };
}

export function HistoryActions({ id, history }: { id: string; history: ReturnType<typeof useAgentHistory> }) {
  const shown = history.state(id) === 'shown';
  return <>
    <DropdownMenuItem onSelect={() => history.set(id, shown ? 'hidden' : 'shown')}>
      {shown ? '归档到历史' : '恢复显示'}
    </DropdownMenuItem>
    <DropdownMenuItem variant="destructive" onSelect={() => history.set(id, 'deleted')}>删除可见历史…</DropdownMenuItem>
  </>;
}

export function RemoteTaskList({ cwd, onNotify, global = false }: {
  cwd?: string; onNotify(message: string): void; global?: boolean;
}) {
  const history = useAgentHistory();
  const tasks = useRemoteTasks(true).filter(task => global || (cwd && task.sourceRoot && isSamePath(cwd, task.sourceRoot)));
  const visible = tasks.filter(task => !finished(task) || history.visible(historyKey(task.taskId)));
  if (!tasks.length) return <small className="remote-location">暂无远端任务</small>;
  return <section aria-label="远端成员" className="remote-task-list">
    {tasks.some(finished) && history.toggle}
    {visible.map(task => <RemoteRow key={task.taskId} task={task} global={global} onNotify={onNotify}>
      {finished(task) && <DropdownMenu>
        <DropdownMenuTrigger asChild><button type="button" aria-label="历史操作"><MoreHorizontal size={14} /></button></DropdownMenuTrigger>
        <DropdownMenuContent><HistoryActions id={historyKey(task.taskId)} history={history} /></DropdownMenuContent>
      </DropdownMenu>}
    </RemoteRow>)}
  </section>;
}

export function RemoteRow({ task, onNotify = () => {}, inline, global, children }: {
  children?: React.ReactNode;
  task: Tasks[number]; onNotify?(message: string): void; inline?: boolean; global?: boolean;
}) {
  const onReview = useContext(ReviewContext);
  const [busy, setBusy] = useState(false);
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
  return <div className="remote-task-row">
      <div className="remote-task-summary">
        {!inline && <button type="button" disabled={global || task.revoked} onClick={() => void openTask(task).catch(() => onNotify('无法打开远端页签。'))}>{task.title} · {task.taskId.slice(-8)} · {task.name}</button>}
        {inline ? <small>{task.taskId.slice(-8)}</small> : <small title={task.projectRoot}>{task.projectRoot.split(/[\\/]/).pop()} · 本机发起
          {task.status === 'snapshot-ready' && !task.stopping && ' · 保留会话占位'}{task.occupied && ' · 占用中'}</small>}
        <RemoteLocation id={task.taskId} />
        {task.releaseRequested && <small>已申请释放，请在执行设备核对保全状态</small>}
        {task.recovery && <button type="button" onClick={() => void recover(task)}>{task.recovery.label}</button>}
        {task.result?.status === 'importing' && <small>正在导入成果</small>}
        {onReview && task.result?.branch && task.snapshotOid && !task.revoked && !task.released &&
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
      {children}
      {(task.canStop || task.canRelease) && <button type="button" disabled={busy} onClick={() => {
        if (busy) return;
        const message = task.canRelease
          ? '释放远端任务？释放后无法继续追问，也无法从此任务审查成果、重试导入或受管合入。请先处理需要保留的成果。'
          : '停止远端任务？停止后将无法继续追问。';
        if (!window.confirm(message)) return;
        setBusy(true);
        void window.vibeMeet.collaboration.controlRemoteWorker({
          dispatchId: task.dispatchId, attemptId: task.attemptId, operation: task.canRelease ? 'release' : 'stop',
        }).then(result => { if (!result.ok) onNotify(result.error ?? '远端操作失败'); })
          .catch(() => onNotify('远端操作失败，请检查连接。'))
          .finally(() => setBusy(false));
      }}>{task.canRelease ? '释放' : '停止'}</button>}
    </div>;
}
