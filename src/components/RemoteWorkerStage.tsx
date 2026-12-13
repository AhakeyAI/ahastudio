import { useEffect, useState } from 'react';
import type { RemoteWorkerView, RuntimeReply } from '../../electron/collaboration/peer-worker-runtime';
import { AgentSessionView } from './AgentSessionView';
import { stageWindowStore, type StageWindow } from '../lib/stage-window-store';

export function RemoteWorkerStage({ win, ended, onNotify }: {
  win: StageWindow; ended: boolean; onNotify(message: string): void;
}) {
  const dispatchId = win.remote!.dispatchId;
  const availability = win.remote!.availability;
  const [view, setView] = useState<RemoteWorkerView>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (availability) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    let generation: number | undefined;
    let synchronize = !ended;
    const api = window.vibeMeet.collaboration;
    const refresh = async () => {
      try {
        const next = await api.getRemoteWorkerView(dispatchId, synchronize);
        if (closed) return;
        if ('error' in next) throw new Error(String(next.error));
        synchronize = !ended && !synchronize && next.generation !== undefined && next.generation !== generation;
        generation = next.generation;
        setView(next);
        stageWindowStore.setRemotePath(win.id, next.path, next.detail);
        setError(undefined);
      } catch (err) {
        if (!closed) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!closed && !ended) timer = setTimeout(refresh, 300);
      }
    };
    void refresh();
    return () => { closed = true; clearTimeout(timer); };
  }, [availability, dispatchId, ended, win.id]);

  const reply = async (response: RuntimeReply) => {
    try {
      return await window.vibeMeet.collaboration.replyRemoteWorker(dispatchId, response);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  return (
    <AgentSessionView win={win} onNotify={onNotify}
      remote={{ view: availability === 'revoked' || (availability === 'waiting' && win.remote?.released) ? undefined :
        availability === 'waiting' && view ? { ...view, active: false, approvals: [], questions: [] } : view,
        error: availability === 'revoked' ? '共享项目授权已撤销。' : availability === 'waiting' ? '正在等待 Hub 重新连接…' : error,
        reply, dispatchId, ended }} />
  );
}
