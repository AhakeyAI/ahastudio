// Turn view, assistant message row, user bubble, and settlement cards for AgentSessionView.
// Paced streaming reveal, live reasoning disclosure, and
// restrained assistant controls adapted from Orca (https://github.com/stablyai/orca, MIT).
// FreshSessionDivider adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.).
// See THIRD_PARTY_NOTICES.md.

import { memo, useCallback, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  BellRing,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleSlash,
  ClipboardCheck,
  Eraser,
  FileText,
  Hourglass,
  Image as ImageIcon,
  Info,
  Megaphone,
  MessageSquare,
  MessageSquareText,
  Minimize2,
  Newspaper,
  PencilLine,
  Reply,
  Sparkles,
} from 'lucide-react';
import { useSharedNow } from '../../hooks/useSharedNow';
import { countDiffStats, parseUnifiedDiff } from '../../lib/git-panel-model';
import { describeTurnActivity, describeTurnStatus, planTurnFold, selectTurnAnswerItemIds } from '../../lib/session-turn-model';
import { extractFileEdits, groupTimelineItems } from '../../lib/session-work-log-model';
import {
  formatRelativeTime,
  splitDiffByFile,
  splitDispatchPrompt,
  splitSystemWake,
} from '../../lib/worker-timeline-model';
import type {
  WorkerTimelineFileChange,
  WorkerTimelineItem,
  WorkerTimelineTurn,
} from '../../types';
import { CopyButton, DiffBlock } from './SessionCode';
import { SessionMarkdown } from './SessionMarkdown';
import { SessionPacedMarkdown } from './SessionPacedMarkdown';
import { SessionTurnActivityLine } from './SessionTurnChrome';
import { FileChangeRows, SessionNoticeRow, WorkGroup, WorkItemRow, WorkLogRow } from './SessionWorkLog';
import {
  isWorkstreamCardToolItem,
  isWorkstreamMessageToolItem,
  isWorkstreamTaskToolItem,
  describeSystemWake,
  parseIncomingAgentMessages,
  type IncomingAgentMessage,
} from '../../lib/workstream-ui-model';
import { WorkstreamIncomingMessageCard, WorkstreamMessageToolCard, WorkstreamSenderLink } from '../workstream/WorkstreamMessageToolCard';
import { WorkstreamTaskToolCard } from '../workstream/WorkstreamTaskToolCard';
import { useAgentSession } from './session-context';
import { useSessionDisclosure } from './session-disclosure-store';
import { MemoryUpdatedRow } from './MemoryUpdatedRow';
import { parseWidgetSend, withoutWidgetIds } from '../../lib/widget-bridge';
import { WidgetCard } from '../widgets/WidgetCard';
import { WidgetSentValue } from '../widgets/WidgetValue';
import { EarlierItemsNote, FullTextLoader, ItemFullTexts } from './timeline-history';

const LONG_PROMPT_CHARS = 1200;
const LONG_PROMPT_LINES = 16;

function exceedsLineLimit(text: string, limit: number): boolean {
  let lines = 1;
  let pos = -1;
  while ((pos = text.indexOf('\n', pos + 1)) !== -1) {
    lines += 1;
    if (lines > limit) return true;
  }
  return false;
}

type Item<K extends WorkerTimelineItem['kind']> = Extract<WorkerTimelineItem, { kind: K }>;

function formatFullTime(timestamp: number | null): string | undefined {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  return new Date(timestamp).toLocaleString();
}

/** Hover actions under a user message; shown by CSS so rows hold no hover state. */
function MessageActions({ text, onEdit }: { text: string; onEdit?: () => void }) {
  if (!text.trim()) return null;
  return (
    <span className="asv-msg-actions">
      <CopyButton text={text} label="复制" className="asv-act" />
      {onEdit && (
        <button
          type="button"
          className="asv-act"
          aria-label="编辑后重发"
          title="编辑后重发（填回输入框，不会自动发送）"
          onClick={onEdit}
        >
          <PencilLine size={13} />
        </button>
      )}
    </span>
  );
}

const UserBubble = memo(function UserBubble({
  text,
  caption,
  attachments,
  editable = false,
}: {
  text: string;
  caption?: string;
  attachments?: WorkerTimelineTurn['attachments'];
  editable?: boolean;
}) {
  const { editMessage } = useAgentSession();
  const parts = useMemo(() => splitDispatchPrompt(text), [text]);
  const long = useMemo(
    () => parts.body.length > LONG_PROMPT_CHARS || exceedsLineLimit(parts.body, LONG_PROMPT_LINES),
    [parts.body],
  );
  const sent = useMemo(() => parseWidgetSend(parts.body), [parts.body]);
  const [expanded, setExpanded] = useState(false);
  const [showSystem, setShowSystem] = useState(false);
  const origin = parts.system ? (parts.followUp ? '追加派发' : '编排派发') : null;
  const metaLabel = [origin, caption].filter(Boolean).join(' · ');
  const hasVisibleMeta = Boolean(long || parts.system || metaLabel);
  const hasBody = parts.body.trim().length > 0;
  const hasAttachments = Boolean(attachments && attachments.length > 0);
  if (!hasBody && !hasAttachments && !hasVisibleMeta) return null;
  return (
    <div className="asv-user" data-asv-row>
      {hasBody && (
        <div className={`asv-bubble${long && !expanded ? ' is-clamped' : ''}`}>
          {sent ? <WidgetSentValue sent={sent} /> : <SessionMarkdown text={withoutWidgetIds(parts.body)} variant="bubble" />}
        </div>
      )}
      {hasAttachments && (
        <div className="asv-user-attachments">
          {attachments!.map((item, index) => (
            <span key={`${item.kind}:${item.name}:${index}`} className={`asv-attach-pill is-${item.kind}`}>
              {item.kind === 'skill' ? <Sparkles size={11} aria-hidden="true" />
                : item.kind === 'image' ? <ImageIcon size={11} aria-hidden="true" /> : <FileText size={11} aria-hidden="true" />}
              {item.kind === 'skill' ? `$${item.name}` : item.name}
            </span>
          ))}
        </div>
      )}
      {(hasBody || hasVisibleMeta) && (
        <div className={`asv-user-meta${!hasVisibleMeta ? ' is-hover-only' : ''}`}>
          <MessageActions
            text={parts.body}
            {...(editable && editMessage && !parts.system ? { onEdit: () => editMessage(parts.body) } : {})}
          />
          {long && (
            <button type="button" className="asv-text-btn" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
              {expanded ? '收起' : '展开全部'}
            </button>
          )}
          {parts.system && (
            <button type="button" className="asv-text-btn" aria-expanded={showSystem} onClick={() => setShowSystem((value) => !value)}>
              <ChevronRight size={11} className="asv-text-btn-chevron" aria-hidden="true" />
              编排指令
            </button>
          )}
          {metaLabel || null}
        </div>
      )}
      {showSystem && parts.system && <pre className="asv-system">{parts.system}</pre>}
    </div>
  );
});

function SettlementBlock({ item, turnKey }: { item: Item<'settlement'>; turnKey?: string }) {
  const [showDiff, setShowDiff] = useState(false);
  const files = useMemo<WorkerTimelineFileChange[]>(
    () =>
      showDiff && item.diff
        ? splitDiffByFile(item.diff).map((file) => ({
            path: file.path,
            change: 'update',
            movePath: null,
            diff: file.diff,
            truncated: false,
            ...countDiffStats(parseUnifiedDiff(file.diff)),
          }))
        : [],
    [showDiff, item.diff],
  );
  if (item.settlement === 'report_done') {
    const ok = item.outcome === 'completed' && item.verdict !== 'reject';
    return (
      <div className={`asv-settle ${ok ? 'is-ok' : 'is-bad'}`} data-asv-row>
        <div className="asv-settle-head">
          {ok ? <CircleCheck size={15} /> : <CircleAlert size={15} />}
          <span className="asv-settle-title">{item.verdict === 'reject' ? '审查已结束，有问题待处理' : item.verdict === 'pass' ? '审查已通过' : '已提交结果'}</span>
          {item.outcome && !item.verdict && <span className="asv-tag">{item.outcome}</span>}
        </div>
        {item.summary && <SessionMarkdown text={item.summary} linkifyFilePaths />}
        {item.findings.length > 0 && (
          <ul className="asv-findings">
            {item.findings.map((finding, i) => <li key={i}>{finding}</li>)}
          </ul>
        )}
        <ItemFullTexts turnKey={turnKey} item={item} />
      </div>
    );
  }
  return (
    <div className="asv-settle is-pending" data-asv-row>
      <div className="asv-settle-head">
        <Hourglass size={15} />
        <span className="asv-settle-title">本轮已结束，结果待确认</span>
      </div>
      <div className="asv-settle-note">Worker 尚未提交结论。请核对本轮输出与改动，可回到主对话继续处理。</div>
      {item.diff !== null && (
        <>
          <button type="button" className="asv-text-btn" aria-expanded={showDiff} onClick={() => setShowDiff((value) => !value)}>
            <ChevronRight size={11} className="asv-text-btn-chevron" aria-hidden="true" />
            {item.diffSource === 'git' ? '工作区差异（git diff）' : '工作区差异'}
          </button>
          {showDiff && (
            !item.diff.trim() ? <div className="asv-settle-note">工作区没有差异</div>
              : files.length === 1 && !files[0]!.path ? <DiffBlock diff={item.diff} />
                : <FileChangeRows files={files} />
          )}
        </>
      )}
      <ItemFullTexts turnKey={turnKey} item={item} />
    </div>
  );
}

/** Restrained assistant message row: paced streaming reveal, action bar hidden while streaming/running. */
const AssistantMessageRow = memo(function AssistantMessageRow({
  item,
  turnKey,
  rowKey,
  turnRunning,
  showActions,
  isLatestResponse,
}: {
  item: Extract<WorkerTimelineItem, { kind: 'message' }>;
  turnKey: string;
  rowKey: string;
  turnRunning: boolean;
  showActions: boolean;
  isLatestResponse: boolean;
}) {
  const { scrollElementToTop } = useAgentSession();
  const rowRef = useRef<HTMLDivElement>(null);
  const streaming = item.status === 'running';
  const canShowControls = !streaming && !turnRunning && showActions && item.text.trim().length > 0;
  const scrollToTop = useCallback(() => {
    const el = rowRef.current;
    if (!el) return;
    if (scrollElementToTop) {
      scrollElementToTop(el);
    } else {
      el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }, [scrollElementToTop]);

  return (
    <div
      ref={rowRef}
      className={`asv-assistant${canShowControls ? ' has-foot' : ''}`}
      data-asv-row
      data-asv-assistant-id={canShowControls ? rowKey : undefined}
    >
      <SessionPacedMarkdown
        rowKey={rowKey}
        text={item.text}
        streaming={streaming}
        linkifyFilePaths
      />
      {!streaming && item.fullText?.text ? (
        <FullTextLoader turnKey={turnKey} itemId={item.id} field="text" total={item.fullText.text} label="回复" />
      ) : null}
      {canShowControls && (
        <div className={`asv-assistant-foot${isLatestResponse ? ' is-latest' : ''}`}>
          <span className={`asv-msg-actions${isLatestResponse ? ' is-visible' : ''}`}>
            <CopyButton text={item.text} label="复制" className="asv-act" />
            <button
              type="button"
              className="asv-act"
              aria-label="滚动到此回复顶部"
              title="滚动到此回复顶部"
              onClick={scrollToTop}
            >
              <ArrowUp size={13} />
            </button>
          </span>
        </div>
      )}
    </div>
  );
});

const TimelineItem = memo(function TimelineItem({
  item,
  turnKey,
  turnRunning,
  isAnswer,
  latestResponseKey,
}: {
  item: WorkerTimelineItem;
  turnKey: string;
  turnRunning: boolean;
  isAnswer: boolean;
  latestResponseKey: string | null;
}) {
  if (item.kind === 'settlement') return <SettlementBlock item={item} turnKey={turnKey} />;
  if (isWorkstreamTaskToolItem(item)) return <WorkstreamTaskToolCard item={item} />;
  if (isWorkstreamMessageToolItem(item)) return <WorkstreamMessageToolCard item={item} />;
  if (item.kind !== 'message') {
    return <WorkItemRow item={item} turnKey={turnKey} turnRunning={turnRunning} />;
  }
  if (item.role === 'user') {
    return (
      <>
        <UserBubble text={item.text} caption="追加指令" />
        {item.status !== 'running' && item.fullText?.text ? (
          <FullTextLoader turnKey={turnKey} itemId={item.id} field="text" total={item.fullText.text} label="消息" />
        ) : null}
      </>
    );
  }
  const rowKey = `${turnKey}:${item.id}`;
  return (
    <AssistantMessageRow
      item={item}
      turnKey={turnKey}
      rowKey={rowKey}
      turnRunning={turnRunning}
      showActions={isAnswer}
      isLatestResponse={latestResponseKey === rowKey}
    />
  );
});

const WAKE_ICONS: Record<string, typeof Info> = {
  'agent-message': MessageSquare,
  notice: Info,
  'task-in-review': ClipboardCheck,
  'ask-user-answer': Reply,
  'ask-user-dismissed': CircleSlash,
  'doc-comment': MessageSquareText,
  'swarm-post': Megaphone,
  'automation-digest': Newspaper,
};

/**
 * A turn AhaStudio started (Worker news, stall reminder), apart from what the person typed: a summary
 * line over one borderless row per wake event, open by default; long event text opens in place.
 */
function SystemWakeRow({ text, generation, turnKey }: { text: string; generation: number; turnKey: string }) {
  const view = useMemo(() => describeSystemWake(splitSystemWake(text).body), [text]);
  const { open, setOpen } = useSessionDisclosure(`wake:${turnKey}`, true);
  return (
    <div className="asv-group asv-wake" data-asv-row data-open={open || undefined}>
      <button
        type="button"
        className="asv-group-head asv-wake-head"
        aria-expanded={open}
        title={`第 ${generation} 轮 · AhaStudio 自动发送，不算你的回复`}
        onClick={() => setOpen(!open)}
      >
        <BellRing size={12} className="asv-wake-icon" aria-hidden="true" />
        <span className="asv-group-prefix">系统唤醒</span>
        {view.summary && <span className="asv-group-rest"> · {view.summary}</span>}
      </button>
      {open && (
        <div className="asv-group-body">
          {view.rows.map((row, index) => {
            const Icon = WAKE_ICONS[row.kind] ?? Info;
            return (
              <WorkLogRow
                key={index}
                className="asv-wake-event"
                icon={<Icon size={14} strokeWidth={1.75} aria-hidden="true" />}
                label={
                  <>
                    <span className="asv-wake-kind">{row.label}</span>
                    {row.message && <WorkstreamSenderLink from={row.message.from} />}
                    {row.message?.taskId && <span className="asv-wake-task">{row.message.taskId}</span>}
                    <span className="asv-wake-text">{row.head}</span>
                  </>
                }
                disclosureKey={`wake:${turnKey}:${index}`}
                hasDetail={Boolean(row.detail)}
                renderDetail={() => <SessionMarkdown text={row.detail} linkifyFilePaths />}
              />
            );
          })}
          {view.notes.map((note, index) => <div key={`note-${index}`} className="asv-wake-note">{note}</div>)}
          {view.body && <SessionMarkdown text={view.body} variant="bubble" />}
        </div>
      )}
    </div>
  );
}

/** A Workstream sub-agent turn started by `SendMessage`: the message cards replace the user bubble. */
function IncomingMessagesRow({ messages }: { messages: IncomingAgentMessage[] }) {
  return (
    <>
      {messages.map((message, index) => (
        <WorkstreamIncomingMessageCard key={index} message={message} />
      ))}
    </>
  );
}

/** Marks where `/clear` started a fresh provider thread while keeping earlier turns visible (adapted from T3 Code `FreshSessionRow`, MIT). */
const FreshSessionDivider = memo(function FreshSessionDivider() {
  return (
    <div className="asv-fresh-divider" role="separator" aria-label="新上下文">
      <span className="asv-fresh-divider-line" aria-hidden="true" />
      <span className="asv-fresh-divider-label">
        <Eraser size={11} aria-hidden="true" />
        <span>新上下文</span>
      </span>
      <span className="asv-fresh-divider-line" aria-hidden="true" />
    </div>
  );
});

/**
 * Muted bottom-right `34m ago` stamp under a settled turn; the full date sits in the tooltip.
 * A quiet stamp (the next turn followed soon after) takes no space and shows only on hover.
 */
function TurnTimestamp({ completedAt, quiet }: { completedAt: number; quiet: boolean }) {
  const now = useSharedNow(30_000, !useAgentSession().hidden);
  const label = formatRelativeTime(completedAt, now || Date.now());
  if (!label) return null;
  return (
    <div className={`asv-turn-time${quiet ? ' is-quiet' : ''}`}>
      <time dateTime={new Date(completedAt).toISOString()} title={formatFullTime(completedAt)}>{label}</time>
    </div>
  );
}

/** Older turns fold their steps, but file edits and Workstream task / message cards stay in view. */
const keepVisibleInFold = (item: WorkerTimelineItem) =>
  isWorkstreamCardToolItem(item) || (item.kind === 'tool_call' && extractFileEdits(item).length > 0);

/** `已工作 3m 12s · 14 个步骤` over a folded older turn; toggles its hidden steps. */
function TurnFoldLine({ turn, count, open, onToggle }: { turn: WorkerTimelineTurn; count: number; open: boolean; onToggle: () => void }) {
  const status = describeTurnStatus(turn, 0);
  return (
    <div className="asv-group asv-turn-fold" data-asv-row data-open={open || undefined}>
      <button type="button" className="asv-group-head" aria-expanded={open} aria-label={`${status.label}，展开或收起本轮过程`} onClick={onToggle}>
        <span className={`asv-group-prefix is-${status.tone}`}>{status.label}</span>
        <span className="asv-group-rest"> · {count === 1 ? '1 step' : `${count} steps`}</span>
        <ChevronRight size={12} className="asv-turn-fold-chevron" aria-hidden="true" />
      </button>
    </div>
  );
}

export const TurnView = memo(function TurnView({
  turn,
  minHeight,
  stopping = false,
  latestResponseKey = null,
  quietTime = false,
  latest = true,
}: {
  turn: WorkerTimelineTurn;
  minHeight?: number;
  stopping?: boolean;
  latestResponseKey?: string | null;
  /** The next turn started soon after this one, so its time stamp only shows on hover. */
  quietTime?: boolean;
  /** The newest turn never folds; the turn list passes false for older settled turns, which fold their steps. */
  latest?: boolean;
}) {
  const { remote } = useAgentSession();
  const running = turn.status === 'running';
  const answerItemIds = useMemo(() => selectTurnAnswerItemIds(turn.items), [turn.items]);
  const activity = useMemo(() => describeTurnActivity(turn, { stopping: running && stopping }), [turn, running, stopping]);
  const liveReasoningId = activity?.reasoning?.item.id ?? null;
  // A memory receipt sits quietly under the reply, never inside the work log.
  const memoryNotes = useMemo(() => turn.items.flatMap((item) => (item.kind === 'notice' && item.memory ? [{ id: item.id, memory: item.memory }] : [])), [turn.items]);
  // Widgets stay in view in a folded turn too: they are what the turn made, not a step of it.
  const widgetNotes = useMemo(() => turn.items.flatMap((item) => (item.kind === 'notice' && item.widget ? [{ key: item.id, ...item.widget }] : [])), [turn.items]);
  const fold = useMemo(
    () => (running || latest ? null : planTurnFold(turn, { hasChangesCard: false, keepItem: keepVisibleInFold })),
    [turn, running, latest],
  );
  const { open: foldOpen, setOpen: setFoldOpen } = useSessionDisclosure(`turn:${turn.key}`, false);
  const folded = Boolean(fold?.foldable) && !foldOpen;
  const visibleItems = useMemo(
    () => turn.items.filter((item) => item.id !== liveReasoningId && !(item.kind === 'notice' && (item.memory || item.widget))
      && !(folded && fold!.foldedItemIds.has(item.id))),
    [turn.items, liveReasoningId, folded, fold],
  );
  const blocks = useMemo(() => groupTimelineItems(visibleItems, isWorkstreamCardToolItem), [visibleItems]);
  const incoming = useMemo(
    () => (turn.origin === 'system' || turn.commandKind === 'compact' ? null : parseIncomingAgentMessages(turn.prompt)),
    [turn.origin, turn.commandKind, turn.prompt],
  );
  const isCompactTurn = turn.commandKind === 'compact';
  const completedAt = !running && typeof turn.completedAt === 'number' && turn.completedAt > 0 ? turn.completedAt : null;

  return (
    <section className={`asv-turn is-${turn.status}`} aria-label={`第 ${turn.generation} 轮`} style={minHeight ? { minHeight } : undefined}>
      {turn.freshContext && <FreshSessionDivider />}
      {/* The notice below already says what changed. */}
      {turn.stopReason === 'model-changed' ? null : turn.origin === 'system' ? (
        <SystemWakeRow text={turn.prompt} generation={turn.generation} turnKey={turn.key} />
      ) : isCompactTurn ? (
        <div className="asv-turn-cmd" data-asv-row>
          <Minimize2 size={12} aria-hidden="true" />
          <span>压缩上下文</span>
          <span className="asv-turn-cmd-meta">第 {turn.generation} 轮 · /compact</span>
        </div>
      ) : incoming && !turn.attachments?.length ? (
        <IncomingMessagesRow messages={incoming} />
      ) : (
        <UserBubble text={turn.prompt} attachments={turn.attachments} editable={turn.commandKind !== 'goal'} />
      )}
      {turn.fullText?.prompt ? (
        <FullTextLoader turnKey={turn.key} itemId="" field="prompt" total={turn.fullText.prompt} label="消息" />
      ) : null}
      <div className="asv-turn-body" data-asv-disclosure-scope="">
        {fold?.foldable && (
          <TurnFoldLine turn={turn} count={fold.foldedItems.length} open={foldOpen} onToggle={() => setFoldOpen(!foldOpen)} />
        )}
        {turn.itemsBefore ? <EarlierItemsNote turnKey={turn.key} before={turn.itemsBefore} />
          : turn.itemsTrimmed && <div className="asv-turn-note">部分较早的过程记录已截断</div>}
        {blocks.map((block) =>
          block.type === 'group' ? (
            <WorkGroup key={block.id} block={block} turnKey={turn.key} turnRunning={running} />
          ) : (
            <TimelineItem
              key={block.item.id}
              item={block.item}
              turnKey={turn.key}
              turnRunning={running}
              isAnswer={answerItemIds.has(block.item.id)}
              latestResponseKey={latestResponseKey}
            />
          ),
        )}
        {!running && turn.error && (
          <SessionNoticeRow level={turn.status === 'failed' ? 'error' : 'warning'} text={turn.error} />
        )}
        {!remote && widgetNotes.map(({ key, ...note }) => <WidgetCard key={key} note={note} />)}
        {memoryNotes.map((note) => <MemoryUpdatedRow key={note.id} note={note.memory} />)}
        {activity && <SessionTurnActivityLine turnKey={turn.key} activity={activity} />}
        {completedAt !== null && <TurnTimestamp completedAt={completedAt} quiet={quietTime} />}
      </div>
    </section>
  );
});
