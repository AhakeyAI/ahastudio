import { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronUp, CircleDashed, Loader2 } from 'lucide-react';
import type { SwarmDetail } from '../../lib/swarm-client';
import {
  ACTIVITY_LABELS,
  COORDINATOR,
  deriveTasks,
  deriveThreads,
  latestPostBy,
  memberActivity,
  postHeadline,
  teamMembers,
  type SwarmTaskRow,
} from '../../lib/swarm-view-model';
import { SwarmAllAvatar, SwarmAvatar } from './SwarmAvatar';

function MemberBadge({ name, onOpen }: { name: string; onOpen?: () => void }) {
  return (
    <button type="button" className="swarm-badge" onClick={onOpen} title={`打开 @${name} 的会话`}>
      <SwarmAvatar name={name} size={18} />
      <span>{name}</span>
    </button>
  );
}

function TaskStatus({ row }: { row: SwarmTaskRow }) {
  if (row.done) return <span className="swarm-task-check is-done"><Check size={11} strokeWidth={3} /></span>;
  if (row.member.state === 'working') return <span className="swarm-task-check is-working"><Loader2 size={11} className="swarm-spin" /></span>;
  return <span className="swarm-task-check"><CircleDashed size={11} /></span>;
}

function StartingHero({ names, scoping }: { names: string[]; scoping: boolean }) {
  const shown = names.slice(0, 3);
  while (shown.length < 3) shown.push(['frontend', 'backend', 'verifier'][shown.length]!);
  return (
    <div className="swarm-hero">
      <div className="swarm-hero-stage">
        <svg className="swarm-hero-art" viewBox="0 0 260 130" aria-hidden="true">
          {[22, 65, 108].map((y, i) => (
            <path key={y} d={`M64 65 C 120 65, 150 ${y}, 214 ${y}`} className={`swarm-hero-path is-${i}`} />
          ))}
        </svg>
        <span className="swarm-hero-coord"><SwarmAvatar name={COORDINATOR} size={52} /></span>
        {shown.map((name, i) => (
          <span key={name} className="swarm-hero-worker" style={{ top: 2 + i * 43 }}><SwarmAvatar name={name} size={40} /></span>
        ))}
      </div>
      <h3>{scoping ? '团队蓝图讨论中' : '你的 Swarm 正在启动'}</h3>
      <ul className="swarm-hero-points">
        <li><SwarmAvatar name={COORDINATOR} size={26} /><div><b>一个目标</b><span>协调者把它拆成任务。</span></div></li>
        <li><SwarmAvatar name={shown[0]!} size={26} /><div><b>多名成员</b><span>每人认领一块，并行推进。</span></div></li>
        <li><SwarmAvatar name={shown[1]!} size={26} /><div><b>一块看板</b><span>进展都落在这里，需要你时才会叫你。</span></div></li>
      </ul>
      <p className="swarm-hero-wait">{scoping ? '协调者正在与你确认蓝图，确认后团队开工' : '等待第一条进展'}</p>
    </div>
  );
}

export function SwarmOverview({ detail, onOpenMember }: { detail: SwarmDetail; onOpenMember: (memberId: string) => void }) {
  const { session, members, posts } = detail;
  const [tasksOpen, setTasksOpen] = useState(true);
  const [closedThreads, setClosedThreads] = useState<ReadonlySet<string>>(new Set());
  const tasks = useMemo(() => deriveTasks(members, posts), [members, posts]);
  const threads = useMemo(() => deriveThreads(session, tasks), [session, tasks]);
  const team = teamMembers(members);
  const live = team.filter((m) => m.state !== 'killed');
  const coordinatorPost = latestPostBy(posts, COORDINATOR);
  const started = posts.some((p) => team.some((m) => m.name === p.from));
  const openByName = (name: string) => {
    const member = team.find((m) => m.name === name);
    if (member) onOpenMember(member.id);
  };
  const doneCount = tasks.filter((t) => t.done).length;

  return (
    <div className="swarm-overview">
      {!started ? <StartingHero names={live.map((m) => m.name)} scoping={session.phase === 'scoping'} /> : (
        <>
          <section className="swarm-card swarm-goal">
            <span className="swarm-eyebrow">目标 · GOAL</span>
            <h3>{session.title}</h3>
            <p>{postHeadline(session.objective, 280)}</p>
          </section>

          {tasks.length > 0 && (
            <section className="swarm-card swarm-tasks">
              <button type="button" className="swarm-card-head" aria-expanded={tasksOpen} onClick={() => setTasksOpen((v) => !v)}>
                <span className={`swarm-task-check ${doneCount === tasks.length ? 'is-done' : ''}`}><Check size={11} strokeWidth={3} /></span>
                <span><b>已完成 {doneCount} / {tasks.length}</b> 项任务</span>
                <span className="swarm-spacer" />
                {tasksOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>
              {tasksOpen && (
                <ul className="swarm-task-list">
                  {tasks.map((row) => (
                    <li key={row.member.id} className={row.member.state === 'killed' ? 'is-retired' : ''}>
                      <TaskStatus row={row} />
                      <button type="button" className="swarm-task-body" onClick={() => onOpenMember(row.member.id)}>
                        <b>{row.title}</b>
                        <span>{row.summary}</span>
                      </button>
                      <MemberBadge name={row.member.name} onOpen={() => onOpenMember(row.member.id)} />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {threads.length > 0 && (
            <section className="swarm-section">
              <h4 className="swarm-section-title">工作组 · Threads</h4>
              {threads.map((group) => {
                const open = !closedThreads.has(group.key);
                const all = group.rows.length > 0 && group.done === group.rows.length;
                return (
                  <div key={group.key} className="swarm-card swarm-thread">
                    <button
                      type="button"
                      className="swarm-card-head"
                      aria-expanded={open}
                      onClick={() => setClosedThreads((prev) => {
                        const next = new Set(prev);
                        if (next.has(group.key)) next.delete(group.key); else next.add(group.key);
                        return next;
                      })}
                    >
                      <i className={`swarm-dot ${all ? 'is-done' : group.rows.some((r) => r.member.state === 'working') ? 'is-working' : ''}`} />
                      <b>{group.title}</b>
                      <span className="swarm-muted">{all ? '已完成' : group.rows.length === 0 ? '待分派' : '进行中'}</span>
                      <span className="swarm-spacer" />
                      <span className="swarm-progress"><i style={{ width: `${group.rows.length ? (100 * group.done) / group.rows.length : 0}%` }} /></span>
                      <span className="swarm-muted swarm-tnum">{group.done}/{group.rows.length}</span>
                      {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    </button>
                    {open && group.rows.length > 0 && (
                      <ul className="swarm-thread-list">
                        {group.rows.map((row) => (
                          <li key={row.member.id}>
                            <TaskStatus row={row} />
                            <span className="swarm-thread-title">{row.title}</span>
                            <MemberBadge name={row.member.name} onOpen={() => onOpenMember(row.member.id)} />
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </section>
          )}
        </>
      )}

      <section className="swarm-section">
        <h4 className="swarm-section-title">团队 · The team</h4>
        <div className="swarm-card swarm-coord-card">
          <SwarmAvatar name={COORDINATOR} size={56} />
          <div>
            <b>协调者 Coordinator</b>
            <span>{coordinatorPost ? postHeadline(coordinatorPost.text) : session.coordinatorSessionId ? '在主对话中与你协作' : '未绑定主对话'}</span>
          </div>
        </div>
        <div className="swarm-team-bar">
          {live.length > 0 && (
            <div className="swarm-team-chip is-all" title="全部成员">
              <SwarmAllAvatar names={live.map((m) => m.name)} size={40} />
              <span>全部</span>
            </div>
          )}
          {team.map((member) => {
            const activity = memberActivity(member);
            return (
              <button
                key={member.id}
                type="button"
                className={`swarm-team-chip is-${activity}`}
                title={`@${member.name} · ${ACTIVITY_LABELS[activity]}`}
                onClick={() => openByName(member.name)}
              >
                <SwarmAvatar name={member.name} size={40} activity={activity} retired={activity === 'retired'} />
                <span>@{member.name}</span>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
