import { useEffect, useState, useSyncExternalStore } from 'react';
import { Network } from 'lucide-react';
import { swarmClient } from '../../lib/swarm-client';
import { teamMembers } from '../../lib/swarm-view-model';
import type { SwarmSummaryView } from '../../types';
import { SwarmBoard } from './SwarmBoard';
import { SwarmGraph } from './SwarmGraph';
import { SwarmLandingGate } from './SwarmLandingGate';
import { SwarmMembers } from './SwarmMembers';
import { SwarmOverview } from './SwarmOverview';
import './swarm-panel.css';

export type SwarmPanelTab = 'overview' | 'board' | 'members' | 'graph';

const normalizePath = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/**
 * Which Swarm the panel shows: an explicit request, else the one the active conversation
 * coordinates, else the newest one for the current folder, else the newest overall.
 */
export function pickSwarm(swarms: readonly SwarmSummaryView[], opts: { requested?: string | null; sessionId?: string; cwd?: string }): SwarmSummaryView | null {
  if (opts.requested) {
    const hit = swarms.find((s) => s.id === opts.requested);
    if (hit) return hit;
  }
  if (opts.sessionId) {
    const bound = swarms.find((s) => s.coordinatorSessionId === opts.sessionId);
    if (bound) return bound;
  }
  if (opts.cwd) {
    const cwd = normalizePath(opts.cwd);
    const local = swarms.find((s) => cwd === normalizePath(s.repoRootPath) || cwd.startsWith(`${normalizePath(s.repoRootPath)}/`));
    if (local) return local;
  }
  return swarms[0] ?? null;
}

export function SwarmPanel({
  cwd, activeSessionId, requestedSwarmId, onOpenMember, onNotify,
}: {
  cwd?: string;
  activeSessionId?: string;
  requestedSwarmId?: string | null;
  onOpenMember: (swarmId: string, memberId: string) => void;
  onNotify?: (message: string) => void;
}) {
  const state = useSyncExternalStore(swarmClient.subscribe, swarmClient.getSnapshot);
  const [chosen, setChosen] = useState<string | null>(null);
  const [tab, setTab] = useState<SwarmPanelTab>('overview');
  useEffect(() => setChosen(null), [requestedSwarmId, activeSessionId]);
  const current = pickSwarm(state.swarms, { requested: chosen ?? requestedSwarmId, ...(activeSessionId ? { sessionId: activeSessionId } : {}), ...(cwd ? { cwd } : {}) });
  const swarmId = current?.id ?? null;
  useEffect(() => (swarmId ? swarmClient.watch(swarmId) : undefined), [swarmId]);
  const detail = swarmId ? state.details[swarmId] : undefined;
  const live = Boolean(detail && detail.session.phase !== 'completed');

  if (!state.loaded) return <div className="swarm-panel"><div className="swarm-empty">正在加载 Swarm…</div></div>;
  if (!current) {
    return (
      <div className="swarm-panel">
        <div className="swarm-intro">
          <Network size={24} />
          <h3>还没有 Swarm</h3>
          <p>在中间的主对话里输入：</p>
          <ul>
            <li><code>/swarm 目标</code> 直接拉起一支团队并行开工；</li>
            <li><code>/teamwork 目标</code> 先和协调者讨论并确认蓝图，再启动团队。</li>
          </ul>
          <small>主对话会成为协调者；成员在各自的 worktree 里工作，进展都汇总在这里，最后经 Landing Gate 合入主线。</small>
        </div>
      </div>
    );
  }
  if (!detail) {
    return <div className="swarm-panel"><div className="swarm-empty">{state.errors[current.id] ?? '正在加载 Swarm…'}</div></div>;
  }

  const team = teamMembers(detail.members);
  const activeCount = team.filter((m) => m.state !== 'killed').length;
  const openMember = (memberId: string) => onOpenMember(detail.session.id, memberId);
  const tabs: Array<{ id: SwarmPanelTab; label: string; count?: number }> = [
    { id: 'overview', label: '总览' },
    { id: 'board', label: '看板', count: detail.posts.length },
    { id: 'members', label: '成员', count: activeCount },
    { id: 'graph', label: '图谱' },
  ];

  return (
    <div className="swarm-panel">
      <header className="swarm-head">
        <div className="swarm-head-title">
          {state.swarms.length > 1 ? (
            <select
              className="swarm-picker"
              value={current.id}
              aria-label="切换 Swarm"
              onChange={(e) => setChosen(e.target.value)}
              title={detail.session.objective}
            >
              {state.swarms.map((s) => <option key={s.id} value={s.id}>{s.title}{s.phase === 'completed' ? '（已完成）' : ''}</option>)}
            </select>
          ) : <h2 title={detail.session.objective}>{detail.session.title}</h2>}
          <span className="swarm-mode-chip">{detail.session.mode === 'teamwork' ? '/teamwork' : '/swarm'}{detail.session.phase === 'scoping' ? ' · 蓝图阶段' : ''}</span>
        </div>
        <span className={`swarm-live${live ? ' is-live' : ''}`}><i />{live ? 'Live' : '已完成'}</span>
      </header>
      <nav className="swarm-tabs" role="tablist">
        {tabs.map((item) => (
          <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={tab === item.id ? 'is-active' : ''} onClick={() => setTab(item.id)}>
            {item.label}{item.count !== undefined && <span className="swarm-tab-count">{item.count}</span>}
          </button>
        ))}
      </nav>
      {detail.readOnly && <div className="swarm-banner">Swarm 状态来自更新版本或无法读取，当前只读。</div>}
      <div className={`swarm-body is-${tab}`}>
        {tab === 'overview' && <SwarmOverview detail={detail} onOpenMember={openMember} />}
        {tab === 'board' && <SwarmBoard detail={detail} onNotify={onNotify} />}
        {tab === 'members' && <SwarmMembers detail={detail} onOpenMember={openMember} onNotify={onNotify} />}
        {tab === 'graph' && <SwarmGraph detail={detail} onOpenMember={openMember} />}
      </div>
      <SwarmLandingGate detail={detail} onNotify={onNotify} />
    </div>
  );
}
