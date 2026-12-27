// Ported from stablyai/orca (9632b2a32d1) src/renderer/src/components/settings/bots/BotMemoryPanel.tsx,
// BotMemoryList.tsx and bots/settings-view/BotMemoryTopicFiles.tsx — MIT. See THIRD_PARTY_NOTICES.md.
// The right-panel memory tool: 「已记住」 (Quick add, the 200-line gauge, one fact per row with inline
// edit / forget, topic files, 定期整理) and 「历史」 (every change with Undo). No approval queue: what
// is written takes effect at once and can always be undone.
import { useEffect, useRef, useState } from 'react';
import { ExternalLink, FileText, Lock, Pencil, Plus, Trash2 } from 'lucide-react';
import type { BrainTarget, MemoryFactView, MemoryFileView, MemoryScope } from '../../types';
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from '../ui';
import { MEMORY_KIND_LABELS, memoryFactHasWords, memoryShortDate } from '../../lib/memory-panel-model';
import { toast } from '../../lib/toast';
import { MemoryHistory } from './MemoryHistory';
import { SalvageSection } from './SalvageSection';
import { TidyUpSection } from './TidyUpSection';
import type { MemoryOverviewState } from './useMemoryOverview';
import './memory-panel.css';

const pick = ({ line, date, text }: MemoryFactView) => ({ line, date, text });

export interface MemoryPanelFocus { tab?: 'facts' | 'history'; scope?: MemoryScope; review?: true; salvage?: true; nonce: number }

function FactRow({ fact, onEdit, onForget }: { fact: MemoryFactView; onEdit: () => void; onForget: () => void }) {
  return (
    <div className="mp-row mp-fact">
      <button type="button" className="mp-fact-text" onClick={onEdit}>{fact.text}</button>
      {(fact.date || fact.source || fact.protected || fact.ref) && (
        <div className="mp-fact-meta">
          {fact.date && <span className="mp-num">{memoryShortDate(fact.date)}</span>}
          {fact.source && <span>来自 {fact.source}</span>}
          {fact.protected && (
            <span className="mp-pin" title="无日期或你写的规则/偏好/决策：模型和定期整理都不能修改，只有你能改">
              <Lock size={9} aria-hidden="true" />固定
            </span>
          )}
          {fact.kind && fact.protected && <span>{MEMORY_KIND_LABELS[fact.kind]}</span>}
          {fact.ref && <span className="mp-ref" title="代码指针，仅供参考">{fact.ref.path}{fact.ref.symbol ? `#${fact.ref.symbol}` : ''}</span>}
        </div>
      )}
      <div className="mp-row-tools">
        <button type="button" className="mp-icon" aria-label="编辑" title="编辑" onClick={onEdit}><Pencil size={12} /></button>
        <button type="button" className="mp-icon is-danger" aria-label="忘记" title="忘记" onClick={onForget}><Trash2 size={12} /></button>
      </div>
    </div>
  );
}

function FactEditor({ draft, saving, setDraft, onSave, onCancel }: { draft: string; saving: boolean; setDraft: (text: string) => void; onSave: () => void; onCancel: () => void }) {
  return (
    <div className="mp-row mp-editor">
      <textarea autoFocus aria-label="记忆" rows={2} value={draft} readOnly={saving} onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); onSave(); }
          else if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); onCancel(); }
        }} />
      <div className="mp-editor-actions">
        <Button variant="ghost" size="sm" onClick={onCancel}>取消</Button>
        <Button size="sm" disabled={saving || !draft.trim()} onClick={onSave}>保存</Button>
      </div>
    </div>
  );
}

function FactsTab({ target, scope, file, onChanged, children }: { target: BrainTarget | null; scope: MemoryScope; file: MemoryFileView; onChanged: () => void; children?: React.ReactNode }) {
  const api = window.vibeMeet?.memory;
  const [quickAdd, setQuickAdd] = useState('');
  const [editing, setEditing] = useState<MemoryFactView | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const pct = Math.min(100, (file.lines / file.cap) * 100);
  const edited = editing ? file.facts.find((f) => f.text === editing.text && f.date === editing.date) : undefined;
  const run = async (change: () => Promise<{ ok: boolean; error?: string } | undefined>) => {
    setSaving(true);
    try {
      const result = await change();
      if (result && !result.ok) { toast.error(result.error ?? '没有保存'); return false; }
      return true;
    } finally {
      setSaving(false);
      onChanged();
    }
  };
  const submitQuickAdd = async () => {
    if (saving || !memoryFactHasWords(quickAdd) || !api) return;
    const submitted = quickAdd;
    let stated = false;
    const ok = await run(async () => {
      const result = await api.quickAdd({ target, scope, fact: submitted.trim() });
      if (result.ok) stated = result.stated;
      return result;
    });
    if (ok) {
      if (stated) toast.info('已在记忆中');
      setQuickAdd((current) => (current === submitted ? '' : current));
    }
  };
  const submitEdit = async () => {
    if (!editing || saving || !draft.trim() || !api) return;
    const ok = await run(() => edited ? api.edit({ target, scope, fact: pick(edited), text: draft }) : api.quickAdd({ target, scope, fact: draft.trim() }));
    if (ok) setEditing(null);
  };
  // Leaving the panel (another conversation, another tab) saves an open draft, as Orca's editor does.
  const unsaved = useRef<(() => void) | null>(null);
  unsaved.current = editing && edited && !saving && draft.trim() && draft !== editing.text && api
    ? () => void api.edit({ target, scope, fact: pick(edited), text: draft }) : null;
  useEffect(() => () => unsaved.current?.(), []);
  const editor = <FactEditor draft={draft} saving={saving} setDraft={setDraft} onSave={() => void submitEdit()} onCancel={() => setEditing(null)} />;
  const name = scope === 'user' ? 'USER_MEMORY.md' : 'MEMORY.md';
  return (
    <div className="mp-stack">
      <div className="mp-quick">
        <Plus size={13} aria-hidden="true" />
        <input type="text" aria-label="添加记忆" placeholder={scope === 'user' ? '记住一条跨项目偏好…' : '记住新内容…'} value={quickAdd} readOnly={saving}
          onChange={(e) => setQuickAdd(e.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void submitQuickAdd(); }
            else if (event.key === 'Escape' && !event.nativeEvent.isComposing && quickAdd) { event.preventDefault(); event.stopPropagation(); setQuickAdd(''); }
          }} />
        {memoryFactHasWords(quickAdd) && <Button size="sm" disabled={saving} onClick={() => void submitQuickAdd()}>保存</Button>}
      </div>
      <section className="mp-group">
        <header className="mp-group-head">
          <span className="mp-file">
            <span className="mp-mono">{name}</span>
            <button type="button" className="mp-icon" aria-label="打开文件" title="用编辑器打开文件；在外面保存的修改也会记入历史"
              onClick={() => void api?.open({ target, scope }).then((r) => { if (!r.ok) toast.error(r.error); })}>
              <ExternalLink size={11} />
            </button>
          </span>
          <span className="mp-gauge" title={file.omitted > 0 ? `另有 ${file.omitted} 行没有自动加载` : '会话开始时自动加载的行数'}>
            <span className="mp-num">{file.lines} / {file.cap} 行已自动加载</span>
            <span className="mp-gauge-bar"><span style={{ width: `${pct}%` }} className={file.lines > file.cap ? 'is-over' : undefined} /></span>
          </span>
        </header>
        <div className="mp-card">
          {editing && !edited && editor}
          {file.facts.length === 0 && !(editing && !edited) && <p className="mp-empty">还没有记住任何内容。</p>}
          {file.facts.map((fact) => edited?.line === fact.line
            ? <div key={fact.line}>{editor}</div>
            : <FactRow key={fact.line} fact={fact}
                onEdit={() => { setEditing(fact); setDraft(fact.text); }}
                onForget={() => void run(() => api!.forget({ target, scope, fact: pick(fact) }))} />)}
        </div>
      </section>
      {file.topics.length > 0 && (
        <section className="mp-group">
          <header className="mp-group-head"><span>主题文件</span></header>
          <div className="mp-card">
            {file.topics.map(({ topic, lines }) => (
              <button key={topic} type="button" className="mp-row mp-topic" onClick={() => void api?.open({ target, scope, topic }).then((r) => { if (!r.ok) toast.error(r.error); })}>
                <FileText size={12} aria-hidden="true" />
                <span className="mp-mono">memory/{topic}.md</span>
                <span className="mp-num mp-muted">{lines} 行</span>
              </button>
            ))}
          </div>
        </section>
      )}
      {children}
    </div>
  );
}

export function MemoryPanel({ target, state, focus, onConsumeFocus }: {
  target: BrainTarget | null;
  state: MemoryOverviewState;
  focus?: MemoryPanelFocus | null;
  onConsumeFocus?: (nonce: number) => void;
}) {
  const { overview, error, refresh } = state;
  const [tab, setTab] = useState<'facts' | 'history'>('facts');
  const [scope, setScope] = useState<MemoryScope>('project');
  const [reviewing, setReviewing] = useState(false);
  const [salvageFocus, setSalvageFocus] = useState(0);
  useEffect(() => {
    if (!focus) return;
    if (focus.tab) setTab(focus.tab);
    if (focus.scope) setScope(focus.scope);
    if (focus.review) { setScope('project'); setTab('facts'); setReviewing(true); }
    if (focus.salvage) { setScope('project'); setTab('facts'); setSalvageFocus(focus.nonce); }
    onConsumeFocus?.(focus.nonce);
  }, [focus?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <div className="memory-panel"><p className="mp-empty">{error}</p></div>;
  if (!overview) return <div className="memory-panel" />;
  const shownScope = scope === 'project' && !overview.project ? 'user' : scope;
  const file = shownScope === 'user' ? overview.user : overview.project!;
  return (
    <div className="memory-panel">
      {!overview.enabled && <p className="mp-notice">自动记忆已在设置中关闭：会话不会加载记忆，模型也不能写入。你仍可在这里查看和编辑。</p>}
      <div className="mp-scope" role="radiogroup" aria-label="记忆范围">
        <button type="button" role="radio" aria-checked={shownScope === 'project'} disabled={!overview.project}
          title={overview.project ? '当前项目的 MEMORY.md（普通文件夹与 Git 仓库均支持）' : '当前目录不可访问'}
          className={shownScope === 'project' ? 'is-active' : undefined} onClick={() => setScope('project')}>本项目</button>
        <button type="button" role="radio" aria-checked={shownScope === 'user'} title="USER_MEMORY.md：在所有项目里都适用的偏好"
          className={shownScope === 'user' ? 'is-active' : undefined} onClick={() => setScope('user')}>跨项目</button>
      </div>
      <Tabs value={tab} onValueChange={(value) => setTab(value === 'history' ? 'history' : 'facts')} className="mp-tabs">
        <TabsList className="mp-tablist">
          <TabsTrigger value="facts">已记住{file.facts.length > 0 && <span className="mp-count">{file.facts.length}</span>}</TabsTrigger>
          <TabsTrigger value="history">历史</TabsTrigger>
        </TabsList>
        <TabsContent value="facts" className="mp-scroll">
          <FactsTab key={`${shownScope}:${file.key}`} target={target} scope={shownScope} file={file} onChanged={refresh}>
            {shownScope === 'project' && overview.salvage && (
              <SalvageSection key={overview.salvage.id} target={target} view={overview.salvage} onChanged={refresh} focusNonce={salvageFocus} />
            )}
            {shownScope === 'project' && overview.tidyUp && (
              <TidyUpSection target={target} view={overview.tidyUp} onChanged={refresh} reviewOpen={reviewing} onReviewOpenChange={setReviewing} />
            )}
          </FactsTab>
        </TabsContent>
        <TabsContent value="history" className="mp-scroll">
          <MemoryHistory target={target} scope={shownScope} version={`${file.key}:${file.lines}:${file.facts.map((f) => f.text).join('\n').length}:${overview.tidyUp?.last?.at ?? 0}`} onChanged={refresh} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
