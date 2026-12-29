// A widget's frame with what only the person may decide drawn outside it: sending a value to the conversation and
// letting the widget reach the network.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowUp } from 'lucide-react';
import { composerTargets } from '../../lib/composer-targets';
import { widgetSendText, widgetValueText } from '../../lib/widget-bridge';
import { useWidgetsEnabled, widgetHeights, widgetsApi } from '../../lib/widget-client';
import type { WidgetRecord } from '../../types';
import { useAgentSession } from '../agent-session/session-context';
import { Button } from '../ui';
import { WidgetFrame, type WidgetAsk } from './WidgetFrame';
import { WidgetValue } from './WidgetValue';

const MIN_HEIGHT = 48;
const MAX_INLINE_HEIGHT = 900;
const DEFAULT_HEIGHT = 240;
/** A widget picks when the bar shows: a click already on its way to the widget must not land on 发送. */
const CONFIRM_DELAY_MS = 500;

function SendBar({ ask, onDone }: { ask: WidgetAsk; onDone: (send: boolean) => Promise<void> }) {
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bar.current?.scrollIntoView({ block: 'nearest' });
    const timer = setTimeout(() => setReady(true), CONFIRM_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="aha-widget-ask" role="group" aria-label="组件请求发送" ref={bar}>
      <WidgetValue json={ask.json} />
      <div className="aha-widget-ask-foot">
        <span className="aha-widget-bar-text">以你的消息发给助手？</span>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void onDone(false)}>不发</Button>
        <Button size="sm" disabled={!ready || busy} onClick={() => { setBusy(true); void onDone(true).finally(() => setBusy(false)); }}><ArrowUp size={13} aria-hidden="true" />发送</Button>
      </div>
    </div>
  );
}

export function NetworkBar({ record, onClose }: { record: WidgetRecord; onClose: () => void }) {
  const { onNotify } = useAgentSession();
  const allow = async () => {
    const res = await widgetsApi()?.setNetwork({ id: record.id, on: true });
    if (res && !res.ok) onNotify?.(res.error);
    onClose();
  };
  return (
    <div className="aha-widget-bar" role="group" aria-label="允许联网">
      <span className="aha-widget-bar-title">允许「{record.name}」联网？</span>
      <span className="aha-widget-bar-text">它能访问任意 https 网址，也能把界面里的内容发出去。以后的新版本同样可以联网，直到你关掉。组件会重新加载。</span>
      <div className="aha-widget-bar-actions">
        <Button size="sm" variant="secondary" onClick={onClose}>取消</Button>
        <Button size="sm" onClick={() => void allow()}>允许</Button>
      </div>
    </div>
  );
}

type StageProps = {
  record: WidgetRecord;
  version: number;
  place: 'inline' | 'dialog' | 'canvas';
  onTouched?: () => void;
  suspended?: boolean;
};

// Claim before mounting the bridge. Dialogs take precedence over the canvas and inline cards.
const claims = new Map<symbol, { id: string; priority: number }>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function notify() { for (const listener of listeners) listener(); }

export function WidgetStage(props: StageProps) {
  const { record, place } = props;
  const enabled = useWidgetsEnabled();
  const { hidden, sessionId } = useAgentSession();
  const active = enabled && !hidden && sessionId === record.sessionId;
  // An old card can sit beside a live canvas. Its offline preview never claims the live bridge.
  const historicalCard = place === 'inline' && props.version !== record.latest;
  const [key] = useState(() => Symbol());
  useLayoutEffect(() => {
    if (!active || historicalCard) return;
    claims.set(key, { id: record.id, priority: { inline: 1, canvas: 2, dialog: 3 }[place] });
    notify();
    return () => { claims.delete(key); notify(); };
  }, [active, historicalCard, record.id, key, place]);
  const selected = useSyncExternalStore(subscribe, () => {
    let best = 0, owner;
    for (const [token, claim] of claims) {
      if (claim.id === record.id && claim.priority > best) { best = claim.priority; owner = token; }
    }
    return owner === key;
  }, () => false);
  if (!active || props.suspended) return null;
  if (!selected && !historicalCard) return <div className="aha-widget-note">已在其他视图中打开</div>;
  return <ActiveStage key={props.version + ':' + record.network} {...props} />;
}

function ActiveStage({ record, version, place, onTouched }: StageProps) {
  const { sessionId, sendMessage, onNotify } = useAgentSession();
  const [height, setHeight] = useState(() => widgetHeights.get(record.id, version) ?? DEFAULT_HEIGHT);
  const [ask, setAsk] = useState<WidgetAsk | null>(null);
  const pending = useRef<WidgetAsk | null>(null);
  const own = record.sessionId === sessionId;

  const drop = useCallback((error: string) => {
    pending.current?.settle({ ok: false, error });
    pending.current = null;
    setAsk(null);
  }, []);
  useEffect(() => () => drop('the widget was closed'), [drop, record.id, version, record.network]);

  const onHeight = useCallback((value: number) => {
    // The page under the pointer stays still while the person reads what they are asked to send.
    if (pending.current) return;
    const next = Math.min(MAX_INLINE_HEIGHT, Math.max(MIN_HEIGHT, value));
    widgetHeights.set(record.id, version, next);
    setHeight(next);
  }, [record.id, version]);

  const onAsk = async (next: WidgetAsk) => {
    if (!await next.valid()) return next.settle({ ok: false, error: 'stale widget' });
    if (!own || !sessionId || !sendMessage) {
      next.settle({ ok: false, error: 'this conversation takes no messages now' });
      onNotify?.('这个会话现在不能接收消息');
      return;
    }
    if (next.kind === 'fill') {
      composerTargets.deliver(sessionId, widgetValueText(next.json));
      next.settle({ ok: true });
      return;
    }
    if (pending.current) {
      next.settle({ ok: false, error: 'an earlier aha.send still waits for the person' });
      return;
    }
    pending.current = next;
    setAsk(next);
  };

  const finish = async (send: boolean) => {
    const current = pending.current;
    if (!current) return;
    if (!send) {
      drop('the person declined');
      return;
    }
    if (!await current.valid() || pending.current !== current) {
      if (pending.current === current) drop('stale widget');
      onNotify?.('组件已变化，请重新确认');
      return;
    }
    const sent = await sendMessage?.(widgetSendText({ name: record.name, version }, current.json));
    if (pending.current !== current) return;
    // A failed send already told the person why; the bar stays so they can try again.
    if (!sent) return;
    pending.current = null;
    setAsk(null);
    current.settle({ ok: true });
  };

  return (
    <div className={`aha-widget-stage is-${place}`}>
      <WidgetFrame
        id={record.id}
        name={record.name}
        version={version}
        network={record.network}
        readOnly={version !== record.latest}
        place={place}
        {...(place === 'inline' ? { height, onHeight } : {})}
        onAsk={onAsk}
        {...(onTouched ? { onTouched } : {})}
      />
      {ask && <SendBar key={ask.json} ask={ask} onDone={finish} />}
    </div>
  );
}
