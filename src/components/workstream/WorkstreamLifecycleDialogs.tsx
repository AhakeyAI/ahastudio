import { useEffect, useState, useSyncExternalStore } from 'react';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { dirtyWorktreeRefusal } from '../../lib/workstream-ui-model';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input } from '../ui';

export type WorkstreamLifecycleKind = 'rename' | 'archive' | 'delete';

const LIFECYCLE_EVENT = 'aha:workstream-lifecycle';

/** Opens the rename / archive / delete confirmation for a Workstream (sidebar rows, the pinned stage tab). */
export function requestWorkstreamLifecycle(kind: WorkstreamLifecycleKind, workstreamId: string): void {
  window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT, { detail: { kind, workstreamId } }));
}

/** Restoring needs no confirmation: nothing is lost and the Workstream comes back as it was. */
export async function restoreWorkstream(workstreamId: string, onNotify: (message: string) => void): Promise<boolean> {
  const res = await getWorkstreamTransport().restoreWorkstream({ workstreamId });
  if (!res.ok) {
    onNotify(res.error || '恢复失败');
    return false;
  }
  onNotify(`已恢复「${res.workstream.title}」`);
  await workstreamClient.refresh();
  return true;
}

export interface WorkstreamLeftEvent {
  workstreamId: string;
  kind: 'archived' | 'deleted';
  activeWorkstreamId: string | null;
}

/**
 * The one set of Workstream lifecycle dialogs, mounted by the workspace. After an archive or delete the
 * workspace drops that Workstream's stage tabs and moves away from it when it was on screen.
 */
export function WorkstreamLifecycleDialogs({
  onNotify,
  onLeft,
}: {
  onNotify: (message: string) => void;
  onLeft: (event: WorkstreamLeftEvent) => void;
}) {
  const state = useSyncExternalStore(workstreamClient.subscribeIndex, workstreamClient.getSnapshot);
  const [request, setRequest] = useState<{ kind: WorkstreamLifecycleKind; workstreamId: string } | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockers, setBlockers] = useState<string[] | null>(null);
  const [dirty, setDirty] = useState<{ count: number; paths: string[] } | null>(null);

  useEffect(() => {
    const onRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: WorkstreamLifecycleKind; workstreamId?: string }>).detail;
      if (!detail?.kind || !detail.workstreamId) return;
      const ws = workstreamClient.getSnapshot().snapshot?.workstreams.find((item) => item.id === detail.workstreamId);
      if (!ws) return;
      setRequest({ kind: detail.kind, workstreamId: ws.id });
      setDraft(ws.title);
      setError(null);
      setDirty(null);
      setBlockers(null);
      setBusy(false);
    };
    window.addEventListener(LIFECYCLE_EVENT, onRequest);
    return () => window.removeEventListener(LIFECYCLE_EVENT, onRequest);
  }, []);

  useEffect(() => {
    if (request?.kind !== 'delete') return;
    let current = true;
    void getWorkstreamTransport().deletionBlockers({ workstreamId: request.workstreamId }).then(result => {
      if (!current) return;
      if (result.ok) setBlockers(result.blockers);
      else setError('无法核对远端任务，请重新打开后重试。' + result.error);
    });
    return () => { current = false; };
  }, [request]);

  const workstream = request ? state.snapshot?.workstreams.find((ws) => ws.id === request.workstreamId) ?? null : null;
  const open = Boolean(request && workstream);
  const close = () => {
    if (busy) return;
    setRequest(null);
  };

  const rename = async () => {
    if (!workstream) return;
    const title = draft.trim();
    if (!title || title === workstream.title) return close();
    setBusy(true);
    const res = await getWorkstreamTransport().renameWorkstream({ workstreamId: workstream.id, title });
    setBusy(false);
    if (!res.ok) return setError(res.error || '重命名失败');
    setRequest(null);
    void workstreamClient.refresh();
  };

  const archive = async () => {
    if (!workstream) return;
    setBusy(true);
    const res = await getWorkstreamTransport().archiveWorkstream({ workstreamId: workstream.id });
    setBusy(false);
    if (!res.ok) return setError(res.error || '归档失败');
    setRequest(null);
    onNotify(`已归档「${workstream.title}」`);
    onLeft({ workstreamId: workstream.id, kind: 'archived', activeWorkstreamId: res.activeWorkstreamId });
    void workstreamClient.refresh();
  };

  const remove = async (force: boolean) => {
    if (!workstream || blockers?.length !== 0) return;
    setBusy(true);
    setError(null);
    const res = await getWorkstreamTransport().deleteWorkstream({ workstreamId: workstream.id, ...(force ? { force: true } : {}) });
    setBusy(false);
    if (!res.ok) {
      const refusal = dirtyWorktreeRefusal(res);
      if (refusal && !force) return setDirty(refusal);
      return setError(res.error || '删除失败');
    }
    setRequest(null);
    onNotify(res.keptWorktrees.length
      ? `已删除「${workstream.title}」，${res.keptWorktrees.length} 个有改动的工作树保留在磁盘上`
      : `已删除「${workstream.title}」`);
    onLeft({ workstreamId: workstream.id, kind: 'deleted', activeWorkstreamId: res.activeWorkstreamId });
    void workstreamClient.refresh();
  };

  const kind = request?.kind;
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
      {workstream && (
        <DialogContent size="sm" busy={busy} className="ws-lifecycle-dialog">
          {kind === 'rename' && (
            <>
              <DialogHeader>
                <DialogTitle>重命名 Workstream</DialogTitle>
                <DialogDescription>新名称会显示在侧栏和顶部标签上。</DialogDescription>
              </DialogHeader>
              <Input
                autoFocus
                value={draft}
                maxLength={200}
                aria-label="Workstream 名称"
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) void rename();
                }}
              />
            </>
          )}
          {kind === 'archive' && (
            <DialogHeader>
              <DialogTitle>归档「{workstream.title}」？</DialogTitle>
              <DialogDescription>
                会停止它的子 Agent 和嵌套 Swarm 成员，Orchestrator 不再被唤醒。任务、共享文档和工作树都会保留，之后可以在「已归档」里恢复。
              </DialogDescription>
            </DialogHeader>
          )}
          {kind === 'delete' && (
            <DialogHeader>
              <DialogTitle>永久删除「{workstream.title}」？</DialogTitle>
              <DialogDescription>
                会停止它的所有 Agent，删除任务、共享文档和 Orchestrator 对话，并移除没有改动的工作树。此操作无法撤销。
              </DialogDescription>
            </DialogHeader>
          )}
          {kind === 'delete' && blockers && blockers.length > 0 && (
            <div className="ws-lifecycle-warning ws-remote-blockers" role="alert">
              <strong>以下远端成员阻止删除</strong>
              <ul>{blockers.map((message) => <li key={message}>{message}</li>)}</ul>
              <span>取消后用原发起设备连接协作服务，在「设置 → 跨设备协作 → 本机发起」按任务编号末 8 位核对，处理后再删除。</span>
            </div>
          )}
          {kind === 'delete' && dirty && (
            <div className="ws-lifecycle-warning" role="alert">
              <strong>{dirty.count} 个工作树还有未提交的改动</strong>
              <ul>
                {dirty.paths.slice(0, 6).map((path) => <li key={path} title={path}>{path}</li>)}
                {dirty.paths.length > 6 && <li>…另有 {dirty.paths.length - 6} 个</li>}
              </ul>
              <span>仍然删除时，这些工作树会原样保留在磁盘上，需要你自己处理。</span>
            </div>
          )}
          {error && <p className="ws-lifecycle-error" role="alert">{error}</p>}
          <DialogFooter>
            <Button variant="secondary" disabled={busy} onClick={close}>取消</Button>
            {kind === 'rename' && (
              <Button disabled={busy || !draft.trim()} onClick={() => void rename()}>{busy ? '正在保存…' : '保存'}</Button>
            )}
            {kind === 'archive' && (
              <Button disabled={busy} onClick={() => void archive()}>{busy ? '正在归档…' : '归档'}</Button>
            )}
            {kind === 'delete' && (
              <Button variant="destructive" disabled={busy || blockers?.length !== 0} onClick={() => void remove(Boolean(dirty))}>
                {busy ? '正在删除…' : !blockers && !error ? '正在核对远端任务…' : dirty ? '仍然删除' : '永久删除'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
