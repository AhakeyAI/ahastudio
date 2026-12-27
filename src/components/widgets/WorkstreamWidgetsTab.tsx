// The widgets a Workstream keeps: pinned ones run here one below the other, the rest are listed until pinned or deleted.

import { Suspense, lazy, useMemo, useState, useSyncExternalStore } from 'react';
import { ChevronRight, LayoutDashboard, Plus } from 'lucide-react';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import { useWorkstreamWidgets } from '../../lib/widget-client';
import { WorkstreamScopeContext } from '../../lib/workstream-client';
import { AgentSessionContext } from '../agent-session/session-context';
import { Button } from '../ui';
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
          {widgets.length === 0 && (
            <div className="aha-widget-empty">
              <span className="aha-widget-empty-icon"><LayoutDashboard size={18} aria-hidden="true" /></span>
              <strong>还没有面板</strong>
              <span>可以对协调者说：“做一个进度看板，固定在这个 Workstream”，或者把对话里的组件固定过来。</span>
              {!locked && <Button variant="secondary" onClick={() => setCreating(true)}><Plus size={14} aria-hidden="true" />粘贴 HTML 新建</Button>}
            </div>
          )}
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
