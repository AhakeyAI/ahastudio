import type { CliEnvSettings } from '../types';

/** Cached per-CLI default env settings, kept current across windows. */
let settings: CliEnvSettings | null = null;
let loading: Promise<CliEnvSettings | null> | null = null;
let subscribed = false;
const listeners = new Set<() => void>();

function publish(next: CliEnvSettings | null) {
  settings = next;
  for (const listener of listeners) listener();
}

function load(): Promise<CliEnvSettings | null> {
  const api = typeof window !== 'undefined' ? window.vibeMeet?.cliEnv : undefined;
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

export const cliEnvClient = {
  subscribe(listener: () => void) {
    void load();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: () => settings,
  async ready(): Promise<CliEnvSettings | null> {
    return settings ?? load();
  },
  async save(next: CliEnvSettings): Promise<{ ok: true; settings: CliEnvSettings } | { ok: false; error: string }> {
    const api = typeof window !== 'undefined' ? window.vibeMeet?.cliEnv : undefined;
    if (!api) return { ok: false, error: '当前环境不支持保存环境变量。' };
    try {
      const res = await api.set(next);
      if (res.ok) publish(res.settings);
      return res;
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  },
};
