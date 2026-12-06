import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { EyeOff, FileText, ListFilter, ListTodo, Search, Send, ServerCog, User, X } from 'lucide-react';
import type { SwarmDetail } from '../../lib/swarm-client';
import { getSwarmTransport } from '../../lib/swarm-transport';
import { filterPosts, hostEvent, teamMembers, type BoardFilter } from '../../lib/swarm-view-model';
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
import type { SwarmPost, WorkstreamAgentView, WorkstreamBoardEvent, WorkstreamTask } from '../../types';
import { SwarmAvatar } from './SwarmAvatar';
import { SwarmPostText } from './SwarmPostText';

const LONG_POST_CHARS = 520;
const EMPTY_FILTER: BoardFilter = { query: '', channel: null, member: null, blind: 'all' };

const EVENT_KIND_META: Record<WorkstreamBoardEvent['kind'], { label: string; tone: 'ok' | 'warn' | 'bad' | 'info' }> = {
  'task-transition': { label: '任务流转', tone: 'info' },
  'agent-message': { label: 'Agent 汇报', tone: 'info' },
  'agent-outcome': { label: '结果核验', tone: 'warn' },
  'swarm-post': { label: 'Swarm', tone: 'info' },
  'ask-user': { label: '待你拍板', tone: 'warn' },
  'doc-published': { label: '文档发布', tone: 'ok' },
  verification: { label: '宿主验证', tone: 'info' },
  'blind-review': { label: '出口盲审', tone: 'info' },
  landing: { label: '合入闸门', tone: 'ok' },
  'automation-run': { label: '自动化', tone: 'info' },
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

function PostAuthor({ from }: { from: string }) {
  if (from === 'host') return <span className="swarm-avatar is-host" title="宿主"><ServerCog size={15} /></span>;
  if (from === 'user') return <span className="swarm-avatar is-user" title="你"><User size={15} /></span>;
  return <SwarmAvatar name={from} size={28} />;
}

function BoardPost({
  post, blindName, highlighted, onRef, knownSeqs,
}: { post: SwarmPost; blindName: string | null; highlighted: boolean; onRef: (seq: number) => void; knownSeqs: ReadonlySet<number> }) {
  const [expanded, setExpanded] = useState(false);
  const event = hostEvent(post);
  const long = post.text.length > LONG_POST_CHARS || post.text.split('\n').length > 9;
  const targets = post.mentions.length > 0 ? post.mentions.map((m) => `@${m}`).join(' ') : `#${post.channel}`;
  return (
    <article id={`swarm-post-${post.seq}`} className={`swarm-post${highlighted ? ' is-highlighted' : ''}${post.from === 'host' ? ' is-host' : ''}${post.blindScopeMemberId ? ' is-blind' : ''}`}>
      <PostAuthor from={post.from} />
      <div className="swarm-post-main">
        <header>
          <b>{post.from === 'user' ? '你' : post.from === 'host' ? '宿主' : `@${post.from}`}</b>
          <span className="swarm-post-to">→ {targets}</span>
          {post.channel !== 'main' && post.mentions.length > 0 && <span className="swarm-chip">#{post.channel}</span>}
          {event && <span className={`swarm-event is-${event.tone}`}>{event.label}</span>}
          {post.isDone && !event && <span className="swarm-event is-ok">[done]</span>}
          {post.blindScopeMemberId && (
            <span className="swarm-chip is-blind" title="出口盲审隔离帖：只有你和协调者可见，队内成员看不到">
              <EyeOff size={10} /> 盲审隔离{blindName ? ` · ${blindName}` : ''}
            </span>
          )}
          <span className="swarm-spacer" />
          <span className="swarm-post-meta swarm-tnum">#{post.seq} · {formatPostTime(post.createdAt)}</span>
        </header>
        <div className={`swarm-post-body${long && !expanded ? ' is-clamped' : ''}`}>
          <SwarmPostText text={post.text} onRef={onRef} knownSeqs={knownSeqs} />
        </div>
        {long && (
          <button type="button" className="swarm-link" onClick={() => setExpanded((v) => !v)}>{expanded ? '收起' : '展开全文'}</button>
        )}
      </div>
    </article>
  );
}

function UnifiedBoardItem({
  entry,
  blindName,
  highlighted,
  onRef,
  knownSeqs,
  onOpenTask,
  onOpenDoc,
}: {
  entry: UnifiedBoardEntry;
  blindName: string | null;
  highlighted: boolean;
  onRef: (seq: number, preferSource?: 'swarm' | 'workstream') => void;
  knownSeqs: ReadonlySet<number>;
  onOpenTask?: (taskId: string) => void;
  onOpenDoc?: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const swarmHostEvent = entry.rawSwarmPost ? hostEvent(entry.rawSwarmPost) : null;
  const kindBadge = swarmHostEvent ?? (entry.source === 'workstream' ? EVENT_KIND_META[entry.kind] : null);
  const long = entry.text.length > LONG_POST_CHARS || entry.text.split('\n').length > 9;
  const targets = entry.to.length > 0 ? entry.to.map((m) => `@${m}`).join(' ') : `#${entry.channel}`;
  const displaySeq = entry.swarmSeq ?? entry.seq;
  const docRefs = entry.refs.filter((r) => r.type === 'doc');

  return (
    <article
      id={`ws-board-item-${entry.id}`}
      className={`swarm-post${highlighted ? ' is-highlighted' : ''}${entry.from === 'host' ? ' is-host' : ''}${entry.blindScopeMemberId ? ' is-blind' : ''}`}
    >
      <PostAuthor from={entry.from} />
      <div className="swarm-post-main">
        <header>
          <b>{entry.from === 'user' ? '你' : entry.from === 'host' ? '宿主' : `@${entry.from}`}</b>
          <span className="swarm-post-to">→ {targets}</span>
          {entry.taskId && (
            <button type="button" className="swarm-chip ws-board-ref-btn" onClick={() => onOpenTask?.(entry.taskId!)}>
              <ListTodo size={10} /> {entry.taskId}
            </button>
          )}
          {kindBadge && <span className={`swarm-event is-${kindBadge.tone}`}>{kindBadge.label}</span>}
          {entry.isDone && !swarmHostEvent && <span className="swarm-event is-ok">[done]</span>}
          {entry.blindScopeMemberId && (
            <span className="swarm-chip is-blind" title="出口盲审隔离帖：只有你和协调者可见，队内成员看不到">
              <EyeOff size={10} /> 盲审隔离{blindName ? ` · ${blindName}` : ''}
            </span>
          )}
          <span className="swarm-spacer" />
          <span className="swarm-post-meta swarm-tnum">#{displaySeq} · {formatPostTime(entry.createdAt)}</span>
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
          <button type="button" className="swarm-link" onClick={() => setExpanded((v) => !v)}>{expanded ? '收起' : '展开全文'}</button>
        )}
      </div>
    </article>
  );
}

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
  const atEnd = useRef(true);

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
  const blindNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of detail?.members ?? []) if (m.roleKind === 'blind-reviewer') map.set(m.id, m.cliId);
    for (const a of ws.agents) if (a.role === 'blind-reviewer') map.set(a.id, a.cliId);
    return map;
  }, [detail?.members, ws.agents]);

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
  const filtered = Boolean(filter.query || filter.channel || filter.member || filter.taskId || filter.blind !== 'all');

  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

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
    if (!target) return;
    const targetId = target.id;
    setHighlightId(targetId);
    requestAnimationFrame(() => {
      document.getElementById(`ws-board-item-${targetId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    window.setTimeout(() => setHighlightId((current) => (current === targetId ? null : current)), 2_200);
  }, [shown, entries]);

  useEffect(() => {
    if (focusSeq) jumpTo(focusSeq);
  }, [focusSeq, jumpTo]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending || readOnly) return;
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
        atEnd.current = true;
        if (res.woke.length > 0) onNotify?.(`已唤醒 ${res.woke.map((n) => `@${n}`).join(' ')}`);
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
      atEnd.current = true;
      onNotify?.(`已向 @${resolved.agent.handle} 发送消息`);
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
            aria-label="搜索统一看板"
            value={filter.query}
            placeholder="搜索看板事件 / #seq / TASK-N"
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
          <select value={filter.taskId ?? ''} onChange={(e) => setFilter((f) => ({ ...f, taskId: e.target.value || null }))} aria-label="按任务筛选">
            <option value="">全部任务</option>
            {ws.tasks.map((t) => <option key={t.id} value={t.id}>{t.id} · {t.title.slice(0, 20)}</option>)}
          </select>
          <select value={filter.channel ?? ''} onChange={(e) => setFilter((f) => ({ ...f, channel: e.target.value || null }))} aria-label="频道">
            <option value="">全部频道</option>
            {channels.map((c) => <option key={c} value={c}>#{c}</option>)}
          </select>
          <select value={filter.member ?? ''} onChange={(e) => setFilter((f) => ({ ...f, member: e.target.value || null }))} aria-label="成员">
            <option value="">全部成员</option>
            {memberHandles.map((name) => (
              <option key={name} value={name}>{name === 'host' ? '宿主' : name === 'user' ? '你' : `@${name}`}</option>
            ))}
          </select>
          <select value={filter.blind} onChange={(e) => setFilter((f) => ({ ...f, blind: e.target.value as UnifiedBoardFilter['blind'] }))} aria-label="盲审隔离帖">
            <option value="all">含盲审隔离帖</option>
            <option value="only">仅盲审隔离帖</option>
            <option value="exclude">隐藏盲审隔离帖</option>
          </select>
          {filtered && <button type="button" className="swarm-link" onClick={() => setFilter(EMPTY_UNIFIED_BOARD_FILTER)}>清除</button>}
        </div>
      )}
      <div
        className="swarm-board-list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {shown.length === 0 && <div className="swarm-empty">{entries.length === 0 ? '看板还没有事件。任务流转、文档发布与 Agent 汇报都会汇聚在这里。' : '没有匹配的事件。'}</div>}
        {shown.map((entry) => (
          <UnifiedBoardItem
            key={entry.id}
            entry={entry}
            blindName={entry.blindScopeMemberId ? blindNames.get(entry.blindScopeMemberId) ?? null : null}
            highlighted={highlightId === entry.id}
            onRef={jumpTo}
            knownSeqs={knownSeqs}
            onOpenTask={ws.onOpenTask}
            onOpenDoc={ws.onOpenDoc}
          />
        ))}
      </div>
      <div className="swarm-board-composer">
        <textarea
          value={draft}
          rows={2}
          disabled={readOnly}
          placeholder={
            readOnly
              ? '当前快照只读，不能发送消息'
              : activeSwarm
                ? `向嵌套 Swarm #${effectiveChannel} 发帖；@成员 可唤醒插话纠偏（Enter 发送）`
                : '星型模式：输入 @handle 消息内容 快速发给指定 Agent（受 I4 门禁保护，Enter 发送）'
          }
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="swarm-board-composer-row">
          {activeSwarm && swarmChannels.length > 0 && (
            <select value={effectiveChannel} onChange={(e) => setChannel(e.target.value)} aria-label="发帖频道">
              {swarmChannels.map((c) => <option key={c} value={c}>#{c}</option>)}
            </select>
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
            <Send size={12} /> 发送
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
  const [filter, setFilter] = useState<BoardFilter>(EMPTY_FILTER);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [highlight, setHighlight] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [channel, setChannel] = useState('main');
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const shown = useMemo(() => filterPosts(posts, filter), [posts, filter]);
  const knownSeqs = useMemo(() => new Set(posts.map((p) => p.seq)), [posts]);
  const blindNames = useMemo(() => new Map(members.filter((m) => m.roleKind === 'blind-reviewer').map((m) => [m.id, m.cliId])), [members]);
  const team = teamMembers(members);
  const channels = useMemo(() => session.channels.filter((c) => !c.archived).map((c) => c.name), [session.channels]);
  const effectiveChannel = resolveComposerChannel(channel, channels);
  useEffect(() => {
    setChannel((prev) => resolveComposerChannel(prev, channels));
  }, [session.id, channels]);
  const filtered = filter !== EMPTY_FILTER && (filter.query || filter.channel || filter.member || filter.blind !== 'all');

  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

  const jumpTo = useCallback((seq: number) => {
    if (!shown.some((p) => p.seq === seq)) setFilter(EMPTY_FILTER);
    setHighlight(seq);
    requestAnimationFrame(() => {
      document.getElementById(`swarm-post-${seq}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    window.setTimeout(() => setHighlight((current) => (current === seq ? null : current)), 2_200);
  }, [shown]);

  useEffect(() => {
    if (focusSeq) jumpTo(focusSeq);
  }, [focusSeq, jumpTo]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      const targetChannel = resolveComposerChannel(channel, channels);
      const res = await getSwarmTransport().post({ swarmId: session.id, text, ...(targetChannel !== 'main' ? { channel: targetChannel } : {}) });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      setDraft('');
      atEnd.current = true;
      if (res.woke.length > 0) onNotify?.(`已唤醒 ${res.woke.map((n) => `@${n}`).join(' ')}`);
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
          <select value={filter.channel ?? ''} onChange={(e) => setFilter((f) => ({ ...f, channel: e.target.value || null }))} aria-label="频道">
            <option value="">全部频道</option>
            {channels.map((c) => <option key={c} value={c}>#{c}</option>)}
          </select>
          <select value={filter.member ?? ''} onChange={(e) => setFilter((f) => ({ ...f, member: e.target.value || null }))} aria-label="成员">
            <option value="">全部成员</option>
            <option value="coordinator">@coordinator</option>
            <option value="host">宿主</option>
            <option value="user">你</option>
            {team.map((m) => <option key={m.id} value={m.name}>@{m.name}</option>)}
          </select>
          <select value={filter.blind} onChange={(e) => setFilter((f) => ({ ...f, blind: e.target.value as BoardFilter['blind'] }))} aria-label="盲审隔离帖">
            <option value="all">含盲审隔离帖</option>
            <option value="only">仅盲审隔离帖</option>
            <option value="exclude">隐藏盲审隔离帖</option>
          </select>
          {filtered && <button type="button" className="swarm-link" onClick={() => setFilter(EMPTY_FILTER)}>清除</button>}
        </div>
      )}
      <div
        className="swarm-board-list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {shown.length === 0 && <div className="swarm-empty">{posts.length === 0 ? '看板还没有消息。' : '没有匹配的消息。'}</div>}
        {shown.map((post) => (
          <BoardPost
            key={post.seq}
            post={post}
            blindName={post.blindScopeMemberId ? blindNames.get(post.blindScopeMemberId) ?? null : null}
            highlighted={highlight === post.seq}
            onRef={jumpTo}
            knownSeqs={knownSeqs}
          />
        ))}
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
          <select value={effectiveChannel} onChange={(e) => setChannel(e.target.value)} aria-label="发帖频道">
            {channels.map((c) => <option key={c} value={c}>#{c}</option>)}
          </select>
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
