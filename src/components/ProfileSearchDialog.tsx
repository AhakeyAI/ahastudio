import { useEffect, useState } from 'react';
import { Database, Search } from 'lucide-react';
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input } from './ui';
import type { ProfileSearchResult, ProfileUsage } from '../types';
import { ProfileBackupSection } from './ProfileBackupSection';
import './profile-search.css';

const labels = {
  app: '应用状态', runtime: '会话与编排', wal: '预写日志', attachments: '附件', shared: '共享空间',
  memory: '记忆', search: '搜索索引', caches: '模型缓存', backups: '备份', free: '磁盘可用',
};

function size(bytes: number) {
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return (bytes / 1024 ** unit).toFixed(unit ? 1 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit];
}

export function ProfileSearchDialog({ onClose }: { onClose(): void }) {
  const api = window.vibeMeet.profileSearch!;
  const [text, setText] = useState('');
  const [usage, setUsage] = useState<ProfileUsage>();
  const [results, setResults] = useState<ProfileSearchResult>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [storage, setStorage] = useState(false);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      const reply = await api.usage();
      if (!live) return;
      if (reply.ok) {
        setUsage(reply.value);
        // A storage warning can clear without any input from the person. Keep polling
        // more slowly during an outage so the open dialog can observe recovery.
        if (!reply.value.ready || reply.value.warning) {
          timer = setTimeout(() => { void update().catch(() => setNotice('无法读取存储状态')); },
            reply.value.warning ? 5000 : 1200);
        }
      } else setNotice(reply.error);
    };
    void update().catch(() => setNotice('无法读取存储状态'));
    return () => { live = false; clearTimeout(timer); };
  }, [api, storage, busy]);

  useEffect(() => {
    setResults(undefined);
    setError('');
    // The initial usage RPC can still be pending when the input debounce expires.
    if (!text.trim() || busy || !usage?.ready || usage.rebuilding) return;
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const reply = await api.query(text);
        if (live) reply.ok ? setResults(reply.value) : setError(reply.error);
      } catch { if (live) setError('搜索服务不可用'); }
    }, 180);
    return () => { live = false; clearTimeout(timer); void api.cancel().catch(() => {}); };
  }, [api, text, busy, usage?.ready, usage?.rebuilding]);

  async function maintain(action: 'rebuild' | 'clear-cache') {
    setBusy(true);
    setNotice(action === 'rebuild' ? '正在重建索引…' : '正在清理模型缓存…');
    try {
      const reply = await api.maintain(action);
      if (reply.ok) {
        setUsage(reply.value);
        setNotice(action === 'rebuild' ? '索引已重建' : '模型缓存已清理');
      } else setNotice(reply.error);
    } catch { setNotice('维护未完成，请稍后重试'); }
    finally { setBusy(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent size="lg" className="profile-search">
      <DialogHeader>
        <DialogTitle>全局搜索</DialogTitle>
        <DialogDescription>搜索当前个人空间内的消息、任务、看板、记忆和共享文档。多个词需同时匹配。“存储”里可以备份、恢复工作区。</DialogDescription>
      </DialogHeader>
      <div className="profile-search-bar">
        <Search size={16} aria-hidden />
        <Input aria-label="搜索历史" type="search" maxLength={256} placeholder="输入关键词、文件路径或标识符"
          value={text} onChange={e => { setText(e.target.value); if (!busy) setNotice(''); }} />
        <Button variant="ghost" aria-expanded={storage} onClick={() => setStorage(!storage)}><Database size={14} /> 存储</Button>
      </div>
      {usage?.warning && <div role="alert">{usage.warning}</div>}
      <div role="status">{error || notice || (usage?.rebuilding ? '正在建立索引…' : '')}</div>
      {storage && usage && <section aria-label="存储占用">
        <dl>{(Object.keys(labels) as Array<keyof typeof labels>).map(key =>
          <div key={key}><dt>{labels[key]}</dt><dd>{size(usage[key])}</dd></div>)}</dl>
        <p>清理只移除可重新获取的模型目录缓存。重建期间搜索暂不可用，历史和备份会保留。</p>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => maintain('clear-cache')}>清理模型缓存</Button>
        <Button size="sm" variant="secondary" disabled={busy || usage.rebuilding} onClick={() => maintain('rebuild')}>重建索引</Button>
      </section>}
      {storage && <ProfileBackupSection />}
      {results && <div className="profile-search-list" aria-live="polite">
        <span>{results.hits.length === 50 ? '显示前 50 条' : results.hits.length ? `找到 ${results.hits.length} 条` : '没有匹配的内容'}
          {results.truncated && ' · 已达候选上限，请增加关键词'}</span>
        {results.hits.map(({ label, snippet }, i) => <article key={i}><strong>{label}</strong><p>{snippet}</p></article>)}
      </div>}
    </DialogContent>
  </Dialog>;
}
