// Ported/adapted from Orca (https://github.com/stablyai/orca),
// native-chat-disclosure-store.ts and native-chat-reply-reveals.ts.
// Copyright (c) 2026 Lovecast Inc. — MIT License. See THIRD_PARTY_NOTICES.md.

import { createContext, useCallback, useContext, useState, useSyncExternalStore } from 'react';
import {
  createNativeChatReplyRevealTracker,
  trackNativeChatReplyRows,
  type NativeChatReplyReveals,
} from '../../lib/shared/native-chat/native-chat-reply-reveals';

export interface SessionDisclosureStore {
  read: (key: string) => boolean | undefined;
  write: (key: string, open: boolean, group?: string) => void;
  /** Per-key subscription so toggling one row only notifies subscribers of affected keys. */
  subscribe?: (key: string, listener: () => void) => () => void;
}

export const SessionDisclosureContext = createContext<SessionDisclosureStore | null>(null);

export const MAX_SESSION_DISCLOSURES = 512;

const noopSubscribe = () => () => {};

/** External per-key disclosure store with a stable object identity across toggles. */
export function createSessionDisclosureStore(
  maxEntries = MAX_SESSION_DISCLOSURES,
): SessionDisclosureStore {
  const openMap = new Map<string, boolean>();
  const listeners = new Map<string, Set<() => void>>();

  const notify = (key: string): void => {
    const keyListeners = listeners.get(key);
    if (!keyListeners) return;
    for (const listener of keyListeners) {
      listener();
    }
  };

  return {
    read: (key: string) => openMap.get(key),
    write: (key: string, next: boolean, group?: string) => {
      const others: string[] = [];
      if (next && group !== undefined) {
        for (const [other, open] of openMap) {
          if (open && other !== key && other.startsWith(group)) {
            others.push(other);
          }
        }
      }
      const valueChanged = openMap.get(key) !== next;
      if (!valueChanged && others.length === 0) {
        return;
      }
      for (const other of others) {
        openMap.set(other, false);
      }
      openMap.set(key, next);
      let evicted: string | undefined;
      if (openMap.size > maxEntries) {
        const oldest = openMap.keys().next().value;
        if (oldest !== undefined && oldest !== key) {
          openMap.delete(oldest);
          evicted = oldest;
        }
      }
      for (const other of others) {
        notify(other);
      }
      if (valueChanged) {
        notify(key);
      }
      if (evicted !== undefined) {
        notify(evicted);
      }
    },
    subscribe: (key: string, listener: () => void) => {
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set?.size === 0) {
          listeners.delete(key);
        }
      };
    },
  };
}

export function useSessionDisclosures(): SessionDisclosureStore {
  const [store] = useState(() => createSessionDisclosureStore());
  return store;
}

export interface SessionDisclosure {
  open: boolean;
  setOpen: (next: boolean) => void;
}

/** Remember a row or turn's disclosure state across unmounts/folds; falls back to local state if unkeyed. */
export function useSessionDisclosure(
  key: string | undefined,
  initialOpen: boolean,
  group?: string,
): SessionDisclosure {
  const store = useContext(SessionDisclosureContext);
  const [local, setLocal] = useState({ key, initialOpen, open: initialOpen });
  const write = store?.write;
  const subscribeStore = store?.subscribe;
  const isStored = key !== undefined && store !== null;
  const subscribe = useCallback(
    (listener: () => void) =>
      key !== undefined && subscribeStore ? subscribeStore(key, listener) : noopSubscribe(),
    [key, subscribeStore],
  );
  const getSnapshot = useCallback(
    () => (key !== undefined && store ? store.read(key) : undefined),
    [key, store],
  );
  const storedOpen = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const localOpen =
    local.key === key && local.initialOpen === initialOpen ? local.open : initialOpen;
  const open = isStored ? (storedOpen ?? localOpen) : localOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (!isStored || !subscribeStore) {
        setLocal({ key, initialOpen, open: next });
      }
      if (key !== undefined && write) {
        write(key, next, group);
      }
    },
    [group, initialOpen, isStored, key, subscribeStore, write],
  );
  return { open, setOpen };
}

/** Absent outside a transcript: standalone Markdown renders at full text immediately. */
export const SessionReplyRevealsContext = createContext<NativeChatReplyReveals | null>(null);

/** Track which assistant replies appeared after load and remember each row's reveal progress. */
export function useSessionReplyReveals(
  rowKeys: readonly string[],
  loadedMessageIds: ReadonlySet<string>,
  ready = true,
): NativeChatReplyReveals {
  const [tracker] = useState(createNativeChatReplyRevealTracker);
  return trackNativeChatReplyRows(tracker, rowKeys, loadedMessageIds, ready);
}
