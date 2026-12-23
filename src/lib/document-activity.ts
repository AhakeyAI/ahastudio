// Shared window visibility & focus activity source.
// Ported and adapted from T3 Code apps/web/src/lib/documentActivity.ts
// (MIT License, Copyright (c) 2026 T3 Tools Inc.; see THIRD_PARTY_NOTICES.md).

import { useSyncExternalStore } from 'react';

export interface DocumentActivity {
  readonly visible: boolean;
  readonly focused: boolean;
}

const ALWAYS_ACTIVE: DocumentActivity = { visible: true, focused: true };

const activityListeners = new Set<() => void>();
const returnListeners = new Set<() => void>();
let snapshot: DocumentActivity = ALWAYS_ACTIVE;
let bound = false;

function readActivity(): DocumentActivity {
  if (typeof document === 'undefined') return ALWAYS_ACTIVE;
  const visible = document.visibilityState !== 'hidden';
  const focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  return snapshot.visible === visible && snapshot.focused === focused
    ? snapshot
    : { visible, focused };
}

function emitActivity(): void {
  const next = readActivity();
  if (next === snapshot) return;
  snapshot = next;
  for (const listener of [...activityListeners]) listener();
}

function emitReturn(): void {
  for (const listener of [...returnListeners]) listener();
}

function handleVisibilityChange(): void {
  emitActivity();
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    emitReturn();
  }
}

function handleFocus(): void {
  emitActivity();
  emitReturn();
}

function handleBlur(): void {
  emitActivity();
}

function ensureBound(): void {
  if (bound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  snapshot = readActivity();
  document.addEventListener('visibilitychange', handleVisibilityChange);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', handleFocus);
    window.addEventListener('blur', handleBlur);
  }
  bound = true;
}

function maybeUnbind(): void {
  if (!bound || activityListeners.size > 0 || returnListeners.size > 0) return;
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  }
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('focus', handleFocus);
    window.removeEventListener('blur', handleBlur);
  }
  bound = false;
}

/** Current window visibility and focus state (stable reference when unchanged). */
export function getDocumentActivity(): DocumentActivity {
  if (!bound) snapshot = readActivity();
  return snapshot;
}

/** Subscribes to visibility/focus flips through one shared global DOM listener set. */
export function subscribeDocumentActivity(listener: () => void): () => void {
  if (typeof document === 'undefined') return () => {};
  ensureBound();
  activityListeners.add(listener);
  return () => {
    if (!activityListeners.delete(listener)) return;
    maybeUnbind();
  };
}

/**
 * Fires on every window focus and every transition back to `visibilityState === 'visible'`.
 * Shares the same global DOM listeners as `subscribeDocumentActivity`.
 */
export function subscribeDocumentReturn(listener: () => void): () => void {
  if (typeof document === 'undefined') return () => {};
  ensureBound();
  returnListeners.add(listener);
  return () => {
    if (!returnListeners.delete(listener)) return;
    maybeUnbind();
  };
}

/** React hook reading `{ visible, focused }` from the shared activity source. */
export function useDocumentActivity(): DocumentActivity {
  return useSyncExternalStore(subscribeDocumentActivity, getDocumentActivity, () => ALWAYS_ACTIVE);
}

/** Diagnostics / tests: whether global DOM visibility/focus listeners are currently bound. */
export function isDocumentActivityBound(): boolean {
  return bound;
}

/** Diagnostics / tests: active subscriber counts across activity and return channels. */
export function documentActivitySubscriberCount(): number {
  return activityListeners.size + returnListeners.size;
}
