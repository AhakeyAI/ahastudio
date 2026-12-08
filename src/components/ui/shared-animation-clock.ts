// Ported from Orca (https://github.com/stablyai/orca), MIT License,
// Copyright (c) 2026 Lovecast Inc. — src/renderer/src/components/ui/shared-animation-clock.ts

import type { AnimationEvent } from 'react';

// Shared keyframes for every stepped spinner (ui.css); one clock keeps their steps on the same frames.
export const SPINNER_ANIMATION_NAME = 'agent-spinner-rotate';

// Anchor Web Animations only on animationstart for phase sync without recurring JS work.
function anchorToDocumentClock(event: AnimationEvent<HTMLElement>, name: string): void {
  if (event.animationName !== name) return;
  const el = event.target;
  if (!(el instanceof Element) || typeof el.getAnimations !== 'function') return;
  const animation = el
    .getAnimations()
    .find((candidate) => 'animationName' in candidate && (candidate as CSSAnimation).animationName === name);
  if (animation !== undefined) animation.startTime = 0;
}

export function handleSpinnerAnimationStart(event: AnimationEvent<HTMLElement>): void {
  anchorToDocumentClock(event, SPINNER_ANIMATION_NAME);
}
