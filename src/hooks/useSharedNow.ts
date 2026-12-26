// Visibility-gated shared clock adapted from Orca's useNow / use-native-chat-elapsed-seconds.
// Copyright (c) 2026 Lovecast Inc. — MIT License. See THIRD_PARTY_NOTICES.md.

import { useSyncExternalStore } from 'react';
import { getDocumentActivity, subscribeDocumentActivity } from '../lib/document-activity';

type ClockEntry = {
  now: number;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
  offActivity: (() => void) | null;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
};

const clocks = new Map<number, ClockEntry>();

function isDocumentVisible(): boolean {
  return getDocumentActivity().visible;
}

function notifyClock(entry: ClockEntry): void {
  entry.now = Date.now();
  for (const listener of entry.listeners) {
    listener();
  }
}

function startClock(intervalMs: number, entry: ClockEntry): void {
  if (entry.timer !== null || !isDocumentVisible()) return;
  entry.timer = setInterval(() => notifyClock(entry), intervalMs);
}

function stopClock(entry: ClockEntry): void {
  if (entry.timer !== null) {
    clearInterval(entry.timer);
    entry.timer = null;
  }
}

function getClock(intervalMs: number): ClockEntry {
  let entry = clocks.get(intervalMs);
  if (!entry) {
    const created: ClockEntry = {
      now: Date.now(),
      listeners: new Set(),
      timer: null,
      offActivity: null,
      subscribe: (listener: () => void) => {
        const wasEmpty = created.listeners.size === 0;
        created.listeners.add(listener);
        if (wasEmpty) {
          created.now = Date.now();
          startClock(intervalMs, created);
          let lastVisible = isDocumentVisible();
          created.offActivity = subscribeDocumentActivity(() => {
            const visible = isDocumentVisible();
            if (visible === lastVisible) return;
            lastVisible = visible;
            if (visible) {
              notifyClock(created);
              startClock(intervalMs, created);
            } else {
              stopClock(created);
            }
          });
        }
        return () => {
          created.listeners.delete(listener);
          if (created.listeners.size === 0) {
            stopClock(created);
            created.offActivity?.();
            created.offActivity = null;
          }
        };
      },
      getSnapshot: () => created.now,
    };
    clocks.set(intervalMs, created);
    entry = created;
  }
  return entry;
}

const noopSubscribe = () => () => {};
const getInactiveSnapshot = () => 0;

/** Shared visibility-gated epoch clock; pauses intervals in hidden tabs and catches up on focus. */
export function useSharedNow(intervalMs = 1_000, active = true): number {
  const clock = active ? getClock(intervalMs) : null;
  return useSyncExternalStore(
    clock ? clock.subscribe : noopSubscribe,
    clock ? clock.getSnapshot : getInactiveSnapshot,
    getInactiveSnapshot,
  );
}
