import { useState } from 'react';
import { ApprovalFacts } from '../agent-session/ApprovalFacts';
import type { RoomState } from './room-model';

type Props = {
  approvals: NonNullable<RoomState['approvals']>;
  send: (op: string, value: unknown) => Promise<boolean>;
};

export function RoomApprovals({ approvals, send }: Props) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const item = approvals.pending[0];
  const denial = approvals.denial;
  if (!item && !denial) return null;
  async function respond(allow: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      if (item) await send('respondApproval', { member: 'main', requestId: item.approvalId, allow,
        ...(!allow && reason.trim() ? { reason: reason.trim() } : {}) });
      else await send('approveAutoReviewDenial', { member: 'main', denialId: denial?.id });
    } finally { setBusy(false); }
  }
  return <section className="room-approval" aria-live="polite">
    {item ? <>
      <strong>林夏请求批准 · {item.tool}</strong>
      <ApprovalFacts item={item} variant="banner" />
      <input aria-label="拒绝原因" placeholder="拒绝原因（可选）" maxLength={1000}
        value={reason} onChange={e => setReason(e.target.value)} />
      <div className="rc-actions">
        <button disabled={busy} onClick={() => void respond(false)}>拒绝</button>
        <button disabled={busy} onClick={() => void respond(true)}>允许</button>
      </div>
    </> : denial && <>
      <strong>Codex 智能代审已拒绝</strong>
      <pre>{denial.summary}</pre>{denial.rationale && <p>{denial.rationale}</p>}
      {denial.approvable && <div className="rc-actions"><button disabled={busy}
        onClick={() => void respond(true)}>仅放行这一次</button></div>}
    </>}
  </section>;
}
