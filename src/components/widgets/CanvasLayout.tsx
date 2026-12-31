import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { PanelsTopLeft } from 'lucide-react';
import { canvasPinned, useWidgets } from '../../lib/widget-client';
import type { AgentSessionInfo } from '../../types';
import './canvas.css';

const Canvas = lazy(() => import('./WidgetCanvas'));

type Picked = { id: string; version?: number };

export function CanvasLayout({
  children,
  sessionId,
  hidden,
  info,
}: {
  children: ReactNode;
  sessionId: string | null;
  hidden: boolean;
  info: AgentSessionInfo | undefined | null;
}) {
  const records = useWidgets(hidden ? null : sessionId);
  const [selection, select] = useState<{ session: string; pick: Picked | null }>();
  const [expanded, expand] = useState(false);
  const pins = records.filter(canvasPinned);
  const current = selection?.session === sessionId ? selection.pick : undefined;
  const active = current === null ? undefined : (records.find((r) => r.id === current?.id) ?? pins[0]);
  useEffect(() => {
    if (!sessionId || hidden) return;
    const open = (e: Event) => {
      const { id, version, sessionId: owner } = (e as CustomEvent).detail;
      if (owner === sessionId) select({ session: sessionId, pick: { id, version } });
    };
    window.addEventListener('aha-open-canvas', open);
    return () => window.removeEventListener('aha-open-canvas', open);
  }, [sessionId, hidden]);

  return (
    <div className={'canvas-layout' + (active ? (expanded ? ' is-expanded' : ' is-side') : '')}>
      {children}
      {sessionId &&
        !hidden &&
        (active ? (
          <Suspense fallback={<aside className="widget-canvas">正在打开画布…</aside>}>
            <Canvas
              key={active.id + ':' + (current?.version ?? '')}
              record={active}
              records={records}
              initial={current?.version}
              expanded={expanded}
              info={info}
              expand={expand}
              pick={(id) => select({ session: sessionId, pick: { id } })}
              close={() => {
                expand(false);
                select({ session: sessionId, pick: null });
              }}
            />
          </Suspense>
        ) : (
          pins[0] && (
            <button className="canvas-reopen" onClick={() => select(undefined)}>
              <PanelsTopLeft size={14} />
              画布 · {pins.length}
            </button>
          )
        ))}
    </div>
  );
}
