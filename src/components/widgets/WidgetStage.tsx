// A widget's frame with what only the person may decide drawn outside it: sending a value to the conversation and
// letting the widget reach the network.

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp } from 'lucide-react';
import { widgetSendText, widgetValueText } from '../../lib/widget-bridge';
import { widgetHeights, widgetsApi } from '../../lib/widget-client';
import type { WidgetPlace, WidgetRecord } from '../../types';
import { useAgentSession } from '../agent-session/session-context';
import { Button } from '../ui';
import { useWidgetConversation } from './useWidgetConversation';
import { WidgetFrame, type WidgetAsk } from './WidgetFrame';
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
        <span className="aha-widget-bar-text">以你的消息发给{to}？</span>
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
    <div className="aha-widget-bar" role="group" aria-label="允许联网">
      <span className="aha-widget-bar-title">{again ? `助手改过「${record.name}」，重新允许联网？` : `允许「${record.name}」联网？`}</span>
      <span className="aha-widget-bar-text">{again ? '新版本已先断开网络。' : ''}它能访问任意 https 网址，也能把界面里的内容{record.workspaceRead ? '，以及这个 Workstream 的任务、代理和共享文档' : ''}发出去。能联网的助手还可以在它里面运行代码。助手改出新版本后会先断开，再来问你。组件会重新加载。</span>
      <div className="aha-widget-bar-actions">
        <Button size="sm" variant="secondary" onClick={() => { if (again) void answer(false); else onClose(); }}>{again ? '保持断开' : '取消'}</Button>
        <Button size="sm" onClick={() => void answer(true)}>允许</Button>
      </div>
    </div>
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
    <div className="aha-widget-bar" role="group" aria-label="允许读取工作区">
      <span className="aha-widget-bar-title">允许「{record.name}」读取工作区？</span>
      <span className="aha-widget-bar-text">它可以联网，所以也能把这个 Workstream 的任务、代理和共享文档发出去。</span>
      <div className="aha-widget-bar-actions">
        <Button size="sm" variant="secondary" onClick={onClose}>取消</Button>
        <Button size="sm" onClick={() => void allow()}>允许</Button>
      </div>
    </div>
  );
}

export function WidgetStage({ record, version, place, onTouched }: {
  record: WidgetRecord;
  version: number;
  place: WidgetPlace;
  onTouched?: () => void;
}) {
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

  const onAsk = (next: WidgetAsk) => {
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
