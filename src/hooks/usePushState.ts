import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from '../lib/toast';
import { failureText } from '../lib/forge-model';
import type { ForgeLinkOwner, ForgePullRequestSummary, ForgePushState } from '../types';

// Every look asks GitHub, so quick switches between windows do not.
const FOCUS_REFRESH_MS = 10_000;

/** The commits of a conversation or Workstream that the pull request does not have yet. `activity` changes when it did something. */
export function usePushState(owner: ForgeLinkOwner, pr: ForgePullRequestSummary, activity: string, onPushed: () => void): {
  state: ForgePushState | null;
  pushing: boolean;
  push: () => Promise<void>;
} {
  const repo = pr.repo.path;
  const { number, headOid, state: prState } = pr;
  const [state, setState] = useState<ForgePushState | null>(null);
  const [pushing, setPushing] = useState(false);
  const latest = useRef(0);
  const readAt = useRef(0);

  const read = useCallback(async () => {
    const id = ++latest.current;
    readAt.current = Date.now();
    const reply = prState === 'open' ? await window.vibeMeet.forge?.pushState({ owner, repo, number }).catch(() => null) : null;
    if (id === latest.current) setState(reply?.ok ? reply.value : null);
  }, [owner, repo, number, prState]);

  useEffect(() => {
    void read();
    const onFocus = () => { if (Date.now() - readAt.current > FOCUS_REFRESH_MS) void read(); };
    window.addEventListener('focus', onFocus);
    return () => {
      latest.current += 1;
      window.removeEventListener('focus', onFocus);
    };
  }, [read, headOid, activity]);

  const push = async () => {
    if (state?.kind !== 'ready' || pushing) return;
    setPushing(true);
    const reply = await window.vibeMeet.forge?.pushFixes({ owner, repo, number, head: state.head }).catch(() => null);
    setPushing(false);
    if (reply?.ok) {
      toast.success(`已推送到 PR #${number}，检查会重新运行`);
      onPushed();
    } else toast.error(reply ? failureText(reply.failure) : '推送没有完成，请重试');
    void read();
  };
  return { state, pushing, push };
}
