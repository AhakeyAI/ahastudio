// The widgets a Workstream keeps: pinned ones run here one below the other, the rest are listed until pinned or deleted.

import { Suspense, lazy, useMemo, useState, useSyncExternalStore } from 'react';
import { ArrowUpLeft, ChartNoAxesGantt, ChevronRight, LayoutDashboard, ListChecks, Plus, Scale } from 'lucide-react';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import { useWorkstreamWidgets } from '../../lib/widget-client';
import { WorkstreamScopeContext } from '../../lib/workstream-client';
import { AgentSessionContext } from '../agent-session/session-context';
import { Button } from '../ui';
import { useWidgetConversation } from './useWidgetConversation';
import { WidgetPanel } from './WidgetCard';
import './widgets.css';

const LazyWidgetDialog = lazy(() =>
  import('./WidgetDialog').then((m) => ({ default: m.WidgetDialog })),
);

const FOLDED_KEY = 'aha.widgets.folded.v1';

function readFolded(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : [];
  } catch {
    return [];
  }
}

const IDEAS = [
  { icon: ChartNoAxesGantt, title: '进度看板', text: '任务到哪一步、卡在哪里', ask: '做一个进度看板，固定在这个 Workstream 的面板里：显示各任务的进展、被阻塞的任务，以及等我处理的事。' },
  { icon: ListChecks, title: '验收清单', text: '逐条勾选，剩下的发给协调者', ask: '把这次的验收标准做成可以勾选的清单，固定在这个 Workstream 的面板里，并能把没完成的发给你。' },
  { icon: Scale, title: '方案对比', text: '并排比较，选一个继续', ask: '把现在的几个方案做成对比面板，固定在这个 Workstream 里：列出关键差别，让我选一个发给你。' },
];

/** Nothing here yet: what a panel is good for, each one request away in the Orchestrator's message box. */
function EmptyPanels({ workstreamId, onNew }: { workstreamId: string; onNew?: () => void }) {
  const { fill } = useWidgetConversation({ scope: 'workstream', workstreamId, sessionId: null });
  return (
    <div className="aha-widgets-start">
      <span className="aha-widget-empty-icon"><LayoutDashboard size={20} aria-hidden="true" /></span>
      <strong>把常看的东西固定在这里</strong>
      <p>面板一直留在这个 Workstream 里，换对话也不会消失。</p>
      {onNew && fill && (
        <ul aria-label="可以让协调者做的面板">
          {IDEAS.map(({ icon: Icon, title, text, ask }) => (
            <li key={title}>
              <button type="button" onClick={() => fill(ask)}>
                <Icon size={16} aria-hidden="true" />
                <span><b>{title}</b><small>{text}</small></span>
                <ArrowUpLeft size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {onNew && <Button variant="ghost" size="sm" onClick={onNew}><Plus size={13} aria-hidden="true" />粘贴 HTML 新建</Button>}
    </div>
  );
}

export function WorkstreamWidgetsTab({ workstreamId, locked, onNotify }: {
  workstreamId: string;
  /** Archived or read-only: what is there can be used, nothing new is made. */
  locked: boolean;
  onNotify?: (message: string) => void;
}) {
  const appearance = useSyncExternalStore(terminalSessionStore.subscribeAppearance, terminalSessionStore.getAppearance);
  const session = useMemo(() => ({ cwd: null, appearance, ...(onNotify ? { onNotify } : {}) }), [appearance, onNotify]);
  const widgets = useWorkstreamWidgets(workstreamId);
  const [folded, setFolded] = useState(readFolded);
  const [showLoose, setShowLoose] = useState(false);
  const [openLoose, setOpenLoose] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  if (!widgets) return <div className="aha-widgets-tab" aria-busy="true" />;

  const toggle = (id: string) => {
    // Another window or Workstream may have written since: only this entry changes.
    const stored = readFolded();
    const next = folded.includes(id) ? stored.filter((one) => one !== id) : [...stored.filter((one) => one !== id), id].slice(-200);
    setFolded(next);
    try { localStorage.setItem(FOLDED_KEY, JSON.stringify(next)); } catch { /* the choice then lasts as long as this view */ }
  };
  const made = [...widgets].sort((a, b) => a.createdAt - b.createdAt);
  const pinned = made.filter((one) => one.pinned);
  const loose = made.filter((one) => !one.pinned);
  return (
    <AgentSessionContext.Provider value={session}>
      <WorkstreamScopeContext.Provider value={workstreamId}>
        <div className="aha-widgets-tab">
          {widgets.length > 0 && (
            <div className="aha-widgets-tab-head">
              <span>{pinned.length ? `已固定 ${pinned.length} 个` : '没有固定的组件'}</span>
              <span className="aha-widget-space" />
              {!locked && <Button variant="ghost" size="sm" onClick={() => setCreating(true)}><Plus size={13} aria-hidden="true" />新建</Button>}
            </div>
          )}
          {widgets.length === 0 && <EmptyPanels workstreamId={workstreamId} {...(locked ? {} : { onNew: () => setCreating(true) })} />}
          {pinned.map((record) => (
            <WidgetPanel
              key={record.id} record={record} version={record.latest} place="panel"
              fold={{ open: !folded.includes(record.id), onToggle: () => toggle(record.id) }}
            />
          ))}
          {loose.length > 0 && (
            <section className="aha-widgets-loose" aria-label="未固定的组件">
              <button type="button" className="aha-widget-line is-button" aria-expanded={showLoose} onClick={() => setShowLoose((value) => !value)}>
                <ChevronRight size={12} className={`aha-widget-chevron${showLoose ? ' is-open' : ''}`} aria-hidden="true" />
                <span>未固定 {loose.length} 个</span>
              </button>
              {showLoose && loose.map((record) => (
                <WidgetPanel
                  key={record.id} record={record} version={record.latest} place="panel"
                  fold={{ open: openLoose === record.id, onToggle: () => setOpenLoose((one) => (one === record.id ? null : record.id)) }}
                />
              ))}
            </section>
          )}
          {creating && (
            <Suspense fallback={null}>
              <LazyWidgetDialog workstreamId={workstreamId} onClose={() => setCreating(false)} />
            </Suspense>
          )}
        </div>
      </WorkstreamScopeContext.Provider>
    </AgentSessionContext.Provider>
  );
}
