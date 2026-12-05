import { useEffect, useMemo, useState } from 'react';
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

const STEP_MS = 900;
const W = 520;
const H = 420;
const HEX = 34;

function nodeColor(name: string): { fill: string; ink: string } {
  if (name === COORDINATOR) return { fill: '#f2b632', ink: '#3b2a10' };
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

export function SwarmGraph({ detail, onOpenMember }: { detail: SwarmDetail; onOpenMember: (memberId: string) => void }) {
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
        <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="回放倍速">
          {[1, 2, 4, 8].map((s) => <option key={s} value={s}>{s}×</option>)}
        </select>
      </div>

      {layout === 'mentions' ? (
        <MentionsView
          names={[COORDINATOR, ...team.map((m) => m.name), ...(posts.some((p) => p.from === 'user') ? ['user'] : [])]}
          retired={new Set(team.filter((m) => m.state === 'killed').map((m) => m.name))}
          posts={posts}
          cursor={cursor}
          expandAll={expandAll}
          hideInactive={hideInactive}
          current={current?.from ?? null}
          onOpen={(name) => { const m = byName.get(name); if (m) onOpenMember(m.id); }}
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
          onOpen={(name) => { const m = byName.get(name); if (m) onOpenMember(m.id); }}
        />
      )}
    </div>
  );
}

function MentionsView({
  names, retired, posts, cursor, expandAll, hideInactive, current, onOpen,
}: {
  names: string[]; retired: ReadonlySet<string>; posts: SwarmDetail['posts']; cursor: number; expandAll: boolean;
  hideInactive: boolean; current: string | null; onOpen: (name: string) => void;
}) {
  const nameSet = new Set(names);
  const { edges, allPosts, silent, posted } = mentionEdges(posts, cursor, nameSet, expandAll);
  const shown = hideInactive ? names.filter((n) => posted.has(n) || n === COORDINATOR) : names;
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
  groups, done, spoke, retired, current, onOpen,
}: {
  groups: Array<{ title: string; names: string[] }>; done: ReadonlySet<string>; spoke: ReadonlySet<string>;
  retired: ReadonlySet<string>; current: string | null; onOpen: (name: string) => void;
}) {
  const cells = hiveLayout(groups, HEX, 0, 0);
  const labels = cells.labels ?? [];
  const xs = [...cells.map((c) => c.x), ...labels.map((l) => l.x + (l.anchor === 'start' ? 90 : l.anchor === 'end' ? -90 : 0))];
  const ys = [...cells.map((c) => c.y), ...labels.map((l) => l.y)];
  const pad = HEX + 16;
  const minX = Math.min(...xs) - pad;
  const minY = Math.min(...ys) - pad;
  const width = Math.max(...xs) - minX + pad;
  const height = Math.max(...ys) - minY + pad;
  const status = (name: string) => current === name ? 'current' : done.has(name) ? 'done' : spoke.has(name) ? 'spoke' : 'waiting';
  return (
    <>
      <svg className="swarm-graph-svg" viewBox={`${minX} ${minY} ${width} ${height}`} role="img" aria-label="蜂巢协作图">
        {cells.slice(1).map((cell) => (
          <line key={`l-${cell.name}`} x1={0} y1={0} x2={cell.x} y2={cell.y} className={`swarm-hive-link is-${status(cell.name)}`} />
        ))}
        {cells.map((cell) => {
          const color = nodeColor(cell.name);
          const s = cell.name === COORDINATOR ? 'coordinator' : status(cell.name);
          return (
            <g key={cell.name} className={`swarm-hive-cell is-${s}${retired.has(cell.name) ? ' is-retired' : ''}`} onClick={() => onOpen(cell.name)}>
              <polygon points={hexPoints(cell.x, cell.y, HEX - 2)} />
              <circle cx={cell.x} cy={cell.y - 7} r={8} fill={color.fill} stroke={color.ink} strokeWidth={1.4} />
              <text x={cell.x} y={cell.y + 14}>{cell.name === COORDINATOR ? '协调者' : cell.name.length > 9 ? `${cell.name.slice(0, 8)}…` : cell.name}</text>
            </g>
          );
        })}
        {labels.map((label) => (
          <text key={label.title} x={label.x} y={label.y} textAnchor={label.anchor} className="swarm-hive-thread">{label.title.length > 16 ? `${label.title.slice(0, 15)}…` : label.title}</text>
        ))}
      </svg>
      <div className="swarm-graph-legend">
        <span><i className="swarm-legend-hex is-done" /> 已完成</span>
        <span><i className="swarm-legend-hex is-current" /> 刚发消息</span>
        <span><i className="swarm-legend-hex is-spoke" /> 进行中</span>
        <span><i className="swarm-legend-hex" /> 等待中</span>
      </div>
    </>
  );
}
