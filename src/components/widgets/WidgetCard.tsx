// A widget in the timeline and in its Workstream's panel. In the timeline the turn that made or last changed it shows it in
// full; turns before that show one line.

import { Suspense, lazy, useContext, useEffect, useRef, useState } from 'react';
import {
  AtSign, BookOpen, ChevronLeft, ChevronRight, CircleAlert, Code, Globe, LayoutDashboard, Maximize2, MoreHorizontal, Pin, PinOff, RotateCw, Trash2, Wrench,
} from 'lucide-react';
import { widgetMention } from '../../lib/widget-bridge';
import { openCanvas, parkedFrames, useCanvasEnabled, useWidget, useWidgetsEnabled, widgetHeights, widgetsApi } from '../../lib/widget-client';
import { workstreamClient, WorkstreamScopeContext } from '../../lib/workstream-client';
import type { WidgetRecord } from '../../types';
import { useAgentSession } from '../agent-session/session-context';
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../ui';
import { useWidgetConversation } from './useWidgetConversation';
import { WidgetNotice } from './WidgetNotice';
import { NetworkBar, WidgetStage, WorkspaceReadBar } from './WidgetStage';
import './widgets.css';

const LazyWidgetDialog = lazy(() =>
  import('./WidgetDialog').then((m) => ({ default: m.WidgetDialog })),
);

const ERROR_SOURCES: Record<string, string> = { uncaught: '运行出错', console: '控制台', blocked: '已拦截' };
const UNLOAD_MARGIN = '1200px';
const UNLOAD_MS = 20_000;

/** Whether the frame is loaded: from near the screen until it has been far away for a while. */
function useNearScreen() {
  const ref = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState(true);
  const touched = useRef(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === 'undefined') return;
    const owner = {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The margin only widens the root, so the root has to be what scrolls: the timeline or the right panel.
    const observer = new IntersectionObserver((entries) => {
      clearTimeout(timer);
      if (entries.at(-1)?.isIntersecting) {
        parkedFrames.leave(owner);
        setLive(true);
        return;
      }
      timer = setTimeout(() => {
        if (touched.current) parkedFrames.park(owner, () => { touched.current = false; setLive(false); });
        else setLive(false);
      }, UNLOAD_MS);
    }, { root: element.closest('.asv-scroll, .swarm-body'), rootMargin: UNLOAD_MARGIN });
    observer.observe(element);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      parkedFrames.leave(owner);
    };
  }, []);
  return { ref, live, onTouched: () => { touched.current = true; } };
}

export function WidgetCard({ note }: { note: { id: string; name: string; version: number } }) {
  const record = useWidget(note.id);
  const [open, setOpen] = useState(false);
  const enabled = useWidgetsEnabled();
  if (!enabled) return <div className="aha-widget-line">生成式界面已关闭</div>;
  if (record === null) {
    return <div className="aha-widget-line" data-asv-row><LayoutDashboard size={13} aria-hidden="true" />组件「{note.name}」已删除</div>;
  }
  if (record && record.latest > note.version) {
    return (
      <div className="aha-widget-older" data-asv-row>
        <button type="button" className="aha-widget-line is-button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <LayoutDashboard size={13} aria-hidden="true" />
          <span>组件「{note.name}」第 {note.version} 版</span>
          <span className="aha-widget-dim">下方有更新的版本</span>
          <ChevronRight size={12} className={`aha-widget-chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
        </button>
        {open && <WidgetPanel record={record} version={note.version} />}
      </div>
    );
  }
  if (!record) return <div className="aha-widget" data-asv-row aria-busy="true" style={{ minHeight: widgetHeights.get(note.id, note.version) ?? 240 }} />;
  return <div data-asv-row><WidgetPanel record={record} version={note.version} /></div>;
}

export function WidgetPanel({ record, version, place = 'inline', fold }: {
  record: WidgetRecord;
  version: number;
  place?: 'inline' | 'panel';
  /** Set where the widget can be folded to its head. */
  fold?: { open: boolean; onToggle: () => void };
}) {
  const { onNotify, sessionId } = useAgentSession();
  const conversation = useWidgetConversation(record);
  const scope = useContext(WorkstreamScopeContext);
  const { ref, live, onTouched } = useNearScreen();
  const canvasEnabled = useCanvasEnabled();
  const [picked, setPicked] = useState<number | null>(null);
  const [dialog, setDialog] = useState<'view' | 'source' | null>(null);
  const [askNetwork, setAskNetwork] = useState(false);
  const [askWorkspace, setAskWorkspace] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [reload, setReload] = useState(0);
  const shown = Math.min(picked ?? version, record.latest);
  const errors = shown === record.latest ? record.errors : [];
  const blocked = !record.network && errors.some((error) => error.source === 'blocked');

  const call = async (work: Promise<{ ok: boolean; error?: string }> | undefined, done?: string) => {
    const res = await work;
    if (res && !res.ok) onNotify?.(res.error ?? '操作失败');
    else if (res && done) onNotify?.(done);
  };
  const fill = (text: string) => { if (!conversation.fill?.(text)) onNotify?.('这个会话现在不能接收消息'); };
  const kept = record.scope === 'workstream';
  const pinned = kept && record.pinned === true;
  const open = fold?.open ?? true;
  /** The right panel has no room for a version stepper: it is in the menu there. */
  const narrow = place === 'panel';
  const pin = () => {
    const title = workstreamClient.getSnapshot().snapshot?.workstreams.find((one) => one.id === (record.workstreamId ?? scope))?.title;
    const done = `已固定到${title ? `「${title}」` : ' Workstream '}的「面板」`;
    if (pinned) void call(widgetsApi()?.setPinned({ id: record.id, on: false }), '已取消固定，可以在「面板」的未固定列表里找到');
    else void call(kept ? widgetsApi()?.setPinned({ id: record.id, on: true }) : widgetsApi()?.promote({ id: record.id }), done);
  };
  const mention = widgetMention(record);

  return (
    <div className={`aha-widget${place === 'panel' ? ' is-panel' : ''}${open ? '' : ' is-folded'}`} ref={ref}>
      <div className="aha-widget-head">
        {fold ? (
          <button type="button" className="aha-widget-fold" aria-expanded={open} aria-label={`${open ? '收起' : '展开'}「${record.name}」`} onClick={fold.onToggle}>
            <span className="aha-widget-name">{record.name}</span>
            <ChevronRight size={13} className={`aha-widget-chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
          </button>
        ) : (
          <>
            <LayoutDashboard size={13} aria-hidden="true" />
            <span className="aha-widget-name">{record.name}</span>
          </>
        )}
        {!narrow && record.latest > 1 && (
          <span className="aha-widget-versions">
            <Button variant="ghost" size="icon" aria-label="上一版" title="上一版" disabled={shown <= 1} onClick={() => setPicked(shown - 1)}><ChevronLeft size={13} /></Button>
            <span className="tnum">第 {shown} / {record.latest} 版</span>
            <Button variant="ghost" size="icon" aria-label="下一版" title="下一版" disabled={shown >= record.latest} onClick={() => setPicked(shown + 1)}><ChevronRight size={13} /></Button>
          </span>
        )}
        {!narrow && shown < record.latest && <button type="button" className="aha-widget-link" onClick={() => setPicked(record.latest)}>回到最新</button>}
        {record.network && <span className="aha-widget-flag" title="你允许了这个组件联网"><Globe size={12} aria-hidden="true" />{narrow ? null : '可联网'}</span>}
        {record.workspaceRead && <span className="aha-widget-flag" title="它能读取这个 Workstream 的任务、代理和共享文档，不能修改"><BookOpen size={12} aria-hidden="true" />{narrow ? null : '读取工作区'}</span>}
        <span className="aha-widget-space" />
        {canvasEnabled && !narrow && sessionId && sessionId === record.sessionId && <Button size="sm" variant="ghost" onClick={() => openCanvas(record, shown)}>在画布中打开</Button>}
        {errors.length > 0 && (
          <button type="button" className="aha-widget-flag is-error" aria-label={`${errors.length} 个错误`} aria-expanded={showErrors && open} onClick={() => { if (!open) fold?.onToggle(); setShowErrors((value) => !open || !value); }}>
            <CircleAlert size={12} aria-hidden="true" />{errors.length}{narrow ? null : ' 个错误'}
          </button>
        )}
        <span className="aha-widget-actions">
          {(kept || scope) && (
            <Button variant="ghost" size="icon" aria-label={pinned ? '取消固定' : '固定到 Workstream'} title={pinned ? '取消固定' : '固定到 Workstream'} onClick={pin}>
              {pinned ? <PinOff size={13} /> : <Pin size={13} />}
            </Button>
          )}
          <Button variant="ghost" size="icon" aria-label="放大" title="放大" onClick={() => setDialog('view')}><Maximize2 size={13} /></Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="组件操作" title="组件操作"><MoreHorizontal size={14} /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {narrow && record.latest > 1 && (<>
                <DropdownMenuItem disabled={shown <= 1} onSelect={() => setPicked(shown - 1)}><ChevronLeft size={14} />上一版</DropdownMenuItem>
                <DropdownMenuItem disabled={shown >= record.latest} onSelect={() => setPicked(shown + 1)}><ChevronRight size={14} />下一版</DropdownMenuItem>
                <DropdownMenuSeparator />
              </>)}
              <DropdownMenuItem onSelect={() => fill(mention)}><AtSign size={14} />在输入框里引用</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setDialog('source')}><Code size={14} />查看源码</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setReload((value) => value + 1)}><RotateCw size={14} />重新加载</DropdownMenuItem>
              {record.network
                ? <DropdownMenuItem onSelect={() => void call(widgetsApi()?.setNetwork({ id: record.id, on: false }))}><Globe size={14} />不再允许联网</DropdownMenuItem>
                : <DropdownMenuItem onSelect={() => setAskNetwork(true)}><Globe size={14} />允许联网…</DropdownMenuItem>}
              {kept && (record.workspaceRead
                ? <DropdownMenuItem onSelect={() => void call(widgetsApi()?.setWorkspaceRead({ id: record.id, on: false }))}><BookOpen size={14} />不再允许读取工作区</DropdownMenuItem>
                : <DropdownMenuItem onSelect={() => (record.network ? setAskWorkspace(true) : void call(widgetsApi()?.setWorkspaceRead({ id: record.id, on: true })))}><BookOpen size={14} />{record.network ? '允许读取工作区…' : '允许读取工作区'}</DropdownMenuItem>)}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(true)}><Trash2 size={14} />删除组件…</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </div>
      {narrow && open && shown < record.latest && (
        <div className="aha-widget-viewing"><span className="tnum">正在看第 {shown} 版，最新是第 {record.latest} 版</span><button type="button" className="aha-widget-link" onClick={() => setPicked(null)}>回到最新</button></div>
      )}
      {removing && (
        <WidgetNotice
          label="删除组件" tone="danger" icon={<Trash2 size={14} />} title={`删除「${record.name}」？`}
          actions={<>
            <Button size="sm" variant="secondary" onClick={() => setRemoving(false)}>取消</Button>
            <Button size="sm" variant="destructive" onClick={() => void call(widgetsApi()?.remove({ id: record.id }))}>删除</Button>
          </>}
        >
          它的全部版本和保存的内容都会删掉，不能恢复。
        </WidgetNotice>
      )}
      {askWorkspace && <WorkspaceReadBar record={record} onClose={() => setAskWorkspace(false)} />}
      {(askNetwork || (blocked && showErrors) || (open && record.networkPaused)) && (
        <NetworkBar record={record} onClose={() => { setAskNetwork(false); setShowErrors(false); }} />
      )}
      {open && showErrors && errors.length > 0 && (
        <div className="aha-widget-errors">
          <ul>
            {errors.map((error, index) => <li key={index}><span>{ERROR_SOURCES[error.source] ?? '出错'}</span><pre>{error.text}</pre></li>)}
          </ul>
          <Button size="sm" variant="secondary" onClick={() => fill(`${mention} 有错误，请修好。`)}><Wrench size={13} aria-hidden="true" />写进输入框，让助手修</Button>
        </div>
      )}
      {open && (live
        ? <WidgetStage key={`${shown}:${reload}`} record={record} version={shown} place={place} onTouched={onTouched} />
        : <div className="aha-widget-frame" style={{ height: widgetHeights.get(record.id, shown, place) ?? 240 }} />)}
      {dialog && (
        <Suspense fallback={null}>
          <LazyWidgetDialog start={{ id: record.id, version: shown, tab: dialog }} onClose={() => setDialog(null)} />
        </Suspense>
      )}
    </div>
  );
}
