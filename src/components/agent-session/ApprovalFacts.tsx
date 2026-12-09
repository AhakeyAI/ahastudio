import { ShieldOff, UserCheck } from 'lucide-react';
import { approvalCardModel } from '../../lib/agent-permissions';
import type { WorkerTimelineItem } from '../../types';

type ApprovalItem = Extract<WorkerTimelineItem, { kind: 'approval' }>;

/**
 * The facts of one approval request, shared by the composer banner and the work log. The action is
 * pinned first and every provider string is cleaned, so producer text cannot pose as the action.
 */
export function ApprovalFacts({ item, variant }: { item: ApprovalItem; variant: 'banner' | 'log' }) {
  const card = approvalCardModel(item);
  const actionClass = variant === 'banner' ? 'asv-banner-detail' : 'asv-output is-command';
  return (
    <div className={`asv-approval-facts is-${variant}`}>
      {(card.personOnly || card.sandboxBypass) && (
        <div className="asv-approval-flags">
          {card.personOnly && (
            <span className="asv-approval-flag is-person" title="这个请求只能由你本人决定，自动规则不会代答">
              <UserCheck size={12} aria-hidden="true" />
              需要你本人确认
            </span>
          )}
          {card.sandboxBypass && (
            <span className="asv-approval-flag is-danger" title="这个命令要求在沙箱之外运行">
              <ShieldOff size={12} aria-hidden="true" />
              请求绕过沙箱
            </span>
          )}
        </div>
      )}
      {card.action && (
        <pre className={`${actionClass}${card.sandboxBypass ? ' is-sandbox-bypass' : ''}`} data-approval-action={card.isCommand ? 'command' : 'input'}>
          {card.action}
        </pre>
      )}
      {card.paths.length > 0 && (
        <ul className="asv-approval-paths" aria-label="涉及的路径">
          {card.paths.map((path) => <li key={path}><code>{path}</code></li>)}
        </ul>
      )}
      {card.notes.map((note) => (
        <div key={note} className={variant === 'banner' ? 'asv-banner-note' : 'asv-detail-note'}>{note}</div>
      ))}
      {card.matchedAskRule && (
        <div className={variant === 'banner' ? 'asv-banner-note' : 'asv-detail-note'}>
          匹配你的询问规则：<code>{card.matchedAskRule}</code>
        </div>
      )}
    </div>
  );
}
