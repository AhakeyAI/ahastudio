import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { PrivateRepositorySetup } from '../../electron/collaboration/repository-creation';
import type { RemoteAgentCandidate } from '../../electron/orchestration/remote-dispatch';

export function RemoteDispatchForm({ runId, paneId, onNotify }: {
  runId: string;
  paneId?: string;
  onNotify?: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [agents, setAgents] = useState<RemoteAgentCandidate[]>([]);
  const [busy, setBusy] = useState(false);
  const api = window.vibeMeet.orchestration;
  useEffect(() => {
    if (!open || !api?.listAgents) return;
    let mounted = true;
    const refresh = () => void api.listAgents?.({ callerPaneId: paneId }).then(result => {
      if (mounted && result.ok) setAgents(result.remoteAgents ?? []);
    }).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 4000);
    return () => { mounted = false; clearInterval(timer); };
  }, [api, open, paneId]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const result = await api?.delegateTask?.({
        runId, from: paneId, agent: String(values.get('agent') ?? ''),
        task: String(values.get('task') ?? ''), userInitiated: true,
      });
      if (!result) return;
      if (result.ok && result.status === 'awaiting_confirmation') {
        setOpen(false);
        onNotify?.('已提交，请在下方批准。');
      } else {
        onNotify?.(result.ok ? result.message ?? '远端派发未开始' : result.error);
      }
    } finally { setBusy(false); }
  }

  if (!api?.delegateTask) return null;
  return <div className="obp-header-controls">
    <button className="wrp-btn obp-btn-sm" type="button" onClick={() => setOpen(!open)}>远端派发</button>
    <PrivateRepositoryForm key={runId + ':' + paneId} paneId={paneId} onNotify={onNotify} />
    {open && <form onSubmit={submit}>
      <select name="agent" className="obp-select" aria-label="远端设备和 Agent" required disabled={busy}>
        <option value="">选择远端设备和 Agent</option>
        {agents.map(agent => (
          <option key={agent.handle} value={agent.handle}
            disabled={Boolean(agent.reason && agent.reason !== '共享项目尚未建立')}>
            {agent.deviceName} · {agent.agentId} · {agent.online ? '在线' : '离线'}
            {' · '}{agent.reason ?? '已授权'}
          </option>
        ))}
      </select>
      <textarea name="task" aria-label="任务正文" placeholder="任务正文" required disabled={busy} />
      <button type="submit" className="wrp-btn obp-btn-sm is-primary" disabled={busy}>提交待确认</button>
    </form>}
  </div>;
}

function PrivateRepositoryForm({ paneId, onNotify }: {
  paneId?: string;
  onNotify?: (message: string) => void;
}) {
  const api = window.vibeMeet.orchestration;
  const [setup, setSetup] = useState<PrivateRepositorySetup>();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!api?.getPrivateRepositorySetup || busy) return;
    let mounted = true;
    const refresh = () => void api.getPrivateRepositorySetup?.({ callerPaneId: paneId }).then(result => {
      if (mounted && result.ok) setSetup(result.setup);
    }).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 8000);
    return () => { mounted = false; clearInterval(timer); };
  }, [api, paneId, busy]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    setBusy(true);
    try {
      const result = await api?.createPrivateRepository?.({ callerPaneId: paneId, name });
      if (!result) return;
      if (!result.ok) {
        onNotify?.(result.error);
      } else if (result.status === 'created') {
        onNotify?.(`私有仓库已创建，分支待推送。 ${result.url ?? ''}`);
        setOpen(false);
      } else if (result.status === 'pushed') {
        onNotify?.('私有仓库已创建并登记。等待接单设备准备仓库。');
        setSetup(undefined);
        setOpen(false);
      }
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  };

  const { suggestedName, publication } = setup ?? {};
  return <>
    {publication && <div className="obp-repository-publication" role="status">
      <strong>{publication.stage === 'created' ? '私有仓库已创建，首次推送未完成' : '分支已推送，Hub 登记未完成'}</strong>
      <div>{publication.url}</div>
      {publication.error && <div className="obp-repository-publication-error">{publication.error}</div>}
    </div>}
    {suggestedName && api?.createPrivateRepository && <>
      <button className="wrp-btn obp-btn-sm" type="button" disabled={busy}
        aria-expanded={open} onClick={() => setOpen(!open)}>新建私有 GitHub 仓库</button>
      {open && <form onSubmit={submit}>
        <input className="obp-select" name="name" aria-label="私有仓库名称"
          defaultValue={suggestedName} maxLength={100} required disabled={busy} />
        <button className="wrp-btn obp-btn-sm is-primary" type="submit" disabled={busy}>继续</button>
      </form>}
    </>}
  </>;
}
