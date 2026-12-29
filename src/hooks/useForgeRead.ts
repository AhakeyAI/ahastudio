import { useCallback, useEffect, useRef, useState } from 'react';
import type { ForgeFailure, ForgeReply } from '../types';

// Coming back to the window re-reads, but not on every quick switch.
const FOCUS_REFRESH_MS = 60_000;

/**
 * Reads something from GitHub for `key`, again when the credential changes or the person returns to the
 * window. The last answer stays while the same key is read again; another key's answer is never shown.
 */
export function useForgeRead<T>(key: string, read: () => Promise<ForgeReply<T>> | undefined): {
  data: T | null;
  failure: ForgeFailure | null;
  loading: boolean;
  refresh: () => void;
} {
  const [state, setState] = useState<{ key: string; data: T | null; failure: ForgeFailure | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const readAt = useRef(0);
  const reader = useRef(read);
  reader.current = read;

  const refresh = useCallback(async () => {
    const id = ++latest.current;
    readAt.current = Date.now();
    setLoading(true);
    const reply = await reader.current()?.catch(() => null);
    if (id !== latest.current) return;
    setLoading(false);
    if (reply?.ok) setState({ key, data: reply.value, failure: null });
    else {
      const failure = reply?.failure ?? { code: 'bad_response', message: '读取 GitHub 失败' };
      setState((last) => ({ key, data: last?.key === key ? last.data : null, failure }));
    }
  }, [key]);

  useEffect(() => {
    void refresh();
    const onFocus = () => { if (Date.now() - readAt.current > FOCUS_REFRESH_MS) void refresh(); };
    window.addEventListener('focus', onFocus);
    const off = window.vibeMeet.forge?.onCredentialsChanged(() => {
      // What the previous account could see is not necessarily visible to this one.
      setState(null);
      void refresh();
    });
    return () => {
      latest.current += 1;
      window.removeEventListener('focus', onFocus);
      off?.();
    };
  }, [refresh]);

  const current = state?.key === key ? state : null;
  return { data: current?.data ?? null, failure: current?.failure ?? null, loading, refresh: () => void refresh() };
}
