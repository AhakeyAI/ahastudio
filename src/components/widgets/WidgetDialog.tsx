// Widgets outside the timeline and the panel: a conversation's list with 粘贴 HTML 新建 (`/widget`), the same form for a
// Workstream's panel, and one widget enlarged.

import { useEffect, useState } from 'react';
import { ArrowLeft, AtSign, ClipboardPaste, LayoutDashboard, Trash2 } from 'lucide-react';
import { composerTargets } from '../../lib/composer-targets';
import { formatRelativeTime } from '../../lib/workstream-ui-model';
import { widgetMention } from '../../lib/widget-bridge';
import { openCanvas, useCanvasEnabled, useWidget, useWidgets, widgetsApi, type WidgetOwner } from '../../lib/widget-client';
import type { WidgetRecord } from '../../types';
import { CodeBlock } from '../agent-session/SessionCode';
import { useAgentSession } from '../agent-session/session-context';
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle, Input, Segmented } from '../ui';
import { WidgetStage } from './WidgetStage';
import './widgets.css';

interface Shown { id: string; version?: number; tab: 'view' | 'source' }

export type WidgetDialogStart = { start: Shown } | { sessionId: string } | { workstreamId: string };

export function WidgetDialog({ onClose, ...from }: WidgetDialogStart & { onClose: () => void }) {
  const start = 'start' in from ? from.start : null;
  const [shown, setShown] = useState<Shown | null>(start);
  const [creating, setCreating] = useState(false);
  const back = start ? undefined : () => { setShown(null); setCreating(false); };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size="lg" className={shown ? 'aha-widget-dialog' : undefined} aria-describedby={undefined}>
        {shown ? <OneWidget key={shown.id} shown={shown} {...(back ? { onBack: back } : {})} onClose={onClose} />
          : 'workstreamId' in from ? <NewWidget owner={{ workstreamId: from.workstreamId }} backLabel="取消" onBack={onClose} onMade={onClose} />
            : 'sessionId' in from && (creating
              ? <NewWidget owner={{ sessionId: from.sessionId }} backLabel="返回" onBack={() => setCreating(false)} onMade={(record) => setShown({ id: record.id, tab: 'view' })} />
              : <WidgetList sessionId={from.sessionId} onOpen={(id) => setShown({ id, tab: 'view' })} onNew={() => setCreating(true)} onClose={onClose} />)}
      </DialogContent>
    </Dialog>
  );
}

function OneWidget({ shown, onBack, onClose }: { shown: Shown; onBack?: () => void; onClose: () => void }) {
  const record = useWidget(shown.id);
  const canvasEnabled = useCanvasEnabled();
  const { sessionId } = useAgentSession();
  const [tab, setTab] = useState(shown.tab);
  useEffect(() => { if (record === null) (onBack ?? onClose)(); }, [record, onBack, onClose]);
  if (!record) return <DialogTitle>组件</DialogTitle>;
  const version = Math.min(shown.version ?? record.latest, record.latest);
  return (
    <>
      <div className="aha-widget-dialog-head">
        {onBack && <Button variant="ghost" size="icon" aria-label="返回列表" title="返回列表" onClick={onBack}><ArrowLeft size={14} /></Button>}
        <DialogTitle>{record.name}</DialogTitle>
        <span className="aha-widget-dim">第 {version} 版</span>
        <span className="aha-widget-space" />
        {canvasEnabled && sessionId && sessionId === record.sessionId && <Button size="sm" variant="ghost" onClick={() => { openCanvas(record, version); onClose(); }}>在画布中打开</Button>}
        <Segmented value={tab} onValueChange={setTab} options={[{ value: 'view', label: '界面' }, { value: 'source', label: '源码' }]} aria-label="显示内容" />
      </div>
      <div className="aha-widget-dialog-body" hidden={tab !== 'view'}><WidgetStage record={record} version={version} place="dialog" suspended={tab !== 'view'} /></div>
      {tab === 'source' && <Source id={record.id} version={version} />}
    </>
  );
}

function Source({ id, version }: { id: string; version: number }) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void widgetsApi()?.source({ id, version }).then((res) => {
      if (!live) return;
      if (res.ok) setHtml(res.value);
      else setError(res.error);
    });
    return () => { live = false; };
  }, [id, version]);
  if (error) return <div className="aha-widget-note" role="alert">{error}</div>;
  if (html === null) return <div className="aha-widget-source" aria-busy="true" />;
  return (
    <div className="aha-widget-source"><CodeBlock info="html" code={html} /></div>
  );
}

function WidgetList({ sessionId, onOpen, onNew, onClose }: { sessionId: string; onOpen: (id: string) => void; onNew: () => void; onClose: () => void }) {
  const { onNotify } = useAgentSession();
  const widgets = useWidgets(sessionId);
  const [removing, setRemoving] = useState<string | null>(null);
  const remove = async (id: string) => {
    if (removing !== id) {
      setRemoving(id);
      return;
    }
    setRemoving(null);
    const res = await widgetsApi()?.remove({ id });
    if (res && !res.ok) onNotify?.(res.error);
  };
  return (
    <>
      <DialogTitle>这个对话的组件</DialogTitle>
      <DialogDescription>助手做出来的图表、表单和界面原型。也可以粘贴一段 HTML，自己放一个进来。</DialogDescription>
      {widgets.length === 0 ? (
        <div className="aha-widget-empty">
          <span className="aha-widget-empty-icon"><LayoutDashboard size={18} aria-hidden="true" /></span>
          <strong>还没有组件</strong>
          <span>可以直接对助手说：“用图表对比一下这几个方案”</span>
        </div>
      ) : (
        <ul className="aha-widget-list">
          {widgets.map((record) => (
            <li key={record.id}>
              <button type="button" className="aha-widget-row" onClick={() => onOpen(record.id)}>
                <LayoutDashboard size={14} aria-hidden="true" />
                <span className="aha-widget-name">{record.name}</span>
                <span className="aha-widget-dim">第 {record.latest} 版 · {formatRelativeTime(record.updatedAt, Date.now())}</span>
              </button>
              <Button variant="ghost" size="icon" aria-label={`引用「${record.name}」`} title="在输入框里引用" onClick={() => { composerTargets.deliver(sessionId, widgetMention(record)); onClose(); }}><AtSign size={13} /></Button>
              {removing === record.id
                ? <Button variant="destructive" size="sm" onBlur={() => setRemoving(null)} autoFocus onClick={() => void remove(record.id)}>确定删除</Button>
                : <Button variant="ghost" size="icon" aria-label={`删除「${record.name}」`} title="删除" onClick={() => void remove(record.id)}><Trash2 size={13} /></Button>}
            </li>
          ))}
        </ul>
      )}
      <div className="aha-widget-actions-row"><Button variant="secondary" onClick={onNew}><ClipboardPaste size={14} aria-hidden="true" />粘贴 HTML 新建</Button></div>
    </>
  );
}

function NewWidget({ owner, backLabel, onBack, onMade }: { owner: WidgetOwner; backLabel: string; onBack: () => void; onMade: (record: WidgetRecord) => void }) {
  const [name, setName] = useState('');
  const [html, setHtml] = useState('');
  const [workspaceRead, setWorkspaceRead] = useState(false);
  const inPanel = 'workstreamId' in owner;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await widgetsApi()?.create({ ...owner, name: name.trim(), html, ...(inPanel ? { workspaceRead } : {}) });
      if (res?.ok) onMade(res.value);
      else setError(res?.error ?? '当前环境不支持组件');
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="aha-widget-new" onSubmit={(event) => { event.preventDefault(); void create(); }}>
      <DialogTitle>粘贴 HTML 新建</DialogTitle>
      <DialogDescription>{inPanel ? '会固定在这个 Workstream 的「面板」里，协调者能看到和修改它。' : '会放进对话里最近的一轮，助手能看到和修改它。'}默认不能联网，外链的脚本和图片不会加载。</DialogDescription>
      <label>名称<Input value={name} maxLength={80} autoFocus placeholder="例如：缓存方案对比" onChange={(event) => setName(event.target.value)} /></label>
      <label>HTML<textarea className="aha-ui-input scrollbar-editor" spellCheck={false} placeholder="<!doctype html>…" value={html} onChange={(event) => setHtml(event.target.value)} /></label>
      {inPanel && (
        <label className="aha-widget-check">
          <input type="checkbox" checked={workspaceRead} onChange={(event) => setWorkspaceRead(event.target.checked)} />
          允许它读取这个 Workstream 的任务、代理和共享文档（只读）
        </label>
      )}
      {error && <div className="aha-widget-note" role="alert">{error}</div>}
      <div className="aha-widget-actions-row">
        <Button variant="secondary" onClick={onBack}>{backLabel}</Button>
        <Button type="submit" disabled={busy || !name.trim() || !html.trim()}>创建</Button>
      </div>
    </form>
  );
}
