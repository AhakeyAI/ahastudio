import { useCallback, useEffect, useState } from 'react';
import { Button, Input } from './ui';
import type { DeliveryReviewSummary, ProfileBackupSummary } from '../types';

const SCOPE = '备份包含两个数据库、记忆文件、Shared Space 与附件；不包含 Git 工作树与仓库，也不包含各 CLI 自己保存的会话历史。';

/** Whole-Profile backup / restore and review of unknown external outcomes (person only). */
export function ProfileBackupSection() {
  const api = window.vibeMeet.profileBackup;
  const [backups, setBackups] = useState<ProfileBackupSummary[]>();
  const [reviews, setReviews] = useState<DeliveryReviewSummary[]>();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    if (!api) return;
    const [list, open] = await Promise.all([api.list(), api.reviews()]);
    if (list.ok) setBackups(list.value); else setNotice(list.error ?? '无法读取备份');
    if (open.ok) setReviews(open.value); else setNotice(open.error ?? '无法读取待确认的调用');
  }, [api]);

  useEffect(() => { void load().catch(() => setNotice('无法读取备份')); }, [load]);

  if (!api) return null;

  async function run(label: string, action: () => Promise<string | undefined>) {
    setBusy(true);
    setNotice(label);
    try { setNotice(await action() ?? ''); } catch { setNotice('操作未完成，请稍后重试'); }
    finally { setBusy(false); void load().catch(() => {}); }
  }

  const create = () => run('正在备份…', async () => {
    const reply = await api!.create();
    if (!reply.ok) return reply.error ?? '备份失败';
    return reply.value.complete ? '备份完成' : `备份不完整：${reply.value.missing.map(m => m.path).join('、')}`;
  });
  const restore = (id?: string) => run('正在准备恢复…', async () => {
    const reply = id === undefined ? await api!.restoreExternal() : await api!.restore(id);
    if (!reply.ok) return reply.error ?? '恢复失败';
    return reply.value.scheduled ? '即将重启并切换到所选备份' : '';
  });
  const resolve = (id: string) => run('正在标记…', async () => {
    const reply = await api!.resolveReview(id, notes[id]?.trim() || null);
    return reply.ok ? '已标记为已处理' : reply.error ?? '标记失败';
  });

  return <>
    <section aria-label="备份与恢复" className="profile-backup">
      <header>
        <strong>备份与恢复</strong>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void create()}>立即备份</Button>
      </header>
      <p>{SCOPE}恢复会在重启后生效，当前工作区目录会原样保留。</p>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void restore()}>已有旧数据？从外部备份恢复…</Button>
      <div role="status">{notice}</div>
      {backups && !backups.length && <p>还没有备份。</p>}
      {!!backups?.length && <ul>
        {backups.map(b => <li key={b.id}>
          <span>{new Date(b.createdAt).toLocaleString()}</span>
          <span>{b.complete ? `完整 · 附带 ${b.assets} 个文件` : `不完整 · 缺 ${b.missing.length} 项`}</span>
          <Button size="sm" variant="ghost" disabled={busy || !b.complete} title={b.complete ? undefined : '不完整的备份无法直接恢复'}
            onClick={() => void restore(b.id)}>恢复…</Button>
        </li>)}
      </ul>}
    </section>
    <section aria-label="待确认的外部调用" className="profile-backup">
      <header><strong>待确认的外部调用</strong></header>
      <p>这些调用在中断前已经发出，但结果未知。AhaStudio 不会自动重发；请在外部确认结果后标记为已处理。</p>
      {reviews && !reviews.length && <p>没有待确认的调用。</p>}
      {!!reviews?.length && <ul>
        {reviews.map(r => <li key={r.id}>
          <span><b>{r.kind}</b> · {r.target}{r.reason ? ` · ${r.reason}` : ''}</span>
          <span>{new Date(r.createdAt).toLocaleString()}</span>
          <Input aria-label="处理备注" placeholder="备注（可选）" maxLength={2000} value={notes[r.id] ?? ''}
            onChange={e => setNotes({ ...notes, [r.id]: e.target.value })} />
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void resolve(r.id)}>标记为已处理</Button>
        </li>)}
      </ul>}
    </section>
  </>;
}
