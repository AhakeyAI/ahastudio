// Ported/adapted from Orca (https://github.com/stablyai/orca),
// NativeChatTurnActivityLine.tsx and NativeChatReasoningDisclosure.tsx.
// Copyright (c) 2026 Lovecast Inc. — MIT License. See THIRD_PARTY_NOTICES.md.

import { memo, useId } from 'react';
import { ChevronRight } from 'lucide-react';
import { useOffscreenAnimationRef } from '../../hooks/useOffscreenAnimationRef';
import { reasoningDisclosureKey, type LiveTurnActivity } from '../../lib/session-turn-model';
import { SessionMarkdown } from './SessionMarkdown';
import { useSessionDisclosure } from './session-disclosure-store';
import { AgentWorkingSpinner } from '../ui';

/** Bounded scrollable body for streaming and finished reasoning disclosures. */
export function SessionReasoningBody({
  markdown,
  disclosureKey,
  streaming = false,
}: {
  markdown: string;
  disclosureKey?: string;
  streaming?: boolean;
}) {
  return (
    <div className="asv-reasoning-body" data-asv-tone="faint">
      <SessionMarkdown
        text={markdown}
        variant="muted"
        streaming={streaming}
        linkifyFilePaths
        rowKey={disclosureKey}
      />
    </div>
  );
}

/** Tail activity indicator for a running turn, owning the live streaming reasoning disclosure when thinking. */
export const SessionTurnActivityLine = memo(function SessionTurnActivityLine({
  turnKey,
  activity,
}: {
  turnKey: string;
  activity: LiveTurnActivity;
}) {
  const labelId = useId();
  const { reasoning } = activity;
  const hasReasoningBody = Boolean(reasoning && reasoning.markdown.trim().length > 0);
  const disclosureKey = reasoning ? reasoningDisclosureKey(turnKey, reasoning.item.id) : undefined;
  const disclosure = useSessionDisclosure(disclosureKey, false);
  const open = hasReasoningBody && disclosure.open;
  const shimmerRef = useOffscreenAnimationRef<HTMLSpanElement>(!activity.stopping);

  return (
    <div
      className="asv-activity"
      data-asv-row
      data-asv-turn-activity="true"
      data-open={open || undefined}
    >
      <div
        className={`asv-activity-line${hasReasoningBody ? ' is-disclosable' : ''}`}
        aria-live="polite"
        aria-atomic="true"
      >
        <AgentWorkingSpinner size={14} className="asv-spinner" />
        <span
          ref={shimmerRef}
          id={labelId}
          className={`asv-activity-label${activity.stopping ? ' is-stopping' : ' asv-shimmer'}`}
        >
          {activity.label}
        </span>
        {hasReasoningBody && (
          <>
            <ChevronRight size={13} className="asv-activity-chevron" aria-hidden="true" />
            <button
              type="button"
              className="asv-activity-trigger"
              aria-labelledby={labelId}
              aria-expanded={open}
              onClick={() => disclosure.setOpen(!open)}
            />
          </>
        )}
      </div>
      {open && reasoning && (
        <SessionReasoningBody
          markdown={reasoning.markdown}
          disclosureKey={disclosureKey}
          streaming
        />
      )}
    </div>
  );
});
