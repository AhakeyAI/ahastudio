import { useCallback, useSyncExternalStore } from 'react';
import { composerTargets } from '../../lib/composer-targets';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import type { WidgetRecord } from '../../types';
import { useAgentSession } from '../agent-session/session-context';

export interface WidgetConversation {
  /** Who gets the message, as the confirmation bar names them. */
  to: string;
  /** Sends the person's message (false: not sent); absent while there is nobody to take one. */
  send?: (text: string) => Promise<boolean>;
  /** Puts text into that conversation's message box (false: it has none). */
  fill?: (text: string) => boolean;
}

/** Where a widget's words go: its own conversation, or its Workstream's Orchestrator wherever the widget is shown. */
export function useWidgetConversation(record: Pick<WidgetRecord, 'scope' | 'workstreamId' | 'sessionId'>): WidgetConversation {
  const { sessionId, sendMessage, onNotify } = useAgentSession();
  const workstreamId = record.scope === 'workstream' ? record.workstreamId ?? null : null;
  const subscribe = useCallback((listener: () => void) => {
    const offIndex = workstreamId ? workstreamClient.subscribeIndex(listener) : () => {};
    const offSpace = workstreamId ? workstreamClient.subscribeSpace(workstreamId, listener) : () => {};
    return () => { offIndex(); offSpace(); };
  }, [workstreamId]);
  const orchestrator = useSyncExternalStore(subscribe, () => workstreamClient.spaceSnapshot(workstreamId)?.orchestratorSessionId ?? null);
  const agentId = useSyncExternalStore(subscribe, () => (
    workstreamClient.getSnapshot().snapshot?.workstreams.find((one) => one.id === workstreamId)?.orchestratorAgentId ?? null));

  if (!workstreamId) {
    if (!sessionId || record.sessionId !== sessionId) return { to: '助手' };
    const fill = (text: string) => { composerTargets.deliver(sessionId, text); return true; };
    return sendMessage ? { to: '助手', send: sendMessage, fill } : { to: '助手', fill };
  }
  const elsewhere = orchestrator !== sessionId;
  return {
    to: '协调者',
    ...(!elsewhere && sendMessage ? { send: sendMessage } : agentId ? {
      send: async (text: string) => {
        const res = await getWorkstreamTransport().sendToAgent({ workstreamId, agentId, text });
        onNotify?.(res.ok ? '已发给协调者' : res.error);
        return res.ok;
      },
    } : {}),
    ...(orchestrator ? {
      fill: (text: string) => {
        composerTargets.deliver(orchestrator, text);
        if (elsewhere) onNotify?.('已写进协调者的输入框');
        return true;
      },
    } : {}),
  };
}
