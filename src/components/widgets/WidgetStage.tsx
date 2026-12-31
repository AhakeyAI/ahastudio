// A widget's frame with what only the person may decide drawn outside it: sending a value to the conversation and
// letting the widget reach the network.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowUp, BookOpen, Globe } from 'lucide-react';
import { widgetSendText, widgetValueText } from '../../lib/widget-bridge';
import { useWidgetsEnabled, widgetHeights, widgetsApi } from '../../lib/widget-client';
import type { WidgetPlace, WidgetRecord } from '../../types';
import { useAgentSession } from '../agent-session/session-context';
import { Button } from '../ui';
import { useWidgetConversation } from './useWidgetConversation';
import { WidgetFrame, type WidgetAsk } from './WidgetFrame';
import { WidgetNotice } from './WidgetNotice';
import { WidgetValue } from './WidgetValue';

const MIN_HEIGHT = 48;
const MAX_INLINE_HEIGHT = 900;
const DEFAULT_HEIGHT = 240;
/** A widget picks when the bar shows: a click already on its way to the widget must not land on 发送. */
const CONFIRM_DELAY_MS = 500;

function SendBar({ ask, to, onDone }: { ask: WidgetAsk; to: string; onDone: (send: boolean) => Promise<void> }) {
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
        <span className="aha-widget-ask-to">以你的消息发给{to}？</span>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void onDone(false)}>不发</Button>
        <Button size="sm" disabled={!ready || busy} onClick={() => { setBusy(true); void onDone(true).finally(() => setBusy(false)); }}><ArrowUp size={13} aria-hidden="true" />发送</Button>
      </div>
    </div>
  );
}

export function NetworkBar({ record, onClose }: { record: WidgetRecord; onClose: () => void }) {
  const { onNotify } = useAgentSession();
  const again = record.networkPaused === true;
  const answer = async (on: boolean) => {
    const res = await widgetsApi()?.setNetwork({ id: record.id, on });
    if (res && !res.ok) onNotify?.(res.error);
    onClose();
  };
  return (
    <WidgetNotice
      label="允许联网" tone="ask" icon={<Globe size={14} />}
      title={again ? '助手改出了新版本，重新允许联网？' : '允许这个组件联网？'}
      actions={<>
        <Button size="sm" variant="secondary" onClick={() => { if (again) void answer(false); else onClose(); }}>{again ? '保持断开' : '取消'}</Button>
        <Button size="sm" onClick={() => void answer(true)}>允许</Button>
      </>}
    >
      它能访问任意 https 网址，也能把界面里的内容{record.workspaceRead ? '，以及这个 Workstream 的任务、代理和共享文档' : ''}发出去；能联网的助手还可以在它里面运行代码。
      {again ? '' : '助手以后改出新版本时会先断开，再来问你。'}
    </WidgetNotice>
  );
}

/** Asked only where reading adds something to weigh: with the network on, what it reads can leave this computer. */
export function WorkspaceReadBar({ record, onClose }: { record: WidgetRecord; onClose: () => void }) {
  const { onNotify } = useAgentSession();
  const allow = async () => {
    const res = await widgetsApi()?.setWorkspaceRead({ id: record.id, on: true });
    if (res && !res.ok) onNotify?.(res.error);
    onClose();
  };
  return (
    <WidgetNotice
      label="允许读取工作区" tone="ask" icon={<BookOpen size={14} />} title="允许这个组件读取工作区？"
      actions={<>
        <Button size="sm" variant="secondary" onClick={onClose}>取消</Button>
        <Button size="sm" onClick={() => void allow()}>允许</Button>
      </>}
    >
      它可以联网，所以也能把这个 Workstream 的任务、代理和共享文档发出去。
    </WidgetNotice>
  );
}

type StageProps = {
  record: WidgetRecord;
  version: number;
  place: WidgetPlace;
  onTouched?: () => void;
  suspended?: boolean;
};

// Claim before mounting the bridge. Dialogs take precedence over the canvas and inline cards; the Workstream's panel
// stays live beside them.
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
  const active = enabled && !hidden && (record.scope === 'workstream' || sessionId === record.sessionId);
  // An old card can sit beside a live canvas. Its offline preview never claims the live bridge.
  const historicalCard = place === 'inline' && props.version !== record.latest;
  const beside = historicalCard || place === 'panel';
  const [key] = useState(() => Symbol());
  useLayoutEffect(() => {
    if (!active || beside) return;
    claims.set(key, { id: record.id, priority: { inline: 1, panel: 1, canvas: 2, dialog: 3 }[place] });
    notify();
    return () => { claims.delete(key); notify(); };
  }, [active, beside, record.id, key, place]);
  const selected = useSyncExternalStore(subscribe, () => {
    let best = 0, owner;
    for (const [token, claim] of claims) {
      if (claim.id === record.id && claim.priority > best) { best = claim.priority; owner = token; }
    }
    return owner === key;
  }, () => false);
  if (!active || props.suspended) return null;
  if (!selected && !beside) return <div className="aha-widget-note">已在其他视图中打开</div>;
  return <ActiveStage key={`${props.version}:${record.network}:${record.workspaceRead === true}`} {...props} />;
}

function ActiveStage({ record, version, place, onTouched }: StageProps) {
  const { onNotify } = useAgentSession();
  const conversation = useWidgetConversation(record);
  const [height, setHeight] = useState(() => widgetHeights.get(record.id, version, place) ?? DEFAULT_HEIGHT);
  const [ask, setAsk] = useState<WidgetAsk | null>(null);
  const pending = useRef<WidgetAsk | null>(null);

  const drop = useCallback((error: string) => {
    pending.current?.settle({ ok: false, error });
    pending.current = null;
    setAsk(null);
  }, []);
  useEffect(() => () => drop('the widget was closed'), [drop, record.id, version, record.network, record.workspaceRead]);

  const onHeight = useCallback((value: number) => {
    // The page under the pointer stays still while the person reads what they are asked to send.
    if (pending.current) return;
    const next = Math.min(MAX_INLINE_HEIGHT, Math.max(MIN_HEIGHT, value));
    widgetHeights.set(record.id, version, next, place);
    setHeight(next);
  }, [record.id, version, place]);

  const onAsk = async (next: WidgetAsk) => {
    if (!await next.valid()) return next.settle({ ok: false, error: 'stale widget' });
    const refuse = () => {
      next.settle({ ok: false, error: 'this conversation takes no messages now' });
      onNotify?.('这个会话现在不能接收消息');
    };
    if (next.kind === 'fill') {
      if (conversation.fill?.(widgetValueText(next.json))) next.settle({ ok: true });
      else refuse();
      return;
    }
    if (!conversation.send) {
      refuse();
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
    const sent = await conversation.send?.(widgetSendText({ name: record.name, version }, current.json));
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
        workspaceRead={record.workspaceRead === true}
        place={place}
        {...(place !== 'dialog' ? { height, onHeight } : {})}
        onAsk={onAsk}
        {...(onTouched ? { onTouched } : {})}
      />
      {ask && <SendBar key={ask.json} ask={ask} to={conversation.to} onDone={finish} />}
    </div>
  );
}
