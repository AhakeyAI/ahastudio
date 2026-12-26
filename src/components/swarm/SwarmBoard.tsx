import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { SelectBox } from '../ui';
import { FileText, ListFilter, ListTodo, Search, Send, ServerCog, User, X } from 'lucide-react';
import type { SwarmDetail } from '../../lib/swarm-client';
import { BRAIN_LOCAL_NOTICE, isBrainBoardMessage } from '../../lib/composer-slash-commands';
import { createMemoryFactsSync, keepMemoryCandidate, memoryCandidateStore, swarmMemoryTarget } from '../../lib/memory-candidate-state';
import { getSwarmTransport } from '../../lib/swarm-transport';
import { filterPosts, hostEvent, memoryCandidates, teamMembers, type BoardFilter } from '../../lib/swarm-view-model';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { workstreamClient } from '../../lib/workstream-client';
import {
  applyStarModeMentionChip,
  EMPTY_UNIFIED_BOARD_FILTER,
  filterUnifiedBoard,
  mergeUnifiedBoardEntries,
  resolveComposerChannel,
  resolveStarModeBoardMessage,
  type UnifiedBoardEntry,
  type UnifiedBoardFilter,
} from '../../lib/workstream-panel-model';
import type { MemoryRepoTarget, SwarmPost, WorkstreamAgentView, WorkstreamBoardEvent, WorkstreamTask } from '../../types';
import { SwarmAvatar } from './SwarmAvatar';
import { SwarmPostText } from './SwarmPostText';
import { useBoardVirtualizer } from './useBoardVirtualizer';

/**
 * Jumps to an external focus target once it exists. `jumpTo` changes with every new post, so
 * without the handled marker each arriving post would yank the reader back to the old target.
 */
function useFocusJump(focusSeq: number | null | undefined, jumpTo: (seq: number) => boolean) {
  const handled = useRef<number | null>(null);
  useEffect(() => {
    if (!focusSeq) {
      handled.current = null;
      return;
    }
    if (handled.current === focusSeq) return;
    if (jumpTo(focusSeq)) handled.current = focusSeq;
  }, [focusSeq, jumpTo]);
}

const LONG_POST_CHARS = 520;
const postKey = (post: SwarmPost) => post.seq;
const unifiedEntryKey = (entry: UnifiedBoardEntry) => entry.id;
const EMPTY_FILTER: BoardFilter = { query: '', channel: null, member: null };

const EVENT_KIND_META: Record<WorkstreamBoardEvent['kind'], { label: string; tone: 'ok' | 'warn' | 'bad' | 'info' }> = {
  'task-transition': { label: 'Task update', tone: 'info' },
  'agent-message': { label: 'Agent report', tone: 'info' },
  'agent-outcome': { label: 'Outcome check', tone: 'warn' },
  'swarm-post': { label: 'Swarm', tone: 'info' },
  'ask-user': { label: 'Needs you', tone: 'warn' },
  'doc-published': { label: 'Doc published', tone: 'ok' },
  'automation-run': { label: 'Automation', tone: 'info' },
};

export interface WorkstreamBoardContext {
  workstreamId: string;
  events: readonly WorkstreamBoardEvent[];
  tasks: readonly WorkstreamTask[];
  agents: readonly WorkstreamAgentView[];
  readOnly: boolean;
  onOpenTask?: (taskId: string) => void;
  onOpenDoc?: (path: string) => void;
}

export function formatPostTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatBoardTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

function PostAuthor({ from }: { from: string }) {
  if (from === 'host') return <span className="swarm-avatar is-host" title="宿主"><ServerCog size={15} /></span>;
  if (from === 'user') return <span className="swarm-avatar is-user" title="你"><User size={15} /></span>;
  return <SwarmAvatar name={from} size={28} />;
}

/** Keeps the candidate store in step with the target's MEMORY.md while a board offers candidates. */
function useMemoryFactsSync(target: MemoryRepoTarget | null, active: boolean) {
  useEffect(() => {
    const api = window.vibeMeet?.memory;
    if (!target || !active || !api) return;
    const sync = createMemoryFactsSync(target, (opts) => api.overview(opts));
    void sync.refresh();
    const off = api.onChanged(() => { void sync.refresh(); });
    return () => { sync.cancel(); off(); };
  }, [target, active]);
}

/** One fact a member offered for memory: the person keeps it with one click (a dated line, undone from History). */
function MemoryCandidate({ fact, target, readOnly }: { fact: string; target: MemoryRepoTarget; readOnly: boolean }) {
  const read = () => memoryCandidateStore.get(target, fact);
  const state = useSyncExternalStore(memoryCandidateStore.subscribe, read, read);
  const [error, setError] = useState<string | null>(null);
  const keep = async () => {
    const memory = window.vibeMeet?.memory;
    setError(await keepMemoryCandidate(target, fact, memory ? (opts) => memory.quickAdd(opts) : undefined));
  };
  const label = state === 'saved' ? '已记住' : state === 'stated' ? '已在记忆中' : state === 'saving' ? '保存中…' : error ? '重试' : '记住';
  const title = readOnly && state === 'idle' ? '只读快照，不能写入记忆' : error ?? '写入本项目的 MEMORY.md，可在记忆面板的历史里撤回';
  return (
    <div className="swarm-candidate">
      <span>{fact}</span>
      <button type="button" className="swarm-link" disabled={state !== 'idle' || readOnly} title={title} onClick={() => void keep()}>
        {label}
      </button>
    </div>
  );
}

function MemoryCandidates({ facts, target, readOnly }: { facts: readonly string[]; target: MemoryRepoTarget; readOnly: boolean }) {
  return (
    <div className="swarm-candidates">
      <span className="swarm-post-meta">记忆候选</span>
      {facts.map((fact) => <MemoryCandidate key={fact} fact={fact} target={target} readOnly={readOnly} />)}
    </div>
  );
}

const BoardPost = memo(function BoardPost({
  post, highlighted, onRef, knownSeqs, memoryTarget, readOnly = false,
}: { post: SwarmPost; highlighted: boolean; onRef: (seq: number) => void; knownSeqs: ReadonlySet<number>; memoryTarget?: MemoryRepoTarget | null; readOnly?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const candidates = useMemo(() => (post.isDone && memoryTarget ? memoryCandidates(post.text) : []), [post.isDone, post.text, memoryTarget]);
  const event = hostEvent(post);
  const long = post.text.length > LONG_POST_CHARS || post.text.split('\n').length > 9;
  const targets = post.mentions.length > 0 ? post.mentions.map((m) => `@${m}`).join(' ') : `#${post.channel}`;
  return (
    <article id={`swarm-post-${post.seq}`} className={`swarm-post${highlighted ? ' is-highlighted' : ''}${post.from === 'host' ? ' is-host' : ''}`}>
      <PostAuthor from={post.from} />
      <div className="swarm-post-main">
        <header>
          <b>{post.from === 'user' ? '你' : post.from === 'host' ? '宿主' : `@${post.from}`}</b>
          <span className="swarm-post-to">→ {targets}</span>
          {post.channel !== 'main' && post.mentions.length > 0 && <span className="swarm-chip">#{post.channel}</span>}
          {event && <span className={`swarm-event is-${event.tone}`}>{event.label}</span>}
          {post.isDone && !event && <span className="swarm-event is-ok">[done]</span>}
          <span className="swarm-spacer" />
          <span className="swarm-post-meta swarm-tnum">#{post.seq} · {formatPostTime(post.createdAt)}</span>
        </header>
        <div className={`swarm-post-body${long && !expanded ? ' is-clamped' : ''}`}>
          <SwarmPostText text={post.text} onRef={onRef} knownSeqs={knownSeqs} />
        </div>
        {long && (
          <button type="button" className="swarm-link" onClick={() => setExpanded((v) => !v)}>{expanded ? '收起' : '展开全文'}</button>
        )}
        {candidates.length > 0 && memoryTarget && <MemoryCandidates facts={candidates} target={memoryTarget} readOnly={readOnly} />}
      </div>
    </article>
  );
});

export const UnifiedBoardItem = memo(function UnifiedBoardItem({
  entry,
  highlighted,
  onRef,
  knownSeqs,
  onOpenTask,
  onOpenDoc,
  memoryTarget,
  readOnly = false,
}: {
  entry: UnifiedBoardEntry;
  highlighted: boolean;
  onRef: (seq: number, preferSource?: 'swarm' | 'workstream') => void;
  knownSeqs: ReadonlySet<number>;
  onOpenTask?: (taskId: string) => void;
  onOpenDoc?: (path: string) => void;
  memoryTarget?: MemoryRepoTarget | null;
  readOnly?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const candidates = useMemo(
    () => (entry.rawSwarmPost?.isDone && memoryTarget ? memoryCandidates(entry.rawSwarmPost.text) : []),
    [entry.rawSwarmPost, memoryTarget],
  );
  const swarmHostEvent = entry.rawSwarmPost ? hostEvent(entry.rawSwarmPost) : null;
  const kindBadge = swarmHostEvent ?? (entry.source === 'workstream' ? EVENT_KIND_META[entry.kind] : null);
  const long = entry.text.length > LONG_POST_CHARS || entry.text.split('\n').length > 9;
  const targets = entry.to.length > 0 ? entry.to.map((m) => `@${m}`).join(' ') : `#${entry.channel}`;
  const displaySeq = entry.swarmSeq ?? entry.seq;
  const docRefs = entry.refs.filter((r) => r.type === 'doc');

  return (
    <article
      id={`ws-board-item-${entry.id}`}
      className={`swarm-post${highlighted ? ' is-highlighted' : ''}${entry.from === 'host' ? ' is-host' : ''}`}
    >
      <PostAuthor from={entry.from} />
      <div className="swarm-post-main">
        <header>
          <b>{entry.from === 'user' ? 'You' : entry.from === 'host' ? 'Host' : `@${entry.from}`}</b>
          <span className="swarm-post-to">→ {targets}</span>
          {entry.taskId && (
            <button type="button" className="swarm-chip ws-board-ref-btn" onClick={() => onOpenTask?.(entry.taskId!)}>
              <ListTodo size={10} /> {entry.taskId}
            </button>
          )}
          {kindBadge && <span className={`swarm-event is-${kindBadge.tone}`}>{kindBadge.label}</span>}
          {entry.isDone && !swarmHostEvent && <span className="swarm-event is-ok">[done]</span>}
          <span className="swarm-spacer" />
          <span className="swarm-post-meta swarm-tnum">#{displaySeq} · {formatBoardTime(entry.createdAt)}</span>
        </header>
        <div className={`swarm-post-body${long && !expanded ? ' is-clamped' : ''}`}>
          <SwarmPostText text={entry.text} onRef={(seq) => onRef(seq, entry.source)} knownSeqs={knownSeqs} />
        </div>
        {docRefs.length > 0 && (
          <div className="ws-board-doc-refs">
            {docRefs.map((ref, idx) => (
              <button key={`${ref.value}-${idx}`} type="button" className="swarm-link" onClick={() => onOpenDoc?.(ref.value)}>
                <FileText size={11} /> {ref.value}
              </button>
            ))}
          </div>
        )}
        {long && (
          <button type="button" className="swarm-link" onClick={() => setExpanded((v) => !v)}>{expanded ? 'Show less' : 'Show more'}</button>
        )}
        {candidates.length > 0 && memoryTarget && <MemoryCandidates facts={candidates} target={memoryTarget} readOnly={readOnly} />}
      </div>
    </article>
  );
});

function WorkstreamUnifiedBoard({
  ws,
  detail,
  onNotify,
  focusSeq,
}: {
  ws: WorkstreamBoardContext;
  detail?: SwarmDetail | null;
  onNotify?: (message: string) => void;
  focusSeq?: number | null;
}) {
  const [filter, setFilter] = useState<UnifiedBoardFilter>(EMPTY_UNIFIED_BOARD_FILTER);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [channel, setChannel] = useState('main');
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const swarmOwnerTask = useMemo(
    () => (detail ? ws.tasks.find((t) => t.swarmSessionId === detail.session.id) ?? null : null),
    [ws.tasks, detail],
  );
  const entries = useMemo(
    () =>
      mergeUnifiedBoardEntries({
        events: ws.events,
        swarmPosts: detail?.posts,
        swarmSessionId: detail?.session.id ?? null,
        swarmTaskId: swarmOwnerTask?.id ?? null,
      }),
    [ws.events, detail?.posts, detail?.session.id, swarmOwnerTask?.id],
  );
  const shown = useMemo(() => filterUnifiedBoard(entries, filter), [entries, filter]);
  const knownSeqs = useMemo(() => new Set(entries.map((e) => e.swarmSeq ?? e.seq)), [entries]);
  const swarmId = detail?.session.id ?? null;
  const memoryTarget = useMemo(() => swarmMemoryTarget(swarmId ? { id: swarmId } : null), [swarmId]);
  const memoryReadOnly = ws.readOnly || Boolean(detail?.readOnly);
  const offersCandidates = useMemo(
    () => Boolean(memoryTarget && !memoryReadOnly && detail?.posts.some((p) => p.isDone && memoryCandidates(p.text).length > 0)),
    [memoryTarget, memoryReadOnly, detail?.posts],
  );
  useMemoryFactsSync(memoryTarget, offersCandidates);

  const channels = useMemo(() => {
    const set = new Set<string>(['workstream']);
    if (detail) {
      for (const c of detail.session.channels) if (!c.archived) set.add(c.name);
    }
    for (const e of entries) if (e.channel) set.add(e.channel);
    return [...set];
  }, [detail, entries]);

  const swarmChannels = useMemo(
    () => (detail ? detail.session.channels.filter((c) => !c.archived).map((c) => c.name) : []),
    [detail],
  );
  const activeSwarmId = detail?.session.id ?? null;
  const effectiveChannel = resolveComposerChannel(channel, swarmChannels);

  useEffect(() => {
    setChannel((prev) => resolveComposerChannel(prev, swarmChannels));
  }, [activeSwarmId, swarmChannels]);

  // Clear a stale channel filter if switching nested Swarms removes that channel from the list.
  useEffect(() => {
    setFilter((prev) => (prev.channel && !channels.includes(prev.channel) ? { ...prev, channel: null } : prev));
  }, [channels]);

  const starTargets = useMemo(
    () => ws.agents.filter((a) => (a.role === 'task-agent' || a.role === 'listener' || a.role === 'orchestrator') && a.archived !== 'computer-deleted'),
    [ws.agents],
  );
  const swarmTeam = detail ? teamMembers(detail.members) : [];
  const activeSwarm = Boolean(detail && detail.session.phase !== 'completed');
  const readOnly = ws.readOnly || Boolean(detail?.readOnly);
  const filtered = Boolean(filter.query || filter.channel || filter.member || filter.taskId);
  const board = useBoardVirtualizer({ listRef, items: shown, itemKey: unifiedEntryKey });
  const { scrollToMatch } = board;

  const jumpTo = useCallback((seq: number, preferSource?: 'swarm' | 'workstream') => {
    const matchTarget = (list: readonly UnifiedBoardEntry[]) => {
      if (preferSource === 'swarm') {
        return list.find((e) => e.source === 'swarm' && e.swarmSeq === seq)
          ?? list.find((e) => (e.swarmSeq ?? e.seq) === seq);
      }
      if (preferSource === 'workstream') {
        return list.find((e) => e.source === 'workstream' && e.seq === seq)
          ?? list.find((e) => (e.swarmSeq ?? e.seq) === seq);
      }
      return list.find((e) => e.source === 'swarm' && e.swarmSeq === seq)
        ?? list.find((e) => (e.swarmSeq ?? e.seq) === seq);
    };
    let target = matchTarget(shown);
    if (!target) {
      target = matchTarget(entries);
      if (target) setFilter(EMPTY_UNIFIED_BOARD_FILTER);
    }
    if (!target) return false;
    const targetId = target.id;
    setHighlightId(targetId);
    scrollToMatch((entry) => entry.id === targetId);
    window.setTimeout(() => setHighlightId((current) => (current === targetId ? null : current)), 2_200);
    return true;
  }, [shown, entries, scrollToMatch]);
  useFocusJump(focusSeq, jumpTo);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending || readOnly) return;
    if (isBrainBoardMessage(text)) return onNotify?.(BRAIN_LOCAL_NOTICE);
    setSending(true);
    try {
      if (activeSwarm && detail) {
        const targetChannel = resolveComposerChannel(channel, swarmChannels);
        const res = await getSwarmTransport().post({ swarmId: detail.session.id, text, ...(targetChannel !== 'main' ? { channel: targetChannel } : {}) });
        if (!res.ok) {
          onNotify?.(res.error);
          return;
        }
        setDraft('');
        board.followEnd();
        if (res.skipped?.length) onNotify?.(res.skipped.map(({ target, reason }) => `${target} ${reason}`).join('\n'));
        else if (res.woke.length > 0) onNotify?.(`Woke ${res.woke.map((n) => `@${n}`).join(' ')}`);
        return;
      }
      // Star mode (no active Swarm): send directly to `@handle` with read-only & I4 gate checks.
      const resolved = resolveStarModeBoardMessage(text, ws.agents, { readOnly });
      if (!resolved.ok) {
        onNotify?.(resolved.error);
        return;
      }
      const res = await getWorkstreamTransport().sendToAgent({
        workstreamId: ws.workstreamId,
        agentId: resolved.agent.id,
        text: resolved.text,
      });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      setDraft('');
      board.followEnd();
      onNotify?.(`Message sent to @${resolved.agent.handle}`);
      void workstreamClient.refreshSpace(ws.workstreamId);
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  const memberHandles = useMemo(() => {
    const names = new Set<string>(['orchestrator', 'host', 'user']);
    for (const a of ws.agents) names.add(a.handle);
    for (const m of swarmTeam) names.add(m.name);
    if (detail) names.add('coordinator');
    return [...names];
  }, [ws.agents, swarmTeam, detail]);

  return (
    <div className="swarm-board">
      <div className="swarm-board-tools">
        <label className="swarm-search">
          <Search size={13} />
          <input
            aria-label="Search board"
            value={filter.query}
            placeholder="Search board events, #seq or TASK-N"
            onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
          />
          {filter.query && <button type="button" aria-label="Clear search" onClick={() => setFilter((f) => ({ ...f, query: '' }))}><X size={12} /></button>}
        </label>
        <button
          type="button"
          className={`swarm-icon-btn${filtersOpen || filtered ? ' is-active' : ''}`}
          title="Filter"
          aria-label="Filter"
          aria-pressed={filtersOpen}
          onClick={() => setFiltersOpen((v) => !v)}
        >
          <ListFilter size={14} />
        </button>
      </div>
      {filtersOpen && (
        <div className="swarm-board-filters">
          <SelectBox value={filter.taskId ?? ''} onChange={(e) => setFilter((f) => ({ ...f, taskId: e.target.value || null }))} aria-label="Filter by task">
            <option value="">All tasks</option>
            {ws.tasks.map((t) => <option key={t.id} value={t.id}>{t.id} · {t.title.slice(0, 20)}</option>)}
          </SelectBox>
          <SelectBox value={filter.channel ?? ''} onChange={(e) => setFilter((f) => ({ ...f, channel: e.target.value || null }))} aria-label="Channel">
            <option value="">All channels</option>
            {channels.map((c) => <option key={c} value={c}>#{c}</option>)}
          </SelectBox>
          <SelectBox value={filter.member ?? ''} onChange={(e) => setFilter((f) => ({ ...f, member: e.target.value || null }))} aria-label="Member">
            <option value="">All members</option>
            {memberHandles.map((name) => (
              <option key={name} value={name}>{name === 'host' ? 'Host' : name === 'user' ? 'You' : `@${name}`}</option>
            ))}
          </SelectBox>
          {filtered && <button type="button" className="swarm-link" onClick={() => setFilter(EMPTY_UNIFIED_BOARD_FILTER)}>Clear</button>}
        </div>
      )}
      <div
        className="swarm-board-list"
        ref={listRef}
        onScroll={(e) => board.onScroll(e.currentTarget)}
        data-virtual-count={shown.length}
      >
        {shown.length === 0 && <div className="swarm-empty">{entries.length === 0 ? 'No board events yet. Task updates, published docs, and agent reports collect here.' : 'No matching events.'}</div>}
        {shown.length > 0 && (
          <div className="swarm-board-window" style={board.pad.top || board.pad.bottom ? { paddingTop: board.pad.top, paddingBottom: board.pad.bottom } : undefined}>
            {board.virtualItems.map((item) => {
              const entry = shown[item.index];
              if (!entry) return null;
              return (
                <div key={item.key} className="swarm-board-slot" data-index={item.index} ref={board.virtualizer.measureElement}>
                  <UnifiedBoardItem
                    entry={entry}
                    highlighted={highlightId === entry.id}
                    onRef={jumpTo}
                    knownSeqs={knownSeqs}
                    onOpenTask={ws.onOpenTask}
                    onOpenDoc={ws.onOpenDoc}
                    memoryTarget={memoryTarget}
                    readOnly={memoryReadOnly}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
      <div className="swarm-board-composer">
        <textarea
          value={draft}
          rows={2}
          disabled={readOnly}
          placeholder={
            readOnly
              ? 'This snapshot is read-only, so messages are disabled'
              : activeSwarm
                ? `Post to nested Swarm #${effectiveChannel}; @member wakes them to steer (Enter to send)`
                : 'Type @handle message to send it to that agent (I4-gated, Enter to send)'
          }
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="swarm-board-composer-row">
          {activeSwarm && swarmChannels.length > 0 && (
            <SelectBox value={effectiveChannel} onChange={(e) => setChannel(e.target.value)} aria-label="Post channel">
              {swarmChannels.map((c) => <option key={c} value={c}>#{c}</option>)}
            </SelectBox>
          )}
          <div className="swarm-mention-chips">
            {activeSwarm
              ? [{ name: 'coordinator' }, ...swarmTeam.filter((m) => m.state !== 'killed')].slice(0, 8).map((m) => (
                <button key={m.name} type="button" onClick={() => setDraft((d) => `${d}${d && !d.endsWith(' ') ? ' ' : ''}@${m.name} `)}>@{m.name}</button>
              ))
              : starTargets.slice(0, 8).map((a) => (
                <button key={a.id} type="button" onClick={() => setDraft((d) => applyStarModeMentionChip(d, a.handle))}>@{a.handle}</button>
              ))}
          </div>
          <span className="swarm-spacer" />
          <button type="button" className="swarm-btn is-primary" disabled={!draft.trim() || sending || readOnly} onClick={() => void send()}>
            <Send size={12} /> Send
          </button>
        </div>
      </div>
    </div>
  );
}

export function SwarmBoard({
  detail,
  onNotify,
  focusSeq,
  workstreamContext,
}: {
  detail?: SwarmDetail | null;
  onNotify?: (message: string) => void;
  focusSeq?: number | null;
  workstreamContext?: WorkstreamBoardContext | null;
}) {
  if (workstreamContext) {
    return <WorkstreamUnifiedBoard ws={workstreamContext} detail={detail} onNotify={onNotify} focusSeq={focusSeq} />;
  }
  if (!detail) return <div className="swarm-empty">正在加载看板…</div>;
  return <S2SwarmBoard detail={detail} onNotify={onNotify} focusSeq={focusSeq} />;
}

function S2SwarmBoard({
  detail,
  onNotify,
  focusSeq,
}: {
  detail: SwarmDetail;
  onNotify?: (message: string) => void;
  focusSeq?: number | null;
}) {
  const { session, members, posts } = detail;
  const memoryTarget = useMemo(() => swarmMemoryTarget(session), [session.id]);
  const [filter, setFilter] = useState<BoardFilter>(EMPTY_FILTER);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [highlight, setHighlight] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [channel, setChannel] = useState('main');
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => filterPosts(posts, filter), [posts, filter]);
  const board = useBoardVirtualizer({ listRef, items: shown, itemKey: postKey });
  const { scrollToMatch } = board;
  const knownSeqs = useMemo(() => new Set(posts.map((p) => p.seq)), [posts]);
  const offersCandidates = useMemo(
    () => Boolean(memoryTarget && !detail.readOnly && posts.some((p) => p.isDone && memoryCandidates(p.text).length > 0)),
    [memoryTarget, detail.readOnly, posts],
  );
  useMemoryFactsSync(memoryTarget, offersCandidates);
  const team = teamMembers(members);
  const channels = useMemo(() => session.channels.filter((c) => !c.archived).map((c) => c.name), [session.channels]);
  const effectiveChannel = resolveComposerChannel(channel, channels);
  useEffect(() => {
    setChannel((prev) => resolveComposerChannel(prev, channels));
  }, [session.id, channels]);
  const filtered = filter !== EMPTY_FILTER && (filter.query || filter.channel || filter.member);

  const jumpTo = useCallback((seq: number) => {
    if (!shown.some((p) => p.seq === seq)) setFilter(EMPTY_FILTER);
    setHighlight(seq);
    scrollToMatch((post) => post.seq === seq);
    window.setTimeout(() => setHighlight((current) => (current === seq ? null : current)), 2_200);
    return posts.some((p) => p.seq === seq);
  }, [shown, posts, scrollToMatch]);
  useFocusJump(focusSeq, jumpTo);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    if (isBrainBoardMessage(text)) return onNotify?.(BRAIN_LOCAL_NOTICE);
    setSending(true);
    try {
      const targetChannel = resolveComposerChannel(channel, channels);
      const res = await getSwarmTransport().post({ swarmId: session.id, text, ...(targetChannel !== 'main' ? { channel: targetChannel } : {}) });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      setDraft('');
      board.followEnd();
      if (res.skipped?.length) onNotify?.(res.skipped.map(({ target, reason }) => `${target} ${reason}`).join('\n'));
      else if (res.woke.length > 0) onNotify?.(`已唤醒 ${res.woke.map((n) => `@${n}`).join(' ')}`);
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <div className="swarm-board">
      <div className="swarm-board-tools">
        <label className="swarm-search">
          <Search size={13} />
          <input
            value={filter.query}
            placeholder="搜索看板"
            onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
          />
          {filter.query && <button type="button" aria-label="清除搜索" onClick={() => setFilter((f) => ({ ...f, query: '' }))}><X size={12} /></button>}
        </label>
        <button
          type="button"
          className={`swarm-icon-btn${filtersOpen || filtered ? ' is-active' : ''}`}
          title="筛选"
          aria-label="筛选"
          aria-pressed={filtersOpen}
          onClick={() => setFiltersOpen((v) => !v)}
        >
          <ListFilter size={14} />
        </button>
      </div>
      {filtersOpen && (
        <div className="swarm-board-filters">
          <SelectBox value={filter.channel ?? ''} onChange={(e) => setFilter((f) => ({ ...f, channel: e.target.value || null }))} aria-label="频道">
            <option value="">全部频道</option>
            {channels.map((c) => <option key={c} value={c}>#{c}</option>)}
          </SelectBox>
          <SelectBox value={filter.member ?? ''} onChange={(e) => setFilter((f) => ({ ...f, member: e.target.value || null }))} aria-label="成员">
            <option value="">全部成员</option>
            <option value="coordinator">@coordinator</option>
            <option value="host">宿主</option>
            <option value="user">你</option>
            {team.map((m) => <option key={m.id} value={m.name}>@{m.name}</option>)}
          </SelectBox>
          {filtered && <button type="button" className="swarm-link" onClick={() => setFilter(EMPTY_FILTER)}>清除</button>}
        </div>
      )}
      <div
        className="swarm-board-list"
        ref={listRef}
        onScroll={(e) => board.onScroll(e.currentTarget)}
        data-virtual-count={shown.length}
      >
        {shown.length === 0 && <div className="swarm-empty">{posts.length === 0 ? '看板还没有消息。' : '没有匹配的消息。'}</div>}
        {shown.length > 0 && (
          <div className="swarm-board-window" style={board.pad.top || board.pad.bottom ? { paddingTop: board.pad.top, paddingBottom: board.pad.bottom } : undefined}>
            {board.virtualItems.map((item) => {
              const post = shown[item.index];
              if (!post) return null;
              return (
                <div key={item.key} className="swarm-board-slot" data-index={item.index} ref={board.virtualizer.measureElement}>
                  <BoardPost post={post} highlighted={highlight === post.seq} onRef={jumpTo} knownSeqs={knownSeqs} memoryTarget={memoryTarget} readOnly={Boolean(detail.readOnly)} />
                </div>
              );
            })}
          </div>
        )}
      </div>
      <div className="swarm-board-composer">
        <textarea
          value={draft}
          rows={2}
          disabled={detail.readOnly}
          placeholder={detail.readOnly ? 'Swarm 状态只读' : `向 #${effectiveChannel} 发帖；@成员 可唤醒插话纠偏（Enter 发送）`}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="swarm-board-composer-row">
          <SelectBox value={effectiveChannel} onChange={(e) => setChannel(e.target.value)} aria-label="发帖频道">
            {channels.map((c) => <option key={c} value={c}>#{c}</option>)}
          </SelectBox>
          <div className="swarm-mention-chips">
            {[{ name: 'coordinator' }, ...team.filter((m) => m.state !== 'killed')].slice(0, 8).map((m) => (
              <button key={m.name} type="button" onClick={() => setDraft((d) => `${d}${d && !d.endsWith(' ') ? ' ' : ''}@${m.name} `)}>@{m.name}</button>
            ))}
          </div>
          <span className="swarm-spacer" />
          <button type="button" className="swarm-btn is-primary" disabled={!draft.trim() || sending || detail.readOnly} onClick={() => void send()}>
            <Send size={12} /> 发送
          </button>
        </div>
      </div>
    </div>
  );
}
