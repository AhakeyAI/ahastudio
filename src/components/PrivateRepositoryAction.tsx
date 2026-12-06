import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { PrivateRepositorySetup } from '../../electron/collaboration/repository-creation';

export function PrivateRepositoryAction({ paneId, onNotify }: {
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

  const { suggestedName, needsGitInit, needsInitialCommit, publication } = setup ?? {};
  const needsBootstrap = Boolean(needsGitInit || needsInitialCommit);
  const canCreate = Boolean(suggestedName && api?.createPrivateRepository);
  if (!publication && !canCreate) return null;

  const actionLabel = needsBootstrap ? '初始化并新建私有 GitHub 仓库' : '新建私有 GitHub 仓库';
  const actionTitle = needsBootstrap
    ? '自动初始化本机 Git 并创建空初始提交（不会提交未跟踪文件），随后新建私有 GitHub 仓库并绑定 origin'
    : '为当前本机 Git 仓库新建私有 GitHub 仓库并绑定 origin';

  return <div className="obp-header-controls">
    {publication && <div className="obp-repository-publication" role="status">
      <strong>{publication.stage === 'created' ? '私有仓库已创建，首次推送未完成' : '分支已推送，Hub 登记未完成'}</strong>
      <div>{publication.url}</div>
      {publication.error && <div className="obp-repository-publication-error">{publication.error}</div>}
    </div>}
    {canCreate && <>
      <button className="wrp-btn obp-btn-sm" type="button" disabled={busy} title={actionTitle}
        aria-expanded={open} onClick={() => setOpen(!open)}>{actionLabel}</button>
      {open && <form onSubmit={submit}>
        <input key={suggestedName} className="obp-select" name="name" aria-label="私有仓库名称"
          defaultValue={suggestedName} maxLength={100} required disabled={busy} />
        <button type="submit" className="wrp-btn obp-btn-sm is-primary" disabled={busy}>
          {needsBootstrap ? '初始化并创建' : '继续'}
        </button>
      </form>}
    </>}
  </div>;
}
