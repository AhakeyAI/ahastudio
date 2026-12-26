import { memo, useCallback, useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Bot, ChevronDown, ChevronRight, Flag, UserRound } from 'lucide-react';
import {
  openWorkstreamAgent,
  openWorkstreamOrchestrator,
  openWorkstreamTask,
  workstreamClient,
  WorkstreamScopeContext,
} from '../../lib/workstream-client';
import {
  parseMessageToolCard,
  resolveMessageParty,
  type IncomingAgentMessage,
  type MessageCardContext,
  type MessageParty,
  type TaskToolItemLike,
} from '../../lib/workstream-ui-model';
import { SessionMarkdown } from '../agent-session/SessionMarkdown';
import './workstream.css';

/** Workstream title and agents of the conversation's own Workstream, for pill labels and links. */
function useMessageContext(): { context: MessageCardContext; scope: string | null } {
  const scope = useContext(WorkstreamScopeContext);
  const subscribe = useCallback(
    (listener: () => void) => (scope ? workstreamClient.subscribeSpace(scope, listener) : workstreamClient.subscribeIndex(listener)),
    [scope],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    () => (scope ? workstreamClient.spaceSnapshot(scope) : null) ?? workstreamClient.getSnapshot().snapshot,
  );
  const context = useMemo<MessageCardContext>(() => {
    const indexSnapshot = workstreamClient.getSnapshot().snapshot;
    const wsId = scope ?? snapshot?.activeWorkstreamId ?? null;
    const workstream = snapshot?.workstreams.find((ws) => ws.id === wsId)
      ?? indexSnapshot?.workstreams.find((ws) => ws.id === wsId);
    return {
      workstreamTitle: workstream?.title ?? null,
      agents: (snapshot?.agents ?? []).filter((agent) => !wsId || agent.workstreamId === wsId),
    };
  }, [scope, snapshot]);
  return { context, scope };
}

const PARTY_ICONS = { orchestrator: Flag, agent: Bot, person: UserRound } as const;

function PartyPill({ party, scope }: { party: MessageParty; scope: string | null }) {
  const Icon = PARTY_ICONS[party.kind];
  const open = party.kind === 'orchestrator'
    ? (scope ? () => openWorkstreamOrchestrator(scope) : null)
    : party.agentId ? () => openWorkstreamAgent(party.agentId!, scope) : null;
  const content = (
    <>
      <Icon size={12} aria-hidden="true" />
      <span className="ws-msgpill-label">{party.label}</span>
    </>
  );
  if (!open) return <span className={`ws-msgpill is-${party.kind}`} title={party.hint || undefined}>{content}</span>;
  return (
    <button type="button" className={`ws-msgpill is-${party.kind}`} title={party.hint} onClick={open}>
      {content}
    </button>
  );
}

/** Shared shell: verb + tinted pill + task chip + fold chevron, then the bounded Markdown body. */
function MessageCardShell({
  verb,
  verbAfter,
  party,
  scope,
  taskId,
  meta,
  state,
  body,
  error,
  label,
  defaultOpen = true,
}: {
  verb: string;
  verbAfter?: string;
  party: MessageParty;
  scope: string | null;
  taskId: string | null;
  meta?: readonly string[];
  state?: ReactNode;
  body: string;
  error?: string | null;
  label: string;
  /** Outgoing tool cards start folded to a one-line preview; incoming messages start open. */
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const hasBody = body.trim().length > 0;
  const preview = hasBody && !open ? body.split('\n').find((line) => line.trim())?.trim() ?? '' : '';
  return (
    <div className="ws-ui ws-msgcard" data-asv-row role="group" aria-label={label}>
      <div className="ws-msgcard-head">
        <span className="ws-msgcard-verb">{verb}</span>
        <PartyPill party={party} scope={scope} />
        {verbAfter && <span className="ws-msgcard-verb">{verbAfter}</span>}
        {taskId && (
          <button type="button" className="ws-msgcard-task" onClick={() => openWorkstreamTask(taskId, scope)}>{taskId}</button>
        )}
        {meta && meta.length > 0 && <span className="ws-msgcard-meta">{meta.join(' · ')}</span>}
        {state}
        {preview && <span className="ws-msgcard-preview">{preview}</span>}
        {hasBody && (
          <button
            type="button"
            className="ws-msgcard-toggle"
            aria-expanded={open}
            aria-label={open ? '收起消息' : '展开消息'}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          </button>
        )}
      </div>
      {open && hasBody && (
        <div className="ws-msgcard-body" tabIndex={0}>
          <SessionMarkdown text={body} linkifyFilePaths />
        </div>
      )}
      {error && <div className="ws-msgcard-error" role="alert">{error}</div>}
    </div>
  );
}

/** A `SendMessage` / `SpawnAgent` call in the conversation, shown as the message it carried. */
export const WorkstreamMessageToolCard = memo(function WorkstreamMessageToolCard({ item }: { item: TaskToolItemLike }) {
  const { context, scope } = useMessageContext();
  const card = useMemo(() => parseMessageToolCard(item, context), [item, context]);
  if (!card) return null;
  const state = card.running
    ? <span className="ws-msgcard-state">{card.action === 'SpawnAgent' ? '启动中…' : '发送中…'}</span>
    : card.error ? <span className="ws-msgcard-state is-error">未送达</span> : null;
  return (
    <MessageCardShell
      verb={card.verb}
      party={card.target}
      scope={scope}
      taskId={card.taskId}
      meta={card.meta}
      state={state}
      body={card.body}
      error={card.error}
      label={`${card.verb} ${card.target.label}`}
      defaultOpen={false}
    />
  );
});

/** A message another Workstream participant sent to this conversation. */
export const WorkstreamIncomingMessageCard = memo(function WorkstreamIncomingMessageCard({ message }: { message: IncomingAgentMessage }) {
  const { context, scope } = useMessageContext();
  const party = useMemo(() => resolveMessageParty(message.from, context), [message.from, context]);
  return (
    <MessageCardShell
      verb="收到"
      verbAfter="的消息"
      party={party}
      scope={scope}
      taskId={message.taskId}
      meta={message.taskTitle ? [message.taskTitle] : []}
      body={message.body}
      label={`收到 ${party.label} 的消息`}
    />
  );
});

/** `@handle` of a wake event's sender as a plain inline link that opens the agent or Orchestrator. */
export const WorkstreamSenderLink = memo(function WorkstreamSenderLink({ from }: { from: string }) {
  const { context, scope } = useMessageContext();
  const party = useMemo(() => resolveMessageParty(from, context), [from, context]);
  const open = party.kind === 'orchestrator'
    ? (scope ? () => openWorkstreamOrchestrator(scope) : null)
    : party.agentId ? () => openWorkstreamAgent(party.agentId!, scope) : null;
  if (!open) return <span className="asv-wake-from" title={party.hint || undefined}>{party.label}</span>;
  return <button type="button" className="asv-wake-from" title={party.hint} onClick={open}>{party.label}</button>;
});
