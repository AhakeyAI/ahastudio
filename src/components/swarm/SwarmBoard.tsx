import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { EyeOff, ListFilter, Search, Send, ServerCog, User, X } from 'lucide-react';
import type { SwarmDetail } from '../../lib/swarm-client';
import { getSwarmTransport } from '../../lib/swarm-transport';
import { filterPosts, hostEvent, teamMembers, type BoardFilter } from '../../lib/swarm-view-model';
import type { SwarmPost } from '../../types';
import { SwarmAvatar } from './SwarmAvatar';
import { SwarmPostText } from './SwarmPostText';

const LONG_POST_CHARS = 520;
const EMPTY_FILTER: BoardFilter = { query: '', channel: null, member: null, blind: 'all' };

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

export function SwarmBoard({ detail, onNotify, focusSeq }: { detail: SwarmDetail; onNotify?: (message: string) => void; focusSeq?: number | null }) {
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
  const channels = session.channels.filter((c) => !c.archived).map((c) => c.name);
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
  }, [focusSeq]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      const res = await getSwarmTransport().post({ swarmId: session.id, text, ...(channel !== 'main' ? { channel } : {}) });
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
          placeholder={detail.readOnly ? 'Swarm 状态只读' : `向 #${channel} 发帖；@成员 可唤醒插话纠偏（Enter 发送）`}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="swarm-board-composer-row">
          <select value={channel} onChange={(e) => setChannel(e.target.value)} aria-label="发帖频道">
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
