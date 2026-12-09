import type { AgentPermissionsSettings } from '../types';

/**
 * The person's stored agent permissions for renderer surfaces that start conversations: read once,
 * then kept current from `settings:agent-permissions-changed`. Null when the preload predates them.
 */
let settings: AgentPermissionsSettings | null = null;
let loading: Promise<AgentPermissionsSettings | null> | null = null;
let subscribed = false;
const listeners = new Set<() => void>();

function publish(next: AgentPermissionsSettings | null) {
  settings = next;
  for (const listener of listeners) listener();
}

function load(): Promise<AgentPermissionsSettings | null> {
  const api = typeof window !== 'undefined' ? window.vibeMeet?.agentPermissions : undefined;
  if (!api) return Promise.resolve(null);
  if (!subscribed) {
    subscribed = true;
    api.onChanged((next) => publish(next));
  }
  loading ??= api.get().then((res) => {
    if (res.ok) publish(res.settings);
    return res.ok ? res.settings : null;
  }).catch(() => {
    loading = null;
    return null;
  });
  return loading;
}

export const agentPermissionsClient = {
  subscribe(listener: () => void) {
    void load();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: () => settings,
  /** The settings, waiting for the first read when needed. */
  async ready(): Promise<AgentPermissionsSettings | null> {
    return settings ?? load();
  },
};
