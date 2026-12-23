import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ClipboardCheck, Network, Unlink } from 'lucide-react';
import { openSwarmPanel, swarmClient } from '../../lib/swarm-client';
import { getSwarmTransport } from '../../lib/swarm-transport';
import { teamMembers } from '../../lib/swarm-view-model';
import './swarm-panel.css';

function PlanList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="swarm-bp-list">
      <b>{title}</b>
      <ul>{items.map((item, i) => <li key={i}>{item}</li>)}</ul>
    </div>
  );
}

/**
 * Above the composer of a conversation that coordinates a Swarm: a status strip, and in
 * `/teamwork` scoping the structured blueprint the person approves before any member starts.
 */
export function SwarmSessionDock({ sessionId, swarmId, onNotify }: { sessionId: string; swarmId: string; onNotify?: (message: string) => void }) {
  const subscribeSwarm = useCallback((listener: () => void) => swarmClient.subscribeSwarm(swarmId, listener), [swarmId]);
  const detail = useSyncExternalStore(subscribeSwarm, () => swarmClient.getDetail(swarmId));
  const [busy, setBusy] = useState<'approve' | 'unbind' | null>(null);
  useEffect(() => swarmClient.watch(swarmId), [swarmId]);
  if (!detail) return null;
  const { session } = detail;
  const plan = session.plan;
  const pending = session.phase === 'scoping' && plan && !plan.approvedAt;
  const live = teamMembers(detail.members).filter((m) => m.state !== 'killed');
  const working = live.filter((m) => m.state === 'working').length;

  const approve = async () => {
    if (!plan) return;
    setBusy('approve');
    try {
      const res = await getSwarmTransport().approvePlan({ swarmId, proposedAt: plan.proposedAt });
      if (!res.ok) onNotify?.(res.error);
      else {
        onNotify?.('蓝图已确认，团队开始执行');
        openSwarmPanel(swarmId);
      }
    } finally {
      setBusy(null);
    }
  };

  const unbind = async () => {
    setBusy('unbind');
    try {
      const res = await getSwarmTransport().unbind({ sessionId });
      onNotify?.(res.ok ? '这个会话已不再协调 Swarm（成员与看板保留）' : res.error);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="swarm-dock">
      {pending && plan && (
        <section className="swarm-blueprint" aria-label="团队蓝图">
          <header>
            <ClipboardCheck size={14} />
            <b>团队蓝图 · 待确认</b>
            <span className="swarm-muted">{plan.threads.length} 个工作组</span>
          </header>
          {plan.summary && <p className="swarm-bp-summary">{plan.summary}</p>}
          <div className="swarm-bp-grid">
            <PlanList title="要做" items={plan.inScope} />
            <PlanList title="不做" items={plan.outOfScope} />
            <PlanList title="验收" items={plan.acceptanceChecks} />
          </div>
          {plan.threads.length > 0 && (
            <ul className="swarm-bp-threads">
              {plan.threads.map((thread, i) => (
                <li key={i}><b>{thread.title}</b>{thread.members.length > 0 && <span>{thread.members.map((m) => `@${m}`).join(' ')}</span>}</li>
              ))}
            </ul>
          )}
          <footer>
            <span className="swarm-muted">可以点「启动团队」，也可以直接在对话里回复确认；想调整就告诉协调者。</span>
            <span className="swarm-spacer" />
            <button type="button" className="swarm-btn is-primary" disabled={busy !== null || detail.readOnly} onClick={() => void approve()}>
              {busy === 'approve' ? '启动中…' : '启动团队'}
            </button>
          </footer>
        </section>
      )}
      <div className="swarm-dock-strip">
        <Network size={13} />
        <span>
          正在协调 Swarm <b>{session.title}</b>
          {session.phase === 'scoping' ? ' · 蓝图阶段' : session.phase === 'completed' ? ' · 已完成' : ` · ${live.length} 名成员${working ? `，${working} 名工作中` : ''}`}
        </span>
        <button type="button" className="swarm-link" onClick={() => openSwarmPanel(swarmId)}>打开 Swarm 面板</button>
        <button type="button" className="swarm-link is-quiet" disabled={busy !== null} onClick={() => void unbind()} title="停止让这个会话协调 Swarm">
          <Unlink size={11} /> 结束协调
        </button>
      </div>
    </div>
  );
}
