import { RemoteLocation } from '../RemoteTaskList';
import { useEffect, useMemo, useState } from 'react';
import { SelectBox } from '../ui';
import { ChevronLeft, ChevronRight, Pause, Play, SkipBack } from 'lucide-react';
import type { SwarmDetail } from '../../lib/swarm-client';
import {
  COORDINATOR,
  deriveTasks,
  deriveThreads,
  formatDuration,
  hexPoints,
  hiveLayout,
  memberHue,
  mentionEdges,
  ringLayout,
  teamMembers,
  type GraphPoint,
} from '../../lib/swarm-view-model';
import {
  buildWorkstreamGraphProjection,
  type UnifiedBoardEntry,
} from '../../lib/workstream-panel-model';
import type { SwarmPost, WorkstreamAgentView, WorkstreamTask } from '../../types';

const STEP_MS = 900;
const W = 520;
const H = 420;
const HEX = 34;

export interface WorkstreamGraphContext {
  tasks: readonly WorkstreamTask[];
  agents: readonly WorkstreamAgentView[];
  entries: readonly UnifiedBoardEntry[];
  onOpenWorkstreamAgent: (agent: WorkstreamAgentView) => void;
}

function nodeColor(name: string): { fill: string; ink: string } {
  if (name === COORDINATOR || name === 'orchestrator') return { fill: '#f2b632', ink: '#3b2a10' };
  if (name === 'user') return { fill: '#94a3b8', ink: '#1f2937' };
  const hue = memberHue(name);
  return { fill: `hsl(${hue} 70% 62%)`, ink: `hsl(${hue} 45% 22%)` };
}

/** A curved edge so A→B and B→A never overlap; returns the path and its label point. */
function curve(a: GraphPoint, b: GraphPoint, bend: number): { d: string; mid: GraphPoint } {
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const cx = mx - (dy / len) * bend;
  const cy = my + (dx / len) * bend;
  // Stop short of the node so the arrowhead stays visible.
  const tx = b.x - (dx / len) * 30;
  const ty = b.y - (dy / len) * 16;
  return { d: `M${a.x.toFixed(1)},${a.y.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${tx.toFixed(1)},${ty.toFixed(1)}`, mid: { x: (mx + cx) / 2, y: (my + cy) / 2 } };
}

export function SwarmGraph({
  detail,
  onOpenMember,
  workstreamContext,
}: {
  detail?: SwarmDetail | null;
  onOpenMember?: (memberId: string) => void;
  workstreamContext?: WorkstreamGraphContext | null;
}) {
  if (workstreamContext) {
    return <WorkstreamSwarmGraph ws={workstreamContext} detail={detail} onOpenMember={onOpenMember} />;
  }
  if (!detail) return <div className="swarm-empty">正在加载图谱…</div>;
  return <S2SwarmGraph detail={detail} onOpenMember={onOpenMember} />;
}

function WorkstreamSwarmGraph({
  ws,
  detail,
  onOpenMember,
}: {
  ws: WorkstreamGraphContext;
  detail?: SwarmDetail | null;
  onOpenMember?: (memberId: string) => void;
}) {
  const [layout, setLayout] = useState<'hive' | 'mentions'>('hive');
  const [taskFilter, setTaskFilter] = useState<string>('');
  const [hideArchived, setHideArchived] = useState(false);
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  const [live, setLive] = useState(true);
  const [cursorValue, setCursorValue] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);

  const projection = useMemo(
    () =>
      buildWorkstreamGraphProjection({
        tasks: ws.tasks,
        agents: ws.agents,
        entries: ws.entries,
        taskFilter: taskFilter || null,
        hideArchived,
      }),
    [ws.tasks, ws.agents, ws.entries, taskFilter, hideArchived],
  );

  const total = projection.events.length;
  const cursor = live ? total : Math.min(cursorValue, total);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setCursorValue((value) => {
        if (value >= total) {
          setPlaying(false);
          return total;
        }
        return value + 1;
      });
    }, STEP_MS / speed);
    return () => window.clearInterval(timer);
  }, [playing, speed, total]);

  const seek = (value: number) => {
    setLive(false);
    setCursorValue(Math.max(0, Math.min(total, value)));
  };

  const visibleEvents = projection.events.slice(0, cursor);
  const current = cursor > 0 ? projection.events[cursor - 1] : undefined;
  const span =
    visibleEvents.length > 1
      ? Date.parse(visibleEvents.at(-1)!.createdAt) - Date.parse(visibleEvents[0]!.createdAt)
      : 0;

  const agentByHandle = useMemo(() => {
    const map = new Map<string, WorkstreamAgentView>();
    for (const agent of ws.agents) {
      if (!map.has(agent.handle) || !agent.archived) map.set(agent.handle, agent);
    }
    return map;
  }, [ws.agents]);

  const openByHandle = (handle: string) => {
    const agent = agentByHandle.get(handle);
    if (!agent) return;
    if (agent.role === 'swarm-member' && agent.swarmMemberId && detail && detail.session.id === agent.swarmSessionId) {
      onOpenMember?.(agent.swarmMemberId);
      return;
    }
    ws.onOpenWorkstreamAgent(agent);
  };

  const spoke = useMemo(() => new Set(visibleEvents.map((e) => e.from)), [visibleEvents]);
  const activeNames = useMemo(() => new Set([...spoke, ...projection.working]), [spoke, projection.working]);
  const pseudoPosts = useMemo<SwarmPost[]>(
    () =>
      projection.events.map((e) => ({
        swarmId: detail?.session.id ?? '',
        seq: e.seq,
        channel: 'main',
        from: e.from,
        mentions: e.to,
        channelMentions: [],
        text: '',
        refs: [],
        isDone: e.isDone,
        createdAt: e.createdAt,
      })),
    [projection.events, detail?.session.id],
  );
  const subHiveThreads = useMemo(
    () => new Set(projection.groups.filter((g) => g.isSubHive).map((g) => g.title)),
    [projection.groups],
  );

  const hiveGroups = useMemo(
    () =>
      projection.groups.map((g) => ({
        title: g.title,
        names: g.names.filter((name) => !hideInactive || activeNames.has(name) || visibleEvents.some((e) => e.to.includes(name))),
      })),
    [projection.groups, hideInactive, activeNames, visibleEvents],
  );

  return (
    <div className="swarm-graph">
      <div className="swarm-replay">
        <button type="button" className="swarm-icon-btn" title="Back to start" aria-label="Back to start" onClick={() => { setPlaying(false); seek(0); }}><SkipBack size={14} /></button>
        <button type="button" className="swarm-icon-btn" title="Previous event" aria-label="Previous event" disabled={cursor <= 0} onClick={() => { setPlaying(false); seek(cursor - 1); }}><ChevronLeft size={14} /></button>
        <button
          type="button"
          className="swarm-icon-btn is-play"
          title={playing ? 'Pause' : 'Play'}
          aria-label={playing ? 'Pause' : 'Play'}
          disabled={total === 0}
          onClick={() => {
            if (playing) {
              setPlaying(false);
              return;
            }
            if (live || cursor >= total) seek(0);
            else setLive(false);
            setPlaying(true);
          }}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
        <button type="button" className="swarm-icon-btn" title="Next event" aria-label="Next event" disabled={cursor >= total} onClick={() => { setPlaying(false); seek(cursor + 1); }}><ChevronRight size={14} /></button>
        <input
          type="range"
          className="swarm-replay-slider"
          min={0}
          max={total}
          value={cursor}
          aria-label="Replay position"
          onChange={(e) => { setPlaying(false); seek(Number(e.target.value)); }}
        />
        <button
          type="button"
          className={`swarm-live-btn${live ? ' is-live' : ''}`}
          title="Follow live progress"
          onClick={() => { setPlaying(false); setLive(true); setCursorValue(total); }}
        >
          <i /> Live
        </button>
      </div>
      <div className="swarm-graph-tools">
        <span className="swarm-graph-stat">
          <b className="swarm-tnum">{cursor}</b> events
          {span > 0 ? ` · ${formatDuration(span)}` : ''}
          {current ? ` · now #${current.seq} @${current.from}` : ''}
        </span>
        <span className="swarm-spacer" />
        <div className="swarm-segmented" role="tablist" aria-label="Graph layout">
          <button type="button" role="tab" aria-selected={layout === 'hive'} className={layout === 'hive' ? 'is-active' : ''} onClick={() => setLayout('hive')}>Star / Hive</button>
          <button type="button" role="tab" aria-selected={layout === 'mentions'} className={layout === 'mentions' ? 'is-active' : ''} onClick={() => setLayout('mentions')}>@ Mentions</button>
        </div>
      </div>
      <div className="swarm-graph-tools">
        {ws.tasks.length > 0 && (
          <SelectBox
            value={taskFilter}
            aria-label="Filter graph by task"
            onChange={(e) => {
              setTaskFilter(e.target.value);
              setPlaying(false);
              setLive(true);
            }}
          >
            <option value="">All tasks</option>
            {ws.tasks.map((t) => (
              <option key={t.id} value={t.id}>{t.id} · {t.title.slice(0, 18)}</option>
            ))}
          </SelectBox>
        )}
        <label className="swarm-toggle">
          <input type="checkbox" checked={hideArchived} onChange={(e) => setHideArchived(e.target.checked)} />
          <span />Hide archived
        </label>
        <label className="swarm-toggle">
          <input type="checkbox" checked={hideInactive} onChange={(e) => setHideInactive(e.target.checked)} />
          <span />Hide inactive
        </label>
        {layout === 'mentions' && (
          <label className="swarm-toggle">
            <input type="checkbox" checked={expandAll} onChange={(e) => setExpandAll(e.target.checked)} />
            <span />Expand @all
          </label>
        )}
        <span className="swarm-spacer" />
        <SelectBox value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="Replay speed">
          {[1, 2, 4, 8].map((s) => <option key={s} value={s}>{s}×</option>)}
        </SelectBox>
      </div>

      {layout === 'mentions' ? (
        <MentionsView
          names={projection.allNames}
          centerName={projection.centerName}
          retired={projection.archived}
          posts={pseudoPosts}
          cursor={cursor}
          expandAll={expandAll}
          hideInactive={hideInactive}
          current={current?.from ?? null}
          remoteId={name => agentByHandle.get(name)?.remoteTaskId}
          onOpen={openByHandle}
        />
      ) : (
        <HiveView
          groups={hiveGroups}
          centerLabel="Orchestrator"
          subHiveThreads={subHiveThreads}
          done={projection.done}
          spoke={activeNames}
          retired={projection.archived}
          current={current?.from ?? null}
          remoteId={name => agentByHandle.get(name)?.remoteTaskId}
          onOpen={openByHandle}
        />
      )}
    </div>
  );
}

function S2SwarmGraph({ detail, onOpenMember }: { detail: SwarmDetail; onOpenMember?: (memberId: string) => void }) {
  const { session, members, posts } = detail;
  const total = posts.length;
  const [layout, setLayout] = useState<'hive' | 'mentions'>('hive');
  const [live, setLive] = useState(true);
  const [cursorValue, setCursorValue] = useState(total);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  const cursor = live ? total : Math.min(cursorValue, total);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setCursorValue((value) => {
        if (value >= total) {
          setPlaying(false);
          return total;
        }
        return value + 1;
      });
    }, STEP_MS / speed);
    return () => window.clearInterval(timer);
  }, [playing, speed, total]);

  const seek = (value: number) => {
    setLive(false);
    setCursorValue(Math.max(0, Math.min(total, value)));
  };

  const team = teamMembers(members);
  const byName = new Map(team.map((m) => [m.name, m]));
  const visiblePosts = posts.slice(0, cursor);
  const current = cursor > 0 ? posts[cursor - 1] : undefined;
  const span = visiblePosts.length > 1 ? Date.parse(visiblePosts.at(-1)!.createdAt) - Date.parse(visiblePosts[0]!.createdAt) : 0;
  const tasks = useMemo(() => deriveTasks(members, visiblePosts), [members, visiblePosts]);

  return (
    <div className="swarm-graph">
      <div className="swarm-replay">
        <button type="button" className="swarm-icon-btn" title="回到起点" aria-label="回到起点" onClick={() => { setPlaying(false); seek(0); }}><SkipBack size={14} /></button>
        <button type="button" className="swarm-icon-btn" title="上一步" aria-label="上一步" disabled={cursor <= 0} onClick={() => { setPlaying(false); seek(cursor - 1); }}><ChevronLeft size={14} /></button>
        <button
          type="button"
          className="swarm-icon-btn is-play"
          title={playing ? '暂停' : '播放'}
          aria-label={playing ? '暂停' : '播放'}
          disabled={total === 0}
          onClick={() => {
            if (playing) {
              setPlaying(false);
              return;
            }
            if (live || cursor >= total) seek(0);
            else setLive(false);
            setPlaying(true);
          }}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
        <button type="button" className="swarm-icon-btn" title="下一步" aria-label="下一步" disabled={cursor >= total} onClick={() => { setPlaying(false); seek(cursor + 1); }}><ChevronRight size={14} /></button>
        <input
          type="range"
          className="swarm-replay-slider"
          min={0}
          max={total}
          value={cursor}
          aria-label="回放进度"
          onChange={(e) => { setPlaying(false); seek(Number(e.target.value)); }}
        />
        <button
          type="button"
          className={`swarm-live-btn${live ? ' is-live' : ''}`}
          title="实时跟随最新进展"
          onClick={() => { setPlaying(false); setLive(true); setCursorValue(total); }}
        >
          <i /> Live
        </button>
      </div>
      <div className="swarm-graph-tools">
        <span className="swarm-graph-stat"><b className="swarm-tnum">{cursor}</b> 条帖子{span > 0 ? ` · 历时 ${formatDuration(span)}` : ''}{current ? ` · 当前 #${current.seq} @${current.from}` : ''}</span>
        <span className="swarm-spacer" />
        <div className="swarm-segmented" role="tablist" aria-label="图谱布局">
          <button type="button" role="tab" aria-selected={layout === 'hive'} className={layout === 'hive' ? 'is-active' : ''} onClick={() => setLayout('hive')}>蜂巢 Hive</button>
          <button type="button" role="tab" aria-selected={layout === 'mentions'} className={layout === 'mentions' ? 'is-active' : ''} onClick={() => setLayout('mentions')}>互 @ 关系</button>
        </div>
      </div>
      <div className="swarm-graph-tools">
        <label className="swarm-toggle"><input type="checkbox" checked={hideInactive} onChange={(e) => setHideInactive(e.target.checked)} /><span />隐藏不活跃</label>
        {layout === 'mentions' && <label className="swarm-toggle"><input type="checkbox" checked={expandAll} onChange={(e) => setExpandAll(e.target.checked)} /><span />展开 @all</label>}
        <span className="swarm-spacer" />
        <SelectBox value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="回放倍速">
          {[1, 2, 4, 8].map((s) => <option key={s} value={s}>{s}×</option>)}
        </SelectBox>
      </div>

      {layout === 'mentions' ? (
        <MentionsView
          names={[COORDINATOR, ...team.map((m) => m.name), ...(posts.some((p) => p.from === 'user') ? ['user'] : [])]}
          centerName={COORDINATOR}
          retired={new Set(team.filter((m) => m.state === 'killed').map((m) => m.name))}
          posts={posts}
          cursor={cursor}
          expandAll={expandAll}
          hideInactive={hideInactive}
          current={current?.from ?? null}
          remoteId={name => byName.get(name)?.remoteTaskId}
          onOpen={(name) => { const m = byName.get(name); if (m) onOpenMember?.(m.id); }}
        />
      ) : (
        <HiveView
          groups={deriveThreads(session, tasks).map((g) => ({
            title: g.title,
            names: g.rows.map((r) => r.member.name).filter((name) => !hideInactive || visiblePosts.some((p) => p.from === name || p.mentions.includes(name))),
          }))}
          done={new Set(tasks.filter((t) => t.done).map((t) => t.member.name))}
          spoke={new Set(visiblePosts.map((p) => p.from))}
          retired={new Set(team.filter((m) => m.state === 'killed').map((m) => m.name))}
          current={current?.from ?? null}
          remoteId={name => byName.get(name)?.remoteTaskId}
          onOpen={(name) => { const m = byName.get(name); if (m) onOpenMember?.(m.id); }}
        />
      )}
    </div>
  );
}

function MentionsView({
  names, centerName, retired, posts, cursor, expandAll, hideInactive, current, onOpen, remoteId,
}: {
  remoteId: (name: string) => string | undefined;
  names: string[]; centerName: string; retired: ReadonlySet<string>; posts: SwarmDetail['posts']; cursor: number; expandAll: boolean;
  hideInactive: boolean; current: string | null; onOpen: (name: string) => void;
}) {
  const nameSet = new Set(names);
  const { edges, allPosts, silent, posted } = mentionEdges(posts, cursor, nameSet, expandAll);
  const shown = hideInactive ? names.filter((n) => posted.has(n) || n === centerName) : names;
  const points = ringLayout(shown, W, H);
  const pairs = new Set(edges.map((e) => `${e.from}->${e.to}`));
  return (
    <>
      <svg className="swarm-graph-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="成员互 @ 关系图">
        <defs>
          <marker id="swarm-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" className="swarm-arrow-head" />
          </marker>
        </defs>
        {edges.map((edge) => {
          const a = points.get(edge.from);
          const b = points.get(edge.to);
          if (!a || !b) return null;
          const bend = pairs.has(`${edge.to}->${edge.from}`) ? 22 : 10;
          const { d, mid } = curve(a, b, edge.viaAll ? bend + 14 : bend);
          return (
            <g key={`${edge.from}-${edge.to}-${edge.viaAll}`} className={`swarm-edge${edge.viaAll ? ' is-all' : ''}${current === edge.from ? ' is-current' : ''}`}>
              <path d={d} strokeWidth={1 + Math.min(edge.count, 8) * 0.55} markerEnd="url(#swarm-arrow)" />
              {edge.count > 1 && <text x={mid.x} y={mid.y} className="swarm-edge-label">{edge.count}</text>}
            </g>
          );
        })}
        {shown.map((name) => {
          const p = points.get(name)!;
          const color = nodeColor(name);
          const label = name.length > 12 ? `${name.slice(0, 11)}…` : name;
          const width = 30 + label.length * 7;
          return (
            <g
              key={name}
              className={`swarm-node${retired.has(name) ? ' is-retired' : ''}${current === name ? ' is-current' : ''}${silent.has(name) ? ' is-silent' : ''}`}
              transform={`translate(${p.x - width / 2}, ${p.y - 13})`}
              onClick={() => onOpen(name)}
            >
              <RemoteLocation id={remoteId(name)} svg />
              <rect width={width} height={26} rx={13} />
              <circle cx={14} cy={13} r={7} fill={color.fill} stroke={color.ink} strokeWidth={1.4} />
              <text x={26} y={17}>{label}</text>
            </g>
          );
        })}
      </svg>
      <div className="swarm-graph-legend">
        <span><i className="swarm-legend-line" /> @mention，粗细 = 次数</span>
        <span><i className="swarm-legend-line is-dashed" /> 经 @all</span>
        <span><i className="swarm-legend-pill is-dashed" /> 发帖但未 @ 任何人</span>
        {allPosts > 0 && <span><b className="swarm-chip">@all {allPosts}</b> 条 @all 帖，开启「展开 @all」绘制</span>}
      </div>
    </>
  );
}

function HiveView({
  groups, centerLabel = '协调者', subHiveThreads, done, spoke, retired, current, onOpen, remoteId,
}: {
  remoteId: (name: string) => string | undefined;
  groups: Array<{ title: string; names: string[] }>;
  centerLabel?: string;
  subHiveThreads?: ReadonlySet<string>;
  done: ReadonlySet<string>;
  spoke: ReadonlySet<string>;
  retired: ReadonlySet<string>;
  current: string | null;
  onOpen: (name: string) => void;
}) {
  const cells = hiveLayout(groups, HEX, 0, 0);
  const labels = cells.labels ?? [];
  const xs = [
    ...cells.map((c) => c.x),
    ...labels.flatMap((l) =>
      l.anchor === 'start'
        ? [l.x, l.x + 150]
        : l.anchor === 'end'
          ? [l.x - 150, l.x]
          : [l.x - 95, l.x + 95],
    ),
  ];
  const ys = [...cells.map((c) => c.y), ...labels.map((l) => l.y)];
  const pad = HEX + 16;
  const minX = Math.min(...xs) - pad;
  const minY = Math.min(...ys) - pad;
  const width = Math.max(...xs) - minX + pad;
  const height = Math.max(...ys) - minY + pad;
  const status = (name: string) => current === name ? 'current' : done.has(name) ? 'done' : spoke.has(name) ? 'spoke' : 'waiting';

  // Draw subtle intra-cluster links for nested Swarm sub-hives so mesh sub-teams read distinctly from star nodes.
  const subHiveLinks: Array<{ key: string; x1: number; y1: number; x2: number; y2: number }> = [];
  if (subHiveThreads && subHiveThreads.size > 0) {
    const byThread = new Map<string, typeof cells>();
    for (const cell of cells.slice(1)) {
      if (!subHiveThreads.has(cell.thread)) continue;
      const list = byThread.get(cell.thread) ?? [];
      list.push(cell);
      byThread.set(cell.thread, list);
    }
    for (const [thread, members] of byThread.entries()) {
      for (let i = 0; i < members.length; i += 1) {
        for (let j = i + 1; j < members.length; j += 1) {
          subHiveLinks.push({
            key: `sub-${thread}-${i}-${j}`,
            x1: members[i]!.x,
            y1: members[i]!.y,
            x2: members[j]!.x,
            y2: members[j]!.y,
          });
        }
      }
    }
  }

  return (
    <>
      <svg className="swarm-graph-svg" viewBox={`${minX} ${minY} ${width} ${height}`} role="img" aria-label="蜂巢协作图">
        {cells.slice(1).map((cell) => (
          <line key={`l-${cell.name}`} x1={0} y1={0} x2={cell.x} y2={cell.y} className={`swarm-hive-link is-${status(cell.name)}`} />
        ))}
        {subHiveLinks.map((link) => (
          <line key={link.key} x1={link.x1} y1={link.y1} x2={link.x2} y2={link.y2} className="swarm-hive-sublink" />
        ))}
        {cells.map((cell) => {
          const isCenter = cell.name === COORDINATOR;
          const color = nodeColor(cell.name);
          const s = isCenter ? 'coordinator' : status(cell.name);
          const isSubHive = !isCenter && Boolean(subHiveThreads?.has(cell.thread));
          return (
            <g
              key={cell.name}
              className={`swarm-hive-cell is-${s}${isSubHive ? ' is-subhive' : ''}${retired.has(cell.name) ? ' is-retired' : ''}`}
              onClick={() => onOpen(isCenter ? 'orchestrator' : cell.name)}
            >
              <RemoteLocation id={remoteId(cell.name)} svg />
              <polygon points={hexPoints(cell.x, cell.y, HEX - 2)} />
              <circle cx={cell.x} cy={cell.y - 7} r={8} fill={color.fill} stroke={color.ink} strokeWidth={1.4} />
              <text x={cell.x} y={cell.y + 14}>{isCenter ? centerLabel : cell.name.length > 9 ? `${cell.name.slice(0, 8)}…` : cell.name}</text>
            </g>
          );
        })}
        {labels.map((label) => (
          <text
            key={label.title}
            x={label.x}
            y={label.y}
            textAnchor={label.anchor}
            className={`swarm-hive-thread${subHiveThreads?.has(label.title) ? ' is-subhive' : ''}`}
          >
            {label.title.length > 20 ? `${label.title.slice(0, 19)}…` : label.title}
          </text>
        ))}
      </svg>
      <div className="swarm-graph-legend">
        <span><i className="swarm-legend-hex is-done" /> Done</span>
        <span><i className="swarm-legend-hex is-current" /> Just posted</span>
        <span><i className="swarm-legend-hex is-spoke" /> Active</span>
        <span><i className="swarm-legend-hex" /> Waiting</span>
        {subHiveThreads && subHiveThreads.size > 0 && <span><i className="swarm-legend-line is-subhive" /> Nested Swarm sub-hive</span>}
      </div>
    </>
  );
}
