import { useEffect, useState, type FormEvent } from 'react';

type Setup = Awaited<ReturnType<Window['vibeMeet']['collaboration']['getRepositorySetup']>>;

export function PrivateRepositoryAction({ cwd, token, onNotify, onPushed, guide }: {
  guide?: boolean; cwd: string; token: number; onNotify(message: string): void; onPushed(): Promise<unknown>;
}) {
  const [setup, setSetup] = useState<Setup>(null);
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem('aha.privateHint:' + cwd) === '1');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const api = window.vibeMeet?.collaboration;

  useEffect(() => {
    let active = true;
    if (!api?.getRepositorySetup) return;
    void api.getRepositorySetup(cwd).then(plan => {
      if (active) setSetup(plan?.suggestedName ? plan : null);
    }).catch(() => { if (active) setSetup(null); });
    return () => { active = false; };
  }, [api, cwd, token, revision]);

  async function publish(input: { name: string } | { resume: true }) {
    setBusy(true);
    try {
      const result = await api.createPrivateRepository({ cwd, ...input });
      if (!result.ok) onNotify(result.error);
      else if (result.status === 'created') onNotify('仓库已创建，首次推送尚未确认。');
      else if (result.status === 'pushed') {
        onNotify('私有 GitHub 仓库已创建，首次推送完成。');
        await onPushed();
      }
      if (result.ok && result.status !== 'cancelled') setEditing(false);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '无法创建私有 GitHub 仓库。');
    } finally {
      setBusy(false);
      setRevision(value => value + 1);
    }
  }

  if (!setup || (guide && dismissed && !editing)) return null;
  if (setup.publication?.stage === 'created') {
    return <div className="wrp-private-repository">
      <span role="status">仓库已创建，首次推送尚未确认。</span>
      {setup.publication.error && <small>{setup.publication.error}</small>}
      <button type="button" disabled={busy} onClick={() => void publish({ resume: true })}>
        {busy ? '处理中…' : '继续首次推送'}
      </button>
    </div>;
  }
  if (!editing) return <div className="wrp-private-repository">
    <small>本地仓可直接派发。Hub 限 4 MiB，直连限 32 MiB。绑定私仓后可授权 GitHub 回退。</small>
    {guide && <button type="button" onClick={() => {
      setDismissed(true);
      sessionStorage.setItem('aha.privateHint:' + cwd, '1');
    }}>忽略</button>}
    <button type="button" onClick={() => setEditing(true)}>新建私有 GitHub 仓库</button>
  </div>;
  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('repositoryName') ?? '').trim();
    void publish({ name });
  };
  return <form className="wrp-private-repository" onSubmit={create}>
    <label>GitHub 仓库名
      <input name="repositoryName" defaultValue={setup.suggestedName} required maxLength={100}
        pattern="[A-Za-z0-9_.\u002d]+" disabled={busy} />
    </label>
    <div>
      <button type="submit" disabled={busy}>{busy ? '处理中…' : '创建私有仓库'}</button>
      <button type="button" disabled={busy} onClick={() => setEditing(false)}>取消</button>
    </div>
  </form>;
}
