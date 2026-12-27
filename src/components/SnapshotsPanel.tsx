import { ArtifactPicker } from './artifacts/ArtifactPicker';
import { useCallback, useEffect, useRef, useState } from 'react';
import { MoreHorizontal, Pin, RefreshCw } from 'lucide-react';
import type { SnapshotChangeEntry, SnapshotSummary } from '../types';
import type { PanelPreviewTarget } from '../lib/stage-preview';
import { checked, snapshotsClient } from '../lib/snapshots-client';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui';
import './snapshots-panel.css';

const triggers = { manual: '手动保存', 'pre-turn': '回合开始前', 'post-turn': '回合完成', 'pre-restore': '回滚前保护', import: '导入' };
const changes = { added: '新增', deleted: '删除', modified: '修改' };
type Review = { id: string; from: string | null; entries: SnapshotChangeEntry[] };
type Confirmation = { text: string; accept: string; run: () => Promise<string> };

export function SnapshotsPanel({ cwd, canInit, onOpenArtifact,onPreview, refreshWorkspace, signal }: {
  onOpenArtifact?:(input:import('../types').ArtifactOpen)=>void;
  cwd: string; canInit: boolean; signal: number;
  onPreview: (target: PanelPreviewTarget | null) => void; refreshWorkspace: () => void;
}) {
  const [rows, setRows] = useState<SnapshotSummary[]>([]);
  const [status, setStatus] = useState<{ baseSnapshotId: string | null; entries: SnapshotChangeEntry[] }>();
  const [review, setReview] = useState<Review>();
  const [confirm, setConfirm] = useState<Confirmation>();
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [undoToken,setUndoToken]=useState<string>();
  const [undoId, setUndoId] = useState<string | null>(null);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try {
      const api = snapshotsClient();
      const list = await checked(api.list({ cwd, limit: 500 }));
      const next = await checked(api.status({ cwd }));
      if (generation.current === request) {
        setRows(list.snapshots);
        setStatus(next);
        setError('');
      }
    } catch (e) {
      if (generation.current === request) setError((e as Error).message);
    }
  }, [cwd]);
  useEffect(() => {
    void refresh();
    return () => { generation.current++; };
  }, [refresh, signal]);

  async function perform(run: Confirmation['run'], reload = true) {
    if (busy) return;
    setBusy(true);
    setConfirm(undefined);
    setMessage('');
    setError('');
    try {
      const result = await run();
      setMessage(result);
      if (reload) { setReview(undefined); await refresh(); }
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function restore(snapshotId: string, path?: string, token?:string) {
    setConfirm({
      text: (token?'仅撤销上次恢复实际改动的文件，若这些文件已被修改将中止':path ? '恢复「' + path + '」到该版本（仅当基线已跟踪且目标版本缺失时删除）' : '恢复目标版本的文件，仅删除当前基线已跟踪且目标版本缺失的文件，保留未跟踪新增文件') +
        '？将先自动保存当前状态作为保护快照。忽略项和超限文件不在快照内。',
      accept: path ? '确认恢复' : '确认回滚',
      run: async () => {
        const result = await checked(snapshotsClient().restore({ cwd, snapshotId, paths: path ? [path] : undefined, backupCurrentFirst: true,undoToken:token }));
        setUndoId(result.backupSnapshotId);setUndoToken(result.undoToken);
        onPreview(null);
        return '已恢复 ' + result.restoredFiles + ' 个文件，删除 ' + result.deletedFiles + ' 个文件。';
      },
    });
  }
  function files(entries: SnapshotChangeEntry[], from: string | null, to: string, restoreId: string | null) {
    return entries.map(entry => <div key={entry.path} className="snap-file">
      <button type="button" title={entry.path} onClick={() => onPreview({ kind: 'snapshot-diff', cwd, fromSnapshotId: from, toSnapshotId: to, path: entry.path })}>
        <span data-change={entry.status}>{changes[entry.status]}</span> {entry.path}
      </button>
      {restoreId && <button type="button" disabled={busy} onClick={() => restore(restoreId, entry.path)}>恢复</button>}
    </div>);
  }
  return <section className="snap-panel scrollbar-sidebar" aria-label="版本快照">
    <p>直接写入（含 Git 项目）前后自动保存快照。单文件超过 32 MiB 会跳过，文件超过 2 万个或对象库超过 2 GiB 时，保护快照失败会阻止开始写入。可先回收历史。</p>
    <div className="snap-tools">
      <input aria-label="快照备注" maxLength={200} placeholder="备注（可选）" value={label} onChange={e => setLabel(e.target.value)} />
      <button className="snap-save" disabled={busy} onClick={() => void perform(async () => {
        const saved = await checked(snapshotsClient().create({ cwd, label: label.trim() }));
        setLabel('');
        return saved.created ? '已保存快照' : '内容未变化，已复用现有版本。';
      })}>保存快照</button>
      <button aria-label="刷新快照" disabled={busy} onClick={refreshWorkspace}><RefreshCw size={14} /></button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><button aria-label="快照更多操作" disabled={busy}><MoreHorizontal size={16} /></button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => void perform(async () => {
            const preview = await checked(snapshotsClient().reclaimPreview({ cwd }));
            setConfirm({ text: '将永久删除 ' + preview.snapshotCount + ' 个超过 7 天的未置顶历史版本，并清理过期孤立对象。当前基线保留。', accept: '确认回收',
              run: async () => '已回收 ' + (await checked(snapshotsClient().reclaimConfirm({ cwd, token: preview.token }))).deletedSnapshots + ' 个版本。' });
            return '';
          }, false)}>空间回收</DropdownMenuItem>
          {canInit && <DropdownMenuItem onSelect={() => setConfirm({ text: '在 ' + cwd + ' 中创建 .git 目录？首次提交后可使用分支与工作树。', accept: '确认初始化',
            run: async () => {
              const git = window.vibeMeet.git;
              if (!git) throw new Error('Git 接口不可用');
              await checked(git.init({ cwd }));
              refreshWorkspace();
              return '已初始化空 Git 仓。';
            } })}>高级：初始化为 Git 仓库</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
    {confirm && <div className="snap-confirm" role="alertdialog" aria-label={confirm.accept}>
      <p>{confirm.text}</p><button onClick={() => setConfirm(undefined)}>取消</button>
      <button onClick={() => void perform(confirm.run)}>{confirm.accept}</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    <div role="status">{busy ? '正在处理…' : message}</div>
    {undoId && rows.some(r => r.snapshotId === undoId) && <button disabled={busy} onClick={() => restore(undoId,undefined,undoToken)}>撤销上次恢复</button>}
    <h3>未保存变更 {status?.entries.length}</h3>
    {!status ? '正在读取…' : status.entries.length
      ? files(status.entries, status.baseSnapshotId, 'working', status.baseSnapshotId)
      : <p>{status.baseSnapshotId ? '工作区干净' : '尚无变更，可保存初始版本。'}</p>}
    <h3>历史快照</h3>
    {[...rows].sort((a, b) => Number(b.pinned) - Number(a.pinned)).map(row => {
      const id = row.snapshotId;
      const selected = review?.id === id;
      return <article key={id} data-active={id === status?.baseSnapshotId}>
        <header><strong>{row.label || triggers[row.trigger]}</strong>
          {id === undoId && row.trigger !== 'pre-restore' && <span className="wrp-chip">回滚前保护</span>}
          {id === status?.baseSnapshotId && <span className="wrp-chip">当前基线</span>}
          <button aria-label={row.pinned ? '取消置顶' : '置顶'} aria-pressed={!!row.pinned} disabled={busy} onClick={() => void perform(async () => {
            await checked(snapshotsClient().pin({ cwd, snapshotId: id, pinned: !row.pinned }));
            return row.pinned ? '已取消置顶' : '已置顶，空间回收时保留。';
          })}><Pin size={13} fill={row.pinned ? 'currentColor' : 'none'} /></button>
        </header>
        <small>{new Date(row.createdAt).toLocaleString()} · {row.fileCount} 个文件 · {triggers[row.trigger]}{row.agentId && ' · Agent ' + row.agentId.slice(0, 8)}</small>
        <div>
          <button disabled={busy} onClick={() => void perform(async () => {
            if (selected) { setReview(undefined); return ''; }
            const from = rows.some(r => r.snapshotId === row.parentId) ? row.parentId : null;
            const result = await checked(snapshotsClient().diff({ cwd, fromSnapshotId: from, toSnapshotId: id }));
            setReview({ id, from, entries: result.entries });
            return from ? '' : '无可用父版本，显示此版本的全部文件。';
          }, false)}>{selected ? '收起变更' : '查看变更'}</button>
          <button disabled={busy} onClick={() => restore(id)}>整库回滚到此处</button>
        </div>
        {onOpenArtifact&&<ArtifactPicker cwd={cwd} snapshotId={id} onOpen={onOpenArtifact}/>}
        {selected && (review.entries.length ? files(review.entries, review.from, id, id) : <p>此版本没有文件变更</p>)}
      </article>;
    })}
  </section>;
}
